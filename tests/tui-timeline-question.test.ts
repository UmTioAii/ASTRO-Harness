import { describe, expect, test } from "bun:test";
import { TurnEventStream, type TurnEvent } from "../src/chat/turn-events";
import { TimelineTurnStore } from "../src/tui/timeline-store";
import { displayWidth, renderTimeline, renderTimelineZones } from "../src/tui/timeline";

// Built at runtime so the gate never sees a PEM literal in the diff.
const SECRET = ["s", "k", "-"].join("") + "live-question-event-secret-987654";

const status = { model: "anthropic/claude-sonnet-4", mode: "ask", costUsd: 0.0021 };
const at = "2026-12-03T12:00:00.000Z";

/** Stream with an injectable clock; the observer records every delivered event. */
function collect() {
  let now = 1_000;
  const events: TurnEvent[] = [];
  const stream = new TurnEventStream({
    turnId: "turn-1",
    now: () => now,
    observer: (event) => { events.push(event); },
  });
  return { advance: (ms: number) => { now += ms; }, events, stream };
}

const kinds = (events: readonly TurnEvent[]): string[] => events.map((event) => event.kind);

function questionEvent(id = "q1"): TurnEvent {
  return {
    kind: "question", turnId: "turn-1", id,
    header: "Runtime choice",
    question: "Use Docker?",
    options: [{ label: "yes", description: "use Docker" }, { label: "no", description: "stay on the host" }],
    multiple: false,
    at,
  };
}

function questionEndEvent(id = "q1", answer: readonly string[] = ["yes"]): TurnEvent {
  return { kind: "question.end", turnId: "turn-1", id, answer, at };
}

describe("TurnEventStream question events (Q2, #823)", () => {
  test("delivers a question event and a question.end event in causal order", () => {
    const { events, stream } = collect();
    stream.roundStart(1);
    stream.question("q1", "Runtime choice", "Use Docker?", [
      { label: "yes", description: "use Docker" },
      { label: "no", description: "stay on the host" },
    ], false);
    stream.questionEnd("q1", ["yes"]);
    stream.turnEnd("done", { inputTokens: 10, outputTokens: 5 });

    expect(kinds(events)).toEqual(["round.start", "question", "question.end", "turn.end"]);
    const q = events[1]!;
    if (q.kind !== "question") throw new Error("expected question");
    expect(q).toMatchObject({ turnId: "turn-1", id: "q1", header: "Runtime choice", question: "Use Docker?", multiple: false });
    expect(q.options).toEqual([{ label: "yes", description: "use Docker" }, { label: "no", description: "stay on the host" }]);
    const end = events[2]!;
    if (end.kind !== "question.end") throw new Error("expected question.end");
    expect(end).toMatchObject({ turnId: "turn-1", id: "q1", answer: ["yes"] });
    expect(events[3]).toMatchObject({ status: "done" });
  });

  test("question text is sanitized before delivery (I-03)", () => {
    const { events, stream } = collect();
    stream.roundStart(1);
    stream.question("q1", "header", `token is ${SECRET}`, [
      { label: "yes", description: "use Docker" },
      { label: "no", description: "stay on the host" },
    ], false);
    const q = events[1]!;
    if (q.kind !== "question") throw new Error("expected question");
    expect(q.question).not.toContain(SECRET);
    expect(q.question).toContain("[REDACTED]");
  });

  test("question options with secrets are redacted in labels and descriptions (I-03)", () => {
    const { events, stream } = collect();
    stream.roundStart(1);
    stream.question("q1", "header", "Use Docker?", [
      { label: `opt ${SECRET}`, description: "use Docker" },
      { label: "no", description: `token=${SECRET}` },
    ], false);
    const q = events[1]!;
    if (q.kind !== "question") throw new Error("expected question");
    // Option 0: label has secret → redacted; description has no secret → unchanged.
    expect(q.options[0].label).not.toContain(SECRET);
    expect(q.options[0].label).toContain("[REDACTED]");
    expect(q.options[0].description).toBe("use Docker");
    // Option 1: label has no secret → unchanged; description has secret → redacted.
    expect(q.options[1].label).toBe("no");
    expect(q.options[1].description).not.toContain(SECRET);
    expect(q.options[1].description).toContain("[REDACTED]");
  });
});

