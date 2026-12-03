import { describe, expect, test } from "bun:test";
import { validateManifest } from "../src/sdk/tool";
import {
  buildResultText,
  createQuestionTool,
  MAX_HEADER_COLUMNS,
  MAX_LABEL_WORDS,
  MAX_OPTIONS,
  MIN_OPTIONS,
  QUESTION_INVALID_INPUT,
} from "../src/tools/question";

const SECRET = ["s", "k", "-"].join("") + "live-question-secret-987654";

const ctx = (run = "r1") => ({ cwd: "/tmp/astro-question-test", run, agent: "planner" });

const questionInput = (overrides: Record<string, unknown> = {}): unknown => ({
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

describe("question manifesto (Q1, #809)", () => {
  test("declares the tool with read_common class, no side effects, `question` permission", () => {
    const { tool } = setup();
    expect(tool.manifest.name).toBe("question");
    expect(validateManifest(tool.manifest)).toEqual(tool.manifest);
    expect(tool.manifest.sideEffects).toBe("none");
    expect(tool.manifest.class).toBe("read_common");
    expect(tool.manifest.permission).toBe("question");
    expect(tool.manifest.risk).toBe("low");
    expect(tool.manifest.idempotent).toBe(true);
    expect(tool.manifest.retryable).toBe(false);
    expect(typeof tool.manifest.timeoutMs).toBe("number");
  });
});

describe("question strict validation (errors change nothing)", () => {
  test("questions absent, empty or non-list is invalid", async () => {
    const { tool } = setup();
    const cases: unknown[] = [{}, { questions: [] }, { questions: "x" }, { questions: null }, { questions: 42 }];
    for (const input of cases) {
      const result = await tool.execute(input, ctx());
      expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
      expect(result.output).not.toContain(SECRET);
    }
  });

  test("zero, one or five options is invalid", async () => {
    const { tool } = setup();
    const cases: unknown[] = [
      { questions: [{ question: "qual?", options: [] }] },
      { questions: [{ question: "qual?", options: [{ label: "a", description: "x" }] }] },
      {
        questions: [{
          question: "qual?",
          options: [
            { label: "a", description: "x" }, { label: "b", description: "x" },
            { label: "c", description: "x" }, { label: "d", description: "x" },
            { label: "e", description: "x" },
          ],
        }],
      },
    ];
    for (const input of cases) {
      const result = await tool.execute(input, ctx());
      expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
    }
  });

  test("header above 30 display columns is invalid", async () => {
    const { tool } = setup();
    const tooLong = { questions: [{ question: "qual?", header: "x".repeat(MAX_HEADER_COLUMNS + 1), options: [{ label: "a", description: "x" }, { label: "b", description: "x" }] }] };
    const result = await tool.execute(tooLong, ctx());
    expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
  });

  test("header at exactly 30 columns (wide glyphs included) is accepted", async () => {
    const { tool } = setup();
    // "漢" is a wide glyph (2 columns); 15 x 2 = 30 columns exactly.
    const ok = { questions: [{ question: "qual?", header: "漢".repeat(15), options: [{ label: "a", description: "x" }, { label: "b", description: "x" }] }] };
    const result = await tool.execute(ok, ctx());
    expect(result.isError).not.toBe(true);
  });

  test("label above 5 words is invalid; exactly 5 is accepted", async () => {
    const { tool } = setup();
    const tooMany = { questions: [{ question: "qual?", options: [{ label: "one two three four five six", description: "x" }, { label: "b", description: "x" }] }] };
    const exactlyFive = { questions: [{ question: "qual?", options: [{ label: "one two three four five", description: "x" }, { label: "b", description: "x" }] }] };
    expect((await tool.execute(tooMany, ctx())).isError).toBe(true);
    expect((await tool.execute(exactlyFive, ctx())).isError).not.toBe(true);
  });

  test("unknown fields on question or option are rejected", async () => {
    const { tool } = setup();
    const cases: unknown[] = [
      { questions: [{ question: "qual?", options: [{ label: "a", description: "x" }, { label: "b", description: "x" }], extra: 1 }] },
      { questions: [{ question: "qual?", options: [{ label: "a", description: "x", junk: 2 }, { label: "b", description: "x" }] }] },
    ];
    for (const input of cases) {
      const result = await tool.execute(input, ctx());
      expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
    }
  });

  test("wrong types in any field become invalid_input", async () => {
    const { tool } = setup();
    const cases: unknown[] = [
      { questions: [{ question: 42, options: [{ label: "a", description: "x" }, { label: "b", description: "x" }] }] },
      { questions: [{ question: "q", options: [{ label: 42, description: "x" }, { label: "b", description: "x" }] }] },
      { questions: [{ question: "q", options: [{ label: "a", description: 42 }, { label: "b", description: "x" }] }] },
      { questions: [{ question: "q", options: [{ label: "a", description: "x" }, { label: "b", description: "x" }], multiple: "yes" }] },
    ];
    for (const input of cases) {
      const result = await tool.execute(input, ctx());
      expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
    }
  });

  test("secret in question text does not leak into error output (I-03)", async () => {
    const { tool } = setup();
    // Trigger a validation error while a secret is in question text: error
    // messages cite only index/field, never question text, so the secret
    // never reaches the output, redacted or otherwise.
    const input = {
      questions: [{
        question: `token is ${SECRET}`,
        header: "x".repeat(MAX_HEADER_COLUMNS + 1),
        options: [{ label: "yes", description: "x" }, { label: "no", description: "x" }],
      }],
    };
    const result = await tool.execute(input as unknown, ctx());
    expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
    expect(result.output).not.toContain(SECRET);
    // The error message cites only the field name and index, never the question text.
    expect(result.output).not.toContain(`token is`);
  });
});

describe("question executes and returns the answers shape", () => {
  test("one question returns { answers: [[]] }", async () => {
    const { tool } = setup();
    const result = await tool.execute(questionInput(), ctx());
    expect(result.isError).not.toBe(true);
    const parsed = JSON.parse(result.output) as { answers: string[][] };
    expect(parsed).toEqual({ answers: [[]] });
  });

  test("several questions return one answer array per question", async () => {
    const { tool } = setup();
    const input: unknown = {
      questions: [
        { question: "Docker?", options: [{ label: "yes", description: "x" }, { label: "no", description: "x" }] },
        { question: "Runtime?", options: [{ label: "node", description: "x" }, { label: "bun", description: "x" }], multiple: true },
      ],
    };
    const result = await tool.execute(input, ctx());
    expect(result.isError).not.toBe(true);
    const parsed = JSON.parse(result.output) as { answers: string[][] };
    expect(parsed.answers).toEqual([[], []]);
  });

  test("multiple calls are independent (idempotent)", async () => {
    const { tool } = setup();
    const first = await tool.execute(questionInput(), ctx("r1"));
    const second = await tool.execute(questionInput(), ctx("r1"));
    expect(JSON.parse(first.output) as { answers: string[][] }).toEqual(JSON.parse(second.output) as { answers: string[][] });
  });
});

describe("question pure result text (Q1, tested in isolation)", () => {
  test("builds the sentence with chosen answers and Unanswered", () => {
    const questions = [
      { question: "Use Docker?", options: [{ label: "yes", description: "x" }, { label: "no", description: "x" }] },
      { question: "Runtime?", options: [{ label: "node", description: "x" }, { label: "bun", description: "x" }] },
    ];
    const text = buildResultText(questions, [["yes"], []]);
    expect(text).toContain('"Use Docker?"="yes"');
    expect(text).toContain('"Runtime?"="Unanswered"');
    expect(text).toStartWith("User has answered your questions:");
    expect(text).toEndWith("You can now continue with the user's answers in mind.");
  });

  test("multi-answer joins labels with comma", () => {
    const questions = [{ question: "Which?", options: [{ label: "a", description: "x" }, { label: "b", description: "x" }] }];
    const text = buildResultText(questions, [["a", "b"]]);
    expect(text).toContain('"Which?"="a, b"');
  });
});

function setup() {
  const audit = { append: () => undefined };
  const tool = createQuestionTool({ audit });
  return { tool, audit };
}
