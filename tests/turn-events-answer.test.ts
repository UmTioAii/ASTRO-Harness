import { expect, test } from "bun:test";
import { TurnEventStream, type TurnEvent } from "../src/chat/turn-events";
import { TimelineTurnStore } from "../src/tui/timeline-store";

const at = "2026-12-01T12:00:00.000Z";

function openStream(): { stream: TurnEventStream; events: TurnEvent[] } {
  const events: TurnEvent[] = [];
  const stream = new TurnEventStream({
    turnId: "t1",
    observer: (event) => {
      events.push(event);
    },
    now: () => 0,
  });
  return { stream, events };
}

test("answer deltas reach the observer as answer.delta events (#729)", () => {
  const { stream, events } = openStream();
  stream.answerDelta("ol");
  stream.answerDelta("á");
  const answers = events.filter((event) => event.kind === "answer.delta");
  expect(answers).toHaveLength(2);
  expect(answers.map((event) => (event.kind === "answer.delta" ? event.text : ""))).toEqual(["ol", "á"]);
});

test("a secret split across answer deltas is not emitted raw (#729, I-03)", () => {
  const { stream, events } = openStream();
  // A 64-hex credential split in two chunks: the holdback keeps the tail until the whole
  // secret can be recognized, so no event carries a partial credential.
  const secret = "a".repeat(64);
  stream.answerDelta(`token ${secret.slice(0, 32)}`);
  stream.answerDelta(`${secret.slice(32)}\n`);
  const text = events.filter((event) => event.kind === "answer.delta").map((event) => (event.kind === "answer.delta" ? event.text : "")).join("");
  expect(text).not.toContain(secret);
  expect(text).toContain("[REDACTED]");
});

test("the store grows one live answer entry and drops it on commit (#729)", () => {
  const store = new TimelineTurnStore("t1", "oi");
  store.apply({ kind: "answer.delta", turnId: "t1", text: "eco:", at });
  store.apply({ kind: "answer.delta", turnId: "t1", text: "oi", at });
  const answers = store.turn.entries.filter((entry) => entry.kind === "answer");
  expect(answers).toHaveLength(1);
  expect(answers[0]).toEqual({ kind: "answer", markdown: "eco:oi" });
  // Committing drops the live copy: the caller commits the session's final answer, so
  // keeping the streamed one would print the answer twice.
  store.complete("done");
  expect(store.turn.entries.some((entry) => entry.kind === "answer")).toBe(false);
});

test("a round resets the live answer so the second completion starts clean (#729)", () => {
  const store = new TimelineTurnStore("t1", "oi");
  store.apply({ kind: "answer.delta", turnId: "t1", text: "primeiro", at });
  store.apply({ kind: "round.start", turnId: "t1", roundIndex: 1, at });
  store.apply({ kind: "answer.delta", turnId: "t1", text: "segundo", at });
  const answers = store.turn.entries.filter((entry) => entry.kind === "answer");
  expect(answers).toEqual([{ kind: "answer", markdown: "segundo" }]);
});