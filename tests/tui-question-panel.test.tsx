import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReactElement } from "react";
import {
  QuestionPanel,
  questionPanelRows,
  QUESTION_DISMISSED,
  type QuestionPanelProps,
  type QuestionPanelQuestion,
  type QuestionAnswer,
} from "../src/tui/question-panel";
import { TuiApp } from "../src/tui/app";
import { createQuestionBridge, QUESTION_DISMISSED_RESULT, type QuestionAnswer as BridgeAnswer } from "../src/tui/question-bridge";
import type { QuestionRequest } from "../src/tools/question";
import type { ChatSession } from "../src/chat/repl";
import type { ProviderInfo, SessionSnapshot, TurnResult } from "../src/chat/agent-session";
import { displayWidth } from "../src/tui/timeline";
import { getThemeColors } from "../src/tui/theme";
import { frameOverflowsViewport } from "../src/tui/viewport";
import { TurnGate, waitFor } from "./helpers/wait";

// Built at runtime so the gate never sees a secret literal in the diff.
const SECRET = ["s", "k", "-"].join("") + "live-question-panel-secret-987654";

const colors = getThemeColors("dark");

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

async function open(question: QuestionPanelQuestion, width = 80, extra: Partial<QuestionPanelProps> = {}): Promise<Harness> {
  const answers: QuestionAnswer[] = [];
  const dismissals: string[] = [];
  const tree = (
    <QuestionPanel
      question={question}
      width={width}
      colors={colors}
      onAnswer={(answer) => answers.push(answer)}
      onDismiss={() => dismissals.push(QUESTION_DISMISSED)}
      {...extra}
    />
  );
  const instance = render(tree);
  // `ink-testing-library` hardcodes columns to 100 and its fake stdout is not a TTY, so `resize`
  // is inert. Re-render instead: `rerender` re-reads the `columns` getter, so the captured frame
  // is genuinely `width` columns and a 120-column border is not split across two rows at 100.
  Object.defineProperty(instance.stdout, "columns", { get: () => width, configurable: true });
  Object.defineProperty(instance.stdout, "rows", { get: () => 40, configurable: true });
  instance.rerender(tree);
  await new Promise((resolve) => setTimeout(resolve, 50));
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
  test("renders the header, question, numbered options and the UI-appended other slot", async () => {
    const { frame } = await open(makeQuestion());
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

  test("recommended option goes first with (Recommended) appended", async () => {
    const { frame } = await open(makeQuestion());
    const lines = frame().split("\n");
    const recommended = lines.find((line) => line.includes("(Recommended)"));
    const other = lines.findIndex((line) => line.includes("other…"));
    expect(recommended).toBeDefined();
    expect(lines.indexOf(recommended!)).toBeLessThan(other);
  });

  test("every dynamic string is sanitized before it is drawn (I-03)", async () => {
    const { frame } = await open(makeQuestion({ question: `token is ${SECRET}` }));
    expect(frame()).not.toContain(SECRET);
    expect(frame()).toContain("[REDACTED]");
  });
});

describe("question panel keys (Q3, #833)", () => {
  test("arrows move the cursor and digits jump straight to an option", async () => {
    const { key, frame } = await open(makeQuestion());
    const cursorLine = () => frame().split("\n").find((line) => line.includes("❯")) ?? "";
    expect(cursorLine()).toContain("1 · yes");
    await key(String.fromCharCode(27) + "[B"); // down arrow (ESC[B)
    expect(cursorLine()).toContain("2 · no");
    await key(String.fromCharCode(27) + "[A"); // up arrow (ESC[A)
    expect(cursorLine()).toContain("1 · yes");
    await key("3"); // digit jumps straight to option 3
    expect(cursorLine()).toContain("3 · show me both timings first");
  });

  test("Enter decides a single-select question with the highlighted label", async () => {
    const { key, answers } = await open(makeQuestion());
    await key("\r");
    expect(answers).toEqual([{ choice: ["yes, use Docker (Recommended)"], text: "" }]);
  });

  test("space toggles in multi-select and Enter returns every chosen label", async () => {
    const { key, answers } = await open(makeQuestion({ multiple: true }));
    await key(" "); // select option 1
    await key(String.fromCharCode(27) + "[B"); // down to option 2 (ESC[B)
    await key(" "); // select option 2
    await key("\r");
    expect(answers).toEqual([{ choice: ["yes, use Docker (Recommended)", "no, stay on the host"], text: "" }]);
  });

  test("Enter on the other slot opens the free-text line and a second Enter confirms it", async () => {
    const { key, answers } = await open(makeQuestion());
    await key("4"); // jump to the other slot
    await key("\r"); // open the free-text line
    await key("docker"); // type the answer
    await key("\r"); // confirm
    expect(answers).toEqual([{ choice: [], text: "docker" }]);
  });

  test("esc dismisses with a classified question_dismissed result and no answer (I-19)", async () => {
    const { key, answers, dismissals } = await open(makeQuestion());
    await key(String.fromCharCode(27)); // escape
    expect(dismissals).toEqual([QUESTION_DISMISSED]);
    expect(answers).toEqual([]);
  });
});

describe("question panel free-text editing (Q3, #833, I-03)", () => {
  test("a secret typed into the free-text editor is never drawn raw in the editing frame", async () => {
    const secret = `sk-${"a".repeat(16)}`;
    const { key, frame, answers } = await open(makeQuestion());
    await key("4"); // jump to the other slot
    await key("\r"); // open the free-text editor
    await key(secret); // type a secret-shaped answer
    // The editing frame must not expose the raw secret before Enter sanitizes the answer (I-03).
    expect(frame()).not.toContain(secret);
    expect(frame()).toContain("[REDACTED]");
    await key("\r"); // confirm
    expect(answers[0]?.text).not.toContain(secret);
  });
});

describe("question panel height and width (Q3, #833)", () => {
  test("questionPanelRows equals the exact rendered height of the frame", async () => {
    const q = makeQuestion();
    // The model must price exactly what it renders (content rows + 2 borders).
    const { frame } = await open(q, 80);
    const renderedRows = frame().split("\n").length;
    expect(questionPanelRows(q, 80)).toBe(renderedRows);
  });

  test("a question that wraps at 60 columns is priced at the inner width, not the outer", async () => {
    // 57 chars of question text wrap at the inner width (60 - 4 = 56), so the panel is taller
    // than at 80 columns; the old outer-width measurement under-reserved the budget.
    const q = makeQuestion({ question: "q".repeat(57) });
    const { frame } = await open(q, 60);
    const renderedRows = frame().split("\n").length;
    expect(questionPanelRows(q, 60)).toBe(renderedRows);
    expect(questionPanelRows(q, 60)).toBeGreaterThan(questionPanelRows(makeQuestion(), 80));
  });

  test("opening the free-text editor is priced as one extra row", () => {
    const q = makeQuestion();
    const closed = questionPanelRows(q, 80, false);
    const editing = questionPanelRows(q, 80, true);
    expect(editing).toBe(closed + 1);
  });

  test("a 56-character description at 60 columns keeps its full content (wrap before indent)", async () => {
    // Regression: wrapping at the full inner width and then indenting clipped the description
    // back to inner, losing 4 characters plus an ellipsis. Wrap at inner - 4 instead.
    const description = "z".repeat(56);
    const q = makeQuestion({ options: [{ label: "a", description }, { label: "b", description: "" }] });
    const { frame } = await open(q, 60);
    const text = frame();
    // The full description is preserved across the wrapped rows (no characters lost to a clip):
    // every one of the 56 description characters is present in the frame.
    expect((text.match(/z/g) ?? []).length).toBe(56);
    // And the priced height still equals the exact rendered height.
    expect(questionPanelRows(q, 60)).toBe(text.split("\n").length);
  });

  test("60 columns: no rendered line exceeds 60 display columns (double-width glyphs counted)", async () => {
    const { frame } = await open(makeQuestion(), 60);
    for (const line of frame().split("\n")) {
      // `❯`, `·` and `…` are double-width under the project's displayWidth; measure display columns,
      // not UTF-16 length, so the right border cannot exceed a 60-column terminal.
      expect(displayWidth(line)).toBeLessThanOrEqual(60);
    }
  });

  test("snapshots at 120/80/60 for the initial panel state", async () => {
    for (const width of [120, 80, 60]) {
      const { frame } = await open(makeQuestion(), width);
      const lines = frame().split("\n");
      // Every line of the frame is genuinely `width` display columns (the fake stdout is set to width).
      for (const line of lines) {
        expect(displayWidth(line)).toBeLessThanOrEqual(width);
      }
      // The borders are exactly `width` columns and never split across two rows (the resize is real).
      expect(displayWidth(lines[0]!)).toBe(width);
      expect(displayWidth(lines[lines.length - 1]!)).toBe(width);
      expect(frame()).toMatchSnapshot(`panel-${width}`);
    }
  });
});

describe("pending question bounds (#910)", () => {
  const threeQuestions = (): QuestionRequest[] => [
    { id: "q0", header: "H0", question: "first?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
    { id: "q1", header: "H1", question: "second?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
    { id: "q2", header: "H2", question: "third?", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }], multiple: false },
  ];

  test("the panel shows the remaining count and the exit keys", async () => {
    const { frame } = await open(makeQuestion(), 80, { progress: { index: 0, total: 3 } });
    const text = frame();
    expect(text).toContain("3 remaining");
    expect(text).toContain("esc dismiss");
    expect(text).toContain("ctrl+c abort");
  });

  test("esc closes the whole 3-question call, not just the current question", async () => {
    const bridge = createQuestionBridge();
    const promise = bridge.ask(threeQuestions());
    // Wire the panel exactly like AppFrame does: onDismiss resolves the current
    // question with the classified dismissal result.
    let pending = bridge.current();
    const panel = (): ReactElement => pending === undefined
      ? <></>
      : (
        <QuestionPanel
          key={pending.question.id}
          question={pending.question}
          width={80}
          colors={colors}
          onAnswer={(answer) => pending?.resolve(answer)}
          onDismiss={() => pending?.resolve(QUESTION_DISMISSED_RESULT)}
        />
      );
    const instance = render(panel());
    Object.defineProperty(instance.stdout, "columns", { get: () => 80, configurable: true });
    Object.defineProperty(instance.stdout, "rows", { get: () => 40, configurable: true });
    instance.rerender(panel());
    const off = bridge.subscribe((next) => {
      pending = next;
      instance.rerender(panel());
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 60)); // let the panel's useInput register
      instance.stdin.write(String.fromCharCode(27)); // esc
      await new Promise((resolve) => setTimeout(resolve, 60));
      const outcome = await Promise.race([
        promise.then((answers: readonly BridgeAnswer[]) => ({ answers: [...answers] })),
        new Promise<{ stalled: true }>((resolve) => {
          setTimeout(() => resolve({ stalled: true }), 1_500);
        }),
      ]);
      expect("stalled" in outcome).toBe(false);
      if (!("stalled" in outcome)) {
        expect(outcome.answers).toEqual([
          QUESTION_DISMISSED_RESULT,
          QUESTION_DISMISSED_RESULT,
          QUESTION_DISMISSED_RESULT,
        ]);
      }
      expect(bridge.current()).toBeUndefined();
    } finally {
      off();
      instance.unmount();
    }
  });

  /** Minimal session whose turn parks until the abort signal fires, so the test can observe the abort. */
  class AbortableSession implements ChatSession {
    readonly model = "p/m1";
    readonly sent: string[] = [];
    aborted = false;
    async send(prompt: string, signal?: AbortSignal): Promise<TurnResult> {
      this.sent.push(prompt);
      await new Promise<void>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("turn outlived the test")), 10_000);
        signal?.addEventListener("abort", () => {
          this.aborted = true;
          clearTimeout(timer);
          reject(new Error("turn aborted"));
        });
      });
      throw new Error("unreachable");
    }
    compact(): Promise<string> { return Promise.resolve(""); }
    clear(): Promise<void> { return Promise.resolve(); }
    resume(_snapshot: SessionSnapshot): Promise<void> { return Promise.resolve(); }
    setModel(ref: string): string { return ref; }
    listModels(): string[] { return ["p/m1"]; }
    listProviders(): ProviderInfo[] {
      return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "default", models: ["m1"] }];
    }
    setProvider(name: string): string { return `${name}/m1`; }
    snapshot(): SessionSnapshot {
      return {
        id: "s1", startedAt: "2026-12-10T12:00:00.000Z", model: this.model,
        messages: [{ role: "user", content: "x" }], turns: this.sent.length,
        tokensIn: 0, tokensOut: 0, costUsd: 0,
      };
    }
    close(): Promise<void> { return Promise.resolve(); }
  }

  test("a pending question plus ctrl+c aborts the turn through useTurn.abort, without exiting", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-tui-question-ctrlc-"));
    const session = new AbortableSession();
    const bridge = createQuestionBridge();
    let exits = 0;
    const instance = render(<TuiApp session={session} cwd={cwd} questionBridge={bridge} onExit={() => { exits++; }} />);
    try {
      instance.stdin.write("run the tests");
      instance.stdin.write("\r");
      await waitFor(() => session.sent.length === 1, "turn started", 15_000, () => instance.lastFrame() ?? "");
      const askPromise = bridge.ask([{
        id: "q0",
        header: "Runtime",
        question: "Use Docker?",
        options: [{ label: "yes", description: "x" }, { label: "no", description: "y" }],
        multiple: false,
      }]);
      await waitFor(
        () => (instance.lastFrame() ?? "").includes("Use Docker?"),
        "question panel over the parked turn",
        15_000,
        () => (instance.lastFrame() ?? "").replace(/\s+/g, " ").trim(),
      );
      // The panel mounts from a bridge update outside React's input path: let its useInput register.
      await new Promise((resolve) => setTimeout(resolve, 60));
      instance.stdin.write("\u0003"); // ctrl+c — while the question is pending the composer is suspended
      await waitFor(
        () => session.aborted === true,
        "ctrl+c aborts the turn while a question is pending",
        8_000,
        () => (instance.lastFrame() ?? "").replace(/\s+/g, " ").trim(),
      );
      // abort(), not finish(): the app must not exit on a single ctrl+c.
      expect(exits).toBe(0);
      // Cleanup: release the question so no promise dangles (a no-op if the abort dismissed it).
      bridge.current()?.resolve({ choice: ["yes"], text: "" });
      await askPromise.catch(() => undefined);
    } finally {
      instance.unmount();
    }
  });
});

