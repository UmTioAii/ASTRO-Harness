import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/chat/agent-session";
import { Auditor } from "../src/audit";
import { runTask } from "../src/core/app";
import { Registry } from "../src/core/registry";
import { Ledger } from "../src/ledger";
import { loadEffectiveConfig, loadProfileStore, resolveEffectiveConfig } from "../src/providers/profiles";
import { TurnCredentialGuard } from "../src/providers/attempt";
import { testEnv } from "./setup";

type RawConfig = {
  providers: Record<string, Record<string, unknown>>;
  models: Array<Record<string, unknown>>;
  agent: Record<string, unknown>;
  agents?: Record<string, Record<string, unknown>>;
  modelPool?: Record<string, { model: string; fallback?: string[] }>;
  paths: { ledger: string; audit: string };
};

const model = (provider: string, id: string, status?: "active" | "deprecated" | "disabled"): Record<string, unknown> => ({
  provider, id, tags: ["writing-code"], context: 8192, ...(status === undefined ? {} : { status }),
});

const provider = (port: number, credentialRef = "TEST_KEY"): Record<string, unknown> => ({
  kind: "openai-compat", baseUrl: `http://127.0.0.1:${port}/v1`, credentialRef,
});

const baseConfig = (port: number): RawConfig => ({
  providers: { p: provider(port) },
  models: [model("p", "m1"), model("p", "disabled", "disabled")],
  agent: { model: "p/m1", maxSteps: 1, tools: [] },
  paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
});

function layout(prefix: string) {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  const home = join(cwd, "home");
  mkdirSync(home, { recursive: true });
  return { cwd, home, configPath: join(cwd, "astro.config.json"), globalPath: join(home, "config.json") };
}

function completionServer(requests: string[]) {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json() as { model?: string };
      requests.push(body.model ?? "");
      return Response.json({
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    },
  });
}

function syncFailure(fn: () => void): unknown {
  try { fn(); return undefined; } catch (error) { return error; }
}

async function asyncFailure(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; return undefined; } catch (error) { return error; }
}

interface BrokenCase {
  name: string;
  kind: "model" | "provider" | "credential" | "profile";
  pointer: string;
  displayRef: string | undefined;
  reason: "missing" | "inactive";
  edit?: (config: RawConfig, home: string) => void;
  orphanStore?: boolean;
  checkInventoryReason?: boolean;
}

const named = (modelRef: string, modelRouting?: Record<string, string>) => (config: RawConfig): void => {
  config.agent.entryAgent = "plan";
  config.agents = { plan: { model: modelRef, maxSteps: 1, tools: [], ...(modelRouting === undefined ? {} : { modelRouting }) } };
};
const pooled = (modelRef: string, fallback?: string[]) => (config: RawConfig): void => {
  delete config.agent.model;
  config.agent.profile = "main";
  config.modelPool = { main: { model: modelRef, ...(fallback === undefined ? {} : { fallback }) } };
};

