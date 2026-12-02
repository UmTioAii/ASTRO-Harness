import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, validateConfig } from "../src/core/config";
import { CodexOAuthProvider } from "../src/providers/codex-oauth";
import { OpenAICompatProvider } from "../src/providers/openai-compat";
import { networkCall } from "../src/providers/network";
import { errorPolicy } from "../src/providers/policy";
import { ProviderError, type ProviderAttempt } from "../src/providers/types";

const req = { model: "m", messages: [{ role: "user" as const, content: "oi" }] };

/** Servidor pendurado: só termina quando o sinal da chamada aborta. */
const hungFetch = (_url: string, init?: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });

const jwt = (payload: object) =>
  ["e30", Buffer.from(JSON.stringify(payload)).toString("base64url"), "sig"].join(".");

const authPath = (exp: number) => {
  const path = join(mkdtempSync(join(tmpdir(), "astro-timeout-")), "auth.json");
  writeFileSync(path, JSON.stringify({ tokens: { access_token: jwt({ exp }), refresh_token: "r1", account_id: "acct_1" } }));
  return path;
};

test("openai-compat: servidor pendurado vira network_timeout", async () => {
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 20,
    retry: { maxAttempts: 1 },
    fetchFn: hungFetch,
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.errClass).not.toBe("hard_quota");
});

test("openai-compat: abort do caller continua sendo cancelamento, não timeout", async () => {
  const controller = new AbortController();
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 5_000,
    retry: { maxAttempts: 1 },
    fetchFn: hungFetch,
  });

  setTimeout(() => controller.abort(new DOMException("cancelado", "AbortError")), 10);
  const error = (await p.complete(req, controller.signal).catch((e) => e)) as Error;
  expect(error.name).toBe("AbortError");
});

/** Stream SSE controlado por relógio: emite um chunk a cada `gapMs` (I-09, #475). */
interface SlowStream {
  gapMs: number;
  chunks: number;
  /** Emite só os N primeiros chunks e fica pendurado, sem fechar o corpo. */
  hangAfter?: number;
}

const slowSse = (spec: SlowStream): ((url: string, init?: RequestInit) => Promise<Response>) => {
  return async (_url, init) => {
    const encoder = new TextEncoder();
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const abort = (): void => {
      for (const timer of timers) clearTimeout(timer);
    };
    const body = new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => {
          abort();
          controller.error(init.signal?.reason ?? new DOMException("Abortado", "AbortError"));
        }, { once: true });
        const emit = (text: string): void => {
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            // corpo já encerrado pelo abort
          }
        };
        const sent = spec.hangAfter ?? spec.chunks;
        for (let index = 0; index < sent; index++) {
          timers.push(setTimeout(
            () => emit(`data: ${JSON.stringify({ choices: [{ delta: { content: `t${index}` } }] })}\n\n`),
            spec.gapMs * (index + 1),
          ));
        }
        if (spec.hangAfter === undefined) {
          timers.push(setTimeout(() => {
            emit("data: [DONE]\n\n");
            try {
              controller.close();
            } catch {
              // corpo já encerrado pelo abort
            }
          }, spec.gapMs * spec.chunks + 20));
        }
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
};

/** Mesmo relógio do `slowSse`, mas com eventos SSE do Codex (responses). */
const slowCodexSse = (spec: SlowStream): ((url: string, init?: RequestInit) => Promise<Response>) => {
  return async (_url, init) => {
    const encoder = new TextEncoder();
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const body = new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => {
          for (const timer of timers) clearTimeout(timer);
          controller.error(init.signal?.reason ?? new DOMException("Abortado", "AbortError"));
        }, { once: true });
        const sent = spec.hangAfter ?? spec.chunks;
        for (let index = 0; index < sent; index++) {
          timers.push(setTimeout(() => {
            const event = index === spec.chunks - 1
              ? { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 5 } } }
              : { type: "response.output_text.delta", delta: `t${index}` };
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
            } catch {
              // corpo já encerrado pelo abort
            }
          }, spec.gapMs * (index + 1)));
        }
        if (spec.hangAfter === undefined) {
          timers.push(setTimeout(() => {
            try {
              controller.close();
            } catch {
              // corpo já encerrado pelo abort
            }
          }, spec.gapMs * spec.chunks + 20));
        }
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
};

