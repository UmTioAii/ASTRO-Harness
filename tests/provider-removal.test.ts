/**
 * PL-5 guarded provider/credential removal — Task 6 RED (#668).
 *
 * Pins the contract of `src/providers/removal.ts` (`preflightRemoval`, `denyRemoval`,
 * `commitRemoval`). The module does not exist on HEAD: the dynamic import below is the
 * expected RED (TS2307 for `../src/providers/removal` is the only allowed typecheck
 * diagnostic). Everything else uses real tmp homes, real vault/ledger/audit files and
 * real `withFileLock` locks; canaries are built at runtime so no secret literal enters
 * the diff (I-03, zero-secret gate).
 */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { dirname, join } from "node:path";
import { Auditor, type AuditEvent } from "../src/audit";
import { activeLocks } from "../src/agent-lock";
import { AgentSession } from "../src/chat/agent-session";
import { runRepl } from "../src/chat/repl";
import { withFileLock } from "../src/file-lock";
import { Ledger } from "../src/ledger";
import { ProfileManager } from "../src/providers/profile-manager";
import { loadProjectLayer, profileStoreFromConfig, type ProjectLayerSnapshot } from "../src/providers/profiles";
import { readReferenceSources, type ReferenceSourceSet } from "../src/providers/references";
import { tuiProfileManager } from "../src/tui/run";
import { Vault, type VaultBackend } from "../src/vault";
import { testEnv } from "./setup";
import { makeTmpDir } from "./tmp";

// Runtime-built canaries: no secret literal in the file (I-03; "abcdef" fixture mark).
const CANARY = ["s", "k", "-"].join("") + "live-removal-abcdef12345";
const CANARY_ROTATED = `${CANARY}-rotated`;

const fakeBackend: VaultBackend = {
  scheme: "dpapi",
  protect: (s) => Buffer.from(s, "utf8").toString("base64"),
  unprotect: (b) => Buffer.from(b, "base64").toString("utf8"),
};

/** Pinned contract of `src/providers/removal.ts` (absent on HEAD). */
type RemovalKind = "provider" | "credential";
type RemovalOutcome = "removed" | "denied" | "failed" | "committed_audit_incomplete";
interface RemovalBlocker {
  readonly kind: string;
  readonly layer?: string;
  readonly source?: string;
  readonly pointer?: string;
  readonly displayRef?: string;
  readonly reason: string;
}
interface RemovalPreflight {
  readonly operationId: string;
  readonly kind: RemovalKind;
  readonly target: string;
  readonly allowed: boolean;
  readonly blockers: readonly RemovalBlocker[];
  readonly expectedRevision?: string;
}
interface RemovalInput {
  readonly kind: RemovalKind;
  readonly target: string;
  readonly configPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly run: string;
  readonly vault?: { read(id: string): { value: string; revision?: string } | undefined };
}
interface RemovalContext {
  readonly run: string;
  readonly auditor: Auditor;
  isTurnActive(): boolean;
  accountLocks(): readonly { accountRef: string }[];
  readSources(): ReferenceSourceSet;
  withTargetLock<T>(critical: () => T): T;
  mutate(): void;
}
interface RemovalService {
  preflightRemoval(input: RemovalInput): RemovalPreflight;
  denyRemoval(preflight: RemovalPreflight, reason: string, context: RemovalContext): "denied";
  commitRemoval(preflight: RemovalPreflight, context: RemovalContext): RemovalOutcome;
}

/** Expected RED on HEAD: the production module does not exist yet. */
async function loadRemoval(): Promise<RemovalService> {
  return (await import("../src/providers/removal")) as unknown as RemovalService;
}

interface RawProject {
  providers: Record<string, Record<string, unknown>>;
  models: Array<Record<string, unknown>>;
  agent: Record<string, unknown>;
  paths: { ledger: string; audit: string };
}

function layout(prefix: string) {
  const cwd = makeTmpDir(prefix);
  const home = join(cwd, "home");
  mkdirSync(home, { recursive: true });
  return { cwd, home, configPath: join(cwd, "astro.config.json"), globalPath: join(home, "config.json") };
}

