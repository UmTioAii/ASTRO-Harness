import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auditor } from "../src/audit";
import { ToolExecutor } from "../src/tools/executor";
import { installNoDockerSpawnMock, isolatedRunCommand, type DockerMock } from "./helpers/docker-mock";
import { listShellDecisions, shellHarness } from "./helpers/shell-harness";

let mock: DockerMock | undefined;
afterEach(() => { mock?.restore(); mock = undefined; });

const hashOf = (payload: Record<string, unknown> | undefined): string => String(payload?.commandHash);
const auditText = (path: string): string => readFileSync(path, "utf8");

describe("host_shell.decision audit (#599, D-11, I-03)", () => {
  test("a rule allow is audited with commandHash, effect and origin, never the command or the output", async () => {
    mock = installNoDockerSpawnMock({ stdout: "STDOUTMARK_ALLOW\n" });
    const harness = await shellHarness(await isolatedRunCommand("audit-rule-allow"), {
      rules: [{ match: "echo *", effect: "allow" }],
    });
    const result = await harness.run("echo CMDMARK_ALLOW");
    expect(result.isError).toBeFalsy();
    const [gate, execution] = listShellDecisions(harness.auditPath);
    expect(gate).toMatchObject({ tool: "run_command", stage: "gate", effect: "allow", origin: "rule" });
    expect(hashOf(gate)).toMatch(/^[a-f0-9]{16}$/);
    // The execution stage records the transport and the shell that was actually selected.
    expect(execution).toMatchObject({ tool: "run_command", stage: "execution", effect: "allow", transport: "host" });
    expect(typeof execution?.shell).toBe("string");
    expect(execution?.commandHash).toBe(gate?.commandHash);
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_ALLOW");
    expect(auditText(harness.auditPath)).not.toContain("STDOUTMARK_ALLOW");
  });

  test("an ask is audited before the answer and the approval carries grant and origin", async () => {
    mock = installNoDockerSpawnMock({ stdout: "STDOUTMARK_ASK\n" });
    const harness = await shellHarness(await isolatedRunCommand("audit-ask"), {
      rules: [{ match: "*", effect: "ask" }],
      approve: () => "once",
    });
    expect((await harness.run("echo CMDMARK_ASK")).isError).toBeFalsy();
    expect(harness.requests).toHaveLength(1);
    const [ask, approved] = listShellDecisions(harness.auditPath);
    expect(ask).toMatchObject({ effect: "ask", origin: "rule" });
    expect(approved).toMatchObject({ effect: "allow", origin: "approval", grant: "once" });
    expect(hashOf(approved)).toBe(hashOf(ask));
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_ASK");
    expect(auditText(harness.auditPath)).not.toContain("STDOUTMARK_ASK");
  });

  test("a rule-denied block asks with its origin; the stable reason lands on the deny (#714)", async () => {
    mock = installNoDockerSpawnMock();
    const denied = await shellHarness(await isolatedRunCommand("audit-deny"), {
      rules: [{ match: "git push *", effect: "deny" }],
    });
    const result = await denied.run("git push CMDMARK_DENY");
    expect(result).toMatchObject({ isError: true, failure: "denied" });
    expect(denied.requests).toHaveLength(1); // the block asked instead of denying
    const [ask, deny] = listShellDecisions(denied.auditPath);
    expect(ask).toMatchObject({ effect: "ask", origin: "rule" });
    expect(deny).toMatchObject({ effect: "deny", origin: "approval" });
    expect(hashOf(deny)).toBe(hashOf(ask));
    const events = readFileSync(denied.auditPath, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    const decision = events.find((event) => event.tipo === "permission.decision");
    expect(decision?.payload).toMatchObject({ decision: "deny", origin: "rule", reason: "shell_rule_denied" });
    expect(auditText(denied.auditPath)).not.toContain("CMDMARK_DENY");

    const external = await shellHarness(await isolatedRunCommand("audit-external"), {
      rules: [{ match: "*", effect: "allow" }],
      externalDirectory: "deny",
    });
    const extResult = await external.run("cat ../CMDMARK_EXTERNAL.txt");
    expect(extResult).toMatchObject({ isError: true, failure: "denied" });
    expect(external.requests).toHaveLength(1);
    expect(listShellDecisions(external.auditPath)[0])
      .toMatchObject({ effect: "ask", origin: "external_directory" });
    const extEvents = readFileSync(external.auditPath, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    const extDecision = extEvents.find((event) => event.tipo === "permission.decision");
    expect(extDecision?.payload).toMatchObject({ decision: "deny", origin: "external_directory", reason: "external_directory" });
    expect(auditText(external.auditPath)).not.toContain("CMDMARK_EXTERNAL");
    expect(mock.calls).toHaveLength(0);
  });

  test("an unparsable command asks with the scanner origin; declined, it denies (#714)", async () => {
    mock = installNoDockerSpawnMock();
    const harness = await shellHarness(await isolatedRunCommand("audit-unparsable"), {
      rules: [{ match: "*", effect: "allow" }],
    });
    const result = await harness.run("echo $(CMDMARK_UNPARSABLE)");
    expect(result).toMatchObject({ isError: true, failure: "denied" });
    expect(harness.requests).toHaveLength(1);
    expect(listShellDecisions(harness.auditPath)[0])
      .toMatchObject({ effect: "ask", origin: "unparsable" });
    const events = readFileSync(harness.auditPath, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });
    const decision = events.find((event) => event.tipo === "permission.decision");
    expect(decision?.payload).toMatchObject({ decision: "deny", origin: "unparsable", reason: "shell_unparsable" });
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_UNPARSABLE");
    expect(mock.calls).toHaveLength(0);
  });

  test("an 'always' that cannot be persisted is audited as degraded", async () => {
    mock = installNoDockerSpawnMock({ stdout: "STDOUTMARK_DEGRADED\n" });
    // No project config path: the prefix rule cannot be written, the call runs once.
    const harness = await shellHarness(await isolatedRunCommand("audit-degraded"), {
      rules: [{ match: "*", effect: "ask" }],
      approve: () => "always",
    });
    expect((await harness.run("echo CMDMARK_DEGRADED")).isError).toBeFalsy();
    const events = listShellDecisions(harness.auditPath);
    // The approval allow is followed by the execution allow, so match by origin.
    const approved = events.find((event) => event.origin === "approval");
    expect(approved).toMatchObject({ effect: "allow", origin: "approval", grant: "once", degraded: true });
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_DEGRADED");
    expect(auditText(harness.auditPath)).not.toContain("STDOUTMARK_DEGRADED");
  });

  test("bypass stamps the mode when it discards an ask rule, with no env var (#714)", async () => {
    mock = installNoDockerSpawnMock({ stdout: "STDOUTMARK_BYPASS\n" });
    const harness = await shellHarness(await isolatedRunCommand("audit-bypass-origin"), {
      rules: [{ match: "*", effect: "ask" }],
      mode: "bypass",
    });
    expect((await harness.run("echo CMDMARK_BYPASS")).isError).toBeFalsy();
    expect(harness.requests).toHaveLength(0);
    // The rule asked; bypass discarded the ask, so the mode is the origin.
    expect(listShellDecisions(harness.auditPath)[0])
      .toMatchObject({ effect: "allow", origin: "mode", permissionMode: "bypass" });
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_BYPASS");
    expect(auditText(harness.auditPath)).not.toContain("STDOUTMARK_BYPASS");
  });

  test("run_tests decisions and results carry hashes, never the model filter", async () => {
    mock = installNoDockerSpawnMock({ stdout: "tests ok\n" });
    const mod = await isolatedRunCommand("audit-run-tests");
    mod.configureRunCommand({ mode: "host" });
    const cwd = mkdtempSync(join(tmpdir(), "astro-shell-audit-"));
    const auditPath = join(cwd, ".astro", "audit.jsonl");
    const tool = mod.createRunTestsTool({ config: { command: ["echo", "test"] }, audit: new Auditor(auditPath) });
    const executor = new ToolExecutor({
      tools: [tool], allow: ["run_tests"], audit: new Auditor(auditPath), permissionMode: "ask", approveTool: () => true,
    });
    const result = await executor.run(
      { cwd, run: "r1", agent: "coder", env: { ...process.env } },
      { id: "c1", name: "run_tests", arguments: JSON.stringify({ filter: "CMDMARK_FILTER.test.ts" }) },
    );
    expect(result.isError).toBeFalsy();
    const [ask, approved] = listShellDecisions(auditPath);
    expect(ask).toMatchObject({ tool: "run_tests", effect: "ask", origin: "mode", transport: "host" });
    expect(approved).toMatchObject({ effect: "allow", origin: "approval", grant: "once" });
    expect(hashOf(ask)).toMatch(/^[a-f0-9]{16}$/);
    expect(hashOf(approved)).toBe(hashOf(ask));
    // The result keeps the correlation hash and drops the argv, which carries the filter.
    const resultEvent = readFileSync(auditPath, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> })
      .find((event) => event.tipo === "tests.result");
    expect(resultEvent?.payload).toMatchObject({ commandHash: hashOf(ask) });
    expect(resultEvent?.payload.command).toBeUndefined();
    expect(auditText(auditPath)).not.toContain("CMDMARK_FILTER");
  });

  test("a run_tests filter refused at execution is audited as a deny, with tool and transport", async () => {
    mock = installNoDockerSpawnMock();
    const mod = await isolatedRunCommand("audit-run-tests-filter");
    mod.configureRunCommand({ mode: "host" });
    const cwd = mkdtempSync(join(tmpdir(), "astro-shell-audit-"));
    const auditPath = join(cwd, ".astro", "audit.jsonl");
    const tool = mod.createRunTestsTool({ config: { command: ["echo", "test"] }, audit: new Auditor(auditPath) });
    const executor = new ToolExecutor({
      tools: [tool], allow: ["run_tests"], audit: new Auditor(auditPath), permissionMode: "ask", approveTool: () => true,
    });
    const run = (filter: string) => executor.run(
      { cwd, run: "r1", agent: "coder", env: { ...process.env } },
      { id: "c1", name: "run_tests", arguments: JSON.stringify({ filter }) },
    );

    const escaped = await run("../CMDMARK_ESCAPE.test.ts");
    expect(escaped.code).toBe("external_directory");
    expect(listShellDecisions(auditPath).at(-1)).toMatchObject({
      tool: "run_tests", stage: "execution", transport: "host",
      effect: "deny", origin: "external_directory", reason: "external_directory",
    });

    writeFileSync(join(cwd, ".env"), "SECRET=1\n");
    const blocked = await run(".env*");
    expect(blocked.code).toBe("path_hard_blocked");
    expect(listShellDecisions(auditPath).at(-1)).toMatchObject({
      tool: "run_tests", stage: "execution", effect: "deny", origin: "mode", reason: "path_hard_blocked",
    });
    expect(auditText(auditPath)).not.toContain("CMDMARK_ESCAPE");
    expect(mock.calls).toHaveLength(0);
  });
});