const brokenCases: BrokenCase[] = [
  { name: "agent.model missing", kind: "model", pointer: "/agent/model", displayRef: "p/ghost", reason: "missing",
    edit: (config) => { config.agent.model = "p/ghost"; } },
  { name: "agents.*.model missing", kind: "model", pointer: "/agents/plan/model", displayRef: "p/ghost", reason: "missing", edit: named("p/ghost") },
  { name: "agents.*.model inactive", kind: "model", pointer: "/agents/plan/model", displayRef: "p/disabled", reason: "inactive", edit: named("p/disabled") },
  { name: "agents.*.modelRouting cheap missing", kind: "model", pointer: "/agents/plan/modelRouting/cheapModel", displayRef: "p/ghost", reason: "missing",
    edit: named("p/m1", { cheapModel: "p/ghost" }) },
  { name: "agents.*.modelRouting strong inactive", kind: "model", pointer: "/agents/plan/modelRouting/strongModel", displayRef: "p/disabled", reason: "inactive",
    edit: named("p/m1", { strongModel: "p/disabled" }) },
  { name: "model pool missing", kind: "model", pointer: "/modelPool/main/model", displayRef: "p/ghost", reason: "missing", edit: pooled("p/ghost") },
  { name: "model pool inactive", kind: "model", pointer: "/modelPool/main/model", displayRef: "p/disabled", reason: "inactive", edit: pooled("p/disabled") },
  { name: "model pool fallback missing", kind: "profile", pointer: "/modelPool/main/fallback/0", displayRef: "ghost", reason: "missing", edit: pooled("p/m1", ["ghost"]) },
  { name: "models[].provider missing", kind: "provider", pointer: "/models/0/provider", displayRef: "ghost", reason: "missing",
    edit: (config) => { config.models = [model("ghost", "m1")]; config.agent.model = "ghost/m1"; } },
  { name: "provider fallback missing", kind: "provider", pointer: "/providers/p/fallback/0", displayRef: "ghost", reason: "missing",
    edit: (config) => { config.providers.p = { ...config.providers.p!, fallback: ["ghost"] }; } },
  { name: "providers.*.credentialRef missing", kind: "credential", pointer: "/providers/p/credentialRef", displayRef: "MISSING_KEY", reason: "missing",
    edit: (config) => { config.providers.p = { ...config.providers.p!, credentialRef: "MISSING_KEY" }; }, checkInventoryReason: false },
  { name: "providers.*.credentialsPath missing", kind: "credential", pointer: "/providers/p/credentialsPath", displayRef: undefined, reason: "missing",
    edit: (config, home) => {
      config.providers.p = { kind: "codex-oauth", baseUrl: config.providers.p!.baseUrl, credentialsPath: join(home, "missing-auth.json") };
    }, checkInventoryReason: false },
  { name: "active stored provider selection missing", kind: "profile", pointer: "/activeProfileId", displayRef: "ghost", reason: "missing", orphanStore: true },
];

test("fails executable broken references before fetch", async () => {
  const { assertExecutableReferences, BrokenReferenceError, inventoryReferences, readReferenceSources } = await import("../src/providers/references");
  for (const current of brokenCases) {
    const requests: string[] = [];
    const server = completionServer(requests);
    try {
      const { cwd, home, configPath, globalPath } = layout("astro-reference-case-");
      const config = baseConfig(server.port!);
      current.edit?.(config, home);
      writeFileSync(configPath, JSON.stringify(config));
      if (current.orphanStore === true) writeFileSync(globalPath, JSON.stringify({ activeProfileId: "ghost" }));
      const env = testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" });
      const inventory = inventoryReferences(readReferenceSources({ configPath, env }));
      const source = current.orphanStore === true ? globalPath : configPath;
      const descriptor = inventory.descriptors.find((entry) => entry.source === source && entry.pointer === current.pointer);
      expect(descriptor).toMatchObject({
        kind: current.kind,
        layer: current.orphanStore === true ? "store" : "project",
        source,
        pointer: current.pointer,
        displayRef: current.displayRef,
        executable: true,
        ...(current.checkInventoryReason === false ? {} : { reason: current.reason }),
      });
      if (current.checkInventoryReason !== false) {
        const preflightError = syncFailure(() => assertExecutableReferences(inventory));
        expect(preflightError).toBeInstanceOf(BrokenReferenceError);
        expect(preflightError).toMatchObject({ code: "broken_reference", kind: current.kind, source, displayRef: current.displayRef, reason: current.reason });
      }
      const runError = await asyncFailure(runTask({ configPath, cwd, task: "test", env }));
      expect(runError).toBeInstanceOf(BrokenReferenceError);
      expect(runError).toMatchObject({
        name: "BrokenReferenceError",
        code: "broken_reference",
        kind: current.kind,
        source,
        displayRef: current.displayRef,
        reason: current.reason,
        actions: ["restore", "switch", "migrate"],
      });
      expect(requests).toEqual([]);
    } finally {
      server.stop(true);
    }
  }
});

async function expectNamedEntryCredentialFailure(field: "credentialRef" | "credentialsPath"): Promise<void> {
  const requests: string[] = [];
  const server = completionServer(requests);
  try {
    const { cwd, home, configPath } = layout("astro-named-entry-credential-");
    const config = baseConfig(server.port!);
    config.agent.entryAgent = "plan";
    config.models.push(model("q", "m1"));
    config.agents = { plan: { model: "q/m1", maxSteps: 1, tools: [] } };
    config.providers.q = field === "credentialRef"
      ? { ...config.providers.p!, credentialRef: "MISSING_Q_KEY" }
      : { kind: "codex-oauth", baseUrl: config.providers.p!.baseUrl, credentialsPath: join(home, "missing-q-auth.json") };
    writeFileSync(configPath, JSON.stringify(config));
    const error = await asyncFailure(runTask({
      configPath, cwd, task: "test", env: testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" }),
    }));
    expect(error).toMatchObject({
      name: "BrokenReferenceError",
      code: "broken_reference",
      kind: "credential",
      source: configPath,
      pointer: `/providers/q/${field}`,
      displayRef: field === "credentialRef" ? "MISSING_Q_KEY" : undefined,
      reason: "missing",
      actions: ["restore", "switch", "migrate"],
    });
    expect(requests).toEqual([]);
  } finally {
    server.stop(true);
  }
}

