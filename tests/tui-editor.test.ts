import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { createElement, useRef, useState } from "react";
import type { ChatSession } from "../src/chat/repl";
import { COMMANDS, applyCompletion, commandDescription, completionItems, enterAction, suggestionWindow } from "../src/tui/editor";
// Namespace import: the #917 export must fail only the new describes in RED, never the rest of the file.
import * as editorModule from "../src/tui/editor";
import { Composer } from "../src/tui/composer";
import { useTuiKeys } from "../src/tui/keys";
import { getThemeColors } from "../src/tui/theme";
import { waitFor } from "./helpers/wait";

const files = ["src/app.ts", "notas/ideias.md"];

describe("completions do editor (T2, #63)", () => {
  test("/ completa comandos e para no primeiro espaço", () => {
    expect(completionItems("/mo", COMMANDS, files)).toContain("/model");
    expect(completionItems("/ne")).toEqual(["/new"]);
    expect(completionItems("/res")).toEqual(["/resume"]);
    expect(completionItems("/model p/m1", COMMANDS, files)).toEqual([]);
    expect(completionItems("texto", COMMANDS, files)).toEqual([]);
    expect(completionItems("daniel@exemplo.com", COMMANDS, files)).toEqual([]);
  });

  test("@ completa arquivos e preserva o texto anterior", () => {
    expect(completionItems("leia @app", COMMANDS, files)).toEqual(["@src/app.ts"]);
    expect(completionItems("leia @nmd", COMMANDS, files)).toEqual(["@notas/ideias.md"]);
    expect(completionItems("leia @notas/", COMMANDS, files)).toEqual(["@notas/ideias.md"]);
  });

  test("/log entra na completion de comandos com descrição (#514)", () => {
    expect(completionItems("/lo")).toEqual(["/log"]);
    expect(commandDescription("/log")).toContain("log");
  });

  test("applyCompletion substitui comando e insere arquivo com espaço", () => {
    expect(applyCompletion("/mo", "/model")).toBe("/model");
    expect(applyCompletion("leia @app", "@src/app.ts")).toBe("leia @src/app.ts ");
  });

  test("/ lista todos os comandos sem corte fixo e cada um tem descrição (#276)", () => {
    const all = completionItems("/", COMMANDS, files);
    expect(all.length).toBe(COMMANDS.length);
    expect(all.length).toBeGreaterThan(6);
    expect(all).toContain("/model");
    for (const command of COMMANDS) {
      expect(command.name.startsWith("/")).toBe(true);
      expect(command.description.length).toBeGreaterThan(0);
    }
    expect(commandDescription("/model")).toContain("model");
    expect(commandDescription("/sessions")).toContain("delete");
    // `/terms` is announced by /help; the TUI suggestion cannot omit it (#591).
    expect(COMMANDS.map((command) => command.name)).toContain("/terms");
    expect(commandDescription("/terms")).toContain("terms");
  });

  test("suggestionWindow rola mantendo o selecionado visível (#276)", () => {
    const total = COMMANDS.length;
    expect(suggestionWindow(total, 0, 8)).toEqual({ start: 0, end: 8 });
    expect(suggestionWindow(total, 4, 8)).toEqual({ start: 0, end: 8 });
    expect(suggestionWindow(total, 10, 8)).toEqual({ start: 6, end: 14 });
    expect(suggestionWindow(total, total - 1, 8)).toEqual({ start: total - 8, end: total });
    expect(suggestionWindow(5, 2, 8)).toEqual({ start: 0, end: 5 });
  });
});

describe("enterAction - semântica do Enter com o menu aberto (#741, #560)", () => {
  test("máquina de estado pura: prefixo aplica, exato roda, argumento roda", () => {
    // prefixo do comando destacado: uma pressão aplica e envia (#741)
    expect(enterAction("/re", "/resume")).toBe("apply-completion");
    expect(enterAction("/mo", "/model")).toBe("apply-completion");
    // linha já igual ao destacado: a pressão roda direto
    expect(enterAction("/resume", "/resume")).toBe("run");
    // linha com argumento após o comando: a pressão submete normal
    expect(enterAction("/model p/m1", undefined)).toBe("run");
    // sem menu aberto: run
    expect(enterAction("texto qualquer", undefined)).toBe("run");
    expect(enterAction("/re", undefined)).toBe("run");
    // completion de @arquivo está fora de escopo (#741): a pressão submete
    expect(enterAction("leia @app", "@src/app.ts")).toBe("run");
  });

  test("depois de aplicar, a linha é exata e a mesma pressão já a envia (#741)", () => {
    const applied = applyCompletion("/re", "/resume");
    expect(enterAction(applied, "/resume")).toBe("run");
  });
});

