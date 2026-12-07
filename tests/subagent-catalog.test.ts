/** Read-only subagent catalog, parent snapshots and governance boundaries (#716, Task 6 of #680). */
import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { validateConfig, DEFAULT_AGENT_TOOLS, MAX_ACTIVE_AGENTS, type AstroConfig } from "../src/core/config";
import { Registry, type AgentEntry } from "../src/core/registry";
import { BUILTIN_TOOLS } from "../src/core/app";
import { spawnConcurrencyCap } from "../src/concurrency";
import { spawnLimitFromConfig } from "../src/spawn";
import { requiredPermission } from "../src/permissions";
import { isRunCommandSandboxEnabled } from "../src/tools/run-command";
import { readFileTool } from "../src/tools/read-file";
import { grepTool } from "../src/tools/grep";
import { globTool } from "../src/tools/glob";
import { listDirTool } from "../src/tools/list-dir";
import { gitDiffTool, gitStatusTool } from "../src/tools/git";
import { lspTool } from "../src/tools/lsp";
import { writeFileTool } from "../src/tools/write-file";
import { runCommandTool } from "../src/tools/run-command";
import { createSubagentTool } from "../src/tools/subagent";
import { createTaskTool } from "../src/tools/task";
import { handoffTool } from "../src/tools/handoff";
import type { Tool, ToolContext } from "../src/tools/types";
import type { CompleteParentExecutionSnapshot, SubagentGenerationScope } from "../src/subagents/types";

const CWD = "/workspace";
const TRUSTED: readonly Tool[] = [readFileTool, grepTool, globTool, listDirTool, gitStatusTool, gitDiffTool, lspTool];

function parent(over: Partial<CompleteParentExecutionSnapshot> = {}): CompleteParentExecutionSnapshot {
  return {
    run: "run-parent", agent: "parent", cwd: CWD,
    model: "p/routed", profile: "effective-profile",
    allow: ["read_file", "write_file", "grep", "glob", "list_dir", "git_status", "git_diff", "lsp", "run_command", "subagent", "web_fetch"],
    ceiling: ["read_file", "grep", "glob", "list_dir", "git_status", "git_diff", "lsp", "write_file", "run_command"],
    permission: "full", permissionMode: "bypass",
    maxSteps: 50, maxTurns: 20, maxRoundsPerTurn: 8,
    approvalTimeoutMs: 10_000, outputLimitTokens: 8_000,
    budget: { limitUsd: 10, hardCeilingUsd: 12 },
    protectedPaths: ["state"], secretEnvNames: ["PARENT_SECRET"],
    allowCritical: ["/critical/shared", "/critical/parent"],
    allowSensitive: ["sensitive/**"],
    paths: { ledger: "state/ledger.jsonl", audit: "state/audit.jsonl" },
    shell: {
      mode: "host", sandbox: "docker",
      rules: [{ match: "git *", effect: "allow" }],
      approvals: [{ match: "npm *", effect: "deny" }],
      externalDirectory: "deny",
    },
    ...over,
  };
}

async function resolveAgent(name: string, options: {
  parent?: CompleteParentExecutionSnapshot;
  target?: AgentEntry;
  tools?: readonly Tool[];
  original?: SubagentGenerationScope;
} = {}) {
  const { resolveSubagentAgent } = await import("../src/subagents/catalog");
  const parentSnapshot = options.parent ?? parent();
  return resolveSubagentAgent(name, {
    parent: parentSnapshot,
    tools: options.tools ?? TRUSTED,
    getAgent: (candidate) => candidate === name ? options.target : undefined,
    ...(options.original === undefined ? {} : { original: options.original }),
  });
}

function configWith(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providers: { p: { kind: "openai-compat", baseUrl: "http://p", credentialRef: "PARENT_SECRET" } },
    models: [
      { provider: "p", id: "routed", tags: ["tools"], context: 8_192 },
      { provider: "p", id: "target", tags: ["tools"], context: 8_192 },
    ],
    agent: { model: "p/routed", maxSteps: 50, tools: ["read_file"] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
    ...over,
  };
}

