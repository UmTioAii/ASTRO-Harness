import { describe, expect, test } from "bun:test";
import { createQuestionBridge, QUESTION_DISMISSED_RESULT } from "../src/tui/question-bridge";
import type { QuestionRequest } from "../src/tools/question";
import type { AuditLike } from "../src/tools/types";

/** One bridge question; the header mirrors the id so events are easy to assert. */
const q = (id: string, question: string): QuestionRequest => ({
  id,
  header: id,
  question,
  options: [{ label: "a", description: "x" }, { label: "b", description: "y" }],
  multiple: false,
});

interface CapturedEvent {
  run: string;
  agent?: string;
  tipo: string;
  payload?: Record<string, unknown>;
}

/** In-memory auditor: records every append so the test can assert the audit trail (I-04). */
function capture(): { audit: AuditLike; events: CapturedEvent[] } {
  const events: CapturedEvent[] = [];
  const audit: AuditLike = {
    append: (event) => {
      events.push(event as CapturedEvent);
      return event;
    },
  };
  return { audit, events };
}

/** Bounded race: a promise that never settles must fail the test, not hang it. */
function withStall<T>(promise: Promise<T>, stallMs = 3_000): Promise<T | { stalled: true }> {
  return Promise.race([
    promise,
    new Promise<{ stalled: true }>((resolve) => {
      setTimeout(() => resolve({ stalled: true }), stallMs);
    }),
  ]);
}

describe("question bridge bounds (#910)", () => {
  test("the default timeoutMs is 600_000 when unset", () => {
    expect(createQuestionBridge().timeoutMs).toBe(600_000);
  });

  test("a small configured timeoutMs bounds the call: it resolves and audits question.timeout (I-04)", async () => {
    const { audit, events } = capture();
    const bridge = createQuestionBridge({ run: "r1", timeoutMs: 40, audit });
    expect(bridge.timeoutMs).toBe(40);
    const promise = bridge.ask([q("q0", "first?"), q("q1", "second?")]);
    const outcome = await withStall(promise);
    expect("stalled" in outcome).toBe(false);
    if ("stalled" in outcome) return;
    // The timeout resolves the whole call with the classified dismissal, one per question.
    expect(outcome).toEqual([QUESTION_DISMISSED_RESULT, QUESTION_DISMISSED_RESULT]);
    expect(bridge.current()).toBeUndefined();
    expect(events.map((event) => event.tipo)).toContain("question.timeout");
    const timeoutEvent = events.find((event) => event.tipo === "question.timeout");
    // I-03: the audit payload is metadata only — question text never reaches it.
    expect(JSON.stringify(timeoutEvent?.payload ?? {})).not.toContain("first?");
    expect(JSON.stringify(timeoutEvent?.payload ?? {})).not.toContain("second?");
  });

  test("esc dismissal closes the whole call and audits question.dismissed (I-04)", async () => {
    const { audit, events } = capture();
    const bridge = createQuestionBridge({ run: "r1", audit });
    const promise = bridge.ask([q("q0", "first?"), q("q1", "second?"), q("q2", "third?")]);
    bridge.dismiss();
    expect(await withStall(promise)).toEqual([
      QUESTION_DISMISSED_RESULT,
      QUESTION_DISMISSED_RESULT,
      QUESTION_DISMISSED_RESULT,
    ]);
    expect(bridge.current()).toBeUndefined();
    expect(events.map((event) => event.tipo)).toContain("question.dismissed");
    // I-03: metadata only — no question text in any audit payload.
    for (const event of events) {
      expect(JSON.stringify(event.payload ?? {})).not.toContain("first?");
      expect(JSON.stringify(event.payload ?? {})).not.toContain("third?");
    }
  });
});
