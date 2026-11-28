import { expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { AgentSession, type TurnResult } from "../src/chat/agent-session";
import type { LoadedAttachment } from "../src/attachments/model";
import { Ledger } from "../src/ledger";
import { saveProfileStore } from "../src/providers/profiles";
import { FAKE_PRIVATE_ACL, testEnv } from "./setup";

test("reload preserva a escolha explícita e cai no projeto se o modelo sumir", () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-reload-"));
  const home = mkdtempSync(join(tmpdir(), "astro-reload-home-"));
  const configPath = join(cwd, "astro.config.json");
  writeFileSync(configPath, JSON.stringify({
    providers: { p: { kind: "openai-compat", baseUrl: "http://127.0.0.1:1/v1", credentialRef: "KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p/m1", maxSteps: 2, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  }));
  saveProfileStore({
    version: 1,
    activeProfileId: "q",
    profiles: [{
      id: "q", name: "Q", kind: "openai-compat",
      baseUrl: "https://q.example/v1", credentialRef: "Q_KEY",
      models: [{ id: "m2", tags: ["writing-code"], context: 8192 }],
    }],
  }, join(home, "providers.json"));

  const session = new AgentSession({ configPath, cwd, env: { ASTRO_HOME: home } });
  expect(session.model).toBe("q/m2");
  expect(session.providerSource).toBe("global");
  expect(session.providerSelection).toBe("store");

  session.setModel("p/m1");
  session.reload();
  expect(session.model).toBe("p/m1");
  expect(session.messages.length).toBe(1);

  // Depois da migração (#459) `config.json` é a fonte de verdade: remover o
  // perfil de lá é o equivalente a apagar o store legado.
  const homeConfig = join(home, "config.json");
  const migrated = JSON.parse(readFileSync(homeConfig, "utf8")) as {
    providers: Record<string, unknown>;
    models: { provider: string }[];
    activeProfileId?: string;
  };
  delete migrated.providers.q;
  delete migrated.activeProfileId;
  migrated.models = migrated.models.filter((model) => model.provider !== "q");
  writeFileSync(homeConfig, JSON.stringify(migrated));
  session.reload();
  expect(session.model).toBe("p/m1");
  expect(session.messages.length).toBe(1);
});

interface RequestBody {
  model?: string;
}

interface SnapshotPaths {
  oldAudit: string;
  newAudit: string;
  oldLedger: string;
  newLedger: string;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function completion(model: string | undefined): Response {
  return Response.json({
    choices: [{ message: { content: `${model ?? "missing"}-ok` } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
}

function snapshotFixture(
  handler?: (call: number, body: RequestBody) => Response,
  attachmentMaxBytes?: { old: number; new: number },
) {
  const cwd = mkdtempSync(join(tmpdir(), "astro-turn-snapshot-"));
  const home = mkdtempSync(join(tmpdir(), "astro-turn-snapshot-home-"));
  const configPath = join(cwd, "astro.config.json");
  const requests: RequestBody[] = [];
  const paths: SnapshotPaths = {
    oldAudit: join(cwd, ".astro", "old-audit.jsonl"),
    newAudit: join(cwd, ".astro", "new-audit.jsonl"),
    oldLedger: join(cwd, ".astro", "old-ledger.jsonl"),
    newLedger: join(cwd, ".astro", "new-ledger.jsonl"),
  };
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as RequestBody;
      requests.push(body);
      return handler?.(requests.length, body) ?? completion(body.model);
    },
  });
  const write = (version: "old" | "new"): void => {
    const next = version === "new";
    const provider = next ? "q" : "p";
    const id = next ? "m2" : "m1";
    writeFileSync(configPath, JSON.stringify({
      providers: {
        [provider]: {
          kind: "openai-compat",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
          credentialRef: "TEST_KEY",
        },
      },
      models: [{
        provider,
        id,
        tags: ["writing-code"],
        context: next ? 8192 : 4096,
        capabilities: { vision: true, streaming: true },
        price: {
          inputPerM: next ? 3 : 1,
          outputPerM: next ? 4 : 2,
          fonte: "teste",
          verificado: false,
        },
      }],
      agent: { model: `${provider}/${id}`, maxSteps: 2, tools: [] },
      ...(attachmentMaxBytes === undefined ? {} : {
        attachments: { artifactMaxBytes: next ? attachmentMaxBytes.new : attachmentMaxBytes.old },
      }),
      paths: {
        audit: `.astro/${version}-audit.jsonl`,
        ledger: `.astro/${version}-ledger.jsonl`,
      },
    }));
  };
  write("old");
  const session = new AgentSession({
    configPath,
    cwd,
    env: testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" }),
    systemPrompt: "sys",
    artifactCheckPrivate: () => true,
    artifactHardenPrivate: () => FAKE_PRIVATE_ACL,
  });
  return {
    cwd,
    configPath,
    requests,
    paths,
    session,
    writeNew: () => write("new"),
    stop: () => server.stop(true),
  };
}

function imageAttachment(cwd: string): LoadedAttachment {
  return {
    kind: "image",
    path: join(cwd, "a.png"),
    name: "a.png",
    sizeBytes: 70,
    mediaType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    hash: "0".repeat(64),
  };
}

function anotherImageAttachment(cwd: string): LoadedAttachment {
  const image = imageAttachment(cwd);
  return {
    ...image,
    path: join(cwd, "b.png"),
    name: "b.png",
    sizeBytes: image.sizeBytes + 1,
    hash: "1".repeat(64),
    data: Buffer.from([...Buffer.from(image.data, "base64"), 0]).toString("base64"),
  };
}

function acquiredProviders(path: string): string[] {
  return new Auditor(path).readAll()
    .filter((event) => event.tipo === "credential.acquired")
    .map((event) => String(event.payload.provider));
}

function promptCount(path: string): number {
  return new Auditor(path).readAll().filter((event) => event.tipo === "chat.prompt").length;
}

function usageModels(path: string): string[] {
  return new Ledger(path).readAll().map((entry) => `${entry.provider}/${entry.model}`);
}

function expectOldTurn(result: TurnResult, requests: RequestBody[], paths: SnapshotPaths): void {
  expect(result).toMatchObject({ final: "m1-ok", model: "p/m1", contextLimit: 4096 });
  expect(result.costUsd).toBeCloseTo(20 / 1e6, 10);
  expect(requests.map((request) => request.model)).toEqual(["m1"]);
  expect(usageModels(paths.oldLedger)).toEqual(["p/m1"]);
  expect(usageModels(paths.newLedger)).toEqual([]);
  expect(acquiredProviders(paths.oldAudit)).toEqual(["p"]);
  expect(acquiredProviders(paths.newAudit)).toEqual([]);
  expect(promptCount(paths.oldAudit)).toBe(1);
  expect(promptCount(paths.newAudit)).toBe(0);
}

function expectNewTurn(result: TurnResult, requests: RequestBody[], paths: SnapshotPaths): void {
  expect(result).toMatchObject({ final: "m2-ok", model: "q/m2", contextLimit: 8192 });
  expect(result.costUsd).toBeCloseTo(50 / 1e6, 10);
  expect(requests.map((request) => request.model)).toEqual(["m1", "m2"]);
  expect(usageModels(paths.oldLedger)).toEqual(["p/m1"]);
  expect(usageModels(paths.newLedger)).toEqual(["q/m2"]);
  expect(acquiredProviders(paths.oldAudit)).toEqual(["p"]);
  expect(acquiredProviders(paths.newAudit)).toEqual(["q"]);
  expect(promptCount(paths.oldAudit)).toBe(1);
  expect(promptCount(paths.newAudit)).toBe(1);
}

test("freezes the snapshot during attachment approval", async () => {
  const approval = deferred();
  const approvalStarted = deferred();
  const { cwd, requests, paths, session, writeNew, stop } = snapshotFixture();
  try {
    const pending = session.send("first", undefined, undefined, undefined, {
      attachments: [imageAttachment(cwd)],
      approveAttachment: () => {
        approvalStarted.resolve();
        return approval.promise.then(() => true);
      },
    });
    await approvalStarted.promise;
    writeNew();
    session.reload();
    approval.resolve();

    const first = await pending;
    expectOldTurn(first, requests, paths);
    const second = await session.send("second");
    expectNewTurn(second, requests, paths);
  } finally {
    approval.resolve();
    session.close();
    stop();
  }
});

test("adopts reloaded attachment limits without rewriting the active turn", async () => {
  const approval = deferred();
  const approvalStarted = deferred();
  const { cwd, requests, paths, session, writeNew, stop } = snapshotFixture(undefined, { old: 200, new: 10 });
  try {
    const pending = session.send("first", undefined, undefined, undefined, {
      attachments: [imageAttachment(cwd)],
      approveAttachment: () => {
        approvalStarted.resolve();
        return approval.promise.then(() => true);
      },
    });
    await approvalStarted.promise;
    writeNew();
    session.reload();
    approval.resolve();

    const first = await pending;
    expectOldTurn(first, requests, paths);
    await expect(session.send("second", undefined, undefined, undefined, {
      attachments: [anotherImageAttachment(cwd)],
      approveAttachment: () => true,
    })).rejects.toMatchObject({ code: "attachment_too_large" });
    expect(requests.map((request) => request.model)).toEqual(["m1"]);
  } finally {
    approval.resolve();
    session.close();
    stop();
  }
});

test("freezes the snapshot during a blocked stream", async () => {
  const streamStarted = deferred();
  const releaseStream = deferred();
  const { requests, paths, session, writeNew, stop } = snapshotFixture((call, body) => {
    if (call > 1) return completion(body.model);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const frame = (value: unknown): Uint8Array => encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
        controller.enqueue(frame({ choices: [{ delta: { content: "m1-" } }] }));
        streamStarted.resolve();
        await releaseStream.promise;
        controller.enqueue(frame({
          choices: [{ delta: { content: "ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  let streamed = "";
  try {
    const pending = session.send("first", undefined, (text) => { streamed += text; });
    await streamStarted.promise;
    writeNew();
    session.reload();
    releaseStream.resolve();

    const first = await pending;
    expect(streamed).toBe("m1-ok");
    expectOldTurn(first, requests, paths);
    const second = await session.send("second");
    expectNewTurn(second, requests, paths);
  } finally {
    releaseStream.resolve();
    session.close();
    stop();
  }
});

test("rejects invalid config at turn entry", async () => {
  const { cwd, configPath, session, stop } = snapshotFixture();
  const originalFetch = globalThis.fetch;
  const fetch = mock(async () => new Response("unexpected fetch"));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  const approveAttachment = mock(() => true);
  writeFileSync(configPath, "{");
  try {
    await expect(session.send("invalid", undefined, undefined, undefined, {
      attachments: [imageAttachment(cwd)],
      approveAttachment,
    })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(approveAttachment).not.toHaveBeenCalled();
    expect(session.snapshot()).toMatchObject({ model: "p/m1", turns: 0 });
    expect(session.configSummary().maxSteps).toBe(2);
    expect(session.messages).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
    session.close();
    stop();
  }
});
