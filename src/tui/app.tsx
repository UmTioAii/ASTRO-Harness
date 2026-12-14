/** TUI composition (#595): session state, effects and the four TUIX zones; handlers live in modules. */
import { useWindowSize } from "ink";
import { useEffect, useRef, useState, type ReactElement } from "react";
import type { ChatSession } from "../chat/repl";
import { toSessionRecord } from "../chat/store";
import type { SessionApi, SessionSummary } from "../chat/session-api";
import { DEFAULT_PERMISSION_MODE } from "../permissions";
import { sanitizeBlockText } from "../sanitize-external";
import { createEntry, type CommandState, type Entry } from "./commands";
import { COMMANDS, completionItems, suggestionWindow } from "./editor";
import type { ApprovalBridge, ApprovalQuestion } from "./approvals";
import type { PendingQuestion, QuestionBridge } from "./question-bridge";
import { ConsentScreen } from "./consent-screen";
import type { ShellRunner } from "./shell";
import { budgetColor, footerModel, footerRowCount, modeBanner, modeColor } from "./footer";
import { tailLog } from "./log";
import { errorLine } from "./error-hint";
import { indexFiles } from "./files";
import { loadTuiConfig, saveTuiConfig, getThemeColors, providerTint, supportsTruecolor, type Theme, type TimelineVerbosity } from "./theme";
import { TOAST_TICK_MS, TOAST_TTL_MS, pruneToasts, pushToast, type Toast } from "./toasts";
import { STREAM_THROTTLE_MS } from "./stream";
import { budgetSegment } from "../chat/usage";
import { HISTORY_LIMIT, hiddenCount } from "./history";
import { renderTimelineZones, type TimelineState, type TimelineView } from "./timeline";
import { messageOf } from "./entries";
import { renderScreen } from "./screens";
import { useTurn } from "./turn";
import { useTuiKeys } from "./keys";
import { useAlarms } from "./alarms";
import { AppFrame } from "./app-frame";
import { frameBudget } from "./frame-budget";
import { useStatusLog } from "./use-status-log"; import { useModelRefresh } from "./use-model-refresh";
import { activityGlyphFor, useSpinnerClock, useTurnClock } from "./use-turn-clock"; import { usePager } from "./use-pager";

export interface TuiAppProps {
  session: ChatSession;
  cwd: string;
  branch?: string;
  sessionApi?: SessionApi;
  approvals?: ApprovalBridge;
  /** Q4 (#838): the question tool's bridge; when it has a pending question the panel takes over. */
  questionBridge?: QuestionBridge;
  /** F9 (#875): folder trust is asked on the consent overlay, not a text prompt. */
  consentBridge?: import("./consent-bridge").ConsentBridge;
  shell?: ShellRunner;
  manager?: import("../providers/profile-manager").ProfileManager;
  onExit?: () => void;
  /** Tempo de vida dos toasts em ms (#64); testes usam valores curtos. */
  toastTtlMs?: number;
  /** Janela do throttle de streaming em ms (#64); default STREAM_THROTTLE_MS. */
  streamThrottleMs?: number;
  /** Entradas do histórico visíveis no <Static> (#64); default HISTORY_LIMIT. */
  historyLimit?: number;
  /** Observer for a completed turn before it enters history (#635). */
  onTimelineEntry?: (entry: Entry) => void;
  /** Salva uma chave digitada no cofre (#350); ausente desabilita o caminho de segredo. */
  saveSecret?: (providerId: string, secret: string) => string;
  /** Desfaz uma credencial criada quando o perfil não pôde ser salvo (#350). */
  discardSecret?: (ref: string) => void;
  onEntryRender?: (id: string) => void;
}

/** The identity row. Exported so a width guard can name the one row <Static> prints before a resize. */
export const WELCOME = "astro · /help for commands · /exit to quit";