function writeProject(configPath: string, edit?: (raw: RawProject) => void): void {
  const raw: RawProject = {
    providers: { p: { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "TEST_KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p/m1", maxSteps: 1, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  };
  edit?.(raw);
  writeFileSync(configPath, JSON.stringify(raw));
}

function writeGlobal(globalPath: string, providers: Record<string, unknown>, models: unknown[]): void {
  writeFileSync(globalPath, JSON.stringify({ providers, models }));
}

/** Auditor that fails closed on chosen event tipos (intent/completion append failures). */
class FailingAuditor extends Auditor {
  constructor(path: string, private readonly failOn: (tipo: string) => boolean) {
    super(path);
  }
  override append(e: { run: string; agent?: string; tipo: string; payload?: Record<string, unknown> }): AuditEvent {
    if (this.failOn(e.tipo)) throw new Error("audit append unavailable");
    return super.append(e);
  }
}

function setupRemoval(opts: { projectEdit?: (raw: RawProject) => void } = {}) {
  const { cwd, home, configPath, globalPath } = layout("astro-removal-");
  writeProject(configPath, opts.projectEdit);
  const vault = new Vault(join(home, "vault.json"), fakeBackend);
  const cred = vault.create({ providerId: "victim", label: "victim key", secret: CANARY });
  writeGlobal(globalPath, {
    victim: { kind: "openai-compat", baseUrl: "https://victim.example/v1", credentialRef: `vault:${cred.id}` },
  }, [{ provider: "victim", id: "m1", tags: ["writing-code"], context: 8192 }]);
  const env = testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" });
  const auditor = new Auditor(join(cwd, ".astro", "audit.jsonl"));
  const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
  const run = "run-removal";
  const state = { turnActive: false, mutateThrows: false };
  const removeVictim = (): void => {
    const raw = JSON.parse(readFileSync(globalPath, "utf8")) as {
      providers?: Record<string, unknown>;
      models?: unknown[];
      activeProfileId?: string;
    };
    const providers = { ...(raw.providers ?? {}) };
    delete providers.victim;
    const models = (raw.models ?? []).filter((m) => (m as { provider?: string }).provider !== "victim");
    const next: Record<string, unknown> = { ...raw, providers, models };
    if (raw.activeProfileId === "victim") delete next.activeProfileId;
    writeFileSync(globalPath, `${JSON.stringify(next, null, 2)}\n`);
  };
  const context = (): RemovalContext => ({
    run,
    auditor,
    isTurnActive: () => state.turnActive,
    accountLocks: () => activeLocks(ledger).map((lock) => ({ accountRef: lock.accountRef })),
    readSources: () => readReferenceSources({ configPath, env }),
    withTargetLock: (critical) => withFileLock(`${globalPath}.lock`, critical, { timeoutMs: 100 }),
    mutate: () => {
      if (state.mutateThrows) throw new Error("store write failed");
      removeVictim();
    },
  });
  const providerInput = (): RemovalInput => ({ kind: "provider", target: "victim", configPath, env, run, vault });
  const removeTipos = (): string[] => auditor.readAll().map((e) => e.tipo).filter((t) => t.includes(".remove."));
  const storeHasVictim = (): boolean => profileStoreFromConfig(globalPath).profiles.some((p) => p.id === "victim");
  return {
    cwd, home, configPath, globalPath, env, vault, cred, auditor, ledger, run, state,
    context, providerInput, removeTipos, storeHasVictim, removeVictim,
  };
}

test("removal revalidates after confirmation", async () => {
  const service = await loadRemoval(); // RED on HEAD: module absent
  // 1. a turn starts between preflight and confirmation
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    expect(pre.allowed).toBe(true);
    expect(pre.blockers).toEqual([]);
    s.state.turnActive = true;
    expect(service.commitRemoval(pre, s.context())).toBe("denied");
    expect(s.storeHasVictim()).toBe(true); // zero mutation
    expect(s.removeTipos()).toEqual(["provider.remove.denied"]); // no .requested on revalidation denial
  }
  // 2. a new live account lock appears
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    s.ledger.recordAgentCreated({
      run: s.run, agent_id: "default", session_id: s.run,
      provider: "victim", model: "victim/m1", credentialRef: `vault:${s.cred.id}`,
    });
    expect(service.commitRemoval(pre, s.context())).toBe("denied");
    expect(s.storeHasVictim()).toBe(true);
    expect(s.removeTipos()).not.toContain("provider.remove.requested");
  }
  // 3. a new blocking reference appears in the project layer
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    writeProject(s.configPath, (raw) => { raw.agent.model = "victim/m1"; });
    expect(service.commitRemoval(pre, s.context())).toBe("denied");
    expect(s.storeHasVictim()).toBe(true);
    expect(s.removeTipos()).not.toContain("provider.remove.requested");
  }
  // 4. external credential rotation after preflight
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    s.vault.rotate(s.cred.id, CANARY_ROTATED);
    expect(service.commitRemoval(pre, s.context())).toBe("denied");
    expect(s.storeHasVictim()).toBe(true);
    expect(s.vault.read(s.cred.id)?.value).toBe(CANARY_ROTATED); // the new secret is preserved
  }
  // 5. revealed-layer change: the project starts shadowing the victim
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    writeProject(s.configPath, (raw) => {
      raw.providers.victim = { kind: "openai-compat", baseUrl: "https://shadow.example/v1", credentialRef: "TEST_KEY" };
    });
    expect(service.commitRemoval(pre, s.context())).toBe("denied");
    expect(s.storeHasVictim()).toBe(true);
    expect(s.removeTipos()).not.toContain("provider.remove.requested");
  }
  // 6. unreadable known layer fails closed without intent or mutation
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    writeFileSync(s.configPath, "{ not json");
    expect(service.commitRemoval(pre, s.context())).toBe("denied");
    expect(s.storeHasVictim()).toBe(true);
    expect(s.removeTipos()).not.toContain("provider.remove.requested");
  }
  // 7. target store lock unavailable: fail closed, zero mutation, no intent
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    writeFileSync(`${s.globalPath}.lock`, String(process.pid)); // live lock held by this process
    expect(service.commitRemoval(pre, s.context())).toBe("failed");
    expect(s.storeHasVictim()).toBe(true);
    expect(s.removeTipos()).not.toContain("provider.remove.requested");
  }
  // 8. commit resolves the preflight target id, not a re-read row order
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    const raw = JSON.parse(readFileSync(s.globalPath, "utf8")) as {
      providers: Record<string, unknown>;
      models: unknown[];
    };
    raw.providers = {
      aaa: { kind: "openai-compat", baseUrl: "https://aaa.example/v1" },
      ...raw.providers,
    };
    raw.models = [{ provider: "aaa", id: "m1", tags: ["writing-code"], context: 8192 }, ...raw.models];
    writeFileSync(s.globalPath, JSON.stringify(raw));
    expect(service.commitRemoval(pre, s.context())).toBe("removed");
    expect(s.storeHasVictim()).toBe(false);
    expect(profileStoreFromConfig(s.globalPath).profiles.some((p) => p.id === "aaa")).toBe(true);
  }
});

