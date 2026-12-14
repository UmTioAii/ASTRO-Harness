import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { CodexOAuthProvider } from "../src/providers/codex-oauth";
import type { CallConfig } from "../src/call-profile";
import { ProviderError, type CompletionRequest, type CompletionResponse } from "../src/providers/types";
import { makeTmpDir } from "./tmp";

const jwt = (payload: object) =>
  ["e30", Buffer.from(JSON.stringify(payload)).toString("base64url"), "sig"].join(".");

const sse = (events: object[]) =>
  new Response(
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

const authPath = (exp: number) => {
  const path = join(makeTmpDir("astro-codex-"), "auth.json");
  writeFileSync(path, JSON.stringify({ tokens: { access_token: jwt({ exp }), refresh_token: "r1", account_id: "acct_1" } }));
  return path;
};

test("monta texto e tool calls a partir do SSE", async () => {
  let seen: RequestInit | undefined;
  const fetchFn = async (_url: string, init?: RequestInit) => {
    seen = init;
    return sse([
      { type: "response.output_text.delta", delta: "o" },
      { type: "response.output_text.delta", delta: "i" },
      { type: "response.output_item.added", item: { type: "function_call", call_id: "c1", name: "read_file", arguments: "" } },
      { type: "response.function_call_arguments.delta", call_id: "c1", delta: "{\"path\":\"a.txt\"}" },
      { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 5 } } },
    ]);
  };
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn });
  const r = await p.complete({ model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] });
  expect(r.content).toBe("oi");
  expect(r.toolCalls[0]).toMatchObject({ id: "c1", name: "read_file" });
  expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  expect(new Headers(seen?.headers).get("chatgpt-account-id")).toBe("acct_1");
});

test("token expirado → refresh antes da chamada", async () => {
  let refreshed = false;
  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      refreshed = true;
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "r2" });
    }
    return sse([{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }]);
  };
  const p = new CodexOAuthProvider({ credentialsPath: authPath(1), fetchFn });
  await p.complete({ model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] });
  expect(refreshed).toBe(true);
});

test("refresh negado → ProviderError auth", async () => {
  const fetchFn = async (_url: string) => new Response("no", { status: 401 });
  const p = new CodexOAuthProvider({ credentialsPath: authPath(1), fetchFn });
  const err = (await p
    .complete({ model: "m", messages: [{ role: "user", content: "oi" }] })
    .catch((e) => e)) as ProviderError;
  expect(err).toBeInstanceOf(ProviderError);
  expect(err.errClass).toBe("auth");
});

test("erro HTTP não vaza o access token", async () => {
  const path = authPath(4102444800);
  const token = (JSON.parse(readFileSync(path, "utf8")) as { tokens: { access_token: string } }).tokens.access_token;
  const fetchFn = async () =>
    new Response(JSON.stringify({ error: { message: `token ${token} recusado` } }), { status: 401 });
  const p = new CodexOAuthProvider({ credentialsPath: path, fetchFn });
  const err = (await p
    .complete({ model: "m", messages: [{ role: "user", content: "oi" }] })
    .catch((e) => e)) as ProviderError;
  expect(err).toBeInstanceOf(ProviderError);
  expect(err.errClass).toBe("auth");
  expect(err.message).not.toContain(token);
});

test("classifica 429 e 5xx nas mesmas classes", async () => {
  const cases = [
    { status: 429, body: '{"error":{"code":"insufficient_quota"}}', errClass: "hard_quota" },
    { status: 429, body: "rate limited", errClass: "transient_rate_limit" },
    { status: 500, body: "boom", errClass: "outage" },
  ] as const;

  for (const entry of cases) {
    const fetchFn = async () => new Response(entry.body, { status: entry.status });
    const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn });
    const err = (await p
      .complete({ model: "m", messages: [{ role: "user", content: "oi" }] })
      .catch((e) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.errClass).toBe(entry.errClass);
  }
});

test("SSE inválido → outage", async () => {
  const fetchFn = async () => new Response("data: {oops\n\n", { status: 200 });
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn });
  const err = (await p
    .complete({ model: "m", messages: [{ role: "user", content: "oi" }] })
    .catch((e) => e)) as ProviderError;
  expect(err).toBeInstanceOf(ProviderError);
  expect(err.errClass).toBe("outage");
});