test("codex-oauth: stream saudável mais longo que o timeout completa", async () => {
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    timeoutMs: 400,
    providerName: "codex",
    fetchFn: slowCodexSse({ gapMs: 50, chunks: 10 }),
  });

  const response = await p.complete(req);
  expect(response.content).toBe("t0t1t2t3t4t5t6t7t8");
  expect(response.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
});

test("codex-oauth: stream silencioso vira network_timeout citando o limite de chunk", async () => {
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    timeoutMs: 5_000,
    chunkTimeoutMs: 300,
    providerName: "codex",
    fetchFn: slowCodexSse({ gapMs: 20, chunks: 3, hangAfter: 1 }),
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("300ms");
  expect(error.message).toContain("inatividade");
  expect(error.message).toContain("providers.codex.chunkTimeoutMs");
});

test("codex-oauth: abort do caller durante o stream continua cancelamento", async () => {
  const controller = new AbortController();
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    timeoutMs: 5_000,
    providerName: "codex",
    fetchFn: slowCodexSse({ gapMs: 50, chunks: 10 }),
  });

  setTimeout(() => controller.abort(new DOMException("cancelado", "AbortError")), 80);
  const error = (await p.complete(req, controller.signal).catch((e) => e)) as Error;
  expect(error.name).toBe("AbortError");
});

test("networkCall: reset depois de dispose não re-arma o prazo", async () => {
  const net = networkCall(undefined, { headersMs: 10, chunkMs: 10 });
  net.dispose();
  net.reset();
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(net.timedOut()).toBe(false);
  net.dispose();
});

test("openai-compat: stream saudável mais longo que o timeout completa", async () => {
  // 600ms de stream contra timeoutMs 400: nenhum silêncio de 50ms chega perto do limite.
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "k",
    timeoutMs: 400,
    retry: { maxAttempts: 1 },
    fetchFn: slowSse({ gapMs: 50, chunks: 12 }),
  });

  const deltas: string[] = [];
  const response = await p.complete({ ...req, onToken: (text) => deltas.push(text) });
  expect(deltas).toEqual(["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10", "t11"]);
  expect(response.content).toBe("t0t1t2t3t4t5t6t7t8t9t10t11");
});

test("openai-compat: stream silencioso vira network_timeout citando o limite de chunk", async () => {
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "k",
    timeoutMs: 5_000,
    chunkTimeoutMs: 120,
    retry: { maxAttempts: 1 },
    fetchFn: slowSse({ gapMs: 20, chunks: 3, hangAfter: 1 }),
  });

  const error = (await p.complete({ ...req, onToken: () => {} }).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("120ms");
  expect(error.message).toContain("inatividade");
  expect(error.message).toContain("providers.<name>.chunkTimeoutMs");
});

test("openai-compat: espera por cabeçalhos vira timeout de cabeçalhos", async () => {
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "k",
    timeoutMs: 30,
    chunkTimeoutMs: 5_000,
    retry: { maxAttempts: 1 },
    fetchFn: hungFetch,
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("30ms");
  expect(error.message).toContain("timeout de cabeçalhos");
  expect(error.message).toContain("providers.<name>.timeoutMs");
  expect(error.message).toContain("/compact");
});

test("openai-compat: timeout cita o provider real quando o nome é conhecido", async () => {
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 20,
    providerName: "mock",
    retry: { maxAttempts: 1 },
    fetchFn: hungFetch,
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error.message).toContain("providers.mock.timeoutMs");
  expect(error.message).not.toContain("<name>");
});