test("removal audits denial and committed outcomes", async () => {
  const service = await loadRemoval(); // RED on HEAD: module absent
  // initial blockers: denyRemoval audits .denied without an intent event
  {
    const s = setupRemoval({ projectEdit: (raw) => { raw.agent.model = "victim/m1"; } });
    const pre = service.preflightRemoval(s.providerInput());
    expect(pre.allowed).toBe(false);
    expect(pre.blockers.length).toBeGreaterThan(0);
    expect(service.denyRemoval(pre, "blocked", s.context())).toBe("denied");
    expect(s.storeHasVictim()).toBe(true);
    expect(s.removeTipos()).toEqual(["provider.remove.denied"]);
  }
  // cancellation between preflight and commit: same denial audit, no intent, no mutation
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    expect(pre.allowed).toBe(true);
    expect(service.denyRemoval(pre, "cancelled", s.context())).toBe("denied");
    expect(s.storeHasVictim()).toBe(true);
    expect(s.removeTipos()).toEqual(["provider.remove.denied"]);
  }
  // intent append failure blocks the mutation (zero mutation)
  {
    const s = setupRemoval();
    const failing = new FailingAuditor(
      join(s.cwd, ".astro", "audit.jsonl"),
      (tipo) => tipo === "provider.remove.requested",
    );
    const pre = service.preflightRemoval(s.providerInput());
    const context: RemovalContext = { ...s.context(), auditor: failing };
    expect(service.commitRemoval(pre, context)).toBe("failed");
    expect(s.storeHasVictim()).toBe(true);
    expect(failing.readAll().map((e) => e.tipo).filter((t) => t.includes(".remove."))).toEqual([]);
  }
  // ordered committed outcomes: .requested -> .completed
  {
    const s = setupRemoval();
    const pre = service.preflightRemoval(s.providerInput());
    expect(service.commitRemoval(pre, s.context())).toBe("removed");
    expect(s.storeHasVictim()).toBe(false);
    expect(s.removeTipos()).toEqual(["provider.remove.requested", "provider.remove.completed"]);
  }
  // mutation failure appends a best-effort .failed after .requested
  {
    const s = setupRemoval();
    s.state.mutateThrows = true;
    const pre = service.preflightRemoval(s.providerInput());
    expect(service.commitRemoval(pre, s.context())).toBe("failed");
    expect(s.storeHasVictim()).toBe(true);
    expect(s.removeTipos()).toEqual(["provider.remove.requested", "provider.remove.failed"]);
  }
  // completion-audit failure after commit: committed_audit_incomplete, never retried or rolled back
  {
    const s = setupRemoval();
    const failing = new FailingAuditor(
      join(s.cwd, ".astro", "audit.jsonl"),
      (tipo) => tipo === "provider.remove.completed",
    );
    const pre = service.preflightRemoval(s.providerInput());
    const context: RemovalContext = { ...s.context(), auditor: failing };
    expect(service.commitRemoval(pre, context)).toBe("committed_audit_incomplete");
    expect(s.storeHasVictim()).toBe(false); // committed: no automatic rollback
    const tipos = failing.readAll().map((e) => e.tipo).filter((t) => t.includes(".remove."));
    expect(tipos).toEqual(["provider.remove.requested"]); // exactly one intent: no retry
  }
});

