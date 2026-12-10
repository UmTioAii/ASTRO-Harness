/**
 * #908 (RED): in a long session the history window and the committed `<Static>`
 * must agree — no entry skipped, none reprinted, and the `… N earlier messages`
 * marker counting exactly the hidden entries.
 *
 * Scenario (HISTORY_LIMIT = 200): render 250 entries (welcome + 124 turns × 2
 * entries + 1 command entry), then append 3 more. The marker must read
 * `… 50 earlier messages` at 250 entries and `… 53 earlier messages` after the
 * append, every entry must be printed exactly once, and the marker must be the
 * first item of the `<Static>` — part of the printed transcript, ahead of the
 * entries appended after the window overflowed. Today the marker is a dynamic
 * sibling of `<Static>`, so in every frame it renders after all static lines.
 */
import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiApp, WELCOME } from "../src/tui/app";
import { HISTORY_LIMIT } from "../src/tui/history";
import { waitFor } from "./helpers/wait";

const at = "2026-12-10T12:00:00.000Z";

function result(final: string) {
  return {
    final, model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
    contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false,
  };
}

function fakeSession() {
  return {
    model: "p/m1",
    async send(prompt: string) { return result(`eco:${prompt}`); },
    compact: async () => "unused",
    clear: () => Promise.resolve(),
    resume: () => Promise.resolve(),
    setModel(ref: string) { this.model = ref; return ref; },
    listModels: () => ["p/m1"],
    providerName: () => "p",
    permissionMode: () => "ask" as const,
    snapshot: () => ({
      id: "s1", startedAt: at, model: "p/m1", messages: [], turns: 0,
      tokensIn: 10, tokensOut: 5, costUsd: 0.001,
    }),
  };
}

const normalize = (frame: string): string => frame.replace(/\s+/g, " ");
const frameHas = (instance: ReturnType<typeof render>, text: string): boolean =>
  normalize(instance.lastFrame() ?? "").includes(text);

/** Every `… N earlier messages` count present in the frame. */
function markerCounts(frame: string): number[] {
  return [...normalize(frame).matchAll(/… (\d+) earlier messages/g)].map((m) => Number(m[1]));
}

/** Copies of `needle` in the frame, ignoring the wrapping the composer box may introduce. */
function copies(frame: string, needle: string): number {
  return normalize(frame).split(needle).length - 1;
}

function press(instance: ReturnType<typeof render>, text: string): void {
  instance.stdin.write(text);
  instance.stdin.write("\r");
}

// welcome + 124 turns × (timeline + assistant) + 1 command entry = 250 entries
const TURNS = 124;
const COMMANDS = ["/zzq0", "/zzq1", "/zzq2", "/zzq3"];
const TOTAL = 1 + TURNS * 2 + 1; // 250 entries after the first command
const APPENDED = COMMANDS.slice(1); // 3 entries appended past the window

test("250-entry history: window and <Static> in sync, marker 50 then 53, marker as first Static item (#908)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "astro-tui-history-window-"));
  const instance = render(<TuiApp session={fakeSession() as never} cwd={cwd} streamThrottleMs={0} />);
  try {
    await waitFor(() => frameHas(instance, WELCOME), "welcome committed");

    // Render 250 entries.
    for (let i = 1; i <= TURNS; i++) {
      press(instance, `m${i}z`);
      await waitFor(() => frameHas(instance, `eco:m${i}z`), `turn m${i}z committed`);
    }
    press(instance, COMMANDS[0]!);
    await waitFor(() => frameHas(instance, `unknown command: ${COMMANDS[0]}`), "first command committed");

    // HISTORY_LIMIT = 200: 250 entries -> exactly 50 hidden, no drift.
    const hidden = TOTAL - HISTORY_LIMIT; // 50
    await waitFor(() => frameHas(instance, `… ${hidden} earlier messages`), `marker ${hidden}`);
    expect(markerCounts(instance.lastFrame() ?? "")).toEqual([hidden]);

    // Append 3 entries -> 253 total -> exactly 53 hidden.
    for (const cmd of APPENDED) {
      press(instance, cmd);
      await waitFor(() => frameHas(instance, `unknown command: ${cmd}`), `command ${cmd} committed`);
    }
    const hiddenAfter = TOTAL + APPENDED.length - HISTORY_LIMIT; // 53
    await waitFor(() => frameHas(instance, `… ${hiddenAfter} earlier messages`), `marker ${hiddenAfter}`);
    const last = instance.lastFrame() ?? "";
    expect(markerCounts(last)).toEqual([hiddenAfter]);

    // No skip, no duplicate: every entry of the session was printed exactly once.
    const texts = [
      WELCOME,
      ...Array.from({ length: TURNS }, (_, i) => `eco:m${i + 1}z`),
      ...COMMANDS.map((cmd) => `unknown command: ${cmd} (see /help)`),
    ];
    for (const text of texts) {
      expect(copies(last, text), `printed exactly once in the final frame: ${text}`).toBe(1);
    }

    // No reprint: no captured frame ever carried two copies of an entry.
    const sampled = [WELCOME, texts[1]!, texts[TURNS]!, ...COMMANDS.map((cmd) => `unknown command: ${cmd} (see /help)`)];
    for (const frame of instance.frames) {
      for (const text of sampled) {
        const count = copies(frame, text);
        if (count > 1) throw new Error(`reprinted in a captured frame: "${text}" x${count}`);
      }
    }

    // The marker is the first item of the <Static>: it belongs to the printed
    // transcript, ahead of the entries appended after the window overflowed.
    // As a dynamic sibling it renders after every static line instead.
    const flat = normalize(last);
    const markerAt = flat.indexOf(`… ${hiddenAfter} earlier messages`);
    const lastEntryAt = flat.indexOf(`unknown command: ${APPENDED[2]}`);
    expect(markerAt).toBeGreaterThanOrEqual(0);
    expect(lastEntryAt).toBeGreaterThanOrEqual(0);
    expect(markerAt).toBeLessThan(lastEntryAt);
  } finally {
    instance.unmount();
  }
}, 20_000);
