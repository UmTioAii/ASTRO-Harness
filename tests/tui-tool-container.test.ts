import { describe, expect, test } from "bun:test";
import { displayWidth, renderTimeline, renderTimelineZones, timelineLayout, type TimelineEntry, type TimelineView } from "../src/tui/timeline";

const status = { model: "anthropic/claude-sonnet-4", mode: "ask", costUsd: 0.0021 };

function tool(over: Partial<Extract<TimelineEntry, { kind: "tool" }>> = {}): TimelineEntry {
  return {
    kind: "tool",
    callId: "call-1",
    name: "run_command",
    arguments: '{"command":"bun test"}',
    status: "ok",
    durationMs: 420,
    ...over,
  };
}

function view(entries: TimelineEntry[], results: Record<string, string> = {}, expanded?: TimelineView["expanded"]): TimelineView {
  return {
    state: { kind: "done" },
    status,
    results,
    ...(expanded === undefined ? {} : { expanded }),
    turn: { id: "turn-1", prompt: "why did the ledger grow?", status: "done", entries },
  };
}

function frame(entries: TimelineEntry[], results: Record<string, string> = {}, expanded?: TimelineView["expanded"], width = 80): string {
  return renderTimeline(view(entries, results, expanded), width).join("\n");
}

const body = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`).join("\n");

describe("tool container (F7, #849)", () => {
  test("run_command, write_file and edit render inside a rounded container", () => {
    const cases: Array<[string, string]> = [
      ["run_command", '{"command":"bun test"}'],
      ["write_file", '{"path":"src/a.ts"}'],
      ["edit", '{"path":"src/a.ts","diff":"@@ -1 +1 @@\\n-old\\n+new"}'],
    ];
    for (const [name, args] of cases) {
      const text = frame([tool({ name, arguments: args })]);
      expect(text, name).toContain("╭");
      expect(text, name).toContain("╰");
      expect(text, name).toContain("│");
    }
  });

  test("read tools stay one line and carry no container", () => {
    const text = frame([tool({ name: "read_file", arguments: '{"path":"src/a.ts"}' })], { "call-1": "body" });
    expect(text).toContain("✓ read_file src/a.ts · 420ms");
    expect(text).not.toContain("╭");
  });

  test("a 200-character command renders whole and wrapped, never clipped", () => {
    const command = `bun test --filter ${"x".repeat(150)}`;
    const text = frame([tool({ arguments: JSON.stringify({ command }) })]);
    const header = text
      .split("\n")
      .filter((line) => line.includes("│"))
      .map((line) => line.replace(/│/g, "").trim())
      .join("");
    expect(header.replace(/\s+/g, "")).toContain(command.replace(/\s+/g, ""));
    expect(text).not.toContain("…");
  });

  test("the header ends with the status and the duration in the 80+ band", () => {
    expect(frame([tool()])).toMatch(/· ✓ 420ms/);
    const narrow = frame([tool()], {}, undefined, 60);
    expect(narrow).toMatch(/· ✓/);
    expect(narrow).not.toContain("420ms");
  });

  test("a tool without a stored result renders header rows only", () => {
    const lines = renderTimeline(view([tool()]), 80);
    const box = lines.filter((line) => /[╭│╰]/.test(line));
    expect(box).toHaveLength(3);
  });

  test("a 500-line body keeps the last six rows behind one marker", () => {
    const text = frame([tool()], { "call-1": body });
    expect(text).toContain("… 494 lines above");
    expect(text).toMatch(/\bline 495\b/);
    expect(text).toMatch(/\bline 500\b/);
    expect(text).not.toMatch(/\bline 49[0-4]\b/);
  });

  test("the expansion key shows the whole body", () => {
    const text = frame([tool()], { "call-1": body }, { tools: true });
    expect(text).toMatch(/\bline 1\b/);
    expect(text).toMatch(/\bline 500\b/);
    expect(text).not.toContain("lines above");
  });

  test("a secret spanning lines is redacted before display (I-03)", () => {
    const header = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
    const footer = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
    const secret = "MIIEowIBAAKCAQEA7teste";
    const text = frame([tool()], { "call-1": `before\n${header}\n${secret}\n${footer}\nafter` }, { tools: true });
    expect(text).not.toContain(secret);
    expect(text).toContain("[REDACTED]");
  });

  test("every border row keeps one display width and no line exceeds the terminal", () => {
    for (const width of [60, 80, 120]) {
      const lines = renderTimeline(view([tool()], { "call-1": body }), width);
      const box = lines.filter((line) => /[╭│╰]/.test(line)).map(displayWidth);
      expect(new Set(box).size, `width ${width}`).toBe(1);
      expect(box[0], `width ${width}`).toBeLessThanOrEqual(width);
      const top = lines.find((line) => line.includes("╭"))!;
      expect(top.indexOf("╭")).toBe(timelineLayout(width).indent.length);
    }
    for (let width = 40; width <= 200; width++) {
      for (const line of renderTimeline(view([tool()], { "call-1": body }), width)) {
        expect(displayWidth(line), `@${width}: ${line}`).toBeLessThanOrEqual(width);
      }
    }
  });

  test("the live-area cap keeps a failed tool header (I-11, #726)", () => {
    const failed = view([tool({ status: "failed", durationMs: 120 })], { "call-1": body });
    const text = renderTimelineZones(failed, 80, 4).timeline.join("\n");
    expect(text).toContain("$ bun test · ✗");
    expect(text).toContain("lines above");
  });
});