test("shared credential blockers, compare-and-delete and no provider→credential cascade", async () => {
  const service = await loadRemoval(); // RED on HEAD: module absent
  const { cwd, home, configPath, globalPath } = layout("astro-removal-shared-");
  const vault = new Vault(join(home, "vault.json"), fakeBackend);
  const shared = vault.create({ providerId: "a", label: "shared", secret: CANARY });
  const solo = vault.create({ providerId: "solo", label: "solo", secret: CANARY });
  // the project provider b shares the vault credential of the global stored profile a
  writeProject(configPath, (raw) => {
    raw.providers.b = { kind: "openai-compat", baseUrl: "https://b.example/v1", credentialRef: `vault:${shared.id}` };
    raw.models = [{ provider: "b", id: "m1", tags: ["writing-code"], context: 8192 }];
    raw.agent.model = "b/m1";
  });
  writeGlobal(globalPath, {
    a: { kind: "openai-compat", baseUrl: "https://a.example/v1", credentialRef: `vault:${shared.id}` },
    solo: { kind: "openai-compat", baseUrl: "https://solo.example/v1", credentialRef: `vault:${solo.id}` },
  }, [
    { provider: "a", id: "m1", tags: ["writing-code"], context: 8192 },
    { provider: "solo", id: "m1", tags: ["writing-code"], context: 8192 },
  ]);
  const env = testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" });
  const auditor = new Auditor(join(cwd, ".astro", "audit.jsonl"));
  const ledger = new Ledger(join(cwd, ".astro", "ledger.jsonl"));
  const run = "run-removal";
  const baseContext = (): RemovalContext => ({
    run,
    auditor,
    isTurnActive: () => false,
    accountLocks: () => activeLocks(ledger).map((lock) => ({ accountRef: lock.accountRef })),
    readSources: () => readReferenceSources({ configPath, env }),
    withTargetLock: (critical) => withFileLock(`${globalPath}.lock`, critical, { timeoutMs: 100 }),
    mutate: () => undefined,
  });

  // credential preflight sees the shared ref in the global stored profile AND the project provider
  const sharedPre = service.preflightRemoval({ kind: "credential", target: shared.id, configPath, env, run, vault });
  expect(sharedPre.allowed).toBe(false);
  const layers = new Set(sharedPre.blockers.map((b) => b.layer));
  expect(layers.has("project")).toBe(true);
  expect(layers.has("global") || layers.has("store")).toBe(true);
  expect(service.denyRemoval(sharedPre, "shared", baseContext())).toBe("denied");
  expect(auditor.readAll().map((e) => e.tipo)).toContain("credential.remove.denied");
  expect(vault.read(shared.id)).toBeDefined(); // nothing deleted
  expect(sharedPre.expectedRevision).toBe(vault.read(shared.id)?.revision);

  // provider removal never cascades into the shared credential
  const providerPre = service.preflightRemoval({ kind: "provider", target: "a", configPath, env, run, vault });
  expect(providerPre.allowed).toBe(true);
  const providerContext: RemovalContext = {
    ...baseContext(),
    mutate: () => {
      const raw = JSON.parse(readFileSync(globalPath, "utf8")) as {
        providers: Record<string, unknown>;
        models: unknown[];
      };
      delete raw.providers.a;
      raw.models = raw.models.filter((m) => (m as { provider?: string }).provider !== "a");
      writeFileSync(globalPath, JSON.stringify(raw));
    },
  };
  expect(service.commitRemoval(providerPre, providerContext)).toBe("removed");
  expect(profileStoreFromConfig(globalPath).profiles.some((p) => p.id === "a")).toBe(false);
  expect(vault.read(shared.id)).toBeDefined(); // cascade forbidden: the shared credential survives

  // external rotation after preflight denies the credential commit and preserves the new secret
  const soloPre = service.preflightRemoval({ kind: "credential", target: solo.id, configPath, env, run, vault });
  expect(soloPre.allowed).toBe(true);
  vault.rotate(solo.id, CANARY_ROTATED);
  const rotatedContext: RemovalContext = {
    ...baseContext(),
    mutate: () => { throw new Error("must not mutate after rotation"); },
  };
  expect(service.commitRemoval(soloPre, rotatedContext)).toBe("denied");
  expect(vault.read(solo.id)?.value).toBe(CANARY_ROTATED);

  // a fresh preflight commits the credential deletion only by exact id+expected revision
  const freshPre = service.preflightRemoval({ kind: "credential", target: solo.id, configPath, env, run, vault });
  expect(freshPre.allowed).toBe(true);
  const commitContext: RemovalContext = {
    ...baseContext(),
    mutate: () => {
      const removeExpected = (vault as unknown as {
        removeExpected?: (id: string, expectedRevision: string) => boolean;
      }).removeExpected;
      if (removeExpected?.(solo.id, freshPre.expectedRevision!) !== true) {
        throw new Error("compare-and-delete refused");
      }
    },
  };
  expect(service.commitRemoval(freshPre, commitContext)).toBe("removed");
  expect(vault.read(solo.id)).toBeUndefined();
});