describe("block reason and grant ride every decision of a lifted block (#714)", () => {
  const allEvents = (path: string): { tipo: string; payload: Record<string, unknown> }[] =>
    readFileSync(path, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });

  test("a lifted rule-denied block: ask carries the reason, always grants always, saved fires", async () => {
    mock = installNoDockerSpawnMock({ stdout: "STDOUTMARK_LIFT\n" });
    const configDir = mkdtempSync(join(tmpdir(), "astro-shell-audit-cfg-"));
    const configPath = join(configDir, "astro.config.json");
    writeFileSync(configPath, "{}\n");
    const harness = await shellHarness(await isolatedRunCommand("audit-lifted-always"), {
      rules: [{ match: "git push *", effect: "deny" }],
      configPath,
      approve: () => "always",
    });
    const result = await harness.run("git push CMDMARK_LIFT");
    expect(result.isError).toBeFalsy();
    expect(harness.requests).toHaveLength(1);
    const [ask, approved] = listShellDecisions(harness.auditPath);
    // Gate ask and approval allow both carry the block code, never the command.
    expect(ask).toMatchObject({ effect: "ask", origin: "rule", reason: "shell_rule_denied" });
    expect(approved).toMatchObject({ effect: "allow", origin: "approval", grant: "always", reason: "shell_rule_denied" });
    expect(hashOf(ask)).toBe(hashOf(approved));
    const events = allEvents(harness.auditPath);
    expect(events.find((event) => event.tipo === "permission.decision")?.payload)
      .toMatchObject({ decision: "allow", origin: "rule", grant: "always", reason: "shell_rule_denied" });
    // The lifted block still fires the persistence event, pattern only.
    expect(events.find((event) => event.tipo === "shell.approval.saved")?.payload)
      .toEqual({ pattern: "git push *", origin: "approval" });
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_LIFT");
    expect(auditText(harness.auditPath)).not.toContain("STDOUTMARK_LIFT");
  });

  test("a declined lifted block keeps the block code on the ask and the deny", async () => {
    mock = installNoDockerSpawnMock();
    const harness = await shellHarness(await isolatedRunCommand("audit-lifted-decline"), {
      rules: [{ match: "git push *", effect: "deny" }],
      approve: () => false,
    });
    const result = await harness.run("git push CMDMARK_DECLINE");
    expect(result).toMatchObject({ isError: true, failure: "denied" });
    expect(harness.requests).toHaveLength(1);
    const [ask, deny] = listShellDecisions(harness.auditPath);
    expect(ask).toMatchObject({ effect: "ask", origin: "rule", reason: "shell_rule_denied" });
    expect(deny).toMatchObject({ effect: "deny", origin: "approval", reason: "shell_rule_denied" });
    expect(hashOf(deny)).toBe(hashOf(ask));
    const events = allEvents(harness.auditPath);
    expect(events.find((event) => event.tipo === "permission.decision")?.payload)
      .toMatchObject({ decision: "deny", origin: "rule", reason: "shell_rule_denied" });
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_DECLINE");
    expect(mock.calls).toHaveLength(0);
  });

  test("bypass free pass stamps origin mode plus the block reason on the shell decision", async () => {
    mock = installNoDockerSpawnMock({ stdout: "STDOUTMARK_BYP2\n" });
    const harness = await shellHarness(await isolatedRunCommand("audit-bypass-reason"), {
      rules: [{ match: "echo *", effect: "deny" }],
      mode: "bypass",
    });
    const result = await harness.run("echo CMDMARK_BYP2");
    expect(result.isError).toBeFalsy();
    expect(harness.requests).toHaveLength(0);
    expect(listShellDecisions(harness.auditPath)[0]).toMatchObject({
      effect: "allow", origin: "mode", permissionMode: "bypass", reason: "shell_rule_denied",
    });
    const events = allEvents(harness.auditPath);
    expect(events.find((event) => event.tipo === "permission.decision")?.payload)
      .toMatchObject({ decision: "allow", mode: "bypass", origin: "mode", reason: "shell_rule_denied" });
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_BYP2");
    expect(auditText(harness.auditPath)).not.toContain("STDOUTMARK_BYP2");
  });

  test("a lifted external_directory block degrades always to once with its reason", async () => {
    mock = installNoDockerSpawnMock({ stdout: "STDOUTMARK_EXT2\n" });
    const harness = await shellHarness(await isolatedRunCommand("audit-lifted-ext"), {
      rules: [{ match: "*", effect: "allow" }],
      externalDirectory: "deny",
      approve: () => "always",
    });
    const result = await harness.run("cat ../CMDMARK_EXT2.txt");
    expect(result.isError).toBeFalsy();
    const [ask, approved] = listShellDecisions(harness.auditPath);
    expect(ask).toMatchObject({ effect: "ask", origin: "external_directory", reason: "external_directory" });
    expect(approved).toMatchObject({
      effect: "allow", origin: "approval", grant: "once", degraded: true, reason: "external_directory",
    });
    const events = allEvents(harness.auditPath);
    expect(events.find((event) => event.tipo === "shell.approval.degraded")?.payload)
      .toMatchObject({ name: "run_command", reason: expect.stringContaining("external_directory") });
    expect(events.find((event) => event.tipo === "permission.decision")?.payload)
      .toMatchObject({ decision: "allow", origin: "external_directory", grant: "once", reason: "external_directory" });
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_EXT2");
    expect(auditText(harness.auditPath)).not.toContain("STDOUTMARK_EXT2");
  });

  test("a path-token block asks and denies with path_hard_blocked on both shell records", async () => {
    mock = installNoDockerSpawnMock();
    const harness = await shellHarness(await isolatedRunCommand("audit-lifted-path"), {
      rules: [{ match: "*", effect: "allow" }],
      approve: () => false,
    });
    writeFileSync(join(harness.cwd, ".env"), "SECRET=1\n");
    const result = await harness.run("cat .env");
    expect(result.isError).toBe(true);
    expect(result.code).not.toBe("path_hard_blocked"); // the tool hint asked; the answer denied
    expect(harness.requests).toHaveLength(1);
    const [ask, deny] = listShellDecisions(harness.auditPath);
    expect(ask).toMatchObject({ effect: "ask", origin: "path_hard_blocked", reason: "path_hard_blocked" });
    expect(deny).toMatchObject({ effect: "deny", origin: "approval", reason: "path_hard_blocked" });
    const events = allEvents(harness.auditPath);
    expect(events.find((event) => event.tipo === "permission.decision")?.payload)
      .toMatchObject({ decision: "deny", origin: "path_hard_blocked", reason: "path_hard_blocked" });
    expect(auditText(harness.auditPath)).not.toContain("cat .env");
    expect(mock.calls).toHaveLength(0);
  });
});

