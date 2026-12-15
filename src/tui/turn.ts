/**
 * Turn lifecycle for the TUI (#595): sending, streaming, queue, attachments,
 * live timeline and the slash-command side effects. Ink-free state stays here;
 * `app.tsx` only composes the screen.
 */
import { useRef, useState, type RefObject } from "react";
import type { SendTurnOptions } from "../chat/agent-session";
import { parseCommand, type ReplCommand } from "../chat/commands";
import type { ChatSession } from "../chat/repl";
import { statusLine } from "../chat/repl";
import type { SessionApi } from "../chat/session-api";
import { isFatalSessionError } from "../chat/session-errors";
import { isYes } from "../chat/approvers";
import { loadAttachment, loadPastedText } from "../attachments/load";
import { attachmentSizeLabel, materializePrompt } from "../attachments/render";
import { readClipboardText } from "../attachments/clipboard";
import { dedupeKey, type LoadedAttachment } from "../attachments/model";
import { formatApprovalPrompt, type AttachmentApprover } from "../attachments/turn";
import { resolveAstroHome } from "../permissions";
import { sanitizeBlockText, sanitizePromptText } from "../sanitize-external";
import { errorLine } from "./error-hint";
import { laneLine } from "./log";
import type { ApprovalBridge } from "./approvals";
import type { QuestionBridge } from "./question-bridge";
import type { ProfileManager } from "../providers/profile-manager";
import { providerOfModelRef, saveTuiConfig, type Theme, type TimelineVerbosity } from "./theme";
import type { ShellRunner } from "./shell";
import { createEntry, runCommand, type CommandState, type Entry } from "./commands";
import { createThrottledSink } from "./stream";
import { TimelineTurnStore } from "./timeline-store";
import type { TimelineTurnStatus } from "./timeline";
import { messageOf } from "./entries";

export interface TuiTurnOptions {
  session: ChatSession;
  cwd: string;
  sessionApi?: SessionApi;
  manager?: ProfileManager;
  shell?: ShellRunner;
  approvals?: ApprovalBridge;
  /** Q4 (#838): the question tool's bridge; the turn subscribes to apply question events to the timeline. */
  questionBridge?: QuestionBridge;
  streamThrottleMs: number;
  onTimelineEntry?: (entry: Entry) => void;
  /** History append with the session-state dedupe (#480). */
  append(entries: Entry[]): void;
  /** Raw history append (user, shell and error lines). */
  push(entries: Entry[]): void;
  syncStatus(): void;
  persist(report: boolean): { path?: string; failed: boolean };
  log(line: string): void;
  commandState: RefObject<CommandState>;
  theme: Theme;
  setTheme(theme: Theme): void;
  /** Live timeline verbosity and the persisting applier for `/timeline` (#679). */
  verbosity: TimelineVerbosity;
  setVerbosity(verbosity: TimelineVerbosity): void;
  refreshHealth(): void;
  logSessionHeader(): void;
  openLog(n?: number): void;
  /** F9 (#875): `/terms` opens the same consent screen. */
  openTerms(): void;
  openProviders(screen: { mode: "list" | "add" | "edit" | "remove"; target?: string }): void;
  /** #1003: `"pick"` abre a tela de configuração direto no seletor de `permissions.mode` (vindo do `/mode` nu). */
  openConfig(view?: "main" | "pick"): void;
  openSessions(): void;
  openModelPicker(): void;
  onExit?: () => void;
}

export interface TuiTurn {
  busy: boolean;
  queued: number;
  toolsExpanded: boolean;
  reasoningExpanded: boolean;
  /** Live turn of the running prompt; history entries keep completed turns. */
  liveTimeline: TimelineTurnStore | undefined;
  /** Ref mirror of `busy` for handlers that run before the state commit. */
  busyRef: RefObject<boolean>;
  /** Sends a line and drains the queue when the submission does not open a turn. */
  dispatch(raw: string): Promise<void>;
  /** Queues an Enter typed during a running turn (#560). */
  enqueue(raw: string): void;
  toggleToolOutput(): void;
  toggleThinking(): void;
  finish(): void;
  /** #910: aborts the in-flight turn WITHOUT exiting; the pending question is dismissed so ask() cannot hang. */
  abort(): void;
}

