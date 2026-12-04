import { describe, expect, test } from "bun:test";
import { createQuestionTool, buildResultText, type QuestionAsker } from "../src/tools/question";
import { createQuestionBridge, QUESTION_DISMISSED_RESULT } from "../src/tui/question-bridge";

const ctx = (run = "r1") => ({ cwd: "/tmp/astro-question-wiring", run, agent: "planner" });

const input = (overrides: Record<string, unknown> = {}): unknown => ({
  questions: [
    {
      question: "Use Docker?",
      header: "Runtime choice",
      options: [
        { label: "yes", description: "use Docker" },
        { label: "no", description: "stay on the host" },
      ],
      ...overrides,
    },
  ],
});

describe("question tool with an injected asker (Q4, #838)", () => {
  test("execute uses the asker's answers and returns the pure result text", async () => {
    const ask: QuestionAsker = async (questions) => questions.map(() => ["yes"]);
    const tool = createQuestionTool({ audit: { append: () => undefined }, ask });
    const result = await tool.execute(input(), ctx());
    expect(result.isError).not.toBe(true);
    expect(result.output).toBe(buildResultText([{ question: "Use Docker?", options: [] }], [["yes"]]));
    expect(result.output).toContain('"Use Docker?"="yes"');
  });

  test("without an asker the tool falls back to empty answers (Q1 behavior)", async () => {
    const tool = createQuestionTool({ audit: { append: () => undefined } });
    const result = await tool.execute(input(), ctx());
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.output) as { answers: string[][] }).toEqual({ answers: [[]] });
  });

  test("a dismissal returns the Unanswered text with the question_dismissed code (I-19)", async () => {
    const ask: QuestionAsker = async () => [[]];
    const tool = createQuestionTool({ audit: { append: () => undefined }, ask });
    const result = await tool.execute(input(), ctx());
    expect(result.isError).not.toBe(true);
    expect(result.code).toBe("question_dismissed");
    expect(result.output).toContain('"Unanswered"');
  });

  test("the interactive tool has no tool-level timeout; the turn abort is the only bound", () => {
    const tool = createQuestionTool({ audit: { append: () => undefined } });
    expect(tool.manifest.timeoutMs).toBe(0);
  });

  test("an asker answer is sanitized before it reaches the result text (I-03)", async () => {
    const ask: QuestionAsker = async () => [[`sk-${"a".repeat(16)}`]];
    const tool = createQuestionTool({ audit: { append: () => undefined }, ask });
    const result = await tool.execute(input(), ctx());
    expect(result.output).not.toContain(`sk-${"a".repeat(16)}`);
    expect(result.output).toContain("[REDACTED]");
  });
});

describe("question bridge (Q4, #838)", () => {
  test("ask creates a pending question and the answer resolves it", async () => {
    const bridge = createQuestionBridge();
    const promise = bridge.ask([
      { id: "q1", header: "Runtime choice", question: "Use Docker?", options: [{ label: "yes", description: "x" }, { label: "no", description: "y" }], multiple: false },
    ]);
    const pending = bridge.current();
    expect(pending).not.toBeUndefined();
    expect(pending?.question.question).toBe("Use Docker?");
    pending?.resolve({ choice: ["yes"], text: "" });
    const answers = await promise;
    expect(answers).toEqual([{ choice: ["yes"], text: "" }]);
    expect(bridge.current()).toBeUndefined();
  });

  test("several questions are answered in order and the answers preserve that order", async () => {
    const bridge = createQuestionBridge();
    const promise = bridge.ask([
      { id: "q1", header: "h1", question: "first?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
      { id: "q2", header: "h2", question: "second?", options: [{ label: "c", description: "x" }, { label: "d", description: "y" }], multiple: false },
    ]);
    bridge.current()?.resolve({ choice: ["a"], text: "" });
    // After the first answer the bridge advances to the second question.
    expect(bridge.current()?.question.question).toBe("second?");
    bridge.current()?.resolve({ choice: ["d"], text: "" });
    const answers = await promise;
    expect(answers.map((a) => a.choice)).toEqual([["a"], ["d"]]);
    expect(bridge.current()).toBeUndefined();
  });

  test("a second ask while one is pending rejects instead of orphaning the first call", async () => {
    const bridge = createQuestionBridge();
    const first = bridge.ask([
      { id: "q1", header: "h1", question: "first?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
    ]);
    await expect(bridge.ask([
      { id: "q1", header: "h2", question: "second?", options: [{ label: "c", description: "x" }, { label: "d", description: "y" }], multiple: false },
    ])).rejects.toThrow("question already pending");
    bridge.current()?.resolve({ choice: ["a"], text: "" });
    expect(await first).toEqual([{ choice: ["a"], text: "" }]);
  });

  test("a stale resolver from a finished call cannot answer the next call", async () => {
    const bridge = createQuestionBridge();
    const first = bridge.ask([
      { id: "q1", header: "h1", question: "first?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
    ]);
    const stale = bridge.current();
    stale?.resolve({ choice: ["a"], text: "" });
    await first;
    const second = bridge.ask([
      { id: "q1", header: "h2", question: "second?", options: [{ label: "c", description: "x" }, { label: "d", description: "y" }], multiple: false },
    ]);
    stale?.resolve({ choice: ["b"], text: "" }); // no-op: it belongs to the finished call
    expect(bridge.current()?.question.question).toBe("second?");
    bridge.current()?.resolve({ choice: ["c"], text: "" });
    expect(await second).toEqual([{ choice: ["c"], text: "" }]);
  });

  test("the bridge emits question and question.end for the turn timeline and unsubscribes cleanly", async () => {
    const bridge = createQuestionBridge();
    const events: string[] = [];
    const off = bridge.onEvent((event) => events.push(`${event.kind}:${event.question.id}`));
    const promise = bridge.ask([
      { id: "q1", header: "h1", question: "first?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
    ]);
    expect(events).toEqual(["question:q1"]);
    bridge.current()?.resolve({ choice: ["a"], text: "" });
    await promise;
    expect(events).toEqual(["question:q1", "question.end:q1"]);
    off();
    const promise2 = bridge.ask([
      { id: "q2", header: "h2", question: "second?", options: [{ label: "c", description: "x" }, { label: "d", description: "y" }], multiple: false },
    ]);
    bridge.current()?.resolve({ choice: ["c"], text: "" });
    await promise2;
    expect(events).toEqual(["question:q1", "question.end:q1"]);
  });

  test("a dismissal returns a classified question_dismissed result and the turn continues (I-19)", async () => {
    const bridge = createQuestionBridge();
    const promise = bridge.ask([
      { id: "q1", header: "h1", question: "first?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
    ]);
    bridge.current()?.resolve(QUESTION_DISMISSED_RESULT);
    const answers = await promise;
    expect(answers).toEqual([QUESTION_DISMISSED_RESULT]);
    expect(QUESTION_DISMISSED_RESULT.choice).toEqual([]);
    expect(QUESTION_DISMISSED_RESULT.text).toBe("");
  });

  test("the free-text slot answer carries the typed text", async () => {
    const bridge = createQuestionBridge();
    const promise = bridge.ask([
      { id: "q1", header: "h1", question: "first?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
    ]);
    bridge.current()?.resolve({ choice: [], text: "docker" });
    const answers = await promise;
    expect(answers).toEqual([{ choice: [], text: "docker" }]);
  });
});