test("refresh não reescreve auth.json", async () => {
  const path = authPath(1);
  const before = readFileSync(path, "utf8");
  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) {
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "r2" });
    }
    return sse([{ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }]);
  };
  const p = new CodexOAuthProvider({ credentialsPath: path, fetchFn });
  await p.complete({ model: "m", messages: [{ role: "user", content: "oi" }] });
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("usa baseUrl customizado e mapeia a conversa", async () => {
  let url = "";
  let headers = new Headers();
  let body: Record<string, unknown> = {};
  const fetchFn = async (target: string, init?: RequestInit) => {
    url = target;
    headers = new Headers(init?.headers);
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sse([{ type: "response.completed", response: { usage: {} } }]);
  };
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    baseUrl: "http://127.0.0.1:9/v1/",
    headers: { originator: "astro" },
    fetchFn,
  });
  const r = await p.complete({
    model: "gpt-5.5",
    messages: [
      { role: "system", content: "seja breve" },
      { role: "user", content: "oi" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: "{\"path\":\"a\"}" }] },
      { role: "tool", content: "conteúdo", toolCallId: "c1" },
    ],
    tools: [{ name: "read_file", description: "lê", parameters: { type: "object" } }],
  });
  expect(url).toBe("http://127.0.0.1:9/v1/responses");
  expect(headers.get("originator")).toBe("astro");
  expect(headers.get("authorization")?.startsWith("Bearer ")).toBe(true);
  expect(body.stream).toBe(true);
  expect(body.instructions).toBe("seja breve");
  expect(body.tools).toEqual([
    { type: "function", name: "read_file", description: "lê", parameters: { type: "object" } },
  ]);
  expect(body.input).toEqual([
    { type: "message", role: "user", content: [{ type: "input_text", text: "oi" }] },
    { type: "function_call", call_id: "c1", name: "read_file", arguments: "{\"path\":\"a\"}" },
    { type: "function_call_output", call_id: "c1", output: "conteúdo" },
  ]);
  expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
});

/** Body actually serialized in the `/responses` POST (P0-1). */
async function serializedBody(req: CompletionRequest): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  const fetchFn = async (_url: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sse([{ type: "response.completed", response: { usage: {} } }]);
  };
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn });
  await p.complete(req);
  return body;
}

/**
 * Serialized body plus the provider response for a request sent with a call
 * profile. The P0-1 cases below all need the same capture; this is the one copy.
 */
async function completeWithCall(
  call: CallConfig,
  // `model` and `messages` are fixed: the helper standardizes the request shape.
  req: Omit<Partial<CompletionRequest>, "model" | "messages"> = {},
): Promise<{ body: Record<string, unknown>; response: CompletionResponse }> {
  let body: Record<string, unknown> = {};
  const fetchFn = async (_url: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sse([{ type: "response.completed", response: { usage: {} } }]);
  };
  const provider = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn, call });
  const response = await provider.complete({
    model: "m",
    messages: [{ role: "user", content: "oi" }],
    ...req,
  });
  return { body, response };
}

test("P0-1: sends store:false without tools and omits tool-scoped keys", async () => {
  const body = await serializedBody({ model: "m", messages: [{ role: "user", content: "oi" }] });
  expect(body.store).toBe(false);
  expect("tools" in body).toBe(false);
  // `tool_choice`/`parallel_tool_calls` are tool-scoped: without tools the
  // request stays exactly as before, so there is no behavior change and no 400.
  expect("tool_choice" in body).toBe(false);
  expect("parallel_tool_calls" in body).toBe(false);
});

test("P0-1: an empty tool list keeps the request tool-free", async () => {
  const body = await serializedBody({
    model: "m",
    messages: [{ role: "user", content: "oi" }],
    tools: [],
  });
  expect(body.store).toBe(false);
  expect("tools" in body).toBe(false);
  expect("tool_choice" in body).toBe(false);
  expect("parallel_tool_calls" in body).toBe(false);
});

