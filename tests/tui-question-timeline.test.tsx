/**
 * #911 (RED): a question call opens one question at a time. While pending, each
 * question is ONE transcript line `question: <header> (pending)` — never the
 * full block (question text + every option). After the answer, the entry
 * resolves to one line `<header>` + `→ labels`, never the option list.
 *
 * Bridge, event mapping and pure renderer are the real ones: the harness only
 * replicates the `onEvent` mapping that `src/tui/turn.ts` applies to the live
 * timeline (#838), so the test exercises the exact production path.
 */
import { describe, expect, test } from "bun:test";
import {
  createQuestionBridge,
  type QuestionAnswer,
  type QuestionBridge,
  type QuestionBridgeEvent,
} from "../src/tui/question-bridge";
import { TimelineTurnStore } from "../src/tui/timeline-store";
import { renderTimeline } from "../src/tui/timeline";
import type { QuestionRequest } from "../src/tools/question";

const status = { model: "anthropic/claude-sonnet-4", mode: "ask", costUsd: 0.0021 };
const at = "2026-12-11T12:00:00.000Z";

/** Three questions in one call; the header mirrors the id so lines are easy to assert. */
const threeQuestions = (): QuestionRequest[] => [
  { id: "q0", header: "H0", question: "first?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
  { id: "q1", header: "H1", question: "second?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
  { id: "q2", header: "H2", question: "third?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
];

interface Harness {
  bridge: QuestionBridge;
  events: string[];
  promise: Promise<QuestionAnswer[]>;
  lines(): string[];
  answer(choice: readonly string[]): void;
}

/** A live turn wired to the bridge exactly like `src/tui/turn.ts` does (#838). */
function openCall(): Harness {
  const bridge = createQuestionBridge();
  const store = new TimelineTurnStore("turn-911", "ask three things");
  const events: string[] = [];
  bridge.onEvent((event: QuestionBridgeEvent) => {
    events.push(`${event.kind}:${event.question.id}`);
    if (event.kind === "question") {
      store.apply({
        kind: "question", turnId: store.id, id: event.question.id,
        header: event.question.header, question: event.question.question,
        options: event.question.options, multiple: event.question.multiple, at,
      });
    } else {
      store.apply({
        kind: "question.end", turnId: store.id, id: event.question.id,
        answer: [...event.answer.choice, ...(event.answer.text.trim() === "" ? [] : [event.answer.text])], at,
      });
    }
  });
  const promise = bridge.ask(threeQuestions());
  void promise.catch(() => undefined); // a failed assertion must never leave a dangling rejection
  return {
    bridge,
    events,
    promise,
    lines: () => renderTimeline(store.view({ kind: "thinking", elapsedMs: 0 }, status), 120),
    answer: (choice) => { bridge.current()?.resolve({ choice, text: "" }); },
  };
}

/** Bounded race: a promise that never settles fails the test instead of hanging it. */
function withStall<T>(promise: Promise<T>, stallMs = 3_000): Promise<T | { stalled: true }> {
  return Promise.race([
    promise,
    new Promise<{ stalled: true }>((resolve) => { setTimeout(() => resolve({ stalled: true }), stallMs); }),
  ]);
}

const started = (events: readonly string[]): string[] => events.filter((event) => event.startsWith("question:"));
const ended = (events: readonly string[]): string[] => events.filter((event) => event.startsWith("question.end:"));
/** A rendered option-list row (`1 · a`) — a question entry must never contain one. */
const optionRow = (line: string): boolean => /^\s*\d+ · /.test(line);

describe("question call opens one question at a time (#911)", () => {
  test("the bridge emits `question` when a question becomes current, not all at ask()", () => {
    const { events, answer } = openCall();
    // Only q0 is current while the call is pending; q1/q2 open as the previous one resolves.
    expect(started(events)).toEqual(["question:q0"]);
    answer(["a"]);
    expect(started(events)).toEqual(["question:q0", "question:q1"]);
    expect(ended(events)).toEqual(["question.end:q0"]);
    answer(["b"]);
    expect(started(events)).toEqual(["question:q0", "question:q1", "question:q2"]);
    expect(ended(events)).toEqual(["question.end:q0", "question.end:q1"]);
    answer(["a"]);
    expect(ended(events)).toEqual(["question.end:q0", "question.end:q1", "question.end:q2"]);
  }, 90_000);

  test("while pending, the transcript shows ONE line per question — `question: <header> (pending)` — and no option list", () => {
    const { lines, answer } = openCall();
    const pending = (header: string): string[] => lines().filter((line) => line.includes(`question: ${header} (pending)`));
    // q0 current: exactly one pending line in the whole transcript, and it is q0's.
    expect(pending("H0")).toHaveLength(1);
    expect(lines().filter((line) => line.includes("(pending)"))).toHaveLength(1);
    expect(lines().some((line) => line.includes("H1") || line.includes("H2"))).toBe(false);
    // The pending entry is a single line: no question text, no numbered options, no `unanswered`.
    expect(lines().some((line) => line.includes("first?"))).toBe(false);
    expect(lines().some(optionRow)).toBe(false);
    expect(lines().some((line) => line.includes("unanswered"))).toBe(false);
    // q1 becomes current only after q0 is answered; q0's pending line is gone.
    answer(["a"]);
    expect(pending("H0")).toHaveLength(0);
    expect(pending("H1")).toHaveLength(1);
    expect(lines().filter((line) => line.includes("(pending)"))).toHaveLength(1);
    answer(["b"]);
    expect(pending("H2")).toHaveLength(1);
    expect(lines().filter((line) => line.includes("(pending)"))).toHaveLength(1);
    answer(["a"]);
    expect(lines().some((line) => line.includes("(pending)"))).toBe(false);
  }, 90_000);

  test("after answering, the transcript holds 3 resolved lines — one `header` + `→ labels` per question — and never the option list", async () => {
    const { lines, answer, promise } = openCall();
    answer(["a"]);
    answer(["b"]);
    answer(["a"]);
    const outcome = await withStall(promise);
    expect("stalled" in outcome).toBe(false);
    if ("stalled" in outcome) return;
    expect(outcome.map((answer) => answer.choice)).toEqual([["a"], ["b"], ["a"]]);
    const all = lines();
    // One resolved line per question: the header and the `→ labels` share that single line.
    const resolved = all.filter((line) => line.includes("→"));
    expect(resolved).toHaveLength(3);
    for (const [header, label] of [["H0", "a"], ["H1", "b"], ["H2", "a"]] as const) {
      const headerLines = all.filter((line) => line.includes(header));
      expect(headerLines).toHaveLength(1);
      expect(headerLines[0]).toContain(`→ ${label}`);
    }
    // No pending marker, no option list, no question body anywhere in the transcript.
    expect(all.some((line) => line.includes("(pending)"))).toBe(false);
    expect(all.some(optionRow)).toBe(false);
    expect(all.some((line) => line.includes("first?") || line.includes("second?") || line.includes("third?"))).toBe(false);
  }, 90_000);
});