describe("enterAction - an exact command name beats the highlighted suggestion (#969)", () => {
  test("the panel still lists every prefix match, but the exact line runs as typed", () => {
    // /mode is a prefix of /model, so the panel offers both, /model first.
    expect(completionItems("/mode")).toEqual(["/model", "/mode"]);
    // An exact command match always runs, even when another suggestion is highlighted.
    expect(enterAction("/mode", "/model")).toBe("run");
    expect(enterAction("/mode", "/mode")).toBe("run");
    // A partial prefix still applies the highlighted completion.
    expect(enterAction("/re", "/resume")).toBe("apply-completion");
    expect(enterAction("/mod", "/model")).toBe("apply-completion");
    // @file completions keep submitting the line.
    expect(enterAction("leia @app", "@src/app.ts")).toBe("run");
  });
});

/**
 * #913 RED — key decoder newline bindings. The probe wires `useTuiKeys` exactly like
 * `app.tsx` does (inputRef + setInput) and renders the raw composer input as JSON, so a
 * raw stdin sequence can be asserted against the composer state it produces.
 */
function KeyProbe({ dispatched }: { dispatched: string[] }) {
  const [input, setInputState] = useState("");
  const inputRef = useRef("");
  const setInput = (update: (current: string) => string): void => {
    inputRef.current = update(inputRef.current);
    setInputState(inputRef.current);
  };
  const busyRef = useRef(false);
  const diffOpen = useRef(false);
  useTuiKeys({
    suspended: false,
    diffOpen,
    openDiff: () => {},
    busy: false,
    busyRef,
    dispatch: (raw) => {
      dispatched.push(raw);
      return Promise.resolve();
    },
    enqueue: () => {},
    toggleToolOutput: () => {},
    toggleThinking: () => {},
    finish: () => {},
    abort: () => {},
    session: {} as unknown as ChatSession,
    theme: "dark",
    append: () => {},
    setTheme: () => {},
    inputRef,
    setInput,
    suggestions: [],
    selectedIndex: 0,
    setSelected: () => {},
    cwd: ".",
    setFiles: () => {},
  });
  return createElement(Text, null, `input:${JSON.stringify(input)}`);
}

describe("key decoder: newline bindings (#913)", () => {
  const newlineKeys = [
    { name: "literal linefeed \\n", sequence: "\n" },
    { name: "kitty shift+enter CSI 13;2u", sequence: "\u001b[13;2u" },
    { name: "ctrl+j legacy byte 0x0a", sequence: "\x0a" },
    { name: "ctrl+j kitty CSI 106;5u", sequence: "\u001b[106;5u" },
  ] as const;

  for (const { name, sequence } of newlineKeys) {
    test(`${name} inserts a newline in the composer without sending`, async () => {
      const dispatched: string[] = [];
      const instance = render(createElement(KeyProbe, { dispatched }));
      try {
        await waitFor(() => (instance.lastFrame() ?? "").includes("input:"), "probe ready");
        instance.stdin.write("a");
        instance.stdin.write(sequence);
        instance.stdin.write("b");
        await waitFor(() => (instance.lastFrame() ?? "").includes("b"), "second keystroke typed");
        await new Promise((resolve) => setTimeout(resolve, 50)); // let the keypress settle
        expect(instance.lastFrame() ?? "").toContain('input:"a\\nb"');
        expect(dispatched).toEqual([]);
      } finally {
        instance.unmount();
      }
    }, 30_000);
  }
});

describe("commandGroup (#917)", () => {
  const commandGroup = (editorModule as unknown as { commandGroup?: (name: string) => string | undefined }).commandGroup;

  test("every COMMANDS entry resolves to one of the HELP_GROUPS headers", () => {
    expect(commandGroup).toBeDefined();
    for (const command of COMMANDS) expect(commandGroup?.(command.name)).toBeDefined();
  });

  test("spot-checks map commands to their groups; @files have no group", () => {
    expect(commandGroup?.("/mode")).toBe("Config and appearance");
    expect(commandGroup?.("/model")).toBe("Providers and models");
    expect(commandGroup?.("/attach")).toBe("Attachments");
    expect(commandGroup?.("/exit")).toBe("Session");
    expect(commandGroup?.("/clear")).toBe("Session");
    expect(commandGroup?.("@src/app.ts")).toBeUndefined();
  });
});

describe("composer panel group prefix (#917)", () => {
  test("each command suggestion renders its group as a dim prefix next to the name", () => {
    const instance = render(
      createElement(Composer, {
        colors: getThemeColors("dark"),
        mode: "ask",
        input: "/mo",
        inputLines: ["/mo"],
        composerMark: "❯",
        busy: false,
        suggestions: ["/mode", "/model"],
        selectedIndex: 0,
        win: { start: 0, end: 2 },
      }),
    );
    try {
      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain("/mode");
      expect(frame).toContain("Config and appearance");
      expect(frame).toContain("/model");
      expect(frame).toContain("Providers and models");
    } finally {
      instance.unmount();
    }
  });
});