test("P0-1: with tools sends store:false, tool_choice auto and no parallel planning", async () => {
  const tools = [{ name: "read_file", description: "reads", parameters: { type: "object" } }];
  const body = await serializedBody({
    model: "m",
    messages: [{ role: "user", content: "oi" }],
    tools,
  });
  expect(body.store).toBe(false);
  expect(body.tool_choice).toBe("auto");
  // The harness runs calls one at a time with no re-plan between them.
  expect(body.parallel_tool_calls).toBe(false);
  expect(body.tools).toEqual([{ type: "function", ...tools[0] }]);
});

test("P0-1: keeps store:false and call_id correlation across a tool round", async () => {
  const body = await serializedBody({
    model: "m",
    messages: [
      { role: "user", content: "oi" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
      { role: "tool", content: "ok", toolCallId: "c1" },
    ],
    tools: [{ name: "read_file", description: "reads", parameters: { type: "object" } }],
  });
  expect(body.store).toBe(false);
  expect(body.tool_choice).toBe("auto");
  expect(body.parallel_tool_calls).toBe(false);
  expect(body.input).toEqual([
    { type: "message", role: "user", content: [{ type: "input_text", text: "oi" }] },
    { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: "ok" },
  ]);
});

test("P0-1: a call profile cannot strip store:false", async () => {
  const { body, response } = await completeWithCall({ forbidden: ["store"] });
  expect(body.store).toBe(false);
  expect(response.call?.stripped ?? []).toEqual([]);
});

test("P0-1: a param path cannot overwrite store", async () => {
  const { body, response } = await completeWithCall({
    thinking: { mode: "always", on: "high", param: "store" },
  });
  expect(body.store).toBe(false);
  // The ledger must not report a thinking value that never reached the wire.
  expect(response.call?.thinking).toBeUndefined();
});

test("P0-1: a call profile cannot drop the tool flags", async () => {
  const { body } = await completeWithCall(
    { forbidden: ["parallel_tool_calls", "tool_choice"] },
    { tools: [{ name: "read_file", description: "reads", parameters: { type: "object" } }] },
  );
  expect(body.store).toBe(false);
  expect(body.tool_choice).toBe("auto");
  expect(body.parallel_tool_calls).toBe(false);
});

test("P0-1: a param path cannot inject a tool-scoped key without tools", async () => {
  const { body, response } = await completeWithCall({
    thinking: { mode: "always", on: "medium", param: "tool_choice" },
  });
  expect("tool_choice" in body).toBe(false);
  expect("parallel_tool_calls" in body).toBe(false);
  expect(response.call?.thinking).toBeUndefined();
});

test("P0-1: a nested param path still counts as targeting an owned key", async () => {
  const { body, response } = await completeWithCall({
    thinking: { mode: "always", on: "high", param: "store.x" },
  });
  expect(body.store).toBe(false);
  expect(response.call?.thinking).toBeUndefined();
});

test("P0-1: an owned effort path leaves no lvl in the applied profile", async () => {
  const { body, response } = await completeWithCall({
    effort: {
      param: "store",
      map: { "0": "low", "1": "low", "2": "medium", "3": "high", "4": "xhigh" },
    },
  });
  expect(body.store).toBe(false);
  expect(response.call?.effort).toBeUndefined();
  expect(response.call?.lvl).toBeUndefined();
});

const summaryEvents = (text: string): object[] => [
  { type: "response.reasoning_summary_text.delta", item_id: "rs1", output_index: 0, summary_index: 0, delta: text.slice(0, 6) },
  { type: "response.reasoning_summary_text.delta", item_id: "rs1", output_index: 0, summary_index: 0, delta: text.slice(6) },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { id: "rs1", type: "reasoning", summary: [{ type: "summary_text", text }] },
  },
  { type: "response.completed", response: { usage: { input_tokens: 3, output_tokens: 9 } } },
];

test("exposes reasoning summaries when the card declares reasoning (#661)", async () => {
  const fetchFn = async () => sse(summaryEvents("passo um\npasso dois"));
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), reasoning: true, fetchFn });
  const r = await p.complete({ model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] });
  expect(r.reasoning).toBe("passo um\npasso dois");
  expect(r.content).toBe("");
  // O provider já contou o reasoning em completion_tokens; não soma de novo.
  expect(r.usage.outputTokens).toBe(9);
});

