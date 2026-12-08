import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { createSetupBridge, SetupScreen } from "../src/tui/setup-screen";
import { getThemeColors } from "../src/tui/theme";

const colors = getThemeColors("dark");

type Rendered = ReturnType<typeof render>;

/** Ink attaches the stdin `readable` reader in an effect; a write before it is lost. */
async function waitForInput(instance: Rendered, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (instance.stdin.listenerCount("readable") === 0) {
    if (Date.now() - start > timeoutMs) throw new Error("stdin reader never attached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Wait for a rendered frame instead of a fixed sleep, so a slow CI cannot race the input. */
async function waitForFrame(
  instance: Rendered,
  predicate: (frame: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const start = Date.now();
  for (;;) {
    const frame = instance.lastFrame() ?? "";
    if (predicate(frame)) return frame;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`frame never matched; last frame: ${JSON.stringify(frame)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("read resolves the typed line and renders the prompt", async () => {
  const bridge = createSetupBridge();
  const instance = render(<SetupScreen bridge={bridge} colors={colors} />);
  try {
    const pending = bridge.read("provider name: ");
    await waitForInput(instance);
    await waitForFrame(instance, (frame) => frame.includes("provider name:"));
    instance.stdin.write("abc");
    await waitForFrame(instance, (frame) => frame.includes("abc"));
    instance.stdin.write("\r");
    expect(await pending).toBe("abc");
  } finally {
    instance.unmount();
  }
});

test("secret input is masked and never reaches the frame or history", async () => {
  const bridge = createSetupBridge();
  const instance = render(<SetupScreen bridge={bridge} colors={colors} />);
  try {
    const secret = "sk-secret-value";
    const pending = bridge.read("key: ", { secret: true });
    await waitForInput(instance);
    await waitForFrame(instance, (frame) => frame.includes("key: "));
    instance.stdin.write(secret);
    const frame = await waitForFrame(instance, (value) => value.includes("*".repeat(secret.length)));
    expect(frame).not.toContain(secret);
    instance.stdin.write("\r");
    expect(await pending).toBe(secret);
    expect(bridge.history().join("\n")).not.toContain(secret);
  } finally {
    instance.unmount();
  }
});

test("write appends a line and select returns the cursor index", async () => {
  const bridge = createSetupBridge();
  const instance = render(<SetupScreen bridge={bridge} colors={colors} />);
  try {
    bridge.write("chosen: default");
    await waitForFrame(instance, (frame) => frame.includes("chosen: default"));
    const pending = bridge.select?.("profile:", ["default", "control"]) ?? Promise.resolve(null);
    await waitForInput(instance);
    await waitForFrame(instance, (frame) => frame.includes("profile:"));
    instance.stdin.write("\u001B[B");
    await waitForFrame(instance, (frame) => frame.includes("> control"));
    instance.stdin.write("\r");
    expect(await pending).toBe(1);
  } finally {
    instance.unmount();
  }
});

test("escape cancels a read", async () => {
  const bridge = createSetupBridge();
  const instance = render(<SetupScreen bridge={bridge} colors={colors} />);
  try {
    const pending = bridge.read("name: ");
    await waitForInput(instance);
    instance.stdin.write("\u001B");
    expect(await pending).toBeNull();
  } finally {
    instance.unmount();
  }
});
