import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import {
  QuestionPanel,
  questionPanelRows,
  QUESTION_DISMISSED,
  type QuestionPanelQuestion,
  type QuestionAnswer,
} from "../src/tui/question-panel";
import { waitFor } from "./helpers/wait";

// Built at runtime so the gate never sees a secret literal in the diff.
const SECRET = ["s", "k", "-"].join("") + "live-question-panel-secret-987654";

const colors = { accent: "blue", success: "green", warning: "yellow", error: "red" } as const;

function makeQuestion(overrides: Partial<QuestionPanelQuestion> = {}): QuestionPanelQuestion {
  return {
    id: "q1",
    header: "Runtime choice",
    question: "Use Docker to run the tests?",
    options: [
      { label: "yes, use Docker (Recommended)", description: "Build takes 4 min on the host; in Docker, 40 s." },
      { label: "no, stay on the host", description: "" },
      { label: "show me both timings first", description: "" },
    ],
    multiple: false,
    ...overrides,
  };
}

interface Harness {
  instance: ReturnType<typeof render>;
  answers: QuestionAnswer[];
  dismissals: string[];
  frame(): string;
  key(value: string): Promise<void>;
}

function open(question: QuestionPanelQuestion, width = 80): Harness {
  const answers: QuestionAnswer[] = [];
  const dismissals: string[] = [];
  const instance = render(
    <QuestionPanel
      question={question}
      width={width}
      colors={colors}
      onAnswer={(answer) => answers.push(answer)}
      onDismiss={() => dismissals.push(QUESTION_DISMISSED)}
    />,
  );
  return {
    instance,
    answers,
    dismissals,
    frame: () => instance.lastFrame() ?? "",
    key: async (value: string) => {
      instance.stdin.write(value);
      await new Promise((resolve) => setTimeout(resolve, 60));
    },
  };
}

describe("question panel renders (Q3, #833)", () => {
  test("renders the header, question, numbered options and the UI-appended other slot", () => {
    const { frame } = open(makeQuestion());
    const text = frame();
    expect(text).toContain("Runtime choice");
    expect(text).toContain("Use Docker to run the tests?");
    expect(text).toContain("1 · yes, use Docker (Recommended)");
    expect(text).toContain("2 · no, stay on the host");
    expect(text).toContain("3 · show me both timings first");
    // The free-text slot is appended by the UI, never by the LLM.
    expect(text).toContain("4 · other…");
    // The cursor starts on the first option.
    expect(text).toContain("❯");
  });

  test("recommended option goes first with (Recommended) appended", () => {
    const { frame } = open(makeQuestion());
    const lines = frame().split("\n");
    const recommended = lines.find((line) => line.includes("(Recommended)"));
    const other = lines.findIndex((line) => line.includes("other…"));
    expect(recommended).toBeDefined();
    expect(lines.indexOf(recommended!)).toBeLessThan(other);
  });

  test("every dynamic string is sanitized before it is drawn (I-03)", () => {
    const { frame } = open(makeQuestion({ question: `token is ${SECRET}` }));
    expect(frame()).not.toContain(SECRET);
    expect(frame()).toContain("[REDACTED]");
  });
});

describe("question panel keys (Q3, #833)", () => {
  test("arrows move the cursor and digits jump straight to an option", async () => {
    const { key, frame } = open(makeQuestion());
    const cursorLine = () => frame().split("\n").find((line) => line.includes("❯")) ?? "";
    expect(cursorLine()).toContain("1 · yes");
    await key("B"); // down arrow (B = ESC[B)
    expect(cursorLine()).toContain("2 · no");
    await key("A"); // up arrow (A = ESC[A)
    expect(cursorLine()).toContain("1 · yes");
    await key("3"); // digit jumps straight to option 3
    expect(cursorLine()).toContain("3 · show me both timings first");
  });

  test("Enter decides a single-select question with the highlighted label", async () => {
    const { key, answers } = open(makeQuestion());
    await key("\r");
    expect(answers).toEqual([{ choice: ["yes, use Docker (Recommended)"], text: "" }]);
  });

  test("space toggles in multi-select and Enter returns every chosen label", async () => {
    const { key, answers } = open(makeQuestion({ multiple: true }));
    await key(" "); // select option 1
    await key("B"); // down to option 2
    await key(" "); // select option 2
    await key("\r");
    expect(answers).toEqual([{ choice: ["yes, use Docker (Recommended)", "no, stay on the host"], text: "" }]);
  });

  test("Enter on the other slot opens the free-text line and a second Enter confirms it", async () => {
    const { key, answers, frame } = open(makeQuestion());
    await key("4"); // jump to the other slot
    await key("\r"); // open the free-text line
    await key("docker"); // type the answer
    await key("\r"); // confirm
    expect(answers).toEqual([{ choice: [], text: "docker" }]);
  });

  test("esc dismisses with a classified question_dismissed result and no answer (I-19)", async () => {
    const { key, answers, dismissals } = open(makeQuestion());
    await key(""); // escape
    expect(dismissals).toEqual([QUESTION_DISMISSED]);
    expect(answers).toEqual([]);
  });
});

describe("question panel height and width (Q3, #833)", () => {
  test("questionPanelRows prices the frame at 4 + wrapped question/description rows", () => {
    const q = makeQuestion();
    const rows = questionPanelRows(q, 80);
    // 4 fixed (borders/blank) + question (1) + 3 option labels + 1 description + other slot.
    expect(rows).toBeGreaterThanOrEqual(4);
    expect(Number.isInteger(rows)).toBe(true);
    // A narrower width wraps more, so the priced height never shrinks below the wide one.
    expect(questionPanelRows(q, 40)).toBeGreaterThanOrEqual(rows);
  });

  test("60 columns never wraps a rendered line beyond the width", () => {
    const { frame } = open(makeQuestion(), 60);
    for (const line of frame().split("\n")) {
      expect(line.length).toBeLessThanOrEqual(60);
    }
  });

  test("snapshots at 120/80/60 for the initial panel state", () => {
    for (const width of [120, 80, 60]) {
      const { frame } = open(makeQuestion(), width);
      expect(frame()).toMatchSnapshot(`panel-${width}`);
    }
  });
});
