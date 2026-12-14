import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { EntryLine, entryTextOf } from "../src/tui/entries";
import { getThemeColors } from "../src/tui/theme";
import { displayWidth, renderTimeline, renderTimelineZones, type TimelineEntry, type TimelineView } from "../src/tui/timeline";

const status = { model: "anthropic/claude-sonnet-4", mode: "ask", costUsd: 0.0021 };
const prompt = "why did the ledger grow?";
const turn = (entries: TimelineEntry[]): TimelineView["turn"] => ({ id: "t", prompt, status: "done", entries });
const view = (entries: TimelineEntry[], expanded?: TimelineView["expanded"]): TimelineView => ({
  state: { kind: "done" },
  status,
  turn: turn(entries),
  ...(expanded === undefined ? {} : { expanded }),
});

describe("user bar and reasoning shape (F8, #870)", () => {
  test("the prompt carries the bar at column 0, not the old chevron", () => {
    const lines = renderTimeline(view([]), 80);
    // #915: a dim divider opens the turn, then the bar row.
    expect(lines[0]).toMatch(/^─+$/);
    expect(lines[1]).toBe(`▌ ${prompt}`);
    expect(lines[1]).not.toContain(">");
    expect(displayWidth("▌")).toBe(2);
    const wide = renderTimeline(view([]), 120);
    expect(wide[0]).toMatch(/^ {2}─+$/);
    expect(wide[1]).toBe(`  ▌ ${prompt}`);
  });

  test("the committed user entry uses the bar in text and Ink", () => {
    expect(entryTextOf({ kind: "user", text: "!bun test" })).toBe("▌ !bun test");
    const frame = render(<EntryLine entry={{ kind: "user", text: "!bun test" }} colors={getThemeColors("dark")} />).lastFrame() ?? "";
    expect(frame).toContain("▌ !bun test");
    expect(frame).not.toContain("> ");
  });

  test("expanded reasoning exposes only its body rows to the zone", () => {
    const zones = renderTimelineZones(view([{ kind: "reasoning", text: "step one\nstep two", durationMs: 3200 }], { reasoning: true }), 80);
    expect(zones.reasoning).toHaveLength(2);
    for (const index of zones.reasoning) expect(zones.timeline[index]).toContain("step");
    expect(zones.timeline[1]).toContain("▌");
  });

  test("collapsed or absent reasoning exposes no body rows and no placeholder", () => {
    const collapsed = renderTimelineZones(view([{ kind: "reasoning", text: "step one", durationMs: 3200 }]), 80);
    expect(collapsed.reasoning).toHaveLength(0);
    expect(collapsed.timeline.join("\n")).toContain("▸ reasoning");
    const absent = renderTimelineZones(view([{ kind: "answer", markdown: "done" }]), 80);
    expect(absent.reasoning).toHaveLength(0);
    expect(absent.timeline.join("\n")).not.toContain("reasoning");
  });

  test("the streaming answer keeps the reasoning rows for the tint", () => {
    const view: TimelineView = {
      state: { kind: "streaming", partial: "" },
      status,
      expanded: { reasoning: true },
      turn: turn([
        { kind: "reasoning", text: "step one\nstep two", durationMs: 3200 },
        { kind: "answer", markdown: "the answer" },
      ]),
    };
    const zones = renderTimelineZones(view, 80, undefined, true);
    expect(zones.reasoning).toHaveLength(2);
  });

  test("the bar keeps every rendered line within the terminal", () => {
    for (const width of [60, 80, 120]) {
      for (const line of renderTimeline(view([{ kind: "reasoning", text: "x", durationMs: 10 }], { reasoning: true }), width)) {
        expect(displayWidth(line), `@${width}`).toBeLessThanOrEqual(width);
      }
    }
  });

  test("a long prompt wraps in full — never clipped with … (#1002)", () => {
    const long = "uma linha de prompt deliberadamente longa para estourar quarenta colunas de largura";
    const lines = renderTimeline({ ...view([]), turn: { id: "t", prompt: long, status: "done", entries: [] } }, 40);
    const barRows = lines.filter((line) => line.trimStart().startsWith("▌"));
    // RED #1002: today the prompt is one clipped line with `…`; it must wrap instead.
    expect(barRows.length).toBeGreaterThan(1);
    for (const row of barRows) expect(displayWidth(row), `@40: ${row}`).toBeLessThanOrEqual(40);
    const rebuilt = barRows.map((row) => row.trimStart().replace(/^▌ /, "")).join(" ");
    expect(rebuilt).not.toContain("…");
    expect(rebuilt).toBe(long);
  });

  test("every prompt row honors the width contract even at degenerate widths 1-5 (#1002)", () => {
    const long = "prompt longo o suficiente para estourar qualquer largura mínima do terminal";
    for (const width of [1, 2, 3, 4, 5]) {
      const lines = renderTimeline({ ...view([]), turn: { id: "t", prompt: long, status: "done", entries: [] } }, width);
      for (const line of lines) {
        expect(displayWidth(line), `@${width}: ${line}`).toBeLessThanOrEqual(width);
      }
    }
  });

  test("a wide-glyph prompt at degenerate widths 1-5 terminates and honors the width (#1002)", () => {
    // At width 4 the wrap budget is 1 column and a CJK glyph never fits — wrapToRows
    // must make progress (fallback clip) instead of looping forever.
    const wide = `${String.fromCharCode(0x4e2d)}${String.fromCharCode(0x6587)} texto longo com acentos çãõ e … reticências`;
    for (const width of [1, 2, 3, 4, 5]) {
      const lines = renderTimeline({ ...view([]), turn: { id: "t", prompt: wide, status: "done", entries: [] } }, width);
      for (const line of lines) {
        expect(displayWidth(line), `@${width}: ${line}`).toBeLessThanOrEqual(width);
      }
    }
  });

  test("a secret split by a line break never reaches the wrapped prompt rows (#1002, I-03)", () => {
    // RED #1002: the wrap path used sanitizeBlockText, whose per-line pass misses a
    // token split across lines; the old one-line path redacted it via control-joining.
    const sk = ["s", "k", "-"].join(""); // built at runtime: GitGuardian scans literals
    const prompt = `antes\n${sk}abc\ndefghijklmnop\ndepois`;
    const lines = renderTimeline({ ...view([]), turn: { id: "t", prompt, status: "done", entries: [] } }, 40);
    const out = lines.join("\n");
    expect(out).not.toContain(`${sk}abc`);
    expect(out).not.toContain("defghijklmnop");
    expect(out).toContain("[REDACTED]");
    expect(out).toContain("antes");
  });

  test("long-fragment and JWT secrets split by a line break never reach the wrapped prompt rows (#1002, I-03)", () => {
    // RED #1002: >=8-char first fragment and split JWT leak on the wrap path; the
    // old one-line path (sanitizeOneLine, control-joined) redacted both whole.
    const sk = ["s", "k", "-"].join(""); // runtime-built (G6)
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJlLWRlLXRlc3Rl"].join(".");
    const [h, p, sig] = jwt.split(".");
    for (const prompt of [`antes\n${sk}abcdefgh\nijklmnopqrst\ndepois`, `antes\n${h}\n.${p}.${sig}\ndepois`]) {
      const lines = renderTimeline({ ...view([]), turn: { id: "t", prompt, status: "done", entries: [] } }, 40);
      const out = lines.join("\n");
      expect(out).not.toContain(`${sk}abcdefgh`);
      expect(out).not.toContain("ijklmnopqrst");
      expect(out).not.toContain(h);
      expect(out).not.toContain(p);
      expect(out).toContain("[REDACTED]");
      expect(out).toContain("antes");
    }
  });

  test("a secret split by a line break with invisible marks never reaches the wrapped prompt rows (#1002, I-03)", () => {
    // RED #1002: NUL/VT/RLO/U+2028/lone-\r at the split used to defeat the cross-line
    // mask, leaking the continuation row (main's sanitizeOneLine glued them first).
    const sk = ["s", "k", "-"].join(""); // runtime-built (G6)
    const nul = String.fromCharCode(0);
    const rlo = String.fromCharCode(0x202e);
    const ls = String.fromCharCode(0x2028);
    const cr = String.fromCharCode(0x0d);
    const tail = "ijklmnopqrst";
    const prompts = [
      `antes\n${sk}${nul}abcdefgh\n${tail}\ndepois`,
      `antes\n${sk}${rlo}abcdefgh\n${tail}\ndepois`,
      `antes${ls}${sk}abcdefgh${ls}${tail}${ls}depois`,
      `antes${cr}${sk}abcdefgh${cr}${tail}${cr}depois`,
    ];
    for (const prompt of prompts) {
      const lines = renderTimeline({ ...view([]), turn: { id: "t", prompt, status: "done", entries: [] } }, 40);
      const out = lines.join("\n");
      expect(out).not.toContain(tail);
      expect(out).not.toContain("abcdefgh");
      expect(out).toContain("[REDACTED]");
      expect(out).toContain("antes");
    }
  });

  test("a multi-line prompt renders every line under the bar, nothing dropped (#1002)", () => {
    const multi = "primeira linha do prompt\nsegunda linha do prompt\n\nquarta linha após o branco";
    const lines = renderTimeline({ ...view([]), turn: { id: "t", prompt: multi, status: "done", entries: [] } }, 80);
    const barRows = lines.filter((line) => line.trimStart().startsWith("▌"));
    expect(barRows.map((row) => row.trimEnd().replace(/^▌ ?/, ""))).toEqual([
      "primeira linha do prompt",
      "segunda linha do prompt",
      "",
      "quarta linha após o branco",
    ]);
    expect(lines.join("\n")).not.toContain("…");
  });
});