export function useTurn(options: TuiTurnOptions): TuiTurn {
  const { session, cwd, shell, approvals, streamThrottleMs, onTimelineEntry } = options;
  const [busy, setBusy] = useState(false);
  /** Messages typed during the turn (#560): sent when it ends. */
  const queueRef = useRef<string[]>([]);
  const [queued, setQueued] = useState(0);
  /** Tool output is collapsed by default (ADR-0035); ctrl+o reveals it. */
  const [toolsExpanded, setToolsExpanded] = useState(false);
  /** Reasoning is collapsed by default (ADR-0035); ctrl+t reveals it when emitted. */
  const [reasoningExpanded, setReasoningExpanded] = useState(false);
  const busyRef = useRef(false);
  const turn = useRef<AbortController | undefined>(undefined);
  const liveTimeline = useRef<TimelineTurnStore | undefined>(undefined);
  /** First message of the live turn: ctrl+o reads bodies from here only. */
  const liveMessagesFrom = useRef(0);
  const [, setTimelineTick] = useState(0);
  const exitRequested = useRef(false);
  const exited = useRef(false);
  const contextInlineRef = useRef(false); // first context warning stays inline (#514)
  const pendingAttachments = useRef<LoadedAttachment[]>([]);

  const refreshTimeline = (): void => setTimelineTick((tick) => tick + 1);

  /** ctrl+o syncs the live bodies before expanding, so output exists while the turn still runs. */
  const toggleToolOutput = (): void => {
    const live = liveTimeline.current;
    if (live !== undefined) {
      live.setResultsFromMessages(session.snapshot().messages.slice(liveMessagesFrom.current));
      refreshTimeline();
    }
    setToolsExpanded((current) => !current);
  };

  /** ctrl+t reveals the reasoning body in the timeline; no box is left to collapse (#729). */
  const toggleThinking = (): void => {
    setReasoningExpanded((current) => !current);
  };

  /** #910: abort the in-flight turn WITHOUT exiting; the bridge dismissal resolves ask() (I-19). */
  const abort = (): void => {
    options.questionBridge?.dismiss();
    turn.current?.abort();
  };

  const finish = (): void => {
    if (exited.current) return;
    if (busyRef.current) {
      if (exitRequested.current) {
        // second request: unmount even if the provider does not answer
        exited.current = true;
        options.persist(false);
        options.onExit?.();
        return;
      }
      exitRequested.current = true;
      turn.current?.abort();
      return;
    }
    exited.current = true;
    options.persist(false);
    options.onExit?.();
  };

  const listPending = (): string =>
    pendingAttachments.current.length === 0
      ? "no pending attachments"
      : pendingAttachments.current
          .map((attachment, index) => `${index + 1}. ${attachment.name} (${attachmentSizeLabel(attachment)})`)
          .join("\n");

  /** Image batch approval on the TUI line; without the bridge it denies (fail closed). */
  const approveAttachment: AttachmentApprover = async (items) =>
    approvals !== undefined && isYes(await approvals.askText(`${formatApprovalPrompt(items)}\napprove sending? (y/n)`));

  const duplicateMessage = (attachment: LoadedAttachment): string | undefined => {
    const existing = pendingAttachments.current.find((item) => dedupeKey(item) === dedupeKey(attachment));
    return existing === undefined ? undefined : `error: attachment already added: ${existing.name} (the same attachment is already pending)`;
  };

  const handleAttachmentCommand = async (command: ReplCommand): Promise<void> => {
    if (command.kind === "attach") {
      if (command.path === undefined) {
        options.push([createEntry({ kind: "info", text: listPending() })]);
        return;
      }
      try {
        const loaded = await loadAttachment({
          path: command.path,
          ...(command.range === undefined ? {} : { range: command.range }),
          cwd,
          astroHome: resolveAstroHome(),
          showHidden: session.attachmentsShowHidden?.() === true,
          ...(session.attachmentProtectedPaths === undefined ? {} : { protectedPaths: session.attachmentProtectedPaths() }),
          confirmOutsideCwd: async (absolute) =>
            approvals === undefined
              ? false
              : isYes(await approvals.askText(`attachment outside cwd: ${absolute} — approve? (y/n)`)),
        });
        const duplicate = duplicateMessage(loaded);
        if (duplicate !== undefined) {
          options.push([createEntry({ kind: "error", text: duplicate })]);
          return;
        }
        pendingAttachments.current.push(loaded);
        options.push([createEntry({ kind: "info", text: `attachment added: ${command.path}\n${listPending()}` })]);
      } catch (error) {
        options.push([createEntry({ kind: "error", text: errorLine(error, messageOf(error)) })]);
      }
      return;
    }
    if (command.kind === "paste") {
      try {
        const pasted = loadPastedText(readClipboardText());
        const duplicate = duplicateMessage(pasted);
        if (duplicate !== undefined) {
          options.push([createEntry({ kind: "error", text: duplicate })]);
          return;
        }
        pendingAttachments.current.push(pasted);
        options.push([createEntry({ kind: "info", text: `attachment added: clipboard\n${listPending()}` })]);
      } catch (error) {
        options.push([createEntry({ kind: "error", text: errorLine(error, messageOf(error)) })]);
      }
      return;
    }
    if (command.kind === "detach") {
      if (command.target === undefined) {
        options.push([createEntry({ kind: "info", text: listPending() })]);
        return;
      }
      if (command.target === "all") {
        pendingAttachments.current = [];
        options.push([createEntry({ kind: "info", text: "attachments removed" })]);
        return;
      }
      const index = Number(command.target);
      if (!Number.isInteger(index) || index < 1 || index > pendingAttachments.current.length) {
        options.push([createEntry({ kind: "error", text: `invalid attachment: ${command.target}` })]);
        return;
      }
      pendingAttachments.current.splice(index - 1, 1);
      options.push([createEntry({ kind: "info", text: listPending() })]);
    }
  };

  /** Sends `raw` (already cleared from the editor); used by Enter and by the queue drain (#560). */
  const submitText = async (raw: string): Promise<void> => {
    const text = raw.trim();
    if (text === "") return;
    if (text === "/question") {
      // Q4 (#838): manual trigger for the panel, outside a model turn; the answer is a log line.
      const bridge = options.questionBridge;
      if (bridge === undefined) {
        options.push([createEntry({ kind: "error", text: "question panel unavailable" })]);
        return;
      }
      // The bridge allows one live call: a second `/question` (e.g. queued twice during a turn)
      // reports instead of rejecting, so no unhandled rejection can end the process.
      if (bridge.current() !== undefined) {
        options.push([createEntry({ kind: "info", text: "question panel already open" })]);
        return;
      }
      void bridge.ask([{
        id: "manual",
        header: "Question",
        question: "Which runtime should the tests use?",
        options: [
          { label: "Docker", description: "Build takes 4 min on the host; 40 s in Docker." },
          { label: "Host", description: "Run directly on this machine." },
        ],
        multiple: false,
      }]).then((answers) => {
        const first = answers[0];
        const chosen = first === undefined ? [] : [...first.choice, ...(first.text.trim() === "" ? [] : [first.text])];
        options.push([createEntry({ kind: "info", text: `question: ${sanitizePromptText(chosen.length === 0 ? "dismissed" : chosen.join(", "))}` })]);
      }).catch((error: unknown) => {
        // Defensive: a rejection must never become an unhandled one (Bun exits on it).
        const message = error instanceof Error ? error.message : String(error);
        options.push([createEntry({ kind: "error", text: `question panel failed: ${sanitizePromptText(message)}` })]);
      });
      return;
    }
    if (text.startsWith("!")) {
      const command = text.slice(1);
      options.push([createEntry({ kind: "user", text })]);
      if (shell === undefined) {
        options.push([createEntry({ kind: "error", text: "shell unavailable" })]);
        return;
      }
      busyRef.current = true;
      const shellTurn = new AbortController();
      turn.current = shellTurn;
      setBusy(true);
      try {
        const result = await shell.run(command, shellTurn.signal);
        // Shell block (#560): command/cwd/exit in the header, output in the body.
        options.push([createEntry({
          kind: "shell",
          text: result.output,
          shell: { command, cwd, exitLabel: result.isError ? "error" : "0", isError: result.isError },
        })]);
      } finally {
        busyRef.current = false;
        turn.current = undefined;
        setBusy(false);
        if (exitRequested.current) finish();
      }
      return;
    }
    // Text with a newline is never a slash command: parseCommand splits on \n
    // and would run the command silently discarding the rest (#63)
    const command: ReplCommand = text.includes("\n") ? { kind: "prompt", text } : parseCommand(text);
    if (command.kind === "empty") return;
    if (command.kind === "exit") {
      finish();
      return;
    }
    if (command.kind === "attach" || command.kind === "paste" || command.kind === "detach") {
      await handleAttachmentCommand(command);
      return;
    }
    if (command.kind === "model" && command.model === undefined) {
      options.openModelPicker();
      return;
    }
    if (command.kind !== "prompt") {
      // `/theme` and `/timeline` need the live values and the appliers that persist TUI state in `$ASTRO_HOME` (#64, #468, #679)
      options.commandState.current.theme = options.theme;
      options.commandState.current.setTheme = options.setTheme;
      options.commandState.current.verbosity = options.verbosity;
      options.commandState.current.setVerbosity = options.setVerbosity;
      const outcome = await runCommand(command, session, options.commandState.current, { cwd, sessionApi: options.sessionApi });
      if (outcome.openLog !== undefined) {
        // /log opens the screen with the buffer; null = everything, n = last n lines (#514)
        options.openLog(outcome.openLog === null ? undefined : outcome.openLog);
        return;
      }
      if (outcome.openTerms === true) {
        options.openTerms();
        return;
      }
      if (outcome.openProviders !== undefined) {
        if (options.manager === undefined) {
          options.push([createEntry({ kind: "error", text: "providers screen unavailable" })]);
          return;
        }
        options.push(outcome.entries);
        options.openProviders(outcome.openProviders);
        return;
      }
      if (outcome.openConfig === true) {
        if (session.configSummary === undefined) {
          options.push([createEntry({ kind: "error", text: "configuration screen unavailable in this session" })]);
          return;
        }
        options.openConfig();
        return;
      }
      if (outcome.openModePicker === true) {
        // #1003: /mode nu abre a tela de configuração no seletor de modo
        if (session.configSummary === undefined) {
          options.push([createEntry({ kind: "error", text: "configuration screen unavailable in this session" })]);
          return;
        }
        options.openConfig("pick");
        return;
      }
      if (outcome.openSessions === true) {
        try {
          options.openSessions();
        } catch (error) {
          options.push([createEntry({ kind: "error", text: errorLine(error, messageOf(error)) })]);
        }
        return;
      }
      if (outcome.lastFile !== undefined) options.commandState.current.lastFile = outcome.lastFile ?? undefined;
      const added = [...outcome.entries];
      const modelChanged = (command.kind === "model" && command.model !== undefined)
        || (command.kind === "provider" && command.action === "use" && command.target !== undefined)
        || (command.kind === "resume" && command.ref !== undefined && !outcome.entries.some((entry) => entry.kind === "error"));
      if (modelChanged) {
        const changedModel = session.snapshot().model;
        try {
          // #1027: lastModel/lastProvider are saved as global user state
          saveTuiConfig(cwd, { lastModel: changedModel, lastProvider: providerOfModelRef(changedModel) });
        } catch (error) {
          added.push(createEntry({ kind: "error", text: errorLine(error, messageOf(error)) }));
        }
        options.logSessionHeader(); // new session header goes to /log (#514)
        if (command.kind === "provider" && command.action === "use") options.refreshHealth();
      }
      // Only session state dedupes (#480): /help, /usage and /save repeat.
      const stateful = command.kind === "model" || command.kind === "provider"
        || command.kind === "resume" || command.kind === "theme" || command.kind === "timeline" || command.kind === "mode";
      options.append(stateful ? added.map((entry) => (entry.kind === "info" ? { ...entry, state: true } : entry)) : added);
      options.syncStatus();
      if (outcome.exit) finish();
      return;
    }
    const messagesBefore = session.snapshot().messages.length;
    liveMessagesFrom.current = messagesBefore;
    const timeline = new TimelineTurnStore(`turn-${Date.now()}`, text);
    liveTimeline.current = timeline;
    refreshTimeline();
    // Q4 (#838): the question tool pauses inside this turn; each bridge event becomes a pinned
    // timeline entry, so the committed turn shows what was asked and what was answered (I-19).
    const questionUnsub = options.questionBridge?.onEvent((event) => {
      const at = new Date().toISOString();
      const changed = event.kind === "question"
        ? timeline.apply({
          kind: "question", turnId: timeline.id, id: event.question.id, header: event.question.header,
          question: event.question.question, options: event.question.options, multiple: event.question.multiple, at,
        })
        : timeline.apply({
          kind: "question.end", turnId: timeline.id, id: event.question.id,
          answer: [...event.answer.choice, ...(event.answer.text.trim() === "" ? [] : [event.answer.text])], at,
        });
      if (changed) refreshTimeline();
    });
    busyRef.current = true;
    const controller = new AbortController();
    turn.current = controller;
    setBusy(true);
    // One sink for the whole turn (#729): the answer and the reasoning both arrive on the
    // turn-event stream, so the sink only coalesces the re-render, and the store is the
    // single place where either text accumulates.
    const answerRefresh = createThrottledSink({
      intervalMs: streamThrottleMs,
      now: () => Date.now(),
      schedule: (cb, ms) => { setTimeout(cb, ms); },
      emit: () => refreshTimeline(),
    });
    /** Commits the live turn to history with a bounded preview of every tool body. */
    const commitTimeline = (status: TimelineTurnStatus): Entry => {
      timeline.setResultsFromMessages(session.snapshot().messages.slice(messagesBefore));
      timeline.complete(status);
      liveTimeline.current = undefined;
      refreshTimeline();
      // #1036: whole bodies only serve the live window. The committed entry keeps
      // the event tree plus bounded previews, and dispose() releases the payloads
      // with the store, so history retention stays flat instead of growing per turn.
      const entry: Entry = createEntry({ kind: "timeline", text: "", timeline: timeline.turn, results: timeline.historyResults() });
      timeline.dispose();
      onTimelineEntry?.(entry);
      return entry;
    };
    try {
      const prompt = materializePrompt(command.text, pendingAttachments.current);
      const attachments = pendingAttachments.current;
      const turnOptions: SendTurnOptions = {
        // Live timeline (#635, #729): the observer only updates rendered state, and the
        // store is the single place where the answer and the reasoning accumulate.
        observer: (event) => {
          if (event.kind === "answer.delta") {
            // The answer text lives in the store; the sink only decides when to redraw.
            timeline.apply(event);
            answerRefresh.add("answer");
            return;
          }
          if (timeline.apply(event)) refreshTimeline();
        },
        ...(attachments.length === 0 ? {} : { attachments, approveAttachment }),
      };
      // Task 10 (#805, spec §5): user turns go through the parent driver when
      // present, so automatic wakes serialize with them.
      const result = await (session.submit !== undefined
        ? session.submit(prompt, controller.signal, turnOptions)
        : session.send(prompt, controller.signal, undefined, undefined, turnOptions));
      pendingAttachments.current = [];
      answerRefresh.flush();
      // Turn summary leaves the conversation and goes to /log (#514, docs/tui-layout.md), lane [turn] (#560)
      options.log(laneLine("turn", "turn completed"));
      options.log(laneLine("turn", statusLine(result)));
      const contextNote = result.warning ? `⚠ context ${Math.round(result.contextRatio * 100)}% (≥80%)` : undefined;
      if (contextNote !== undefined) {
        // First occurrence stays inline only; repeats go to /log (#514, doc §/log), lane [warning] (#560)
        if (contextInlineRef.current) options.log(laneLine("warning", contextNote));
        else contextInlineRef.current = true;
      }
      const timelineEntry = commitTimeline("done");
      const finalText = sanitizeBlockText(result.final);
      options.append([
        timelineEntry,
        // #909: a turn always renders a visible line, even when the final text is empty.
        createEntry({ kind: "assistant", text: finalText.trim() === "" ? "(empty completion)" : finalText }),
        // A warning that changes the answer stays inline once; repetition is state (#480).
        ...(contextNote === undefined ? [] : [createEntry({ kind: "info" as const, state: true, text: contextNote })]),
        ...(result.trimmed ? [createEntry({ kind: "info" as const, state: true, text: "older turn discarded" })] : []),
      ]);
    } catch (error) {
      const timelineEntry = commitTimeline(timeline.status === "running" ? "failed" : timeline.status);
      options.append([
        timelineEntry,
        createEntry({ kind: "error", text: errorLine(error, messageOf(error)) }),
      ]);
      if (isFatalSessionError(error)) exitRequested.current = true;
    } finally {
      questionUnsub?.();
      if (liveTimeline.current === timeline) {
        options.append([commitTimeline(timeline.status === "running" ? "failed" : timeline.status)]);
      }
      answerRefresh.flush(); // invalidate a pending timer: no redraw after the turn
      const saved = options.persist(true);
      if (saved.failed) options.commandState.current.lastFile = undefined;
      else if (saved.path !== undefined) options.commandState.current.lastFile = saved.path;
      options.syncStatus();
      busyRef.current = false;
      turn.current = undefined;
      setBusy(false);
      if (exitRequested.current) finish();
    }
  };

  /** Sends the next queued message, if any (#560). */
  const drainQueue = (): void => {
    const next = queueRef.current.shift();
    setQueued(queueRef.current.length);
    if (next !== undefined) void dispatch(next);
  };

  /**
   * Sends `raw` and, when the submission does not open a turn (slash command),
   * drains the rest of the queue (#560). Long turns drain in their own `finally`.
   */
  const dispatch = async (raw: string): Promise<void> => {
    try {
      await submitText(raw);
    } finally {
      if (!exited.current && !exitRequested.current && !busyRef.current) drainQueue();
    }
  };

  const enqueue = (raw: string): void => {
    const text = raw.trim();
    if (text === "") return;
    queueRef.current.push(text);
    setQueued(queueRef.current.length);
  };

  return {
    busy,
    queued,
    toolsExpanded,
    reasoningExpanded,
    liveTimeline: liveTimeline.current,
    busyRef,
    dispatch,
    enqueue,
    toggleToolOutput,
    toggleThinking,
    finish,
    abort,
  };
}