test("openai-compat: abort do caller durante o stream continua cancelamento", async () => {
  const controller = new AbortController();
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "k",
    timeoutMs: 5_000,
    retry: { maxAttempts: 1 },
    fetchFn: slowSse({ gapMs: 50, chunks: 10 }),
  });

  setTimeout(() => controller.abort(new DOMException("cancelado", "AbortError")), 30);
  const error = (await p.complete({ ...req, onToken: () => {} }, controller.signal).catch((e) => e)) as Error;
  expect(error.name).toBe("AbortError");
});

test("codex-oauth: servidor pendurado vira network_timeout", async () => {
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    timeoutMs: 20,
    fetchFn: hungFetch,
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).not.toContain(jwt({ exp: 4102444800 }));
});

test("codex-oauth: refresh pendurado vira network_timeout (não trava o run)", async () => {
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(1), // expirado → força o refresh
    timeoutMs: 20,
    fetchFn: hungFetch, // endpoint de auth pendurado: só termina se o sinal da chamada abortar
  });

  // corrida com rélogua própria para o RED não travar a suíte: antes do fix o
  // refresh usa o signal nu do caller (undefined aqui) e nunca resolve.
  const outcome = await Promise.race([
    p.complete(req).then(
      () => "resolved",
      (e) => (e instanceof ProviderError ? `err:${e.errClass}` : `err:${String(e)}`),
    ),
    new Promise((resolve) => setTimeout(() => resolve("hung"), 500)),
  ]);
  expect(outcome).toBe("err:network_timeout");
});

test("policy: network_timeout retenta com backoff e nunca faz skip de quota", () => {
  expect(errorPolicy("network_timeout", 1)).toBe("retry_backoff");
  expect(errorPolicy("network_timeout", 99)).toBe("fallback");
});

test("config aceita provider.timeoutMs e rejeita valor não positivo", () => {
  const base = {
    providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  };

  const config = validateConfig({
    ...structuredClone(base),
    providers: { p: { ...base.providers.p, timeoutMs: 2500 } },
  });
  expect(config.providers.p.timeoutMs).toBe(2500);

  expect(() => validateConfig({
    ...structuredClone(base),
    providers: { p: { ...base.providers.p, timeoutMs: 0 } },
  })).toThrow(ConfigError);
});

test("config aceita provider.streamTimeoutMs e rejeita valor não positivo (#519)", () => {
  const base = {
    providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  };

  const config = validateConfig({
    ...structuredClone(base),
    providers: { p: { ...base.providers.p, streamTimeoutMs: 60_000 } },
  });
  expect(config.providers.p.streamTimeoutMs).toBe(60_000);

  expect(() => validateConfig({
    ...structuredClone(base),
    providers: { p: { ...base.providers.p, streamTimeoutMs: 0 } },
  })).toThrow(ConfigError);
});

test("networkCall: teto total dispara mesmo com reset constante (#519)", async () => {
  const net = networkCall(undefined, { headersMs: 30, chunkMs: 30, totalMs: 60 });
  net.headers();
  const interval = setInterval(() => net.reset(), 10);
  await new Promise((resolve) => setTimeout(resolve, 110));
  clearInterval(interval);
  expect(net.totalTimedOut()).toBe(true);
  expect(net.ownTimeout(net.signal.reason)).toBe("total");
  net.dispose();
});

test("networkCall: ownTimeout identifica o timer próprio mesmo com o caller abortado (#519)", async () => {
  const controller = new AbortController();
  const net = networkCall(controller.signal, { headersMs: 20, chunkMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  controller.abort(new DOMException("cancelado", "AbortError"));
  expect(net.timedOut()).toBe(true);
  expect(controller.signal.aborted).toBe(true);
  expect(net.ownTimeout(net.signal.reason)).toBe("headers");
  expect(net.ownTimeout(new DOMException("cancelado", "AbortError"))).toBeUndefined();
  net.dispose();
});

test("networkCall: headers() troca a fase e reset re-arma o chunk", async () => {
  const net = networkCall(undefined, { headersMs: 60, chunkMs: 200 });
  net.headers();
  await new Promise((resolve) => setTimeout(resolve, 90));
  // A fase de cabeçalhos já foi trocada: 90ms não bastam para o chunk de 200ms.
  expect(net.timedOut()).toBe(false);
  net.reset();
  await new Promise((resolve) => setTimeout(resolve, 90));
  expect(net.timedOut()).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 140));
  expect(net.timedOut()).toBe(true);
  expect(net.ownTimeout(net.signal.reason)).toBe("chunk");
  net.dispose();
});