test("preflight, blockers and audit never carry secret canaries, revisions or raw lock values (#668)", async () => {
  const service = await loadRemoval(); // RED on HEAD: module absent
  const s = setupRemoval();
  s.ledger.recordAgentCreated({
    run: "run-lock-canary", agent_id: "default", session_id: "run-lock-canary",
    provider: "victim", model: "victim/m1", credentialRef: `vault:${s.cred.id}`,
  });
  const pre = service.preflightRemoval(s.providerInput());
  const revision = s.vault.read(s.cred.id)!.revision!;
  const serialized = JSON.stringify(pre) + JSON.stringify(pre.blockers);
  expect(serialized).not.toContain(CANARY);
  expect(serialized).not.toContain(revision);
  expect(service.denyRemoval(pre, "cancelled", s.context())).toBe("denied");
  const auditText = readFileSync(join(s.cwd, ".astro", "audit.jsonl"), "utf8");
  expect(auditText).toContain("provider.remove.denied");
  expect(auditText).not.toContain(CANARY);
  expect(auditText).not.toContain(revision);
  // operationId is random, non-secret and unique per preflight
  const again = service.preflightRemoval(s.providerInput());
  expect(pre.operationId).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(pre.operationId).not.toBe(again.operationId);
  expect(pre.operationId).not.toContain(CANARY);
});

/**
 * TUI wiring (#974): `run.tsx` hands the manager the **merged** config (global +
 * project), so the removal preflight must not read that object as the project
 * layer — it reads the raw project file, exactly as the REPL path does. The
 * manager comes from the production factory, so the wiring itself is under test.
 */
const tuiManager = (configPath: string, env: NodeJS.ProcessEnv): ProfileManager =>
  tuiProfileManager(configPath, { cwd: dirname(configPath), env });

/**
 * The production runtime wiring (absent on HEAD): one project-layer read, one
 * presence tracker and the manager and the session that share it (#974).
 */
interface ChatRuntimeFactory {
  createChatRuntime(opts: {
    layer: ProjectLayerSnapshot;
    configPath: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    provider?: string;
  }): {
    manager: ProfileManager;
    createSession(opts: { allowMissingConfig?: boolean; model?: string }): AgentSession;
  };
}

/** Expected RED on HEAD: the production runtime wiring does not exist yet. */
async function loadChatRuntime(): Promise<ChatRuntimeFactory> {
  return (await import("../src/chat/chat-runtime")) as unknown as ChatRuntimeFactory;
}

/** A global victim plus the env of a temp home: the fixture of every TUI removal case. */
function tuiVictim(prefix: string) {
  const { cwd, home, configPath, globalPath } = layout(prefix);
  // The global layer owns the victim; the project layer declares its own provider only.
  writeGlobal(globalPath, {
    "global-victim": { kind: "openai-compat", baseUrl: "https://victim.example/v1", credentialRef: "VICTIM_KEY" },
  }, [{ provider: "global-victim", id: "m1", tags: ["writing-code"], context: 8192 }]);
  const env = testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key", VICTIM_KEY: "victim-key" });
  return { cwd, home, configPath, globalPath, env };
}