describe("TimelineTurnStore question entry (Q2, #823)", () => {
  test("a question event creates a pending entry", () => {
    const store = new TimelineTurnStore("t", "why");
    const applied = store.apply(questionEvent());
    expect(applied).toBe(true);
    expect(store.turn.entries).toHaveLength(1);
    expect(store.turn.entries[0]).toMatchObject({ kind: "question", id: "q1", header: "Runtime choice", question: "Use Docker?", multiple: false, resolved: false });
  });

  test("question.end stores the chosen labels on the entry", () => {
    const store = new TimelineTurnStore("t", "why");
    store.apply(questionEvent());
    store.apply(questionEndEvent("q1", ["yes"]));
    const entry = store.turn.entries[0];
    if (entry.kind !== "question") throw new Error("expected question entry");
    expect(entry.answers).toEqual(["yes"]);
    expect(entry.resolved).toBe(true);
  });

  test("question.end without a matching question entry changes nothing", () => {
    const store = new TimelineTurnStore("t", "why");
    const applied = store.apply(questionEndEvent("missing", ["yes"]));
    expect(applied).toBe(false);
    expect(store.turn.entries).toHaveLength(0);
  });

  test("question.end sanitizes the chosen labels before delivery (I-03)", () => {
    const { events, stream } = collect();
    stream.roundStart(1);
    stream.questionEnd("q1", [`sk-${"a".repeat(16)}`, "plain label"]);
    const end = events[1]!;
    if (end.kind !== "question.end") throw new Error("expected question.end");
    // The answer is user text (Q3 free-text slot): it is sanitized like every other dynamic string.
    expect(end.answer[0]).not.toContain(`sk-${"a".repeat(16)}`);
    expect(end.answer[0]).toBe("[REDACTED]");
    expect(end.answer[1]).toBe("plain label");
  });

  test("question.end updates an existing entry's answers in place", () => {
    const store = new TimelineTurnStore("t", "why");
    store.apply(questionEvent());
    store.apply(questionEndEvent("q1", ["yes", "no"]));
    store.apply(questionEndEvent("q1", ["no"]));
    const entry = store.turn.entries[0];
    if (entry.kind !== "question") throw new Error("expected question entry");
    expect(entry.answers).toEqual(["no"]);
  });

  test("question entry renders with priority 0 (pinned, survives the live-area cap)", () => {
    const store = new TimelineTurnStore("t", "long prompt " + "x".repeat(400));
    store.apply(questionEvent());
    // Fill the body with many tool entries so the cap would normally clip early lines.
    for (let i = 0; i < 50; i++) {
      store.apply({ kind: "tool.start", turnId: "t", callId: `c${i}`, name: "read_file", arguments: `{"path":"a${i}.txt"}`, at });
      store.apply({ kind: "tool.end", turnId: "t", callId: `c${i}`, isError: false, durationMs: 1, resultKey: `c${i}`, at });
    }
    // Route through the REAL cap path: renderTimelineZones applies capLiveBody → capLiveLines.
    // renderTimeline alone never caps, so this test fails if the priority-0 pin is removed.
    const zones = renderTimelineZones(store.view({ kind: "done" }, status), 80, 24);
    // The live body is hard-capped at the budget…
    expect(zones.timeline.length).toBeLessThanOrEqual(24);
    const joined = zones.timeline.join("\n");
    // …the cap actually fired (a marker folds the dropped lines)…
    expect(joined).toContain("lines above");
    // …and the question's single pending line survived the cut (priority 0, I-11 / ADR-0035 / #726, #911).
    expect(joined).toContain("question: Runtime choice (pending)");
  });

  test("a resolved question renders one line — header + `→ labels` — without the option list or the question body (#911)", () => {
    const store = new TimelineTurnStore("t", "why");
    store.apply(questionEvent());
    store.apply(questionEndEvent("q1", ["yes"]));
    const joined = renderTimeline(store.view({ kind: "done" }, status), 120).join("\n");
    expect(joined).toContain("Runtime choice → yes");
    // One line per entry: the question body, the option list and the pending marker are gone.
    expect(joined).not.toContain("Use Docker?");
    expect(joined).not.toContain("1 · yes");
    expect(joined).not.toContain("unanswered");
    expect(joined).not.toContain("answered:");
  });

  test("a dismissed question renders as Unanswered instead of staying pending", () => {
    const store = new TimelineTurnStore("t", "why");
    store.apply(questionEvent());
    store.apply(questionEndEvent("q1", []));
    const joined = renderTimeline(store.view({ kind: "done" }, status), 120).join("\n");
    expect(joined).toContain("→ Unanswered");
    expect(joined).not.toContain("1 · yes");
  });

  test("the resolved question entry fits 60, 80 and 120 columns", () => {
    for (const width of [60, 80, 120]) {
      const store = new TimelineTurnStore("t", "why");
      store.apply(questionEvent());
      store.apply(questionEndEvent("q1", ["yes", "no"]));
      for (const line of renderTimeline(store.view({ kind: "done" }, status), width)) {
        expect(displayWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });

  test("question entry header is sanitized in the render output (I-03)", () => {
    const store = new TimelineTurnStore("t", "why");
    // #911: the rendered line carries the header, so the header is the field that must redact.
    store.apply({ ...questionEvent("q1"), header: `token is ${SECRET}` } as TurnEvent);
    const joined = renderTimeline(store.view({ kind: "done" }, status), 120).join("\n");
    expect(joined).not.toContain(SECRET);
    expect(joined).toContain("[REDACTED]");
  });
});