test("networkCall: sem headers() o prazo de cabeçalhos continua valendo", async () => {
  const net = networkCall(undefined, { headersMs: 20, chunkMs: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(net.timedOut()).toBe(true);
  expect(net.ownTimeout(net.signal.reason)).toBe("headers");
  net.dispose();
});

test("openai-compat: streamTimeoutMs é teto total do stream mesmo com chunks constantes (#519)", async () => {
  // chunk a cada 30ms (nunca estoura a inatividade de 500ms), mas o stream passa de 120ms.
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "k",
    timeoutMs: 500,
    streamTimeoutMs: 120,
    retry: { maxAttempts: 1 },
    fetchFn: slowSse({ gapMs: 30, chunks: 20 }),
  });

  const error = (await p.complete({ ...req, onToken: () => {} }).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("120ms");
  expect(error.message).toContain("timeout total do stream");
  expect(error.message).toContain("providers.<name>.streamTimeoutMs");
});

test("openai-compat: timeout antes do primeiro chunk é inatividade do chunk (#475/#519)", async () => {
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "k",
    timeoutMs: 5_000,
    chunkTimeoutMs: 120,
    retry: { maxAttempts: 1 },
    fetchFn: slowSse({ gapMs: 20, chunks: 3, hangAfter: 0 }),
  });

  const error = (await p.complete({ ...req, onToken: () => {} }).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("inatividade");
  expect(error.message).not.toContain("timeout total da chamada");
});

test("openai-compat: timeout próprio vence sobre abort do caller na mesma janela (#519)", async () => {
  const controller = new AbortController();
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 10,
    retry: { maxAttempts: 1 },
    fetchFn: async (_url, init) => {
      await new Promise((resolve) => setTimeout(resolve, 30)); // timer próprio dispara aos 10ms
      throw init?.signal?.reason; // aos 30ms o erro é o TimeoutError do timer próprio
    },
  });
  setTimeout(() => controller.abort(new DOMException("cancelado", "AbortError")), 20);

  const error = (await p.complete(req, controller.signal).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
});

test("codex-oauth: streamTimeoutMs é teto total do stream mesmo com chunks constantes (#519)", async () => {
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    timeoutMs: 500,
    streamTimeoutMs: 120,
    providerName: "codex",
    fetchFn: slowCodexSse({ gapMs: 30, chunks: 20 }),
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("120ms");
  expect(error.message).toContain("streamTimeoutMs");
});

test("codex-oauth: timeout antes do primeiro chunk é inatividade do chunk (#475/#519)", async () => {
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    timeoutMs: 5_000,
    chunkTimeoutMs: 120,
    providerName: "codex",
    fetchFn: slowCodexSse({ gapMs: 20, chunks: 3, hangAfter: 0 }),
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("inatividade");
  expect(error.message).not.toContain("timeout total da chamada");
});

test("openai-compat: gap maior que timeoutMs e menor que chunkTimeoutMs completa (#475/#519)", async () => {
  // O timer de cabeçalhos não governa mais o intervalo entre chunks: 200ms de
  // silêncio passam do timeoutMs=120, mas ficam abaixo do chunkTimeoutMs=5000.
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "k",
    timeoutMs: 120,
    chunkTimeoutMs: 5_000,
    retry: { maxAttempts: 1 },
    fetchFn: slowSse({ gapMs: 200, chunks: 3 }),
  });

  const deltas: string[] = [];
  const response = await p.complete({ ...req, onToken: (text) => deltas.push(text) });
  expect(response.content).toBe("t0t1t2");
  expect(deltas).toEqual(["t0", "t1", "t2"]);
});

