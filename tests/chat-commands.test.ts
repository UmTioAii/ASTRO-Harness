import { describe, expect, test } from "bun:test";
import {
  COMMAND_NAMES, HELP_TEXT, modeListText, parseCommand, resolveModeCommand, resolveShellCommand, suggestCommand,
  unknownCommandMessage,
} from "../src/chat/commands";
// Namespace import: the #917 exports must fail only the new describe in RED, never the rest of the file.
import * as commandsModule from "../src/chat/commands";
import { detailsLines, formatUptime } from "../src/chat/repl";
import type { SessionSnapshot } from "../src/chat/agent-session";

describe("comandos do chat (T1, #62)", () => {
  test("texto normal vira prompt; vazio é ignorado", () => {
    expect(parseCommand("  olá mundo  ")).toEqual({ kind: "prompt", text: "olá mundo" });
    expect(parseCommand("   ")).toEqual({ kind: "empty" });
  });
  test("aliases de saída e ajuda", () => {
    for (const line of ["/exit", "/quit", "/q", "/EXIT"]) expect(parseCommand(line)).toEqual({ kind: "exit" });
    expect(parseCommand("/help")).toEqual({ kind: "help" });

  });
  test("/model sem arg lista; com arg troca; desconhecido nomeia", () => {
    expect(parseCommand("/model")).toEqual({ kind: "model" });
    expect(parseCommand("/model p/m2")).toEqual({ kind: "model", model: "p/m2" });
    expect(parseCommand("/nope a")).toEqual({ kind: "unknown", raw: "nope" });
  });
  test("/mode: parser, ajuda, sugestão e resolveModeCommand (#271)", () => {
    expect(parseCommand("/mode")).toEqual({ kind: "mode" });
    expect(parseCommand("/mode ask")).toEqual({ kind: "mode", mode: "ask" });
    expect(parseCommand("/mode BYPASS")).toEqual({ kind: "mode", mode: "bypass" });
    expect(parseCommand("/mode bypass confirm")).toEqual({ kind: "mode", mode: "bypass", confirm: true });
    expect(parseCommand("/mode ask confirm")).toEqual({ kind: "mode", mode: "ask", confirm: true });
    expect(COMMAND_NAMES).toContain("mode");
    expect(HELP_TEXT).toContain("/mode");
    expect(suggestCommand("mod")).toBe("/mode");
    // bypass sem confirm nunca troca; com confirm troca
    expect(resolveModeCommand({ mode: "bypass" }, "ask", true)).toEqual({ kind: "needs-confirm" });
    expect(resolveModeCommand({ mode: "bypass", confirm: true }, "ask", true)).toEqual({ kind: "switch", mode: "bypass" });
    expect(resolveModeCommand({ mode: "allow-edits" }, "ask", true)).toEqual({ kind: "switch", mode: "allow-edits" });
    expect(resolveModeCommand({ mode: "yolo" }, "ask", true)).toEqual({ kind: "invalid", mode: "yolo" });
    expect(resolveModeCommand({}, "bypass", true)).toEqual({ kind: "list", current: "bypass" });
    expect(resolveModeCommand({ mode: "ask" }, "ask", false)).toEqual({ kind: "unsupported" });
    // #1003: a listagem traz a dica de uso (o /mode nu não abre picker no REPL)
    expect(modeListText("bypass")).toBe("→ bypass\n  allow-edits\n  ask\nactive: bypass\nusage: /mode <mode> [confirm]");
  });
  test("/shell: parser e resolveShellCommand só grava depois do confirm (#474)", () => {
    expect(parseCommand("/shell")).toEqual({ kind: "shell" });
    expect(parseCommand("/shell PWSH")).toEqual({ kind: "shell", shell: "pwsh" });
    expect(parseCommand("/shell pwsh confirm")).toEqual({ kind: "shell", shell: "pwsh", confirm: true });
    expect(COMMAND_NAMES).toContain("shell");
    expect(HELP_TEXT).toContain("/shell");
    expect(resolveShellCommand({}, ["pwsh", "cmd"], true)).toEqual({ kind: "list", shells: ["pwsh", "cmd"] });
    expect(resolveShellCommand({ shell: "bash" }, ["pwsh"], true)).toEqual({
      kind: "invalid", shell: "bash", shells: ["pwsh"],
    });
    expect(resolveShellCommand({ shell: "pwsh" }, ["pwsh"], true)).toEqual({ kind: "needs-confirm", shell: "pwsh" });
    expect(resolveShellCommand({ shell: "pwsh", confirm: true }, ["pwsh"], true)).toEqual({
      kind: "switch", shell: "pwsh",
    });
    expect(resolveShellCommand({ shell: "pwsh", confirm: true }, ["pwsh"], false)).toEqual({ kind: "unsupported" });
  });

  test("/config é reconhecido e entra na ajuda e nos nomes (#273)", () => {
    expect(parseCommand("/config")).toEqual({ kind: "config" });
    // com argumento vira edição (#558): chave sem valor é rejeitada no handler com "uso:"
    expect(parseCommand("/config extra")).toEqual({ kind: "config", key: "extra", rawValue: "" });
    expect(COMMAND_NAMES).toContain("config");
    expect(HELP_TEXT).toContain("/config");
  });
  test("/providers e /provider", () => {
    expect(parseCommand("/providers")).toEqual({ kind: "providers" });
    expect(parseCommand("/provider")).toEqual({ kind: "provider", action: "list" });
    expect(parseCommand("/provider list")).toEqual({ kind: "provider", action: "list" });
    expect(parseCommand("/provider add")).toEqual({ kind: "provider", action: "add" });
    expect(parseCommand("/provider add OpenAI Work")).toEqual({
      kind: "provider", action: "add", target: "OpenAI Work",
    });
    expect(parseCommand("/provider edit openai-work")).toEqual({
      kind: "provider", action: "edit", target: "openai-work",
    });
    expect(parseCommand("/provider remove openai-work")).toEqual({
      kind: "provider", action: "remove", target: "openai-work",
    });
    expect(parseCommand("/provider use openai-work")).toEqual({
      kind: "provider", action: "use", target: "openai-work",
    });
    expect(parseCommand("/provider q")).toEqual({ kind: "provider", action: "use", target: "q" });
    expect(parseCommand("/provider use")).toEqual({ kind: "provider", action: "use" });
    expect(parseCommand("/provider edit")).toEqual({ kind: "provider", action: "edit" });
  });
  test("ajuda lista os quatro comandos", () => {
    for (const command of ["/help", "/model", "/clear", "/exit"]) expect(HELP_TEXT).toContain(command);
  });

  test("/log: parser guarda o argumento cru, entra nos nomes e na ajuda (#514)", () => {
    expect(parseCommand("/log")).toEqual({ kind: "log" });
    expect(parseCommand("/log 5")).toEqual({ kind: "log", arg: "5" });
    expect(parseCommand("/log abc")).toEqual({ kind: "log", arg: "abc" });
    expect(COMMAND_NAMES).toContain("log");
    expect(HELP_TEXT).toContain("/log");
    expect(suggestCommand("lo")).toBe("/log");
  });


  test("/sessions e /resume", () => {
    expect(parseCommand("/sessions")).toEqual({ kind: "sessions" });
    expect(parseCommand("/sessions delete 2")).toEqual({ kind: "sessions", delete: "2" });
    expect(parseCommand("/sessions delete abc-1")).toEqual({ kind: "sessions", delete: "abc-1" });
    expect(parseCommand("/sessions delete")).toEqual({ kind: "sessions", delete: "" });
    expect(parseCommand("/resume")).toEqual({ kind: "resume" });
    expect(parseCommand("/resume 2")).toEqual({ kind: "resume", ref: "2" });
    expect(HELP_TEXT).toContain("/sessions delete <n|id>");
  });

  test("/export e /init", () => {
    expect(parseCommand("/export")).toEqual({ kind: "export" });
    expect(parseCommand("/export notas.md")).toEqual({ kind: "export", path: "notas.md" });
    expect(parseCommand("/init")).toEqual({ kind: "init" });
  });


  test("/new é alias de /clear", () => {
    expect(parseCommand("/new")).toEqual({ kind: "clear" });
  });

  test("/details é reconhecido (argumentos extra são ignorados)", () => {
    expect(parseCommand("/details")).toEqual({ kind: "details" });
    expect(parseCommand("/details x")).toEqual({ kind: "details" });
  });

  test("detailsLines inclui todos os campos e retoma", () => {
    const snap: SessionSnapshot = {
      id: "abc", startedAt: "2026-10-28T12:00:00.000Z", model: "p/m2",
      messages: [], turns: 3, tokensIn: 30, tokensOut: 15, costUsd: 0.004,
      resumedFrom: { id: "xyz", startedAt: "2026-10-27T10:00:00.000Z" },
    };
    const lines = detailsLines(snap, "/tmp/s.json", new Date("2026-10-28T12:05:00.000Z").getTime());
    const text = lines.join("\n");
    expect(text).toContain("session abc");
    expect(text).toContain("uptime 5m");
    expect(text).toContain("provider: p");
    expect(text).toContain("model p/m2");
    expect(text).toContain("turns 3");
    expect(text).toContain("tokens 30/15");
    expect(text).toContain("cost US$ 0.004000");
    expect(text).toContain("resumed from xyz");
    expect(text).toContain("file: /tmp/s.json");
  });

  test("formatUptime cobre segundos, minutos, horas", () => {
    const base = new Date("2026-10-28T12:00:00.000Z").getTime();
    expect(formatUptime("2026-10-28T12:00:00.000Z", base)).toBe("0s");
    expect(formatUptime("2026-10-28T11:59:30.000Z", base)).toBe("30s");
    expect(formatUptime("2026-10-28T11:59:00.000Z", base)).toBe("1m");
    expect(formatUptime("2026-10-28T11:58:30.000Z", base)).toBe("1m 30s");
    expect(formatUptime("2026-10-28T11:00:00.000Z", base)).toBe("1h");
    expect(formatUptime("2026-10-28T10:30:00.000Z", base)).toBe("1h 30m");
    expect(formatUptime("não-data", base)).toBe("unknown");
  });

  test("/compact e /summarize são reconhecidos", () => {
    expect(parseCommand("/compact")).toEqual({ kind: "compact" });
    expect(parseCommand("/summarize")).toEqual({ kind: "compact" });
    expect(parseCommand("/compact extra")).toEqual({ kind: "compact" });
    expect(parseCommand("/summarize extra")).toEqual({ kind: "compact" });
    expect(parseCommand("/compact force")).toEqual({ kind: "compact", force: true });
    expect(parseCommand("/summarize FORCE")).toEqual({ kind: "compact", force: true });
  });

  test("sugestão de comando próximo por distância de edição (#275)", () => {
    expect(suggestCommand("mod")).toBe("/mode"); // "mod" está a distância 1 de "mode" e 2 de "model" (#271)
    expect(suggestCommand("hepl")).toBe("/help");
    expect(suggestCommand("xyzzy")).toBeUndefined();
    expect(unknownCommandMessage("mod")).toBe("unknown command: /mod — did you mean /mode?");
    expect(unknownCommandMessage("xyzzy")).toBe("unknown command: /xyzzy (see /help)");
  });

  test("/usage é reconhecido e entra na ajuda e nos nomes (#63)", () => {
    expect(parseCommand("/usage")).toEqual({ kind: "usage" });
    expect(parseCommand("/usage extra")).toEqual({ kind: "usage" });
    expect(COMMAND_NAMES).toContain("usage");
    expect(HELP_TEXT).toContain("/usage");
    // não quebra sugestões existentes
    expect(suggestCommand("mod")).toBe("/mode");
    expect(suggestCommand("xyzzy")).toBeUndefined();
  });

  test("/theme (e /themes) parseiam com tema opcional; entra na ajuda e nos nomes (#64)", () => {
    expect(parseCommand("/theme")).toEqual({ kind: "theme" });
    expect(parseCommand("/theme contrast")).toEqual({ kind: "theme", theme: "contrast" });
    expect(parseCommand("/theme LIGHT")).toEqual({ kind: "theme", theme: "light" });
    expect(parseCommand("/themes")).toEqual({ kind: "theme" });
    expect(COMMAND_NAMES).toContain("theme");
    expect(HELP_TEXT).toContain("/theme");
    // não quebra sugestões existentes
    expect(suggestCommand("mod")).toBe("/mode");
    expect(suggestCommand("xyzzy")).toBeUndefined();
  });

  test("/timeline parses the optional level and enters help/names (#679)", () => {
    expect(parseCommand("/timeline")).toEqual({ kind: "timeline" });
    expect(parseCommand("/timeline FULL")).toEqual({ kind: "timeline", verbosity: "full" });
    expect(parseCommand("/timeline minimal")).toEqual({ kind: "timeline", verbosity: "minimal" });
    expect(COMMAND_NAMES).toContain("timeline");
    expect(HELP_TEXT).toContain("/timeline");
    expect(suggestCommand("timelin")).toBe("/timeline");
  });
});