describe("parent execution snapshot (#716)", () => {
  test("capture deeply clones and freezes every scope field without secrets or runtime references", async () => {
    const { captureParentExecutionSnapshot } = await import("../src/subagents/catalog");
    const input = {
      ...parent(),
      env: { PARENT_SECRET: "SECRET_ENV_VALUE_CANARY" },
      credentials: "CREDENTIAL_VALUE_CANARY",
      prompt: "PROMPT_TEXT_CANARY",
      signal: new AbortController().signal,
      tools: TRUSTED,
      provider: { mutable: true },
    } as unknown as CompleteParentExecutionSnapshot;
    const snapshot = captureParentExecutionSnapshot(input);
    expect(snapshot).toMatchObject({
      run: "run-parent", model: "p/routed", profile: "effective-profile",
      permissionMode: "bypass", maxSteps: 50, maxTurns: 20, maxRoundsPerTurn: 8,
      paths: {
        ledger: resolve(CWD, "state/ledger.jsonl"),
        audit: resolve(CWD, "state/audit.jsonl"),
      },
    });
    expect(snapshot.protectedPaths).toEqual(expect.arrayContaining([
      resolve(CWD, "state/ledger.jsonl"), resolve(CWD, "state/audit.jsonl"),
    ]));
    for (const key of ["env", "credentials", "prompt", "signal", "tools", "provider"]) expect(snapshot).not.toHaveProperty(key);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("SECRET_ENV_VALUE_CANARY");
    expect(serialized).not.toContain("CREDENTIAL_VALUE_CANARY");
    expect(serialized).not.toContain("PROMPT_TEXT_CANARY");
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.allow)).toBe(true);
    expect(Object.isFrozen(snapshot.budget)).toBe(true);
    expect(Object.isFrozen(snapshot.paths)).toBe(true);
    expect(Object.isFrozen(snapshot.shell)).toBe(true);
    expect(Object.isFrozen(snapshot.shell.rules)).toBe(true);
    expect(Object.isFrozen(snapshot.shell.rules[0])).toBe(true);
    (input.allow as string[]).push("new_tool");
    input.shell.rules[0]!.match = "changed";
    expect(snapshot.allow).not.toContain("new_tool");
    expect(snapshot.shell.rules[0]!.match).toBe("git *");
  });

  test("nested budget and shell data are closed, reference-independent and do not freeze caller objects", async () => {
    const { captureParentExecutionSnapshot } = await import("../src/subagents/catalog");
    const credentials = { credential: "CANARY_NESTED_CREDENTIAL" };
    const callerOwned = { nested: "before" };
    const metadata = new Map<string, string>([["state", "before"]]);
    const signal = new AbortController().signal;
    const input = {
      ...parent(),
      budget: { limitUsd: 10, hardCeilingUsd: 12, credentials, callerOwned },
      shell: {
        mode: "host" as const,
        sandbox: "docker" as const,
        rules: [{ match: "git *", effect: "allow" as const, prompt: "CANARY_NESTED_RULE_PROMPT", signal, metadata, callerOwned }],
        approvals: [{ match: "npm *", effect: "deny" as const, prompt: "CANARY_NESTED_APPROVAL_PROMPT", signal, metadata, callerOwned }],
      },
    } as unknown as CompleteParentExecutionSnapshot;
    const snapshot = captureParentExecutionSnapshot(input);
    expect(snapshot.budget).toEqual({ limitUsd: 10, hardCeilingUsd: 12 });
    expect(snapshot.shell.rules).toEqual([{ match: "git *", effect: "allow" }]);
    expect(snapshot.shell.approvals).toEqual([{ match: "npm *", effect: "deny" }]);
    expect(snapshot.budget).not.toHaveProperty("credentials");
    expect(snapshot.budget).not.toHaveProperty("callerOwned");
    for (const rule of [snapshot.shell.rules[0]!, snapshot.shell.approvals[0]!]) {
      expect(rule).not.toHaveProperty("prompt");
      expect(rule).not.toHaveProperty("signal");
      expect(rule).not.toHaveProperty("metadata");
      expect(rule).not.toHaveProperty("callerOwned");
    }
    expect(Object.isFrozen(credentials)).toBe(false);
    expect(Object.isFrozen(callerOwned)).toBe(false);
    expect(Object.isFrozen(input.budget)).toBe(false);
    expect(Object.isFrozen(input.shell.rules[0])).toBe(false);
    expect(Object.isFrozen(input.shell.approvals[0])).toBe(false);
    credentials.credential = "after";
    callerOwned.nested = "after";
    metadata.set("state", "after");
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("CANARY_NESTED_CREDENTIAL");
    expect(serialized).not.toContain("CANARY_NESTED_RULE_PROMPT");
    expect(serialized).not.toContain("CANARY_NESTED_APPROVAL_PROMPT");
    expect(serialized).not.toContain("after");
    expect(snapshot.budget?.limitUsd).toBe(10);
    expect(snapshot.shell.rules[0]?.match).toBe("git *");
  });

  test("stateful parent accessors are read once into closed structures without canaries", async () => {
    const { captureParentExecutionSnapshot } = await import("../src/subagents/catalog");
    const canary = "CANARY_STATEFUL_ACCESSOR";
    const secret = { credential: canary };
    let budgetReads = 0;
    let ruleReads = 0;
    let approvalReads = 0;
    let arrayReads = 0;
    const input = {
      ...parent(),
      allow: [{ toString: () => canary }],
      budget: {
        get limitUsd(): unknown { budgetReads += 1; return budgetReads === 1 ? 10 : secret; },
        hardCeilingUsd: 12,
      },
      shell: {
        mode: "host" as const,
        sandbox: "docker" as const,
        rules: [{
          get match(): unknown { ruleReads += 1; return ruleReads === 1 ? "git *" : secret; },
          effect: "allow" as const,
        }],
        approvals: [{
          get match(): unknown { approvalReads += 1; return approvalReads === 1 ? "npm *" : secret; },
          effect: "deny" as const,
        }],
      },
    } as unknown as CompleteParentExecutionSnapshot;
    Object.defineProperty(input.allow, "0", {
      get(): unknown { arrayReads += 1; return arrayReads === 1 ? "read_file" : secret; },
    });
    const snapshot = captureParentExecutionSnapshot(input);
    expect(snapshot.budget).toEqual({ limitUsd: 10, hardCeilingUsd: 12 });
    expect(snapshot.allow).toEqual(["read_file"]);
    expect(snapshot.shell.rules).toEqual([{ match: "git *", effect: "allow" }]);
    expect(snapshot.shell.approvals).toEqual([{ match: "npm *", effect: "deny" }]);
    expect([budgetReads, ruleReads, approvalReads, arrayReads]).toEqual([1, 1, 1, 1]);
    expect(JSON.stringify(snapshot)).not.toContain(canary);
    expect(Object.isFrozen(secret)).toBe(false);
  });

  test("stateful target model and routing accessors are normalized exactly once", async () => {
    const canary = "CANARY_STATEFUL_TARGET";
    const secret = { credential: canary };
    let modelReads = 0;
    let routeReads = 0;
    const target = {
      get model(): unknown { modelReads += 1; return modelReads === 1 ? "p/target" : secret; },
      tools: ["read_file"],
      modelRouting: {
        get cheapModel(): unknown { routeReads += 1; return routeReads === 1 ? "p/routed" : secret; },
        strongModel: "p/target",
      },
    } as AgentEntry;
    const resolved = await resolveAgent("custom", { target });
    expect(resolved.model).toBe("p/target");
    expect(resolved.execution.model).toBe("p/target");
    expect(resolved.modelRouting).toEqual({ cheapModel: "p/routed", strongModel: "p/target" });
    expect([modelReads, routeReads]).toEqual([1, 1]);
    expect(JSON.stringify(resolved)).not.toContain(canary);
    expect(Object.isFrozen(secret)).toBe(false);
  });

  test("all six optional target fields retain their first valid value with one read each", async () => {
    const counts = { tools: 0, protectedPaths: 0, secretEnvNames: 0, allowCritical: 0, allowSensitive: 0, paths: 0 };
    const target = {
      model: "p/target",
      get tools(): unknown { counts.tools += 1; return counts.tools === 1 ? ["read_file"] : ["read_file", "git_status"]; },
      get protectedPaths(): unknown { counts.protectedPaths += 1; return counts.protectedPaths === 1 ? ["first-protected"] : ["SECOND_PROTECTED_CANARY"]; },
      get secretEnvNames(): unknown { counts.secretEnvNames += 1; return counts.secretEnvNames === 1 ? ["FIRST_SECRET"] : ["SECOND_SECRET_CANARY"]; },
      get allowCritical(): unknown { counts.allowCritical += 1; return counts.allowCritical === 1 ? ["/critical/shared"] : ["/critical/parent"]; },
      get allowSensitive(): unknown { counts.allowSensitive += 1; return counts.allowSensitive === 1 ? ["first-sensitive/**"] : ["SECOND_SENSITIVE_CANARY"]; },
      get paths(): unknown {
        counts.paths += 1;
        if (counts.paths > 1) throw new TypeError("SECOND_PATHS_CANARY");
        return { ledger: "first-ledger", audit: "first-audit" };
      },
    } as AgentEntry;
    const resolved = await resolveAgent("custom", { target });
    expect(counts).toEqual({ tools: 1, protectedPaths: 1, secretEnvNames: 1, allowCritical: 1, allowSensitive: 1, paths: 1 });
    expect(resolved.tools).toEqual(["read_file"]);
    expect(resolved.execution.protectedPaths).toContain(resolve(CWD, "first-protected"));
    expect(resolved.execution.protectedPaths).toContain(resolve(CWD, "first-ledger"));
    expect(resolved.execution.protectedPaths).toContain(resolve(CWD, "first-audit"));
    expect(resolved.execution.secretEnvNames).toContain("FIRST_SECRET");
    expect(resolved.execution.allowCritical).toEqual(["/critical/shared"]);
    expect(resolved.execution.allowSensitive).toContain("first-sensitive/**");
    expect(JSON.stringify(resolved)).not.toContain("SECOND_");
  });

  test("hostile accessors and revoked proxies become fixed invalid_request errors at every normalized position", async () => {
    const { captureParentExecutionSnapshot } = await import("../src/subagents/catalog");
    const canary = "CANARY_HOSTILE_ACCESSOR";
    const expectInvalid = async (run: () => unknown | Promise<unknown>): Promise<void> => {
      let error: unknown;
      try { await run(); } catch (caught) { error = caught; }
      expect(error).toMatchObject({ name: "SubagentCatalogError", code: "invalid_request", message: "incomplete or invalid subagent catalog scope" });
      expect(String(error)).not.toContain(canary);
    };
    const proxied = new Proxy(parent(), {
      get(target, property, receiver) {
        if (property === "model") throw new TypeError(canary);
        return Reflect.get(target, property, receiver);
      },
    });
    await expectInvalid(() => captureParentExecutionSnapshot(proxied));
    const revoked = Proxy.revocable({ limitUsd: 10 }, {});
    revoked.revoke();
    await expectInvalid(() => captureParentExecutionSnapshot(parent({ budget: revoked.proxy } as unknown as Partial<CompleteParentExecutionSnapshot>)));
    await expectInvalid(() => resolveAgent("custom", {
      target: { model: "p/target", get paths(): unknown { throw new TypeError(canary); } } as AgentEntry,
    }));

    const fields = [
      "run", "agent", "cwd", "model", "profile", "allow", "ceiling", "permission", "permissionMode",
      "maxSteps", "maxTurns", "maxRoundsPerTurn", "approvalTimeoutMs", "outputLimitTokens", "budget",
      "protectedPaths", "secretEnvNames", "allowCritical", "allowSensitive", "paths", "shell",
    ] as const;
    for (const field of fields) {
      const input = parent();
      Object.defineProperty(input, field, { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => captureParentExecutionSnapshot(input));
    }
    for (const field of ["limitUsd", "hardCeilingUsd"] as const) {
      const input = parent();
      Object.defineProperty(input.budget, field, { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => captureParentExecutionSnapshot(input));
    }
    for (const field of ["ledger", "audit"] as const) {
      const input = parent();
      Object.defineProperty(input.paths, field, { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => captureParentExecutionSnapshot(input));
    }
    for (const field of ["mode", "sandbox", "rules", "approvals", "externalDirectory"] as const) {
      const input = parent();
      Object.defineProperty(input.shell, field, { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => captureParentExecutionSnapshot(input));
    }
    for (const field of ["rules", "approvals"] as const) {
      for (const member of ["match", "effect"] as const) {
        const input = parent();
        Object.defineProperty(input.shell[field][0], member, { get(): never { throw new TypeError(canary); } });
        await expectInvalid(() => captureParentExecutionSnapshot(input));
      }
      const input = parent();
      Object.defineProperty(input.shell[field], "0", { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => captureParentExecutionSnapshot(input));
    }
    for (const field of ["snapshot", "usage"] as const) {
      const initial = await resolveAgent("general");
      const original = { snapshot: initial.execution, usage: { steps: 0, turns: 0, rounds: 0, costUsd: 0 } };
      Object.defineProperty(original, field, { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => resolveAgent("general", { original }));
    }
    for (const field of ["steps", "turns", "rounds", "costUsd"] as const) {
      const initial = await resolveAgent("general");
      const original = { snapshot: initial.execution, usage: { steps: 0, turns: 0, rounds: 0, costUsd: 0 } };
      Object.defineProperty(original.usage, field, { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => resolveAgent("general", { original }));
    }
    const targetFields = [
      "model", "profile", "maxSteps", "tools", "permission", "systemPrompt", "modelRouting", "permissionMode",
      "maxTurns", "maxRoundsPerTurn", "approvalTimeoutMs", "outputLimitTokens", "budget", "protectedPaths",
      "secretEnvNames", "allowCritical", "allowSensitive", "paths",
    ] as const;
    for (const field of targetFields) {
      const target = { model: "p/target", tools: ["read_file"] };
      Object.defineProperty(target, field, { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => resolveAgent("custom", { target: target as AgentEntry }));
    }
    for (const field of ["cheapModel", "strongModel"] as const) {
      const target = { model: "p/target", modelRouting: { cheapModel: "p/routed", strongModel: "p/target" } };
      Object.defineProperty(target.modelRouting, field, { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => resolveAgent("custom", { target: target as AgentEntry }));
    }
    for (const field of ["allow", "ceiling"] as const) {
      const input = parent();
      Object.defineProperty(input[field], "0", { get(): never { throw new TypeError(canary); } });
      await expectInvalid(() => captureParentExecutionSnapshot(input));
    }
    const validProxy = new Proxy(parent(), { get: (target, property, receiver) => Reflect.get(target, property, receiver) });
    expect(captureParentExecutionSnapshot(validProxy).model).toBe("p/routed");
  });

  test("only internally branded control-flow errors survive the public guard", async () => {
    const { captureParentExecutionSnapshot, SubagentCatalogError } = await import("../src/subagents/catalog");
    const canary = "CANARY_UNBRANDED_ERROR";
    const spoofed = new Proxy({ code: "invalid_request", message: canary }, {
      getPrototypeOf: () => SubagentCatalogError.prototype,
    });
    const spoofedParent = new Proxy(parent(), {
      get(target, property, receiver) {
        if (property === "model") throw spoofed;
        return Reflect.get(target, property, receiver);
      },
    });
    let spoofedError: unknown;
    try { captureParentExecutionSnapshot(spoofedParent); } catch (error) { spoofedError = error; }
    expect(spoofedError).not.toBe(spoofed);
    expect(spoofedError).toMatchObject({ name: "SubagentCatalogError", code: "invalid_request", message: "incomplete or invalid subagent catalog scope" });
    expect(spoofedError).not.toHaveProperty("cause");
    expect(String(spoofedError)).not.toContain(canary);

    const external = new SubagentCatalogError("invalid_request", canary);
    const externalParent = new Proxy(parent(), {
      get(target, property, receiver) {
        if (property === "model") throw external;
        return Reflect.get(target, property, receiver);
      },
    });
    let externalError: unknown;
    try { captureParentExecutionSnapshot(externalParent); } catch (error) { externalError = error; }
    expect(externalError).not.toBe(external);
    expect(externalError).toMatchObject({ name: "SubagentCatalogError", code: "invalid_request", message: "incomplete or invalid subagent catalog scope" });
    expect(externalError).not.toHaveProperty("cause");
    expect(String(externalError)).not.toContain(canary);

    await expect(resolveAgent("missing")).rejects.toMatchObject({ code: "unknown_agent", message: "unknown subagent agent" });
    await expect(resolveAgent("general", { parent: parent({ model: undefined } as Partial<CompleteParentExecutionSnapshot>) }))
      .rejects.toMatchObject({ code: "invalid_request", message: "incomplete or invalid subagent catalog scope" });
    const initial = await resolveAgent("general");
    const original: SubagentGenerationScope = { snapshot: initial.execution, usage: { steps: 50, turns: 0, rounds: 0, costUsd: 0 } };
    await expect(resolveAgent("general", { original })).rejects.toMatchObject({ code: "spawn_limit_exceeded", message: "cumulative subagent ceiling exhausted" });
  });

  test("branded catalog errors are frozen instances that the guard rethrows by identity (#805)", async () => {
    const { captureParentExecutionSnapshot } = await import("../src/subagents/catalog");
    let thrown: unknown;
    try { await resolveAgent("missing"); } catch (error) { thrown = error; }
    expect(thrown).toMatchObject({ name: "SubagentCatalogError", code: "unknown_agent", message: "unknown subagent agent" });
    expect(Object.isFrozen(thrown)).toBe(true);

    // The WeakSet brand must keep working on the frozen instance: a hostile
    // accessor rethrowing it must surface as that exact object, not a
    // replacement built by the guard.
    const hostile = new Proxy(parent(), {
      get(target, property, receiver) {
        if (property === "model") throw thrown;
        return Reflect.get(target, property, receiver);
      },
    });
    let caught: unknown;
    try { captureParentExecutionSnapshot(hostile); } catch (error) { caught = error; }
    expect(caught).toBe(thrown);
  });

  test("an incomplete parent snapshot fails closed instead of inheriting root defaults", async () => {
    for (const over of [
      { model: undefined }, { allow: undefined }, { ceiling: undefined },
      { permissionMode: undefined }, { paths: undefined }, { shell: undefined },
    ]) {
      await expect(resolveAgent("general", { parent: parent(over as Partial<CompleteParentExecutionSnapshot>) }))
        .rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(resolveAgent("custom", {
      target: { model: "p/target", outputLimitTokens: -1 } as AgentEntry,
    })).rejects.toMatchObject({ code: "invalid_request" });
  });

  test("null, arrays and primitives in object positions fail with invalid_request, never raw TypeError", async () => {
    const { captureParentExecutionSnapshot } = await import("../src/subagents/catalog");
    const expectInvalid = async (run: () => unknown | Promise<unknown>): Promise<void> => {
      let error: unknown;
      try { await run(); } catch (caught) { error = caught; }
      expect(error).toMatchObject({ name: "SubagentCatalogError", code: "invalid_request" });
    };
    await expectInvalid(() => captureParentExecutionSnapshot(null as unknown as CompleteParentExecutionSnapshot));
    for (const budget of [null, [], 1]) {
      await expectInvalid(() => captureParentExecutionSnapshot(parent({ budget } as unknown as Partial<CompleteParentExecutionSnapshot>)));
    }
    const initial = await resolveAgent("general");
    for (const original of [
      null,
      [],
      { snapshot: initial.execution, usage: null },
      { snapshot: initial.execution, usage: [] },
      { snapshot: initial.execution, usage: 1 },
    ]) {
      await expectInvalid(() => resolveAgent("general", { original: original as unknown as SubagentGenerationScope }));
    }
    for (const target of [
      null,
      { model: "p/target", paths: null },
      { model: "p/target", paths: [] },
      { model: "p/target", paths: 1 },
    ]) {
      await expectInvalid(() => resolveAgent("custom", { target: target as AgentEntry }));
    }
  });
});

describe("catalog precedence and narrowing (#716)", () => {
  test("virtual builtins inherit routed model/profile and explore is a strict read-only subset", async () => {
    const general = await resolveAgent("general");
    const explore = await resolveAgent("explore");
    expect(general).toMatchObject({ model: "p/routed", profile: "effective-profile", permission: "read-only" });
    expect(explore).toMatchObject({ model: "p/routed", profile: "effective-profile", permission: "read-only" });
    expect(general.tools).toEqual(["read_file", "grep", "glob", "list_dir", "git_status", "git_diff", "lsp"]);
    expect(explore.tools).toEqual(["read_file", "grep", "glob", "list_dir"]);
    expect(explore.tools.every((tool) => general.tools.includes(tool))).toBe(true);
    expect(explore.tools.length).toBeLessThan(general.tools.length);
    expect(general.execution.permissionMode).toBe("ask");
    expect(general.execution.shell).toEqual({ mode: "off", sandbox: false, rules: [], approvals: [] });
    expect(general.execution).not.toHaveProperty("systemPrompt");
    expect(Object.isFrozen(general)).toBe(true);
    expect(Object.isFrozen(general.execution)).toBe(true);
  });

  test("configured same-name entries win only for subagent and unknown names fail closed", async () => {
    const target: AgentEntry = { model: "p/target", maxSteps: 4, tools: [], permission: "full" };
    const overridden = await resolveAgent("general", { target });
    expect(overridden).toMatchObject({ model: "p/target", maxSteps: 4, tools: [], permission: "read-only" });
    expect(overridden.execution.allow).toEqual([]);
    await expect(resolveAgent("missing")).rejects.toMatchObject({ code: "unknown_agent" });
  });

  test("configured broader targets are narrowed across every ceiling, path and shell dimension", async () => {
    const target = {
      model: "p/target", profile: "target-profile", maxSteps: 500,
      tools: ["read_file", "write_file", "run_command", "grep", "lsp", "subagent", "web_search"],
      permission: "full", systemPrompt: "CONFIGURED_PROMPT_CANARY",
      modelRouting: { cheapModel: "p/routed", strongModel: "p/target" },
      permissionMode: "bypass", maxTurns: 100, maxRoundsPerTurn: 40,
      approvalTimeoutMs: 60_000, outputLimitTokens: 20_000,
      budget: { limitUsd: 100, hardCeilingUsd: 120 },
      protectedPaths: ["target-state"], secretEnvNames: ["TARGET_SECRET"],
      allowCritical: ["/critical/shared", "/critical/target"],
      allowSensitive: ["target-sensitive/**"],
      paths: { ledger: "target-state/ledger", audit: "target-state/audit" },
    } as AgentEntry;
    const sandboxBefore = isRunCommandSandboxEnabled();
    const resolved = await resolveAgent("custom", { target });
    expect(resolved).toMatchObject({ model: "p/target", profile: "target-profile", permission: "read-only", maxSteps: 50 });
    expect(resolved.tools).toEqual(["read_file", "grep", "lsp"]);
    expect(resolved).toMatchObject({
      systemPrompt: "CONFIGURED_PROMPT_CANARY",
      modelRouting: { cheapModel: "p/routed", strongModel: "p/target" },
    });
    expect(resolved.modelRouting).not.toBe(target.modelRouting);
    expect(Object.isFrozen(resolved.modelRouting)).toBe(true);
    expect(resolved.execution).not.toHaveProperty("systemPrompt");
    expect(resolved.execution).not.toHaveProperty("modelRouting");
    expect(resolved.execution).toMatchObject({
      cwd: CWD, permissionMode: "ask", maxSteps: 50, maxTurns: 20, maxRoundsPerTurn: 8,
      approvalTimeoutMs: 10_000, outputLimitTokens: 8_000,
      budget: { limitUsd: 10, hardCeilingUsd: 12 },
      allowCritical: ["/critical/shared"],
      allowSensitive: ["sensitive/**", "target-sensitive/**"],
      shell: { mode: "off", sandbox: false, rules: [], approvals: [] },
    });
    expect(resolved.execution.protectedPaths).toEqual(expect.arrayContaining([
      resolve(CWD, "state"), resolve(CWD, "target-state"),
      resolve(CWD, "state/ledger.jsonl"), resolve(CWD, "state/audit.jsonl"),
      resolve(CWD, "target-state/ledger"), resolve(CWD, "target-state/audit"),
    ]));
    expect(resolved.execution.secretEnvNames).toEqual(expect.arrayContaining(["PARENT_SECRET", "TARGET_SECRET"]));
    expect(isRunCommandSandboxEnabled()).toBe(sandboxBefore);
    expect(JSON.stringify(resolved.execution)).not.toContain("CONFIGURED_PROMPT_CANARY");
  });

  test("later generations preserve original scope and subtract cumulative usage without resetting", async () => {
    const initial = await resolveAgent("general");
    const original: SubagentGenerationScope = {
      snapshot: initial.execution,
      usage: { steps: 45, turns: 19, rounds: 7, costUsd: 9.5 },
    };
    const current = parent({ model: "p/new", maxSteps: 100, maxTurns: 100, maxRoundsPerTurn: 100, budget: { limitUsd: 100, hardCeilingUsd: 100 } });
    const next = await resolveAgent("general", { parent: current, original });
    expect(next).toMatchObject({ model: "p/routed", profile: "effective-profile", maxSteps: 5 });
    expect(next.execution).toMatchObject({ maxTurns: 1, maxRoundsPerTurn: 1, budget: { limitUsd: 0.5, hardCeilingUsd: 2.5 } });
    expect(next.tools).toEqual(initial.tools);
    const exhausted: SubagentGenerationScope = { snapshot: initial.execution, usage: { steps: 50, turns: 0, rounds: 0, costUsd: 0 } };
    await expect(resolveAgent("general", { original: exhausted })).rejects.toMatchObject({ code: "spawn_limit_exceeded" });
  });

  test("only positively identified builtin manifests survive; divergence, duplication and unknown origins are removed", async () => {
    const unknown = {
      manifest: { ...readFileTool.manifest, name: "unknown_plugin", class: "read_common", sideEffects: "none" },
      execute: readFileTool.execute,
    } as Tool;
    const divergent = { ...readFileTool, manifest: { ...readFileTool.manifest, timeoutMs: 1 } } as Tool;
    const resolved = await resolveAgent("general", {
      tools: [...TRUSTED, readFileTool, unknown, divergent, writeFileTool, runCommandTool],
    });
    expect(resolved.tools).not.toContain("read_file");
    expect(resolved.tools).toEqual(["grep", "glob", "list_dir", "git_status", "git_diff", "lsp"]);
    expect(resolved.tools).not.toEqual(expect.arrayContaining(["unknown_plugin", "write_file", "run_command", "subagent", "task", "spawn_agent", "handoff", "agent_message", "web_fetch", "web_search"]));
  });
});

describe("catalog activation and account tiers (#716)", () => {
  test("virtual agents stay invisible to Registry, task and handoff; `subagent` is not a BUILTIN tool (#805)", async () => {
    const config = validateConfig(configWith({ agent: { model: "p/routed", maxSteps: 50, tools: ["subagent"] } }));
    const registry = new Registry(config);
    expect(registry.getAgent("general")).toBeUndefined();
    expect(registry.getAgent("explore")).toBeUndefined();
    expect(registry.listAgentNames()).not.toContain("general");
    expect(registry.listAgentNames()).not.toContain("explore");
    // Task 10 (#805): the name joins the default allowlist, but the tool instance
    // is registered only with a live parent epoch handle — never a BUILTIN.
    expect(DEFAULT_AGENT_TOOLS).toContain("subagent");
    expect(BUILTIN_TOOLS.map((tool) => tool.manifest.name)).not.toContain("subagent");
    const task = createTaskTool({ knownAgents: () => registry.listAgentNames(), delegate: async () => "unused", audit: { append: () => {} } });
    const ctx = { cwd: CWD, run: "r", agent: "parent" } as ToolContext;
    const tasked = await task.execute({ agent: "general", prompt: "inspect" }, ctx);
    expect(tasked.output).toContain("unknown_agent");
    await expect(handoffTool.execute({ to: "general", task: "t", objective: "o", decisions: [], constraints: [], next_steps: [] }, { ...ctx, knownAgents: registry.listAgentNames() }))
      .rejects.toMatchObject({ code: "handoff_target_not_found" });
    const port = createSubagentTool({ runtime: { execute: async () => { throw new Error("unused"); } }, snapshot: () => parent() });
    expect(port.manifest).toMatchObject({ permission: "write", sideEffects: "network" });
    expect(requiredPermission(port.manifest)).toBe("execute");
  });

  test("default two, project tier three, physical eight and spawn.maxActive independence remain synthetic", () => {
    const defaults = spawnConcurrencyCap(validateConfig(configWith()));
    expect(defaults).toEqual({ cap: 2, source: "default" });
    const config = validateConfig(configWith({ agents: { maxActive: 3 }, spawn: { maxActive: 7, maxConcurrent: 1 } }));
    expect(config.maxActive).toBe(3);
    expect(spawnConcurrencyCap(config)).toEqual({ cap: 3, source: "request" });
    expect(spawnLimitFromConfig(config)).toBe(7);
    expect(MAX_ACTIVE_AGENTS).toBe(8);
    expect(spawnConcurrencyCap({ maxActive: 1_000 } as unknown as AstroConfig)).toEqual({ cap: 8, source: "request" });
  });
});
