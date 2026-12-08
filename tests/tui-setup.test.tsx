import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { createSetupBridge, SetupScreen } from "../src/tui/setup-screen";
import { getThemeColors } from "../src/tui/theme";

const colors = getThemeColors("dark");

test("read resolves the typed line and renders the prompt", async () => {
  const bridge = createSetupBridge();
  const instance = render(<SetupScreen bridge={bridge} colors={colors} />);
  try {
    const pending = bridge.read("provider name: ");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(instance.lastFrame()).toContain("provider name:");
    instance.stdin.write("abc");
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
    const pending = bridge.read("key: ", { secret: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    instance.stdin.write("sk-secret-value");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(instance.lastFrame()).not.toContain("sk-secret-value");
    expect(instance.lastFrame()).toContain("*");
    instance.stdin.write("\r");
    expect(await pending).toBe("sk-secret-value");
    expect(bridge.history().join("\n")).not.toContain("sk-secret-value");
  } finally {
    instance.unmount();
  }
});

test("write appends a line and select returns the cursor index", async () => {
  const bridge = createSetupBridge();
  const instance = render(<SetupScreen bridge={bridge} colors={colors} />);
  try {
    bridge.write("chosen: default");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(instance.lastFrame()).toContain("chosen: default");
    const pending = bridge.select?.("profile:", ["default", "control"]) ?? Promise.resolve(null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    instance.stdin.write("\u001B[B");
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
    instance.stdin.write("\u001B");
    expect(await pending).toBeNull();
  } finally {
    instance.unmount();
  }
});
