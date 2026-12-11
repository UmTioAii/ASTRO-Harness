import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { Text } from "ink";
import { useEffect } from "react";
import type { Entry } from "../src/tui/commands";
import { PrintScreen } from "../src/tui/print-screen";
import { getThemeColors } from "../src/tui/theme";
import { usePager, withoutPromptBar } from "../src/tui/use-pager";
import { displayWidth } from "../src/tui/viewport";

const colors = getThemeColors("dark");
const frameOf = (instance: ReturnType<typeof render>): string => instance.lastFrame() ?? "";
const rowsOf = (instance: ReturnType<typeof render>): number => frameOf(instance).split("\n").length;
const widest = (instance: ReturnType<typeof render>): number =>
  Math.max(...frameOf(instance).split("\n").map((line) => displayWidth(line)));
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

test("the pager caps the frame, clips long lines and scrolls one line at a time (#928)", async () => {
  const lines = Array.from({ length: 100 }, (_, index) => `${index}:${"y".repeat(300)}`);
  const instance = render(<PrintScreen title="report" lines={lines} colors={colors} onClose={() => undefined} />);
  expect(rowsOf(instance)).toBeLessThanOrEqual(24);
  expect(widest(instance)).toBeLessThanOrEqual(104);
  expect(frameOf(instance)).toContain("0:");
  instance.stdin.write("j");
  await settle();
  expect(frameOf(instance)).toContain("1:");
  instance.stdin.write("G");
  await settle();
  expect(frameOf(instance)).toContain("99:");
  instance.stdin.write("g");
  await settle();
  expect(frameOf(instance)).toContain("0:");
  instance.unmount();
});

test("the pager drops the transcript user bar from a timeline entry (#928)", () => {
  expect(withoutPromptBar("▌ my secret prompt\nanswer body")).toBe("answer body");
  expect(withoutPromptBar("answer body")).toBe("answer body");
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
  await settle();
  instance.stdin.write("G");
  await settle();
  expect(frameOf(instance)).toContain("out-99");
  instance.unmount();
});