test("named entry credentialRef fails closed before fetch", async () => {
  await expectNamedEntryCredentialFailure("credentialRef");
});

test("named entry credentialsPath fails closed before fetch", async () => {
  await expectNamedEntryCredentialFailure("credentialsPath");
});

test("main profile fallback does not mask named entry credential failure", async () => {
  const requests: string[] = [];
  const server = completionServer(requests);
  try {
    const { cwd, home, configPath } = layout("astro-entry-profile-credential-");
    const config = baseConfig(server.port!);
    delete config.agent.model;
    config.agent.profile = "main";
    config.agent.entryAgent = "plan";
    config.modelPool = {
      main: { model: "p/m1", fallback: ["backup"] },
      backup: { model: "p/m1" },
    };
    config.models.push(model("q", "m1"));
    config.providers.q = { ...config.providers.p!, credentialRef: "MISSING_Q_KEY" };
    config.agents = { plan: { model: "q/m1", maxSteps: 1, tools: [] } };
    writeFileSync(configPath, JSON.stringify(config));
    const error = await asyncFailure(runTask({
      configPath, cwd, task: "test", env: testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" }),
    }));
    expect(error).toMatchObject({
      name: "BrokenReferenceError",
      code: "broken_reference",
      kind: "credential",
      source: configPath,
      pointer: "/providers/q/credentialRef",
      displayRef: "MISSING_Q_KEY",
      reason: "missing",
      actions: ["restore", "switch", "migrate"],
    });
    expect(requests).toEqual([]);
  } finally {
    server.stop(true);
  }
});

test("ignores inert stored selection", async () => {
  const { assertExecutableReferences, inventoryReferences, readReferenceSources } = await import("../src/providers/references");
  const cases = [
    { name: "flag", provider: "q", env: { ASTRO_PROVIDER: "r" }, expected: "q-model" },
    { name: "env", env: { ASTRO_PROVIDER: "q" }, expected: "q-model" },
    { name: "project", pooled: true, expected: "p-model" },
    { name: "resume", resume: true, expected: "p-model" },
  ] as const;
  for (const current of cases) {
    const requests: string[] = [];
    const server = completionServer(requests);
    try {
      const { cwd, home, configPath, globalPath } = layout("astro-inert-selection-");
      const config = baseConfig(server.port!);
      config.providers = Object.fromEntries(["p", "q", "r"].map((id) => [id, provider(server.port!)]));
      config.models = ["p", "q", "r"].map((id) => model(id, `${id}-model`));
      config.agent.model = "p/p-model";
      if ("pooled" in current) {
        delete config.agent.model;
        config.agent.profile = "main";
        config.modelPool = { main: { model: "p/p-model" } };
      }
      writeFileSync(configPath, JSON.stringify(config));
      writeFileSync(globalPath, JSON.stringify({ activeProfileId: "ghost" }));
      const env = testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key", ...("env" in current ? current.env : {}) });
      const inventory = inventoryReferences(readReferenceSources({
        configPath,
        env,
        ...("provider" in current ? { provider: current.provider } : {}),
        ...("resume" in current ? { ignoreStoredSelection: true } : {}),
      }));
      const stored = inventory.descriptors.find((entry) => entry.source === globalPath && entry.pointer === "/activeProfileId");
      expect(stored).toMatchObject({ displayRef: "ghost", reason: "missing", executable: false });
      expect(() => assertExecutableReferences(inventory)).not.toThrow();
      if ("resume" in current) {
        mkdirSync(join(cwd, ".astro"), { recursive: true });
        const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
        ledger.recordAgentCreated({
          run: "r1", agent_id: "default", session_id: "r1", model: "p-model", provider: "p", credentialRef: "TEST_KEY",
        });
        ledger.recordState("r1", "interrupted", { agent: "default", reason: "cancelled" });
      }
      const result = await runTask({
        configPath, cwd, task: "test", env,
        ...("provider" in current ? { provider: current.provider } : {}),
        ...("resume" in current ? { resume: "r1" } : {}),
      });
      expect(result.final).toBe("ok");
      expect(requests).toEqual([current.expected]);
    } finally {
      server.stop(true);
    }
  }
});