/** The project layer of the fixture: its own provider, no reference to the victim. */
function writeProjectLayer(cwd: string, configPath: string): void {
  writeProject(configPath, (raw) => {
    raw.paths = { ledger: join(cwd, ".astro", "ledger.jsonl"), audit: join(cwd, ".astro", "audit.jsonl") };
  });
}

test("the TUI removal preflight reads the raw project layer, not the merged config (#974)", async () => {
  const service = await loadRemoval();
  const { cwd, configPath, env } = tuiVictim("astro-removal-tui-");
  writeProjectLayer(cwd, configPath);
  // The merged config hides the layer origin: the global provider is visible in it.
  const merged = loadProjectLayer(configPath, { env }).config;
  expect(merged?.providers["global-victim"]).toBeDefined();

  const manager = tuiManager(configPath, env);
  const support = manager.removalSupport("global-victim", () => {});
  const pre = service.preflightRemoval(support.input);
  expect(pre.allowed).toBe(true);
  expect(pre.blockers.map((blocker) => blocker.reason)).toEqual([]);
});

test("the TUI removal preflight still blocks a provider the project declares or references (#974)", async () => {
  const service = await loadRemoval();
  const { cwd, configPath, env } = tuiVictim("astro-removal-tui-blocked-");
  const reasons = (): string[] => {
    const manager = tuiManager(configPath, env);
    const support = manager.removalSupport("global-victim", () => {});
    return service.preflightRemoval(support.input).blockers.map((blocker) => blocker.reason);
  };
  // The project declares the provider: the shadowing blocker keeps it blocked.
  writeProject(configPath, (raw) => {
    raw.providers["global-victim"] = { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "TEST_KEY" };
    raw.paths = { ledger: join(cwd, ".astro", "ledger.jsonl"), audit: join(cwd, ".astro", "audit.jsonl") };
  });
  expect(reasons()).toContain("project layer shadows the stored provider");
  // The project selects a model of the provider: the selection blocker keeps it blocked.
  writeProject(configPath, (raw) => {
    raw.agent.model = "global-victim/m1";
    raw.paths = { ledger: join(cwd, ".astro", "ledger.jsonl"), audit: join(cwd, ".astro", "audit.jsonl") };
  });
  expect(reasons()).toContain("model selection survives the removal");
});

test("the TUI removal preflight blocks when the project layer becomes unreadable (#974)", async () => {
  const service = await loadRemoval();
  const { cwd, configPath, globalPath, env } = tuiVictim("astro-removal-tui-vanish-");
  writeProjectLayer(cwd, configPath);
  // The project layer exists when the manager is built, then disappears.
  const manager = tuiManager(configPath, env);
  rmSync(configPath);
  let mutated = false;
  const support = manager.removalSupport("global-victim", () => { mutated = true; });
  const pre = service.preflightRemoval(support.input);
  expect(pre.allowed).toBe(false);
  expect(pre.blockers.map((blocker) => blocker.reason)).toContain("reference sources unreadable");
  expect(service.commitRemoval(pre, support.context)).toBe("denied");
  expect(mutated).toBe(false); // zero mutation: the store keeps the provider
  expect(readFileSync(globalPath, "utf8")).toContain("global-victim");
});

test("the REPL removal preflight blocks when the project layer becomes unreadable (#974)", async () => {
  const service = await loadRemoval();
  const { cwd, configPath, globalPath, env } = tuiVictim("astro-removal-repl-vanish-");
  writeProjectLayer(cwd, configPath);
  // The REPL session knows the project layer; it disappears while the session runs.
  const session = new AgentSession({ configPath, cwd, env, allowMissingConfig: true });
  try {
    rmSync(configPath);
    let mutated = false;
    const support = session.removalSupport("global-victim", () => { mutated = true; });
    const pre = service.preflightRemoval(support.input);
    expect(pre.allowed).toBe(false);
    expect(pre.blockers.map((blocker) => blocker.reason)).toContain("reference sources unreadable");
    expect(service.commitRemoval(pre, support.context)).toBe("denied");
    expect(mutated).toBe(false); // zero mutation: the store keeps the provider
    expect(readFileSync(globalPath, "utf8")).toContain("global-victim");
  } finally {
    session.close();
  }
});