describe("/help groups (#917)", () => {
  const groups = (commandsModule as { HELP_GROUPS?: unknown }).HELP_GROUPS as
    | readonly { header: string; entries: readonly { label: string; description: string }[] }[]
    | undefined;

  test("HELP_GROUPS carries the six headers in order", () => {
    expect(groups?.map((group) => group.header)).toEqual([
      "Session",
      "Providers and models",
      "Config and appearance",
      "Attachments",
      "Shortcuts",
      "Approval",
    ]);
  });

  test("HELP_TEXT derives from the table: every header and entry renders, in order", () => {
    expect(groups).toBeDefined();
    const lines = HELP_TEXT.split("\n");
    let lineIndex = 0;
    for (const group of groups ?? []) {
      const header = `${group.header}:`;
      while (lineIndex < lines.length && lines[lineIndex] !== header) lineIndex += 1;
      expect(lineIndex).toBeLessThan(lines.length); // header present, after the previous group
      lineIndex += 1;
      for (const entry of group.entries) {
        // Entries render as `  <label><padding>  <description>`; the padding space is the label boundary.
        const rendered = `  ${entry.label}`;
        while (
          lineIndex < lines.length &&
          !(lines[lineIndex]!.startsWith(rendered) && lines[lineIndex]!.charAt(rendered.length) === " ")
        ) {
          lineIndex += 1;
        }
        expect(lineIndex).toBeLessThan(lines.length); // entry appears under its own header
        expect(lines[lineIndex]).toContain(entry.description); // label and description share the rendered line
        lineIndex += 1;
      }
    }
  });
});