test("o resumo final vence os deltas sem duplicar o texto (#661)", async () => {
  const events = [
    { type: "response.reasoning_summary_text.delta", item_id: "rs1", output_index: 0, summary_index: 0, delta: "rascunho" },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { id: "rs1", type: "reasoning", summary: [{ type: "summary_text", text: "final" }] },
    },
    { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } },
  ];
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), reasoning: true, fetchFn: async () => sse(events) });
  const r = await p.complete({ model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] });
  expect(r.reasoning).toBe("final");
});

test("an empty final summary discards earlier deltas (#661)", async () => {
  const events = [
    { type: "response.reasoning_summary_text.delta", item_id: "rs1", output_index: 0, summary_index: 0, delta: "draft" },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { id: "rs1", type: "reasoning", summary: [] },
    },
    { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } },
  ];
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), reasoning: true, fetchFn: async () => sse(events) });
  const r = await p.complete({ model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] });
  expect(r.reasoning).toBeUndefined();
});

test("a late delta after the final summary does not duplicate it (#661)", async () => {
  const events = [
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { id: "rs1", type: "reasoning", summary: [{ type: "summary_text", text: "final" }] },
    },
    { type: "response.reasoning_summary_text.delta", item_id: "rs1", output_index: 0, summary_index: 0, delta: "final" },
    { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } },
  ];
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), reasoning: true, fetchFn: async () => sse(events) });
  const r = await p.complete({ model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] });
  expect(r.reasoning).toBe("final");
});

test("interleaved items keep their own summaries (#661)", async () => {
  const events = [
    { type: "response.reasoning_summary_text.delta", item_id: "rs1", output_index: 0, summary_index: 0, delta: "a" },
    { type: "response.reasoning_summary_text.delta", item_id: "rs2", output_index: 1, summary_index: 0, delta: "b" },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { id: "rs1", type: "reasoning", summary: [{ type: "summary_text", text: "A-FINAL" }] },
    },
    {
      type: "response.output_item.done",
      output_index: 1,
      item: { id: "rs2", type: "reasoning", summary: [{ type: "summary_text", text: "B-FINAL" }] },
    },
    { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } },
  ];
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), reasoning: true, fetchFn: async () => sse(events) });
  const r = await p.complete({ model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] });
  expect(r.reasoning).toBe("A-FINALB-FINAL");
});

test("card sem reasoning não expõe os summaries (#661)", async () => {
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    fetchFn: async () => sse(summaryEvents("ignorado")),
  });
  const r = await p.complete({ model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] });
  expect(r.reasoning).toBeUndefined();
});

test("stream sem summaries não emite reasoning nem placeholder (#661)", async () => {
  const events = [
    { type: "response.output_text.delta", delta: "ok" },
    { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } },
  ];
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), reasoning: true, fetchFn: async () => sse(events) });
  const r = await p.complete({ model: "gpt-5.5", messages: [{ role: "user", content: "oi" }] });
  expect(r.reasoning).toBeUndefined();
  expect(r.content).toBe("ok");
});

test("classifies HTTP 408/425 as network_timeout (#686)", async () => {
  const cases = [
    { status: 408, body: "request timeout", errClass: "network_timeout" },
    { status: 425, body: "too early", errClass: "network_timeout" },
    { status: 400, body: "bad request", errClass: "invalid_request" },
  ] as const;

  for (const entry of cases) {
    const fetchFn = async () => new Response(entry.body, { status: entry.status });
    const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn });
    const err = (await p
      .complete({ model: "m", messages: [{ role: "user", content: "oi" }] })
      .catch((e) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.errClass).toBe(entry.errClass);
  }
});