test("distinguishes stored and project credential descriptors", async () => {
  const { inventoryReferences, readReferenceSources } = await import("../src/providers/references");
  const { home, configPath, globalPath } = layout("astro-credential-descriptors-");
  const config = baseConfig(1);
  delete config.providers.p;
  config.providers.shared = { ...provider(1), credentialRef: "PROJECT_KEY" };
  config.models = [model("shared", "m1")];
  config.agent.model = "shared/m1";
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(globalPath, JSON.stringify({
    providers: {
      shared: { kind: "openai-compat", baseUrl: "https://global.example/v1", credentialRef: "GLOBAL_KEY" },
      storedOauth: { kind: "codex-oauth", credentialsPath: "~/stored-auth.json" },
    },
  }));
  const inventory = inventoryReferences(readReferenceSources({ configPath, env: testEnv({ ASTRO_HOME: home }) }));
  expect(inventory.descriptors).toEqual(expect.arrayContaining([
    expect.objectContaining({
      kind: "credential", layer: "global", source: globalPath, pointer: "/providers/shared/credentialRef", displayRef: "GLOBAL_KEY", executable: false,
    }),
    expect.objectContaining({
      kind: "credential", layer: "project", source: configPath, pointer: "/providers/shared/credentialRef", displayRef: "PROJECT_KEY", executable: true,
    }),
    expect.objectContaining({
      kind: "credential", layer: "global", source: globalPath, pointer: "/providers/storedOauth/credentialsPath", displayRef: undefined, executable: false,
    }),
  ]));
});

test("uses real legacy store pointers for credential descriptors", async () => {
  const { inventoryReferences, readReferenceSources } = await import("../src/providers/references");
  const requests: string[] = [];
  const server = completionServer(requests);
  try {
    const { cwd, home, configPath } = layout("astro-legacy-store-references-");
    const storePath = join(home, "providers.json");
    writeFileSync(storePath, JSON.stringify({
      version: 1,
      activeProfileId: "p",
      profiles: [{
        id: "p", name: "P", kind: "openai-compat", baseUrl: `http://127.0.0.1:${server.port}/v1`,
        credentialRef: "LEGACY_MISSING", models: [{ id: "m1", tags: ["writing-code"], context: 8192 }],
      }],
    }));
    const config = baseConfig(server.port!);
    config.providers = { q: { ...config.providers.p!, credentialRef: "PROJECT_KEY" } };
    config.models = [model("q", "m1")];
    config.agent.model = "q/m1";
    writeFileSync(configPath, JSON.stringify(config));
    const env = testEnv({ ASTRO_HOME: home, PROJECT_KEY: "project-key" });
    const effective = resolveEffectiveConfig({
      project: config,
      store: loadProfileStore(storePath),
      storeSource: storePath,
      env,
      deferReferenceErrors: true,
    });
    const error = await asyncFailure(runTask({
      runtime: {
        effective,
        registry: new Registry(effective.config),
        audit: new Auditor(join(cwd, ".astro", "audit.jsonl")),
        ledger: new Ledger(join(cwd, ".astro", "ledger.jsonl")),
        credentialGuard: new TurnCredentialGuard(),
      },
      task: "test", cwd, env,
    }));
    expect(error).toMatchObject({
      name: "BrokenReferenceError",
      code: "broken_reference",
      kind: "credential",
      layer: "store",
      source: storePath,
      pointer: "/profiles/0/credentialRef",
      displayRef: "LEGACY_MISSING",
      reason: "missing",
    });
    expect(requests).toEqual([]);
    const inventory = inventoryReferences(readReferenceSources({ configPath, env }));
    expect(inventory.descriptors).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "credential", layer: "store", source: storePath, pointer: "/profiles/0/credentialRef", displayRef: "LEGACY_MISSING", executable: true,
      }),
      expect.objectContaining({
        kind: "credential", layer: "project", source: configPath, pointer: "/providers/q/credentialRef", displayRef: "PROJECT_KEY", executable: false,
      }),
    ]));
  } finally {
    server.stop(true);
  }
});