/**
 * REPL wiring (#974): the REPL reads the project layer (the manager) and then
 * builds the session. A layer that vanishes between the two reads is unreadable,
 * so the removal must be refused and the store must keep the provider. The
 * session alone cannot know the layer existed: the manager's presence knowledge
 * has to reach the removal. The test drives the real `/provider remove` command.
 */
test("the REPL removal blocks when the project layer vanishes between the manager and the session (#974)", async () => {
  const runtime = await loadChatRuntime(); // RED on HEAD: the production runtime wiring is absent
  const { cwd, home, configPath, globalPath } = layout("astro-removal-repl-race-");
  writeGlobal(globalPath, {
    "global-victim": { kind: "openai-compat", baseUrl: "https://victim.example/v1", credentialRef: "VICTIM_KEY" },
  }, [{ provider: "global-victim", id: "m1", tags: ["writing-code"], context: 8192 }]);
  writeProject(configPath, (raw) => {
    raw.paths = { ledger: join(cwd, ".astro", "ledger.jsonl"), audit: join(cwd, ".astro", "audit.jsonl") };
  });
  const env = testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key", VICTIM_KEY: "victim-key" });
  // The REPL reads the project layer once and builds the runtime that owns it.
  const layer = loadProjectLayer(configPath, { env });
  // The layer vanishes between the read and the runtime's construction.
  rmSync(configPath);
  const { manager, createSession } = runtime.createChatRuntime({ layer, configPath, cwd, env });
  const session = createSession({ allowMissingConfig: true, model: "global-victim/m1" });
  const out: string[] = [];
  const lines = ["/provider remove global-victim", "/exit"];
  const io = {
    // The confirmation only happens when the preflight allows the removal.
    read: async (prompt: string): Promise<string | null> => (prompt.startsWith("remove ") ? "s" : lines.shift() ?? null),
    write: (text: string): void => { out.push(text); },
  };
  try {
    await runRepl(session, io, { manager, cwd, interactive: false });
  } finally {
    await session.close();
  }
  expect(out.join("\n")).toContain('removal of "global-victim" refused');
  expect(readFileSync(globalPath, "utf8")).toContain("global-victim"); // zero mutation
});

/**
 * TUI wiring (#974), the other read order: the manager reads an absent project
 * layer, the layer appears before the session is built (the session's read sees
 * it) and disappears before the provider screen removes the provider. The layer
 * is known by the session, so the manager's removal must fail closed too.
 */
test("the TUI removal blocks when the session knows a project layer the manager never read (#974)", async () => {
  const service = await loadRemoval();
  const { cwd, configPath, globalPath, env } = tuiVictim("astro-removal-tui-order-");
  // The manager reads an absent project layer: its tracker never saw one.
  const manager = tuiManager(configPath, env);
  // The layer appears before the session is built: the session's read sees it.
  writeProjectLayer(cwd, configPath);
  const session = new AgentSession({
    configPath, cwd, env, allowMissingConfig: true, model: "global-victim/m1",
    projectLayer: manager.projectLayer,
  });
  try {
    // The layer disappears before the provider screen removes the provider.
    rmSync(configPath);
    let mutated = false;
    const support = manager.removalSupport("global-victim", () => { mutated = true; });
    const pre = service.preflightRemoval(support.input);
    expect(pre.allowed).toBe(false);
    expect(pre.blockers.map((blocker) => blocker.reason)).toContain("reference sources unreadable");
    expect(service.commitRemoval(pre, support.context)).toBe("denied");
    expect(mutated).toBe(false); // zero mutation: the store keeps the provider
    expect(readFileSync(globalPath, "utf8")).toContain("global-victim");
  } finally {
    await session.close();
  }
});

test("the TUI removal preflight blocks when the project layer was created after the manager (#974)", async () => {
  const service = await loadRemoval();
  const { cwd, configPath, globalPath, env } = tuiVictim("astro-removal-tui-created-");
  // The manager is built before the in-TUI setup writes the project layer.
  const manager = tuiManager(configPath, env);
  writeProjectLayer(cwd, configPath);
  manager.noteProjectLayer(); // the setup wrote it: `src/tui/run.tsx`
  rmSync(configPath);
  let mutated = false;
  const support = manager.removalSupport("global-victim", () => { mutated = true; });
  const pre = service.preflightRemoval(support.input);
  expect(pre.allowed).toBe(false);
  expect(pre.blockers.map((blocker) => blocker.reason)).toContain("reference sources unreadable");
  expect(service.commitRemoval(pre, support.context)).toBe("denied");
  expect(mutated).toBe(false);
  expect(readFileSync(globalPath, "utf8")).toContain("global-victim");
});