test("classifies unmapped HTTP statuses by body text, matching openai-compat (#702)", async () => {
  const cases = [
    { status: 402, body: '{"error":{"message":"quota exceeded for this key"}}', errClass: "hard_quota" },
    { status: 418, body: "unauthorized session token", errClass: "auth" },
    { status: 451, body: "invalid api key provided", errClass: "auth" },
    { status: 409, body: "bad request: malformed field", errClass: "invalid_request" },
    // Mapped statuses keep winning over the body text (same as the openai-compat HTTP path).
    { status: 400, body: "unauthorized", errClass: "invalid_request" },
    { status: 500, body: "insufficient_quota", errClass: "outage" },
  ] as const;

  for (const entry of cases) {
    const fetchFn = async () => new Response(entry.body, { status: entry.status });
    const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn });
    const err = (await p
      .complete({ model: "m", messages: [{ role: "user", content: "oi" }] })
      .catch((e) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.errClass).toBe(entry.errClass);
  }
});

test("classifies SSE response.failed/error frames by code and message (#686)", async () => {
  const cases = [
    { event: { type: "response.failed", response: { error: { code: "model_not_found", message: "model nope does not exist" } } }, errClass: "invalid_request" },
    { event: { type: "response.failed", response: { error: { code: "context_length_exceeded", message: "request too large for the model" } } }, errClass: "invalid_request" },
    { event: { type: "response.failed", response: { error: { message: "maximum context length exceeded" } } }, errClass: "invalid_request" },
    { event: { type: "response.failed", response: { error: { code: "unauthorized", message: "bad credentials" } } }, errClass: "auth" },
    { event: { type: "error", error: { code: "rate_limit_exceeded", message: "slow down" } }, errClass: "transient_rate_limit" },
    { event: { type: "response.failed", response: { error: { message: "rate limit reached" } } }, errClass: "transient_rate_limit" },
    { event: { type: "response.failed", response: { error: { code: "insufficient_quota", message: "quota exceeded" } } }, errClass: "hard_quota" },
    { event: { type: "response.failed", response: { error: { code: "server_error", message: "boom" } } }, errClass: "outage" },
    { event: { type: "error", message: "something weird" }, errClass: "outage" },
  ] as const;

  for (const entry of cases) {
    const fetchFn = async () => sse([entry.event]);
    const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn });
    const err = (await p
      .complete({ model: "m", messages: [{ role: "user", content: "oi" }] })
      .catch((e) => e)) as ProviderError;
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.errClass).toBe(entry.errClass);
  }
});

test("SSE error frame does not leak the access token (#686)", async () => {
  const path = authPath(4102444800);
  const token = (JSON.parse(readFileSync(path, "utf8")) as { tokens: { access_token: string } }).tokens.access_token;
  const fetchFn = async () =>
    sse([{ type: "response.failed", response: { error: { code: "unauthorized", message: `token ${token} rejected` } } }]);
  const p = new CodexOAuthProvider({ credentialsPath: path, fetchFn });
  const err = (await p
    .complete({ model: "m", messages: [{ role: "user", content: "oi" }] })
    .catch((e) => e)) as ProviderError;
  expect(err).toBeInstanceOf(ProviderError);
  expect(err.errClass).toBe("auth");
  expect(err.message).not.toContain(token);
});

const USAGE_PAYLOAD = {
  plan_type: "plus",
  rate_limit: {
    primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_after_seconds: 120, reset_at: 1_765_742_400 },
    secondary_window: { used_percent: 5, limit_window_seconds: 604800, reset_after_seconds: 43200, reset_at: 1_766_347_200 },
  },
};

test("usage() GETs {base}/usage with bearer + account id and maps the 5h/weekly windows (#1001)", async () => {
  let url = "";
  let init: RequestInit | undefined;
  const fetchFn = async (target: string, reqInit?: RequestInit) => {
    url = target;
    init = reqInit;
    return Response.json(USAGE_PAYLOAD);
  };
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn });
  const usage = await p.usage();
  expect(url).toBe("https://chatgpt.com/backend-api/codex/usage");
  expect(init?.method).toBe("GET");
  const headers = new Headers(init?.headers);
  expect(headers.get("authorization")?.startsWith("Bearer ")).toBe(true);
  expect(headers.get("chatgpt-account-id")).toBe("acct_1");
  expect(headers.get("accept")).toBe("application/json");
  expect(usage).toEqual({
    fiveHour: { usedPercent: 42, resetsAt: new Date(1_765_742_400_000).toISOString() },
    weekly: { usedPercent: 5, resetsAt: new Date(1_766_347_200_000).toISOString() },
  });
});

