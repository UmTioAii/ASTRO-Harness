import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { createElement, useRef, useState } from "react";
import type { ChatSession } from "../src/chat/repl";
import { COMMANDS, applyCompletion, commandDescription, completionItems, enterAction, suggestionWindow } from "../src/tui/editor";
import { useTuiKeys } from "../src/tui/keys";
import { waitFor } from "./helpers/wait";

const files = ["src/app.ts", "notas/ideias.md"];

describe("editor completions (T2, #63)", () => {
  test("/ completes commands and stops at the first space", () => {
    expect(completionItems("/mo", COMMANDS, files)).toContain("/model");
    expect(completionItems("/ne")).toEqual(["/new"]);
    expect(completionItems("/res")).toEqual(["/resume"]);
    expect(completionItems("/model p/m1", COMMANDS, files)).toEqual([]);
    expect(completionItems("texto", COMMANDS, files)).toEqual([]);
    expect(completionItems("daniel@exemplo.com", COMMANDS, files)).toEqual([]);
  });

  test("@ completes files and preserves the previous text", () => {
    expect(completionItems("leia @app", COMMANDS, files)).toEqual(["@src/app.ts"]);
    expect(completionItems("leia @nmd", COMMANDS, files)).toEqual(["@notas/ideias.md"]);
    expect(completionItems("leia @notas/", COMMANDS, files)).toEqual(["@notas/ideias.md"]);
  });

  test("/log enters the command completions with a description (#514)", () => {
    expect(completionItems("/lo")).toEqual(["/log"]);
    expect(commandDescription("/log")).toContain("log");
  });

  test("applyCompletion replaces the command and inserts a file with a space", () => {
    expect(applyCompletion("/mo", "/model")).toBe("/model");
    expect(applyCompletion("leia @app", "@src/app.ts")).toBe("leia @src/app.ts ");
  });

  test("/ lists every command without a fixed cap and each one has a description (#276)", () => {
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

  test("suggestionWindow scrolls keeping the selected one visible (#276)", () => {
    const total = COMMANDS.length;
    expect(suggestionWindow(total, 0, 8)).toEqual({ start: 0, end: 8 });
    expect(suggestionWindow(total, 4, 8)).toEqual({ start: 0, end: 8 });
    expect(suggestionWindow(total, 10, 8)).toEqual({ start: 6, end: 14 });
    expect(suggestionWindow(total, total - 1, 8)).toEqual({ start: total - 8, end: total });
    expect(suggestionWindow(5, 2, 8)).toEqual({ start: 0, end: 5 });
  });
});

describe("enterAction - Enter semantics with the menu open (#741, #560)", () => {
  test("pure state machine: a prefix applies, an exact one runs, an argument runs", () => {
    // prefix of the highlighted command: one press applies and sends (#741)
    expect(enterAction("/re", "/resume")).toBe("apply-completion");
    expect(enterAction("/mo", "/model")).toBe("apply-completion");
    // the line already equals the highlighted one: the press runs it directly
    expect(enterAction("/resume", "/resume")).toBe("run");
    // a line with an argument after the command: the press submits normally
    expect(enterAction("/model p/m1", undefined)).toBe("run");
    // no menu open: run
    expect(enterAction("texto qualquer", undefined)).toBe("run");
    expect(enterAction("/re", undefined)).toBe("run");
    // an @file completion is out of scope (#741): the press submits
    expect(enterAction("leia @app", "@src/app.ts")).toBe("run");
  });

  test("after applying, the line is exact and the same press already sends it (#741)", () => {
    const applied = applyCompletion("/re", "/resume");
    expect(enterAction(applied, "/resume")).toBe("run");
  });

  test("an exact command runs even when another suggestion is highlighted (#969)", () => {
    // "/mode" matches "/model" by prefix: the panel highlights "/model", but
    // the line is an exact command and the press must run "/mode" (#969).
    expect(completionItems("/mode")).toEqual(["/model", "/mode"]);
    expect(enterAction("/mode", "/model")).toBe("run");
    // a prefix (not exact) still applies the highlighted suggestion
    expect(enterAction("/mo", "/model")).toBe("apply-completion");
    expect(enterAction("/re", "/resume")).toBe("apply-completion");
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