test("attributes named-entry credentialsPath to its legacy q profile", async () => {
  const { inventoryReferences, readReferenceSources } = await import("../src/providers/references");
  const requests: string[] = [];
  const server = completionServer(requests);
  try {
    const { cwd, home, configPath } = layout("astro-legacy-multiple-paths-");
    const storePath = join(home, "providers.json");
    const pPath = join(home, "p-auth.json");
    const qPath = join(home, "q-auth.json");
    const baseUrl = `http://127.0.0.1:${server.port}/v1`;
    writeFileSync(storePath, JSON.stringify({
      version: 1,
      activeProfileId: "p",
      profiles: [
        { id: "p", name: "P", kind: "codex-oauth", baseUrl, credentialsPath: pPath, models: [{ id: "m1", tags: ["writing-code"], context: 8192 }] },
        { id: "q", name: "Q", kind: "codex-oauth", baseUrl, credentialsPath: qPath, models: [{ id: "m1", tags: ["writing-code"], context: 8192 }] },
      ],
    }));
    const config = baseConfig(server.port!);
    config.providers = {};
    config.models = [];
    config.agent.entryAgent = "plan";
    config.agents = { plan: { model: "q/m1", maxSteps: 1, tools: [] } };
    writeFileSync(configPath, JSON.stringify(config));
    const env = testEnv({ ASTRO_HOME: home });
    const effective = resolveEffectiveConfig({
      project: config,
      projectPath: configPath,
      store: loadProfileStore(storePath),
      storeSource: storePath,
      env,
      deferReferenceErrors: true,
    });
    const error = await asyncFailure(runTask({
      runtime: {
        effective,
        registry: new Registry(effective.config),
        audit: new Auditor(join(cwd, ".astro", "audit.jsonl")),
        ledger: new Ledger(join(cwd, ".astro", "ledger.jsonl")),
        credentialGuard: new TurnCredentialGuard(),
      },
      task: "test", cwd, env,
    }));
    expect(error).toMatchObject({
      name: "BrokenReferenceError",
      code: "broken_reference",
      kind: "credential",
      layer: "store",
      source: storePath,
      pointer: "/profiles/1/credentialsPath",
      displayRef: undefined,
      reason: "missing",
    });
    expect(requests).toEqual([]);
    const dto = error as { message: string; cause?: unknown };
    const serialized = JSON.stringify({ message: dto.message, error, cause: dto.cause });
    expect(dto.message).not.toContain(pPath);
    expect(dto.message).not.toContain(qPath);
    expect(serialized).not.toContain(pPath);
    expect(serialized).not.toContain(qPath);
    const inventory = inventoryReferences(readReferenceSources({ configPath, env }));
    expect(inventory.descriptors).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "credential", layer: "store", pointer: "/profiles/0/credentialsPath", displayRef: undefined, executable: true }),
      expect.objectContaining({ kind: "credential", layer: "store", pointer: "/profiles/1/credentialsPath", displayRef: undefined, executable: true }),
    ]));
  } finally {
    server.stop(true);
  }
});

test("matches ephemeral env metadata between direct sources and loader", async () => {
  const { assertExecutableReferences, inventoryReferences, readReferenceSources } = await import("../src/providers/references");
  const { home, configPath } = layout("astro-env-source-parity-");
  const config = baseConfig(1);
  config.providers = {};
  config.models = [model("openai", "gpt-4o")];
  config.agent.model = "openai/gpt-4o";
  writeFileSync(configPath, JSON.stringify(config));
  const secret = "unit-test-direct-reader-parity-canary";
  const env = testEnv({
    ASTRO_HOME: home,
    ASTRO_PROVIDER: "openai",
    OPENAI_API_KEY: secret,
    OPENAI_MODEL: "gpt-4o",
  });
  const direct = inventoryReferences(readReferenceSources({ configPath, env }));
  const loaded = loadEffectiveConfig(configPath, { env, deferReferenceErrors: true });
  const directProvider = direct.descriptors.find((entry) => entry.pointer === "/models/0/provider");
  const loadedProvider = loaded.references.descriptors.find((entry) => entry.pointer === "/models/0/provider");
  expect(directProvider).toMatchObject({
    kind: "provider", layer: "project", source: configPath, displayRef: "openai", executable: true,
  });
  expect(directProvider?.reason).toBe(loadedProvider?.reason);
  expect(loadedProvider?.reason).toBeUndefined();
  expect(() => assertExecutableReferences(direct)).not.toThrow();
  expect(JSON.stringify(direct)).not.toContain(secret);
  expect(JSON.stringify(loaded.references)).not.toContain(secret);
});