test("usage() honors a custom baseUrl and trims trailing slashes (#1001)", async () => {
  let url = "";
  const fetchFn = async (target: string) => {
    url = target;
    return Response.json(USAGE_PAYLOAD);
  };
  const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), baseUrl: "http://127.0.0.1:9/v1/", fetchFn });
  await p.usage();
  expect(url).toBe("http://127.0.0.1:9/v1/usage");
});

test("usage() is fail-soft: HTTP error, network failure, unusable payload and own timeout all return undefined (#1001)", async () => {
  const cases: Array<() => Promise<Response>> = [
    async () => new Response("boom", { status: 500 }),
    async () => new Response("not json", { status: 200 }),
    async () => {
      throw new Error("connection refused");
    },
    async () => new Response(JSON.stringify({ rate_limit: {} }), { status: 200 }),
    // hangs forever: only the bounded own timeout may end the call
    () => new Promise<Response>(() => {}),
  ];
  for (const fetchFn of cases) {
    const p = new CodexOAuthProvider({ credentialsPath: authPath(4102444800), fetchFn, usageTimeoutMs: 50 });
    expect(await p.usage()).toBeUndefined();
  }
});

test("usage() with an aborted caller signal returns undefined instead of throwing (#1001)", async () => {
  const p = new CodexOAuthProvider({
    credentialsPath: authPath(4102444800),
    fetchFn: async () => Response.json(USAGE_PAYLOAD),
  });
  const controller = new AbortController();
  controller.abort();
  expect(await p.usage(controller.signal)).toBeUndefined();
});

test("usage() refreshes an expired token before the call and never rewrites auth.json (#1001)", async () => {
  const path = authPath(1);
  const before = readFileSync(path, "utf8");
  const urls: string[] = [];
  const fetchFn = async (url: string) => {
    urls.push(url);
    if (url.includes("/oauth/token")) {
      return Response.json({ access_token: jwt({ exp: 4102444800 }), refresh_token: "r2" });
    }
    return Response.json(USAGE_PAYLOAD);
  };
  const p = new CodexOAuthProvider({ credentialsPath: path, fetchFn });
  const usage = await p.usage();
  expect(urls.some((u) => u.endsWith("/usage"))).toBe(true);
  expect(usage).toBeDefined();
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("usage() bounds the whole call by usageTimeoutMs, including an expired-token refresh (#1001)", async () => {
  const fetchFn = async (url: string) => {
    if (url.includes("/oauth/token")) return new Promise<Response>(() => {}); // refresh hangs
    return Response.json(USAGE_PAYLOAD);
  };
  const p = new CodexOAuthProvider({ credentialsPath: authPath(1), fetchFn, usageTimeoutMs: 50 });
  const started = Date.now();
  expect(await p.usage()).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(2000);
});

test("usage() never leaks the access token: error bodies stay contained and only mapped fields are returned (#1001)", async () => {
  const path = authPath(4102444800);
  const token = (JSON.parse(readFileSync(path, "utf8")) as { tokens: { access_token: string } }).tokens.access_token;
  const errFetch = async () => new Response(`token ${token} rejected`, { status: 500 });
  expect(await new CodexOAuthProvider({ credentialsPath: path, fetchFn: errFetch }).usage()).toBeUndefined();
  const okFetch = async () =>
    Response.json({
      note: `token ${token} leaked`,
      rate_limit: {
        primary_window: { used_percent: 7, reset_at: 2_000_000_000 },
        secondary_window: { used_percent: 8, reset_at: 2_000_100_000 },
      },
    });
  const usage = await new CodexOAuthProvider({ credentialsPath: path, fetchFn: okFetch }).usage();
  expect(usage).toEqual({
    fiveHour: { usedPercent: 7, resetsAt: new Date(2_000_000_000_000).toISOString() },
    weekly: { usedPercent: 8, resetsAt: new Date(2_000_100_000_000).toISOString() },
  });
  expect(JSON.stringify(usage)).not.toContain(token);
});
