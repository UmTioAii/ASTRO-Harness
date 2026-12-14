import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { useEffect } from "react";
import type { Entry } from "../src/tui/commands";
import { entryTextOf } from "../src/tui/entries";
import { PrintScreen } from "../src/tui/print-screen";
import { getThemeColors } from "../src/tui/theme";
import { usePager, withoutPromptBar } from "../src/tui/use-pager";
import { displayWidth } from "../src/tui/viewport";

const colors = getThemeColors("dark");
const frameOf = (instance: ReturnType<typeof render>): string => instance.lastFrame() ?? "";
const rowsOf = (instance: ReturnType<typeof render>): number => frameOf(instance).split("\n").length;
const widest = (instance: ReturnType<typeof render>): number =>
  Math.max(...frameOf(instance).split("\n").map((line) => displayWidth(line)));
const settle = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout waiting for the pager frame");
}

test("the pager caps the frame, clips long lines and scrolls one line at a time (#928)", async () => {
  const lines = Array.from({ length: 100 }, (_, index) => `${index}:${"y".repeat(300)}`);
  const instance = render(<PrintScreen title="report" lines={lines} colors={colors} onClose={() => undefined} />);
  expect(rowsOf(instance)).toBeLessThanOrEqual(24);
  expect(widest(instance)).toBeLessThanOrEqual(104);
  expect(frameOf(instance)).toContain("1-18 / 100");
  instance.stdin.write("j");
  // The first page already contains "1:", so the position marker is what proves
  // a one-line scroll (#955).
  await waitFor(() => /\b2-\d+ \/ 100/.test(frameOf(instance)));
  instance.stdin.write("G");
  await waitFor(() => frameOf(instance).includes("83-100 / 100"));
  instance.stdin.write("g");
  await waitFor(() => frameOf(instance).includes("1-18 / 100"));
  instance.unmount();
});

test("the pager drops the transcript user bar from a timeline entry (#928)", () => {
  expect(withoutPromptBar({ kind: "timeline" }, "▌ my secret prompt\nanswer body")).toBe("answer body");
  // timelineLayout indents the bar at <60 and >=120 columns; the guard must still match.
  expect(withoutPromptBar({ kind: "timeline" }, "  ▌ my secret prompt\nanswer body")).toBe("answer body");
  // #915: the dim divider opens the turn, so the bar is the second row.
  expect(withoutPromptBar({ kind: "timeline" }, "────────\n▌ my secret prompt\nanswer body")).toBe("answer body");
  expect(withoutPromptBar({ kind: "assistant" }, "▌ quoted line\nbody")).toBe("▌ quoted line\nbody");
  expect(withoutPromptBar({ kind: "timeline" }, "answer body")).toBe("answer body");
  // #1002: a wrapped prompt is several bar rows — the pager must drop all of them (I-03).
  expect(withoutPromptBar({ kind: "timeline" }, "────────\n▌ primeira parte do prompt\n▌ segunda parte do prompt\nanswer body")).toBe("answer body");
});

test("the pager text path never carries the prompt at any width (#928)", () => {
  const entry: Entry = {
    kind: "timeline",
    text: "",
    timeline: { id: "t1", prompt: "PROMPT_MARKER hunter2", entries: [], status: "done" },
  };
  for (const width of [80, 130]) {
    const raw = entryTextOf(entry, { tools: true, reasoning: true }, "standard", width);
    expect(raw).toContain("PROMPT_MARKER");
    expect(withoutPromptBar(entry, raw)).not.toContain("PROMPT_MARKER");
  }
});

test("the pager handles an empty body and skips the prompt-only history (#928)", async () => {
  const empty = render(<PrintScreen title="report" lines={[]} colors={colors} onClose={() => undefined} />);
  expect(frameOf(empty)).toContain("0 / 0");
  empty.unmount();

  const pushed: Entry[] = [];
  function Harness() {
    const pager = usePager({ entries: [{ kind: "user", text: "my prompt" }], verbosity: "standard", width: 80, push: (added) => { pushed.push(...added); } });
    useEffect(() => { pager.open(); }, []);
    return <Text>{pager.state.pager === undefined ? "closed" : "open"}</Text>;
  }
  const instance = render(<Harness />);
  await settle();
  expect(frameOf(instance)).toContain("closed");
  expect(pushed.at(-1)?.text).toContain("nothing to print");
  expect(pushed.at(-1)?.text).not.toContain("my prompt");
  instance.unmount();
});

test("the pager expands a committed shell body instead of the 6-row preview (#928)", async () => {
  const output = Array.from({ length: 100 }, (_, index) => `out-${index}`).join("\n");
  const entry: Entry = {
    kind: "shell",
    text: output,
    shell: { command: "x", cwd: "/tmp", exitLabel: "0", isError: false },
  };
  function Harness() {
    const pager = usePager({ entries: [entry], verbosity: "standard", width: 80, push: () => undefined });
    useEffect(() => { pager.open(); }, []);
    return pager.state.pager === undefined
      ? <Text>closed</Text>
      : <PrintScreen title={pager.state.pager.title} lines={pager.state.pager.lines} colors={colors} onClose={pager.close} />;
  }
  const instance = render(<Harness />);
  await waitFor(() => frameOf(instance).includes("print: shell"));
  await settle(200);
  instance.stdin.write("G");
  await waitFor(() => frameOf(instance).includes("out-99"));
  instance.unmount();
});