describe("audit pins parked from #714 (#737)", () => {
  const allEvents = (path: string): { tipo: string; payload: Record<string, unknown> }[] =>
    readFileSync(path, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { tipo: string; payload: Record<string, unknown> });

  test("an approval timeout on a blocked command keeps origin and block code on permission.decision", async () => {
    mock = installNoDockerSpawnMock();
    const mod = await isolatedRunCommand("audit-timeout-origin");
    mod.configureRunCommand({ mode: "host", rules: [{ match: "git push *", effect: "deny" }] });
    const cwd = mkdtempSync(join(tmpdir(), "astro-shell-audit-"));
    const auditPath = join(cwd, ".astro", "audit.jsonl");
    const executor = new ToolExecutor({
      tools: [mod.runCommandTool],
      allow: ["run_command"],
      audit: new Auditor(auditPath),
      permissionMode: "ask",
      approveTool: () => new Promise(() => {}), // never answers: the wait times out
      approvalTimeoutMs: 20,
    });
    const result = await executor.run(
      { cwd, run: "r1", agent: "coder", env: { ...process.env } },
      { id: "c1", name: "run_command", arguments: JSON.stringify({ command: "git push CMDMARK_TIMEOUT" }) },
    );
    expect(result).toMatchObject({ isError: true, failure: "timeout" });
    const decision = allEvents(auditPath).find((event) => event.tipo === "permission.decision");
    expect(decision?.payload).toMatchObject({ decision: "deny", origin: "rule", reason: "shell_rule_denied" });
    expect(auditText(auditPath)).not.toContain("CMDMARK_TIMEOUT");
    expect(mock.calls).toHaveLength(0);
  });

  test("the gate host_shell.decision carries reason shell_unparsable for an unparsable command", async () => {
    mock = installNoDockerSpawnMock();
    const harness = await shellHarness(await isolatedRunCommand("audit-unparsable-reason"), {
      rules: [{ match: "*", effect: "allow" }],
      approve: () => false,
    });
    const result = await harness.run("echo $(CMDMARK_UNPARSABLE2)");
    expect(result).toMatchObject({ isError: true, failure: "denied" });
    const [ask, deny] = listShellDecisions(harness.auditPath);
    expect(ask).toMatchObject({ stage: "gate", effect: "ask", origin: "unparsable", reason: "shell_unparsable" });
    expect(deny).toMatchObject({ effect: "deny", origin: "approval", reason: "shell_unparsable" });
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_UNPARSABLE2");
    expect(mock.calls).toHaveLength(0);
  });

  test("a non-blocked ask carries no reason key on gate, approval or permission.decision records", async () => {
    mock = installNoDockerSpawnMock({ stdout: "STDOUTMARK_PLAIN\n" });
    const harness = await shellHarness(await isolatedRunCommand("audit-no-reason"), {
      rules: [{ match: "*", effect: "ask" }],
      approve: () => "once",
    });
    expect((await harness.run("echo CMDMARK_PLAIN")).isError).toBeFalsy();
    const [ask, approved] = listShellDecisions(harness.auditPath);
    expect(ask).toMatchObject({ stage: "gate", effect: "ask", origin: "rule" });
    expect(ask).not.toHaveProperty("reason");
    expect(approved).toMatchObject({ effect: "allow", origin: "approval", grant: "once" });
    expect(approved).not.toHaveProperty("reason");
    const decision = allEvents(harness.auditPath).find((event) => event.tipo === "permission.decision");
    expect(decision?.payload).toMatchObject({ decision: "allow", origin: "rule", grant: "once" });
    expect(decision?.payload).not.toHaveProperty("reason");
    expect(auditText(harness.auditPath)).not.toContain("CMDMARK_PLAIN");
    expect(auditText(harness.auditPath)).not.toContain("STDOUTMARK_PLAIN");
  });
});