describe("question panel clipped to the viewport (#912)", () => {
  /** A session whose turn parks on a gate, so a pending question stays on screen at 80x24. */
  class ParkedSession implements ChatSession {
    readonly model = "p/m1";
    readonly sent: string[] = [];
    park: TurnGate | undefined;
    async send(prompt: string): Promise<TurnResult> {
      this.sent.push(prompt);
      if (this.park !== undefined) await this.park.enter();
      return {
        final: `eco:${prompt}`, model: "p/m1", steps: 1, tokensIn: 10, tokensOut: 5, costUsd: 0.001,
        totalTokensIn: 10, totalTokensOut: 5, totalCostUsd: 0.001,
        contextTokens: 10, contextLimit: 100, contextRatio: 0.1, warning: false, trimmed: false, servedModels: [],
      };
    }
    compact(): Promise<string> { return Promise.resolve(""); }
    clear(): Promise<void> { return Promise.resolve(); }
    resume(_snapshot: SessionSnapshot): Promise<void> { return Promise.resolve(); }
    setModel(ref: string): string { return ref; }
    listModels(): string[] { return ["p/m1"]; }
    listProviders(): ProviderInfo[] {
      return [{ name: "p", kind: "openai-compat", credentialRef: "KEY", quotaDomain: "default", models: ["m1"] }];
    }
    setProvider(name: string): string { return `${name}/m1`; }
    snapshot(): SessionSnapshot {
      return {
        id: "s1", startedAt: "2026-12-11T12:00:00.000Z", model: this.model,
        messages: [{ role: "user", content: "x" }], turns: this.sent.length,
        tokensIn: 0, tokensOut: 0, costUsd: 0,
      };
    }
    close(): Promise<void> { return Promise.resolve(); }
  }

  const twentyOptions = (): QuestionRequest => ({
    id: "q912",
    header: "Pick one",
    question: "Which option do you want?",
    options: Array.from({ length: 20 }, (_, index) => ({ label: `option ${index + 1}`, description: "" })),
    multiple: false,
  });

  const twentyOptionPanel = (): QuestionPanelQuestion => makeQuestion({
    header: "Pick one",
    question: "Which option do you want?",
    options: Array.from({ length: 20 }, (_, index) => ({ label: `option ${index + 1}`, description: "" })),
  });

  test("20 options at 80x24: the dynamic frame stays within the viewport and the cursor survives 18 down presses", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-tui-question-912-"));
    const session = new ParkedSession();
    const park = new TurnGate();
    session.park = park;
    const bridge = createQuestionBridge();
    const instance = render(<TuiApp session={session} cwd={cwd} questionBridge={bridge} />);
    try {
      Object.defineProperty(instance.stdout, "columns", { get: () => 80, configurable: true });
      Object.defineProperty(instance.stdout, "rows", { get: () => 24, configurable: true });
      instance.stdout.emit("resize");
      instance.stdin.write("run the tests");
      instance.stdin.write("\r");
      await waitFor(() => session.sent.length === 1, "turn started", 15_000, () => instance.lastFrame() ?? "");
      const askPromise = bridge.ask([twentyOptions()]);
      await waitFor(
        () => (instance.lastFrame() ?? "").includes("Which option do you want?"),
        "question panel over the parked turn",
        15_000,
        () => (instance.lastFrame() ?? "").replace(/\s+/g, " ").trim(),
      );
      // The panel mounts from a bridge update outside React's input path: let its useInput register.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const down = String.fromCharCode(27) + "[B"; // down arrow (ESC[B)
      for (let press = 0; press < 18; press += 1) {
        instance.stdin.write(down);
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Same frame accounting as tests/tui-live-area.test.tsx at 80x24: the dynamic frame starts
      // at the panel's top border (the WELCOME <Static> row sits above it) and must fit 24 rows.
      const lines = (instance.lastFrame() ?? "").replace(/\n$/, "").split("\n");
      const panelTop = lines.findIndex((line) => line.startsWith("╭") && line.includes("Pick one"));
      expect(panelTop).toBeGreaterThanOrEqual(0);
      const dynamic = lines.slice(panelTop);
      expect(dynamic.length).toBeLessThanOrEqual(24);
      expect(frameOverflowsViewport(dynamic, 24)).toBe(false);
      // The cursor followed the 18 down presses and is still rendered (option 19).
      const cursorLine = dynamic.find((line) => line.includes("❯")) ?? "";
      expect(cursorLine).toContain("19 · option 19");
      // Cleanup: release the question and the parked turn so no promise dangles.
      bridge.current()?.resolve({ choice: ["option 19"], text: "" });
      await askPromise.catch(() => undefined);
      park.release();
    } finally {
      instance.unmount();
    }
  }, 90_000);

  test("at 80x24 the panel reports hidden rows with a marker and the frame still fits", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-tui-question-912b-"));
    const session = new ParkedSession();
    const park = new TurnGate();
    session.park = park;
    const bridge = createQuestionBridge();
    const instance = render(<TuiApp session={session} cwd={cwd} questionBridge={bridge} />);
    try {
      Object.defineProperty(instance.stdout, "columns", { get: () => 80, configurable: true });
      Object.defineProperty(instance.stdout, "rows", { get: () => 24, configurable: true });
      instance.stdout.emit("resize");
      instance.stdin.write("run the tests");
      instance.stdin.write("\r");
      await waitFor(() => session.sent.length === 1, "turn started", 15_000, () => instance.lastFrame() ?? "");
      const askPromise = bridge.ask([twentyOptions()]);
      await waitFor(
        () => (instance.lastFrame() ?? "").includes("Which option do you want?"),
        "question panel over the parked turn",
        15_000,
        () => (instance.lastFrame() ?? "").replace(/\s+/g, " ").trim(),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      // Same frame accounting as the test above: the dynamic frame starts at the panel's border.
      const lines = (instance.lastFrame() ?? "").replace(/\n$/, "").split("\n");
      const panelTop = lines.findIndex((line) => line.startsWith("╭") && line.includes("Pick one"));
      expect(panelTop).toBeGreaterThanOrEqual(0);
      const dynamic = lines.slice(panelTop);
      expect(dynamic.length).toBeLessThanOrEqual(24);
      expect(frameOverflowsViewport(dynamic, 24)).toBe(false);
      // 20 options do not fit the 17-row panel budget — at 80 columns the footer draws its
      // hint on a second row (#914), so the panel has one row less than before — and the tail
      // hides behind one marker.
      expect(dynamic.join("\n")).toContain("… 10 below");
      const cursorLine = dynamic.find((line) => line.includes("❯")) ?? "";
      expect(cursorLine).toContain("1 · option 1");
      // Cleanup: release the question and the parked turn so no promise dangles.
      bridge.current()?.resolve({ choice: ["option 1"], text: "" });
      await askPromise.catch(() => undefined);
      park.release();
    } finally {
      instance.unmount();
    }
  }, 90_000);

  test("a panel taller than its row budget windows its rows and reports hidden rows with … N above / … N below", async () => {
    const q = twentyOptionPanel();
    const down = String.fromCharCode(27) + "[B"; // down arrow (ESC[B)
    const { frame, key } = await open(q, 80, { maxRows: 12 });
    // 23 content rows + 2 borders = 25 > 12: the frame is clamped to the budget.
    expect(frame().split("\n")).toHaveLength(12);
    expect(questionPanelRows(q, 80, false, undefined, 12)).toBe(12);
    // Cursor on option 1 (content row 2): nothing hides above, 14 rows hide below.
    expect(frame()).toContain("… 14 below");
    expect(frame()).not.toContain("above");
    for (let press = 0; press < 10; press += 1) await key(down);
    expect(frame().split("\n")).toHaveLength(12);
    // Cursor on option 11 (content row 12): 8 rows above and 7 below are hidden.
    expect(frame()).toContain("… 8 above");
    expect(frame()).toContain("… 7 below");
    const cursorLine = frame().split("\n").find((line) => line.includes("❯")) ?? "";
    expect(cursorLine).toContain("11 · option 11");
  }, 90_000);

  test("a digit jump to an off-screen option recenters the window, with no new key", async () => {
    const q = twentyOptionPanel();
    const { frame, key } = await open(q, 80, { maxRows: 12 });
    // The initial window shows content rows 0..8: option 9 (content row 10) is hidden.
    expect(frame()).not.toContain("9 · option 9");
    await key("9"); // digit jump straight to option 9
    expect(frame().split("\n")).toHaveLength(12);
    const cursorLine = frame().split("\n").find((line) => line.includes("❯")) ?? "";
    expect(cursorLine).toContain("9 · option 9");
    expect(frame()).toContain("… 6 above");
    expect(frame()).toContain("… 9 below");
  }, 90_000);

  test("questionPanelRows prices exactly the clamped height the panel renders at 80x24", async () => {
    const q = twentyOptionPanel();
    for (const maxRows of [12, 18, 25, 40]) {
      const { frame } = await open(q, 80, { maxRows });
      const rendered = frame().split("\n").length;
      expect(rendered).toBeLessThanOrEqual(maxRows);
      expect(questionPanelRows(q, 80, false, undefined, maxRows)).toBe(rendered);
    }
    // With the #910 progress row the fixed chrome grows by one.
    const { frame } = await open(q, 80, { maxRows: 13, progress: { index: 0, total: 1 } });
    expect(questionPanelRows(q, 80, false, { index: 0, total: 1 }, 13)).toBe(frame().split("\n").length);
  });
});