export function TuiApp({ session, cwd, branch, sessionApi, approvals, questionBridge, consentBridge, shell, manager, onExit, toastTtlMs = TOAST_TTL_MS, streamThrottleMs = STREAM_THROTTLE_MS, historyLimit = HISTORY_LIMIT, saveSecret, discardSecret, onTimelineEntry, onEntryRender }: TuiAppProps): ReactElement {
  const { columns, rows } = useWindowSize();
  const width = columns !== undefined && columns > 0 ? columns : 80;
  const [entries, setEntries] = useState<Entry[]>([createEntry({ kind: "info", text: WELCOME })]);
  /** Session state appears once per session (#480): marked entries dedupe by text.
   *  #908: entries also dedupe by `id` when present, and admission normalizes so every
   *  entry in the `<Static>` array carries an id. */
  const appendEntries = (added: Entry[]): void => {
    setEntries((current) => {
      const seenIds = new Set(current.filter((entry) => entry.id !== undefined).map((entry) => entry.id));
      const seenStateText = new Set(current.filter((entry) => entry.state === true).map((entry) => entry.text));
      const fresh = added.filter((entry) => {
        if (entry.id !== undefined && seenIds.has(entry.id)) return false;
        if (entry.state === true && seenStateText.has(entry.text)) return false;
        return true;
      });
      if (fresh.length === 0) return current;
      return [...current, ...fresh.map((entry) => createEntry(entry))];
    });
  };
  const pushEntries = (added: Entry[]): void => {
    setEntries((current) => [...current, ...added.map((entry) => createEntry(entry))]);
  };
  const [question, setQuestion] = useState<ApprovalQuestion | undefined>(() => approvals?.current());
  // Q4 (#838): the question tool's pending question drives the panel (first dynamic block).
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | undefined>(() => questionBridge?.current());
  const [files, setFiles] = useState<string[]>([]);
  const [selected, setSelected] = useState(0);
  const [input, setInputState] = useState("");
  const inputRef = useRef("");
  const setInput = (update: (current: string) => string): void => {
    inputRef.current = update(inputRef.current);
    setInputState(inputRef.current);
  };
  const [initialConfig] = useState(() => loadTuiConfig(cwd));
  const [theme, setTheme] = useState<Theme>(initialConfig.theme);
  /** F11 (#892): identity color resolved once per render from the active theme and `tui.json`. */
  const tint = (key: string): string =>
    providerTint(key, theme, { overrides: initialConfig.providerTint, truecolor: supportsTruecolor() });
  /** Runtime timeline verbosity (#679); `/timeline` switches and persists it. */
  const [verbosity, setVerbosity] = useState<TimelineVerbosity>(initialConfig.verbosity ?? "standard");
  const colors = getThemeColors(theme);
  const persistTheme = (next: Theme): void => {
    // persist before applying: a write failure never leaves the TUI in a theme that does not survive a restart
    saveTuiConfig(cwd, { theme: next });
    setTheme(next);
  };
  const persistVerbosity = (next: TimelineVerbosity): void => {
    // same order as the theme: persist first, then apply the live state
    saveTuiConfig(cwd, { verbosity: next });
    setVerbosity(next);
  };
  const { status, syncStatus, refreshHealth, logLine, logSessionHeader, logHeader, invalidateHealth, logRef } = useStatusLog(session, manager);
  const [screen, setScreen] = useState<{ mode: "list" | "add" | "edit" | "remove"; target?: string } | undefined>(undefined);
  const [logScreen, setLogScreen] = useState<{ n?: number } | undefined>(undefined); // `/log` screen (#514)
  const [consentFolder, setConsentFolder] = useState<string | undefined>(consentBridge?.current());
  useEffect(() => consentBridge?.subscribe(setConsentFolder), [consentBridge]);
  // `/config` screen (#273); #1003: `"pick"` abre direto no seletor de permissions.mode (vindo do `/mode` nu)
  const [configOpen, setConfigOpen] = useState<undefined | "main" | "pick">(undefined);
  const [termsOpen, setTermsOpen] = useState(false); // `/terms` screen (#875)
  const [modelPicker, setModelPicker] = useState(false);
  const [sessionPicker, setSessionPicker] = useState(false); // `/sessions` modal (#64)
  const [diffOpen, setDiffOpen] = useState(false); // approval diff overlay (#64 D2)
  const diffOpenRef = useRef(false);
  const [sessionList, setSessionList] = useState<SessionSummary[]>([]);
  const [favorites, setFavorites] = useState<string[]>(initialConfig.favoriteModels ?? []);
  const [recents, setRecents] = useState<string[]>(initialConfig.recentModels ?? []);
  const commandState = useRef<CommandState>({});
  const [toasts, setToasts] = useState<Toast[]>([]);
  const addToast = (toast: { kind: Toast["kind"]; text: string }): void => {
    setToasts((current) => pushToast(current, toast, Date.now()));
  };
  const { refreshing: modelsRefreshing, refresh } = useModelRefresh({ session, push: pushEntries });
  // History window (#64, #908): entries stay full and monotonic; the marker counts hidden ones.

  // Removes expired toasts; only ticks when something is on screen
  useEffect(() => {
    if (toasts.length === 0) return;
    const timer = setInterval(
      () => setToasts((current) => pruneToasts(current, Date.now(), toastTtlMs)),
      TOAST_TICK_MS,
    );
    return () => clearInterval(timer);
  }, [toasts.length, toastTtlMs]);

  useEffect(() => {
    approvals?.subscribe((pendingQuestion) => {
      setQuestion(pendingQuestion);
      if (pendingQuestion === undefined || pendingQuestion.diff === undefined) {
        // answered or a new question without a diff: the overlay does not stay open
        // (aligns the useInput guard with the overlay render condition)
        diffOpenRef.current = false;
        setDiffOpen(false);
      }
    });
  }, [approvals]);

  // Task 10 (#805, spec §7): automatic subagent wakes run outside a dispatched
  // turn, so they render through the session's wake subscription.
  useEffect(() => {
    if (session.onWake === undefined) return;
    return session.onWake((result) => {
      appendEntries([
        createEntry({ kind: "info", text: "automatic subagent wake" }),
        createEntry({ kind: "assistant", text: sanitizeBlockText(result.final) }),
      ]);
      syncStatus();
    });
  }, [session]);

  useEffect(() => {
    const unsubscribe = questionBridge?.subscribe((pending) => setPendingQuestion(pending));
    return () => unsubscribe?.();
  }, [questionBridge]);

  useEffect(() => {
    setFiles(indexFiles(cwd));
  }, [cwd]);

  // Session header enters the /log buffer on open (#514)
  useEffect(() => {
    logSessionHeader();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs on mount only
  }, []);

  const persist = (report: boolean): { path?: string; failed: boolean } => {
    if (sessionApi === undefined) return { failed: false };
    try {
      sessionApi.save(toSessionRecord(session.snapshot()));
      return { path: sessionApi.databasePath, failed: false };
    } catch (error) {
      if (report) pushEntries([createEntry({ kind: "error", text: errorLine(error, messageOf(error)) })]);
      return { failed: true };
    }
  };

  const turn = useTurn({
    session,
    cwd,
    ...(sessionApi === undefined ? {} : { sessionApi }),
    ...(manager === undefined ? {} : { manager }),
    ...(shell === undefined ? {} : { shell }),
    ...(approvals === undefined ? {} : { approvals }),
    ...(questionBridge === undefined ? {} : { questionBridge }),
    streamThrottleMs,
    ...(onTimelineEntry === undefined ? {} : { onTimelineEntry }),
    append: appendEntries,
    push: pushEntries,
    syncStatus,
    persist,
    log: logLine,
    commandState,
    theme,
    setTheme: persistTheme,
    verbosity,
    setVerbosity: persistVerbosity,
    refreshHealth: () => { void refreshHealth(); },
    logSessionHeader,
    openLog: (n) => setLogScreen(n === undefined ? {} : { n }),
  openTerms: () => setTermsOpen(true),
    openProviders: (next) => setScreen(next),
    openConfig: (view = "main") => setConfigOpen(view),
    openSessions: () => {
      setSessionList(sessionApi?.list() ?? []);
      setSessionPicker(true);
    },
    openModelPicker: () => { setModelPicker(true); refresh(); },
    ...(onExit === undefined ? {} : { onExit }),
  });

  const { budget } = useAlarms({ session, status, log: logLine, toast: addToast });
  const timelineExpanded: TimelineView["expanded"] = { tools: turn.toolsExpanded, reasoning: turn.reasoningExpanded };
  const pager = usePager({ entries, verbosity, width, push: pushEntries });

  const place = branch === undefined ? cwd : `${cwd} (${branch})`;
  const suggestions = question === undefined ? completionItems(input, COMMANDS, files) : [];
  const selectedIndex = suggestions.length === 0 ? 0 : Math.min(selected, suggestions.length - 1);
  const win = suggestionWindow(suggestions.length, selectedIndex);
  const mode = session.permissionMode?.() ?? DEFAULT_PERMISSION_MODE;

  useTuiKeys({
    suspended: screen !== undefined || modelPicker || configOpen !== undefined || sessionPicker || diffOpen || logScreen !== undefined || pager.state.pager !== undefined || pendingQuestion !== undefined || consentFolder !== undefined || termsOpen,
    ...(approvals === undefined ? {} : { approvals }),
    ...(question === undefined ? {} : { question }),
    ...(pendingQuestion === undefined ? {} : { pendingQuestion }),
    diffOpen: diffOpenRef,
    openDiff: () => setDiffOpen(true),
    openPager: pager.open,
    busy: turn.busy,
    busyRef: turn.busyRef,
    dispatch: turn.dispatch,
    enqueue: turn.enqueue,
    toggleToolOutput: turn.toggleToolOutput,
    toggleThinking: turn.toggleThinking,
    finish: turn.finish,
    abort: turn.abort,
    session,
    ...(sessionApi === undefined ? {} : { sessionApi }),
    theme,
    append: appendEntries,
    setTheme: persistTheme,
    inputRef,
    setInput,
    suggestions,
    selectedIndex,
    setSelected,
    cwd,
    setFiles,
  });

  // The clock hooks sit below `const turn` and above the consent return: above them,
  // `turn` does not exist yet; below them the hook order breaks whenever a modal renders first.
  const clockTick = useTurnClock(turn.busy, turn.liveTimeline); const spinnerFrame = useSpinnerClock(turn.busy); // #916: 80 ms activity-line spinner frame

  const screenView = renderScreen(
    {
      ...(logScreen === undefined ? {} : { log: logScreen }),
      diffOpen,
      ...(question === undefined ? {} : { question }),
      sessionsOpen: sessionPicker,
      sessions: sessionList,
      modelsOpen: modelPicker,
      modelsRefreshing,
      ...pager.state,
      configOpen,
      termsOpen,
      ...(screen === undefined ? {} : { providers: screen }),
    },
    {
      session,
      cwd,
      ...(sessionApi === undefined ? {} : { sessionApi }),
      ...(manager === undefined ? {} : { manager }),
      colors,
      theme,
      tint,
      statusModel: status.model,
      favorites,
      recents,
      commandState,
      append: appendEntries,
      push: pushEntries,
      syncStatus,
      logSessionHeader,
      logHeader,
      logLines: (n) => tailLog(logRef.current, n),
      refreshHealth: () => { void refreshHealth(); },
      invalidateHealth,
      setSessions: setSessionList,
      setFavorites,
      setRecents,
      ...(saveSecret === undefined ? {} : { saveSecret }),
      ...(discardSecret === undefined ? {} : { discardSecret }),
      finish: turn.finish,
      closeLog: () => setLogScreen(undefined),
      closeTerms: () => setTermsOpen(false),
      closeDiff: () => {
        diffOpenRef.current = false;
        setDiffOpen(false);
      },
      closeSessions: () => setSessionPicker(false),
      closeModels: () => setModelPicker(false),
      closeConfig: () => setConfigOpen(undefined),
      closeProviders: () => setScreen(undefined),
      closePager: pager.close,
    },
  );
  const activeScreen = consentFolder === undefined ? screenView : <ConsentScreen kind="trust" theme={theme} cwd={consentFolder} onDecision={(accept) => consentBridge?.answer(accept)} />;

  // Four TUIX zones (#635): the components only render `renderTimelineZones` lines.
  const timelineStatus = { model: status.model, mode, costUsd: status.costUsd };
  // Zone 2 is one line (#729): `▸ thinking` before content, `▸ responding` while it streams.
  const liveState: TimelineState = !turn.busy
    ? { kind: "done" }
    : turn.liveTimeline !== undefined && turn.liveTimeline.turn.entries.length > 0
      ? { kind: "streaming", partial: "" }
      : { kind: "thinking", elapsedMs: clockTick * 1000 };
  const liveView = turn.liveTimeline?.view(liveState, timelineStatus, timelineExpanded);
  const liveViewWithVerbosity = liveView === undefined ? undefined : { ...liveView, verbosity, activityGlyph: activityGlyphFor({ tty: process.stdout.isTTY === true, verbosity, frame: spinnerFrame }) }; // #916: glyph only on the live view, never in <Static>
  const composerMark = renderTimelineZones({ state: { kind: "done" }, status: timelineStatus }, width).composer[0] ?? "❯";
  const inputLines = input.split("\n");
  const banner = modeBanner(mode);
  // Live-area cap (#726, #784): the dynamic chrome is priced in wrapped rows; the committed
  // `<Static>` scrollback is not (#908 marker aside). #914: below 100 columns the footer draws an extra hint row, subtracted from the priced rows below.
  const frameCost = frameBudget({
    rows,
    width,
    input,
    busy: turn.busy,
    suggestions,
    win,
    ...(question === undefined ? {} : { question }),
    toasts,
    queued: turn.queued,
    hiddenEntries: hiddenCount(entries.length, historyLimit),
    ...(pendingQuestion === undefined ? {} : { pendingQuestion }),
    ...(banner === undefined ? {} : { banner }),
  });
  return (
    <AppFrame
      width={width}
      entries={entries}
      showIdentity={turn.liveTimeline === undefined && entries.every((entry) => entry.kind === "info")}
      identityView={{ state: { kind: "empty" }, status: timelineStatus }}
      historyLimit={historyLimit}
      {...(pendingQuestion === undefined ? {} : { pendingQuestion })}
      {...(liveViewWithVerbosity === undefined ? {} : { liveView: liveViewWithVerbosity })}
      liveRows={Math.max(0, frameCost.liveRows - (footerRowCount(width) - 1))}
      panelMaxRows={Math.max(0, frameCost.panelMaxRows - (footerRowCount(width) - 1))}
      timelineExpanded={timelineExpanded}
      verbosity={verbosity}
      colors={colors}
      toasts={toasts}
      queued={turn.queued}
      {...(banner === undefined ? {} : { banner })}
      mode={mode}
      {...(question === undefined ? {} : { question })}
      input={input}
      inputLines={inputLines}
      composerMark={composerMark}
      busy={turn.busy}
      suggestions={suggestions}
      selectedIndex={selectedIndex}
      win={win}
      footerProvider={session.providerName?.()} footerModel={footerModel(status.model)}
      footerPlace={place}
      costUsd={status.costUsd}
      {...(budget === undefined ? {} : { budgetText: budgetSegment(budget) })}
      {...(budget === undefined || budgetColor(budget, colors) === undefined ? {} : { budgetTone: budgetColor(budget, colors) })}
      tint={tint}
      {...(activeScreen === undefined ? {} : { screen: activeScreen })}
      {...(onEntryRender === undefined ? {} : { onEntryRender })}
    />
  );
}
