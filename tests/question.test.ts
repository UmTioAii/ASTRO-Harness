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
import type { ToolResult } from "../src/tools/types";
import { testEnv } from "./setup";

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
  test("declara a tool com class leitura, sem efeitos, permissão `question`", () => {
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

describe("question validação estrita (nada muda no erro)", () => {
  test("questions ausente, vazio ou não-lista é inválido", async () => {
    const { tool } = setup();
    const cases: unknown[] = [
      {},
      { questions: [] },
      { questions: "x" },
      { questions: null },
      { questions: 42 },
    ];
    for (const input of cases) {
      const result = await tool.execute(input, ctx());
      expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
      expect(result.output).not.toContain(SECRET);
    }
  });

  test("question sem options, com 1 ou com 5 options é inválido", async () => {
    const { tool } = setup();
    const base: unknown = { questions: [{ question: "qual?", options: [] }] };
    const oneOption: unknown = { questions: [{ question: "qual?", options: [{ label: "a", description: "x" }] }] };
    const fiveOptions: unknown = {
      questions: [{
        question: "qual?",
        options: [
          { label: "a", description: "x" },
          { label: "b", description: "x" },
          { label: "c", description: "x" },
          { label: "d", description: "x" },
          { label: "e", description: "x" },
        ],
      }],
    };
    for (const input of [base, oneOption, fiveOptions]) {
      const result = await tool.execute(input, ctx());
      expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
    }
  });

  test("header acima de 30 colunas de exibição é inválido", async () => {
    const { tool } = setup();
    const tooLong = { questions: [{ question: "qual?", header: "x".repeat(MAX_HEADER_COLUMNS + 1), options: [{ label: "a", description: "x" }, { label: "b", description: "x" }] }] };
    const result = await tool.execute(tooLong, ctx());
    expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
  });

  test("header com exatamente 30 colunas (incluindo glifos largos) é aceito", async () => {
    const { tool } = setup();
    // "漢" é um glifo largo (2 colunas); 15 × 2 = 30 colunas exatamente.
    const ok = { questions: [{ question: "qual?", header: "漢".repeat(15), options: [{ label: "a", description: "x" }, { label: "b", description: "x" }] }] };
    const result = await tool.execute(ok, ctx());
    expect(result.isError).not.toBe(true);
  });

  test("label acima de 5 palavras é inválido; exatamente 5 é aceito", async () => {
    const { tool } = setup();
    const tooMany = { questions: [{ question: "qual?", options: [{ label: "um dois três quatro cinco seis", description: "x" }, { label: "b", description: "x" }] }] };
    const exactlyFive = { questions: [{ question: "qual?", options: [{ label: "um dois três quatro cinco", description: "x" }, { label: "b", description: "x" }] }] };
    expect((await tool.execute(tooMany, ctx())).isError).toBe(true);
    expect((await tool.execute(exactlyFive, ctx())).isError).not.toBe(true);
  });

  test("campos desconhecidos na question e na opção são recusados", async () => {
    const { tool } = setup();
    const badQuestion = { questions: [{ question: "qual?", options: [{ label: "a", description: "x" }, { label: "b", description: "x" }], extra: 1 }] };
    const badOption = { questions: [{ question: "qual?", options: [{ label: "a", description: "x", junk: 2 }, { label: "b", description: "x" }] }] };
    for (const input of [badQuestion, badOption]) {
      const result = await tool.execute(input, ctx());
      expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
    }
  });

  test("tipos errados em qualquer campo viram invalid_input", async () => {
    const { tool } = setup();
    const cases: unknown[] = [
      { questions: [{ question: 42, options: [{ label: "a", description: "x" }, { label: "b", description: "x" }] }] },
      { questions: [{ question: "q", options: [{ label: 42, description: "x" }, { label: "b", description: "x" }] }] },
      { questions: [{ question: "q", options: [{ label: "a", description: 42 }, { label: "b", description: "x" }] }] },
      { questions: [{ question: "q", options: [{ label: "a", description: "x" }, { label: "b", description: "x" }], multiple: "sim" }] },
    ];
    for (const input of cases) {
      const result = await tool.execute(input, ctx());
      expect(result).toMatchObject({ isError: true, code: QUESTION_INVALID_INPUT });
    }
  });

  test("segredo no texto da pergunta não vaza na saída de erro (I-03)", async () => {
    const { tool } = setup();
    const input = {
      questions: [{
        question: `token é ${SECRET}`,
        options: [{ label: "sim", description: "x" }, { label: "não", description: "x" }],
      }],
    };
    const result = await tool.execute(input as unknown, ctx());
    // A pergunta é válida (sem header longo, 2 options), então não dá erro de validação.
    // Este teste apenas garante que, se houver erro, o segredo não aparece.
    expect(result.output).not.toContain(SECRET);
  });
});

describe("question executa e devolve a forma de respostas", () => {
  test("uma questão devolve { answers: [[]] }", async () => {
    const { tool } = setup();
    const result = await tool.execute(questionInput(), ctx());
    expect(result.isError).not.toBe(true);
    const parsed = JSON.parse(result.output) as { answers: string[][] };
    expect(parsed).toEqual({ answers: [[]] });
  });

  test("várias questões devolvem um array de respostas por questão", async () => {
    const { tool } = setup();
    const input: unknown = {
      questions: [
        { question: "Docker?", options: [{ label: "sim", description: "x" }, { label: "não", description: "x" }] },
        { question: "Runtime?", options: [{ label: "node", description: "x" }, { label: "bun", description: "x" }], multiple: true },
      ],
    };
    const result = await tool.execute(input, ctx());
    expect(result.isError).not.toBe(true);
    const parsed = JSON.parse(result.output) as { answers: string[][] };
    expect(parsed.answers).toEqual([[], []]);
  });

  test("múltiplas chamadas são independentes (idem-potente)", async () => {
    const { tool } = setup();
    const first = await tool.execute(questionInput(), ctx("r1"));
    const second = await tool.execute(questionInput(), ctx("r1"));
    expect(JSON.parse(first.output) as { answers: string[][] }).toEqual(JSON.parse(second.output) as { answers: string[][] });
  });
});

describe("question texto puro do resultado (Q1, testável isoladamente)", () => {
  test("monta a frase com respostas escolhidas e Unanswered", () => {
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

  test("multi-resposta junta rótulos com vírgula", () => {
    const questions = [{ question: "Quais?", options: [{ label: "a", description: "x" }, { label: "b", description: "x" }] }];
    const text = buildResultText(questions, [["a", "b"]]);
    expect(text).toContain('"Quais?"="a, b"');
  });
});

function setup() {
  const audit = { append: () => undefined };
  const tool = createQuestionTool({ audit });
  return { tool, audit };
}