test("keeps unselected env profiles out of direct and loaded inventories", async () => {
  const { inventoryReferences, readReferenceSources } = await import("../src/providers/references");
  const { home, configPath } = layout("astro-unselected-env-parity-");
  const config = baseConfig(1);
  config.models.push(model("openai", "gpt-4o"));
  config.agent.entryAgent = "plan";
  config.agents = { plan: { model: "openai/gpt-4o", maxSteps: 1, tools: [] } };
  writeFileSync(configPath, JSON.stringify(config));
  const secret = "unit-test-unselected-env-canary";
  const env = testEnv({
    ASTRO_HOME: home,
    OPENAI_API_KEY: secret,
    OPENAI_MODEL: "gpt-4o",
  });
  const direct = inventoryReferences(readReferenceSources({ configPath, env, provider: "p" }));
  const loaded = loadEffectiveConfig(configPath, { env, provider: "p", deferReferenceErrors: true });
  const directProvider = direct.descriptors.find((entry) => entry.pointer === "/models/2/provider");
  const loadedProvider = loaded.references.descriptors.find((entry) => entry.pointer === "/models/2/provider");
  expect(direct.selectedProvider).toBe(loaded.references.selectedProvider);
  expect(loaded.references.selectedProvider).toBe("p");
  expect(directProvider?.reason).toBe(loadedProvider?.reason);
  expect(loadedProvider?.reason).toBe("missing");
  expect(JSON.stringify(direct)).not.toContain(secret);
  expect(JSON.stringify(loaded.references)).not.toContain(secret);
});

test("reload never substitutes a vanished selected model", async () => {
  const requests: string[] = [];
  const server = completionServer(requests);
  const { cwd, home, configPath } = layout("astro-vanished-selection-");
  const initial = baseConfig(server.port!);
  initial.models = [model("p", "m1"), model("p", "m2")];
  writeFileSync(configPath, JSON.stringify(initial));
  const session = new AgentSession({ configPath, cwd, env: testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" }) });
  try {
    session.setModel("p/m1");
    session.setModel("p/m1");
    await session.send("first");
    expect(requests).toEqual(["m1"]);

    const reloaded = baseConfig(server.port!);
    reloaded.models = [model("p", "m2")];
    reloaded.agent.model = "p/m2";
    writeFileSync(configPath, JSON.stringify(reloaded));
    session.reload();
    const error = await asyncFailure(session.send("second"));
    expect(error).toMatchObject({
      name: "BrokenReferenceError",
      code: "broken_reference",
      kind: "model",
      displayRef: "p/m1",
      reason: "missing",
      actions: ["restore", "switch", "migrate"],
    });
    expect(requests).toEqual(["m1"]);
  } finally {
    session.close();
    server.stop(true);
  }
});

test("a deprecated seed card fails closed and names the retirement and substitute (#754)", async () => {
  const { assertExecutableReferences, BrokenReferenceError, inventoryReferences, readReferenceSources } =
    await import("../src/providers/references");
  const { home, configPath } = layout("astro-deprecated-card-");
  const config: RawConfig = {
    providers: { codex: { kind: "codex-oauth", credentialsPath: "~/.codex/auth.json" } },
    models: [model("codex", "gpt-5.5")],
    agent: { model: "codex/gpt-5.5", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  };
  writeFileSync(configPath, JSON.stringify(config), "utf8");
  const inventory = inventoryReferences(readReferenceSources({
    configPath,
    env: testEnv({ ASTRO_HOME: home }),
  }));
  const descriptor = inventory.descriptors.find(
    (entry) => entry.kind === "model" && entry.displayRef === "codex/gpt-5.5",
  );
  // The config entry defaults to active; the card owns the retirement and must win.
  expect(descriptor).toMatchObject({ reason: "inactive", executable: true });
  const error = syncFailure(() => assertExecutableReferences(inventory));
  expect(error).toBeInstanceOf(BrokenReferenceError);
  expect(error).toMatchObject({
    code: "broken_reference",
    kind: "model",
    displayRef: "codex/gpt-5.5",
    reason: "inactive",
  });
  expect((error as Error).message).toContain("2026-10-14");
  expect((error as Error).message).toContain("gpt-6.2-astra");
});