test("the TUI removal preflight blocks when the project layer vanishes right after the one read (#974)", async () => {
  const service = await loadRemoval();
  const { cwd, configPath, globalPath, env } = tuiVictim("astro-removal-tui-read-vanish-");
  writeProjectLayer(cwd, configPath);
  // One read of the raw layer: the merged config, the declared refs and the presence.
  const layer = loadProjectLayer(configPath, { env });
  // The layer vanishes right after that read: it existed, so it is unreadable.
  rmSync(configPath);
  const manager = tuiProfileManager(configPath, { layer, cwd, env });
  let mutated = false;
  const support = manager.removalSupport("global-victim", () => { mutated = true; });
  const pre = service.preflightRemoval(support.input);
  expect(pre.allowed).toBe(false);
  expect(pre.blockers.map((blocker) => blocker.reason)).toContain("reference sources unreadable");
  expect(service.commitRemoval(pre, support.context)).toBe("denied");
  expect(mutated).toBe(false);
  expect(readFileSync(globalPath, "utf8")).toContain("global-victim");
});

test("the TUI removal commit fails closed when the project layer appears and vanishes after the preflight (#974)", async () => {
  const service = await loadRemoval();
  const { cwd, configPath, globalPath, env } = tuiVictim("astro-removal-tui-commit-vanish-");
  // No project layer at preflight: the global provider is removable.
  const manager = tuiProfileManager(configPath, { cwd, env });
  let mutated = false;
  const support = manager.removalSupport("global-victim", () => { mutated = true; });
  const pre = service.preflightRemoval(support.input);
  expect(pre.allowed).toBe(true);
  // The layer appears after the preflight (the setup wrote it) and vanishes before the commit reads it.
  writeProjectLayer(cwd, configPath);
  manager.noteProjectLayer();
  rmSync(configPath);
  // The commit re-reads the sources: the layer is known and unreadable now, so it fails closed.
  expect(service.commitRemoval(pre, support.context)).toBe("denied");
  expect(mutated).toBe(false); // zero mutation: the store keeps the provider
  expect(readFileSync(globalPath, "utf8")).toContain("global-victim");
});

test("the TUI removal preflight allows a global provider when the project layer never existed (#974)", async () => {
  const service = await loadRemoval();
  const { configPath, env } = tuiVictim("astro-removal-tui-absent-");
  // No project layer at all: the global provider is removable.
  const manager = tuiManager(configPath, env);
  const support = manager.removalSupport("global-victim", () => {});
  const pre = service.preflightRemoval(support.input);
  expect(pre.allowed).toBe(true);
  expect(pre.blockers.map((blocker) => blocker.reason)).toEqual([]);
});

test("the TUI removal preflight reads the configured project file, not the default one (#974)", async () => {
  const service = await loadRemoval();
  const { cwd, home, globalPath } = layout("astro-removal-tui-path-");
  writeGlobal(globalPath, {
    "global-victim": { kind: "openai-compat", baseUrl: "https://victim.example/v1", credentialRef: "VICTIM_KEY" },
  }, [{ provider: "global-victim", id: "m1", tags: ["writing-code"], context: 8192 }]);
  const env = testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key", VICTIM_KEY: "victim-key" });
  // The project file is not `astro.config.json`: the manager must read the configured path.
  const configPath = join(cwd, "custom.json");
  writeProject(configPath, (raw) => {
    raw.providers["global-victim"] = { kind: "openai-compat", baseUrl: "https://p.example/v1", credentialRef: "TEST_KEY" };
    raw.paths = { ledger: join(cwd, ".astro", "ledger.jsonl"), audit: join(cwd, ".astro", "audit.jsonl") };
  });
  const manager = tuiManager(configPath, env);
  const support = manager.removalSupport("global-victim", () => {});
  const pre = service.preflightRemoval(support.input);
  expect(pre.allowed).toBe(false);
  expect(pre.blockers.map((blocker) => blocker.reason)).toContain("project layer shadows the stored provider");
});

test("AgentSession exposes isTurnActive() for the removal context (#668)", () => {
  const { cwd, home, configPath } = layout("astro-removal-turn-");
  writeProject(configPath);
  const session = new AgentSession({ configPath, cwd, env: testEnv({ ASTRO_HOME: home, TEST_KEY: "test-key" }) });
  try {
    const probe = session as unknown as { isTurnActive?: () => boolean };
    expect(typeof probe.isTurnActive).toBe("function"); // RED on HEAD: absent
    expect(probe.isTurnActive!()).toBe(false);
  } finally {
    session.close();
  }
});