test("config aceita provider.chunkTimeoutMs e rejeita valor não positivo", () => {
  const base = {
    providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  };

  const config = validateConfig({
    ...structuredClone(base),
    providers: { p: { ...base.providers.p, chunkTimeoutMs: 900_000 } },
  });
  expect(config.providers.p.chunkTimeoutMs).toBe(900_000);

  expect(() => validateConfig({
    ...structuredClone(base),
    providers: { p: { ...base.providers.p, chunkTimeoutMs: 0 } },
  })).toThrow(ConfigError);
});

test("openai-compat: a janela de retry limita o backoff, não a duração da tentativa", async () => {
  // A 1ª tentativa dura 500ms e a janela é 400ms. Antes o retry morria porque a
  // janela era consumida pela tentativa; agora ela limita só a espera.
  let calls = 0;
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 500,
    retry: { maxAttempts: 2, windowMs: 400 },
    sleepFn: async () => {},
    fetchFn: (url, init) => {
      calls += 1;
      return hungFetch(url, init);
    },
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(calls).toBe(2);
});

test("openai-compat: observer registra uma tentativa por chamada, com classe e fase", async () => {
  const events: ProviderAttempt[] = [];
  let calls = 0;
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 20,
    retry: { maxAttempts: 2 },
    onAttempt: (event) => events.push(event),
    sleepFn: async () => {},
    fetchFn: async () => {
      calls += 1;
      if (calls === 1) return new Response("boom", { status: 503 });
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const response = await p.complete(req);
  expect(response.content).toBe("ok");
  expect(events.map((event) => event.outcome)).toEqual(["error", "ok"]);
  expect(events[0]).toMatchObject({ attempt: 1, outcome: "error", errorClass: "outage" });
  expect(events[1]).toMatchObject({ attempt: 2, outcome: "ok" });
});

test("openai-compat: observer reporta timeout com a fase de cabeçalhos", async () => {
  const events: ProviderAttempt[] = [];
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 20,
    retry: { maxAttempts: 1 },
    onAttempt: (event) => events.push(event),
    fetchFn: hungFetch,
  });

  await p.complete(req).catch(() => {});
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ outcome: "error", errorClass: "network_timeout", phase: "headers" });
});

/** Corpo que entrega o primeiro byte e depois fica pendurado, sem fechar. */
const stalledBodyFetch = (status: number, contentType: string) =>
  async (_url: string, init?: RequestInit): Promise<Response> => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(status === 200 ? "{" : "erro"));
        init?.signal?.addEventListener("abort", () => {
          try {
            controller.error(init.signal?.reason ?? new DOMException("Abortado", "AbortError"));
          } catch {
            // corpo já encerrado
          }
        }, { once: true });
      },
    });
    return new Response(body, { status, headers: { "content-type": contentType } });
  };

test("openai-compat: corpo sem streaming parado é cortado por timeoutMs, não por chunkTimeoutMs", async () => {
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 60,
    chunkTimeoutMs: 2_000,
    retry: { maxAttempts: 1 },
    fetchFn: stalledBodyFetch(200, "application/json"),
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("60ms");
  expect(error.message).toContain("providers.<name>.timeoutMs");
  expect(error.message).not.toContain("chunkTimeoutMs");
});

test("codex-oauth: corpo de erro parado também respeita timeoutMs", async () => {
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    timeoutMs: 60,
    chunkTimeoutMs: 2_000,
    providerName: "codex",
    fetchFn: stalledBodyFetch(503, "text/plain"),
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("60ms");
  expect(error.message).toContain("providers.codex.timeoutMs");
  expect(error.message).not.toContain("chunkTimeoutMs");
});

