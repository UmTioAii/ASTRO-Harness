import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { ConsentScreen, type ConsentKind } from "../src/tui/consent-screen";
import { createConsentBridge } from "../src/tui/consent-bridge";
import { TERMS_LINES } from "../src/terms";

async function press(kind: ConsentKind, input: string, extra: { report?: string } = {}): Promise<boolean | undefined> {
  let decision: boolean | undefined;
  const instance = render(
    <ConsentScreen kind={kind} theme="dark" cwd="/tmp/astro" {...extra} onDecision={(accept) => { decision = accept; }} />,
  );
  try {
    instance.stdin.write(input);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return decision;
  } finally {
    instance.unmount();
  }
}

describe("consent screen (F9, #875)", () => {
  test("terms: Enter accepts, space and any other key decline", async () => {
    expect(await press("terms", "\r")).toBe(true);
    expect(await press("terms", " ")).toBe(false);
    expect(await press("terms", "x")).toBe(false);
  });

  test("shell consent uses the same key contract", async () => {
    expect(await press("shell", "\r")).toBe(true);
    expect(await press("shell", " ")).toBe(false);
  });

  test("trust: only s/sim/y/yes trust; Enter and anything else deny", async () => {
    expect(await press("trust", "\r")).toBe(false);
    expect(await press("trust", "s")).toBe(true);
    expect(await press("trust", "y")).toBe(true);
    expect(await press("trust", "sim")).toBe(true);
    expect(await press("trust", "n")).toBe(false);
  });

  test("the terms text renders once from TERMS_LINES and the logo is present", () => {
    const instance = render(<ConsentScreen kind="terms" theme="dark" onDecision={() => undefined} />);
    try {
      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain(TERMS_LINES[0]!);
      expect(frame).toContain("▄");
    } finally {
      instance.unmount();
    }
  });

  test("the report mode closes on Enter", async () => {
    expect(await press("terms-report", "\r", { report: "accepted version 2" })).toBe(true);
  });

  test("trust: modified keys never grant; LF Enter accepts terms", async () => {
    expect(await press("trust", "\u0013")).toBe(false); // Ctrl-S
    expect(await press("trust", "\u0019")).toBe(false); // Ctrl-Y
    expect(await press("terms", "\n")).toBe(true); // a bare LF Enter
    expect(await press("terms", "\u001b\r")).toBe(false); // Option/Alt+Enter
  });

  test("the trust bridge queues the folder and resolves once", async () => {
    const bridge = createConsentBridge();
    const seen: Array<string | undefined> = [];
    bridge.subscribe((folder) => seen.push(folder));
    const pending = bridge.ask("/tmp/astro");
    expect(bridge.current()).toBe("/tmp/astro");
    bridge.answer(true);
    expect(await pending).toBe(true);
    expect(bridge.current()).toBeUndefined();
    expect(seen).toEqual([undefined, "/tmp/astro", undefined]);
  });
});