test("openai-compat: DNS inalcançável é outage com piso de 30s, não backoff curto", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const p = new OpenAICompatProvider({
    baseUrl: "http://nao-existe.invalid/v1",
    apiKey: "k",
    timeoutMs: 5_000,
    retry: { maxAttempts: 2 },
    sleepFn: async (ms) => { sleeps.push(ms); },
    fetchFn: async () => {
      calls += 1;
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    },
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("outage");
  expect(error.message).toContain("ENOTFOUND");
  expect(error.retryExhausted).toBe(true);
  expect(calls).toBe(2);
  expect(sleeps).toHaveLength(1);
  expect(sleeps[0]).toBeGreaterThanOrEqual(30_000);
});

test("openai-compat: outage comum mantém o backoff curto, sem o piso de DNS", async () => {
  const sleeps: number[] = [];
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 5_000,
    retry: { maxAttempts: 2 },
    sleepFn: async (ms) => { sleeps.push(ms); },
    fetchFn: async () => { throw new TypeError("fetch failed"); },
  });

  await p.complete(req).catch(() => {});
  expect(sleeps).toHaveLength(1);
  expect(sleeps[0]).toBeLessThan(30_000);
});

test("openai-compat: AbortError embrulhado pelo runtime não esconde o timeout próprio", async () => {
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 20,
    retry: { maxAttempts: 1 },
    // O runtime rejeita com um AbortError novo em vez de `signal.reason`.
    fetchFn: (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }),
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.phase).toBe("headers");
});

test("config rejeita timeout de provider acima do alcance de setTimeout", () => {
  const base = {
    providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  };

  expect(() => validateConfig({
    ...structuredClone(base),
    providers: { p: { ...base.providers.p, chunkTimeoutMs: 2_147_483_648 } },
  })).toThrow(ConfigError);
});

test("networkCall: prazo acima de 2^31-1 ms é clampado e não dispara em ~1ms (#735)", async () => {
  const net = networkCall(undefined, { headersMs: 2 ** 31, chunkMs: 2 ** 31 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(net.timedOut()).toBe(false);
  net.dispose();
});

test("openai-compat: corpo de erro 503 parado é network_timeout citando timeoutMs, não outage do status (#735)", async () => {
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 60,
    chunkTimeoutMs: 2_000,
    retry: { maxAttempts: 1 },
    fetchFn: stalledBodyFetch(503, "text/plain"),
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("network_timeout");
  expect(error.message).toContain("60ms");
  expect(error.message).toContain("providers.<name>.timeoutMs");
});

test("openai-compat: abort do caller lendo o corpo de erro continua abort cru (#735)", async () => {
  const controller = new AbortController();
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 5_000,
    chunkTimeoutMs: 5_000,
    retry: { maxAttempts: 1 },
    fetchFn: async (_url: string, init?: RequestInit): Promise<Response> => {
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("erro"));
          // corpo nunca fecha; o caller cancela durante a leitura
          setTimeout(() => controller.abort(new DOMException("cancelado", "AbortError")), 20);
          init?.signal?.addEventListener("abort", () => {
            try { c.error(init.signal?.reason); } catch { /* já encerrado */ }
          }, { once: true });
        },
      });
      return new Response(body, { status: 503, headers: { "content-type": "text/plain" } });
    },
  });

  const error = await p.complete(req, controller.signal).catch((e) => e);
  expect((error as Error).name).toBe("AbortError");
});

test("networkCall: teto total acima de 2^31-1 ms também é clampado (#735)", async () => {
  const net = networkCall(undefined, { headersMs: 60_000, chunkMs: 60_000, totalMs: 2 ** 31 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(net.totalTimedOut()).toBe(false);
  net.dispose();
});

test("openai-compat: corpo de erro ilegível por falha de rede cai na classificação por status (#735)", async () => {
  const p = new OpenAICompatProvider({
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "k",
    timeoutMs: 5_000,
    chunkTimeoutMs: 5_000,
    retry: { maxAttempts: 1 },
    fetchFn: async (): Promise<Response> => {
      const body = new ReadableStream({
        start(c) {
          c.error(new TypeError("read ECONNRESET"));
        },
      });
      return new Response(body, { status: 503, headers: { "content-type": "text/plain" } });
    },
  });

  const error = (await p.complete(req).catch((e) => e)) as ProviderError;
  expect(error).toBeInstanceOf(ProviderError);
  expect(error.errClass).toBe("outage");
  expect(error.status).toBe(503);
});
