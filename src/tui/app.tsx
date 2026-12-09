/** TUI composition (#595): session state, effects and the four TUIX zones; handlers live in modules. */
import { Box, Static, Text, useWindowSize } from "ink";
import { useEffect, useRef, useState, type ReactElement } from "react";
import type { ChatSession } from "../chat/repl";
import { toSessionRecord } from "../chat/store";
import type { SessionApi, SessionSummary } from "../chat/session-api";
import { DEFAULT_PERMISSION_MODE } from "../permissions";
import { sanitizeBlockText } from "../sanitize-external";
import type { CommandState, Entry } from "./commands";
import { COMMANDS, completionItems, suggestionWindow } from "./editor";
import type { ApprovalBridge, ApprovalQuestion } from "./approvals";
import { QUESTION_DISMISSED_RESULT, type PendingQuestion, type QuestionBridge } from "./question-bridge";
import { ConsentScreen } from "./consent-screen";
import { QuestionPanel, questionPanelRows } from "./question-panel";
import type { ShellRunner } from "./shell";
import { budgetColor, footerBase, footerColumns, footerModel, modeBanner, modeColor, packageVersion } from "./footer";
import { FooterModel } from "./footer-model";
import { appendLog, laneLine, sessionHeaderLine, tailLog } from "./log";
import { errorLine } from "./error-hint";
import { indexFiles } from "./files";
import { providerHealth } from "./health";
import { loadTuiConfig, saveTuiConfig, getThemeColors, providerTint, supportsTruecolor, type Theme, type TimelineVerbosity } from "./theme";
import { TOAST_TICK_MS, TOAST_TTL_MS, pruneToasts, pushToast, toastLine, type Toast } from "./toasts";
import { STREAM_THROTTLE_MS } from "./stream";
import { budgetSegment } from "../chat/usage";
import { HISTORY_LIMIT, visibleWindow } from "./history";
import { approvalRows, estimateRows, liveAreaBudget } from "./viewport";
import { renderTimelineZones, type TimelineState, type TimelineView } from "./timeline";
import { TimelineZone } from "./timeline-zones";
import { EntryLine, messageOf, statusOf, type Status } from "./entries";
import { renderScreen } from "./screens";
import { useTurn } from "./turn";
import { useTuiKeys } from "./keys";
import { useAlarms } from "./alarms";
import { Composer, composerChromeRows } from "./composer";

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
}

/** The identity row. Exported so a width guard can name the one row <Static> prints before a resize. */
export const WELCOME = "astro · /help for commands · /exit to quit";

export function TuiApp({ session, cwd, branch, sessionApi, approvals, questionBridge, consentBridge, shell, manager, onExit, toastTtlMs = TOAST_TTL_MS, streamThrottleMs = STREAM_THROTTLE_MS, historyLimit = HISTORY_LIMIT, saveSecret, discardSecret, onTimelineEntry }: TuiAppProps): ReactElement {
  const { columns, rows } = useWindowSize();
  const width = columns !== undefined && columns > 0 ? columns : 80;
  const [entries, setEntries] = useState<Entry[]>([{ kind: "info", text: WELCOME }]);
  /** Session state appears once per session (#480): only marked entries dedupe. */
  const appendEntries = (added: Entry[]): void => {
    setEntries((current) => {
      const seen = new Set(current.filter((entry) => entry.state === true).map((entry) => entry.text));
      const fresh = added.filter((entry) => entry.state !== true || !seen.has(entry.text));
      return fresh.length === 0 ? current : [...current, ...fresh];
    });
  };
  const pushEntries = (added: Entry[]): void => {
    setEntries((current) => [...current, ...added]);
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
  const [status, setStatus] = useState<Status>(() => statusOf(session.snapshot()));
  const syncStatus = (): void => setStatus(statusOf(session.snapshot()));
  const healthToken = useRef(0);
  const activeProvider = (): string => session.providerName?.() ?? session.snapshot().model.split("/")[0]!;
  const refreshHealth = async (): Promise<void> => {
    if (session.health === undefined) return;
    const token = ++healthToken.current;
    const provider = activeProvider();
    try {
      const report = await session.health();
      if (token !== healthToken.current) return;
      const state = providerHealth(report, provider);
      // Only health transitions go to /log (#514, docs/tui-layout.md §/log)
      if (state !== undefined) {
        const line = laneLine("health", `health: ${provider} ${state}`); // separate lane (#560)
        if (lastHealthLogRef.current !== line) {
          lastHealthLogRef.current = line;
          logLine(line);
        }
      }
    } catch {
      // check failed: nothing to log, and no stale health survives (the banner that showed it is gone, #595)
    }
  };
  const [screen, setScreen] = useState<{ mode: "list" | "add" | "edit" | "remove"; target?: string } | undefined>(undefined);
  const [logScreen, setLogScreen] = useState<{ n?: number } | undefined>(undefined); // `/log` screen (#514)
  const [consentFolder, setConsentFolder] = useState<string | undefined>(consentBridge?.current());
  useEffect(() => consentBridge?.subscribe(setConsentFolder), [consentBridge]);
  const [configOpen, setConfigOpen] = useState(false); // `/config` screen (#273)
  const [termsOpen, setTermsOpen] = useState(false); // `/terms` screen (#875)
  const [modelPicker, setModelPicker] = useState(false);
  const [sessionPicker, setSessionPicker] = useState(false); // `/sessions` modal (#64)
  const [diffOpen, setDiffOpen] = useState(false); // approval diff overlay (#64 D2)
  const diffOpenRef = useRef(false);
  const [sessionList, setSessionList] = useState<SessionSummary[]>([]);
  const [favorites, setFavorites] = useState<string[]>(initialConfig.favoriteModels ?? []);
  const [recents, setRecents] = useState<string[]>(initialConfig.recentModels ?? []);
  const commandState = useRef<CommandState>({});
  // In-memory session log (#514): ring in a ref, never persisted (audit/ledger are the durable source)
  const logRef = useRef<string[]>([]);
  const lastLogHeaderRef = useRef<string | undefined>(undefined);
  const lastHealthLogRef = useRef<string | undefined>(undefined); // only health transitions go to /log (#514)
  const logLine = (line: string): void => {
    logRef.current = appendLog(logRef.current, line);
  };
  const endpointOf = (): string =>
    manager?.list().find((item) => item.id === activeProvider())?.baseUrl ?? "-";
  /** Session header goes to /log (version, provider/model, endpoint); only writes when it changes. */
  const logSessionHeader = (): void => {
    const header = sessionHeaderLine({ version: packageVersion(), model: session.snapshot().model, endpoint: endpointOf() });
    if (lastLogHeaderRef.current === header) return;
    lastLogHeaderRef.current = header;
    logLine(laneLine("session", header)); // separate lane in /log (#560)
  };
  const [toasts, setToasts] = useState<Toast[]>([]);
  const addToast = (toast: { kind: Toast["kind"]; text: string }): void => {
    setToasts((current) => pushToast(current, toast, Date.now()));
  };
  // History virtualization (#64): Ink's <Static> is append-only by count
  // (items.slice(index)), so the window cut happens in a separate update (effect
  // below), never atomically with the append — otherwise border items would be
  // skipped. The hidden ones become a marker above <Static>.
  const [hiddenEntries, setHiddenEntries] = useState(0);
  useEffect(() => {
    if (entries.length <= historyLimit) return;
    setHiddenEntries((hidden) => hidden + (entries.length - historyLimit));
    setEntries((current) => visibleWindow(current, historyLimit));
  }, [entries.length, historyLimit]);

  // Toasts stay for transient confirmations (copy/export). Errors are inline lines
  // with a next step; no toast duplicating the history (#480).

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
        { kind: "info", text: "automatic subagent wake" },
        { kind: "assistant", text: sanitizeBlockText(result.final) },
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
      if (report) pushEntries([{ kind: "error", text: errorLine(error, messageOf(error)) }]);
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
    openConfig: () => setConfigOpen(true),
    openSessions: () => {
      setSessionList(sessionApi?.list() ?? []);
      setSessionPicker(true);
    },
    openModelPicker: () => setModelPicker(true),
    ...(onExit === undefined ? {} : { onExit }),
  });

  const { budget } = useAlarms({ session, status, log: logLine, toast: addToast });

  const place = branch === undefined ? cwd : `${cwd} (${branch})`;
  const suggestions = question === undefined ? completionItems(input, COMMANDS, files) : [];
  const selectedIndex = suggestions.length === 0 ? 0 : Math.min(selected, suggestions.length - 1);
  const win = suggestionWindow(suggestions.length, selectedIndex);
  const mode = session.permissionMode?.() ?? DEFAULT_PERMISSION_MODE;

  useTuiKeys({
    suspended: screen !== undefined || modelPicker || configOpen || sessionPicker || diffOpen || logScreen !== undefined || pendingQuestion !== undefined || consentFolder !== undefined || termsOpen,
    ...(approvals === undefined ? {} : { approvals }),
    ...(question === undefined ? {} : { question }),
    diffOpen: diffOpenRef,
    openDiff: () => setDiffOpen(true),
    busy: turn.busy,
    busyRef: turn.busyRef,
    dispatch: turn.dispatch,
    enqueue: turn.enqueue,
    toggleToolOutput: turn.toggleToolOutput,
    toggleThinking: turn.toggleThinking,
    finish: turn.finish,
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

  // The activity line prices the pre-answer phase (#729): the renderer holds no clock, so
  // the app ticks once a second while a turn is live. Resolution is one second. These hooks
  // sit below `const turn` and above the `screenView` return: above it, `turn` does not exist
  // yet, and below it the hook order breaks whenever a modal renders first.
  const [clockTick, setClockTick] = useState(0);
  const [pricedTurn, setPricedTurn] = useState<typeof turn.liveTimeline>(undefined);
  // A new turn is a new price. Adjusting the state during render, not inside an effect, is
  // what keeps the *first* frame of the turn correct: an effect runs after that frame has
  // already committed, so the user would see one flash of the previous turn's seconds.
  if (turn.busy && turn.liveTimeline !== undefined && pricedTurn !== turn.liveTimeline) {
    setPricedTurn(turn.liveTimeline);
    setClockTick(0);
  }
  useEffect(() => {
    if (!turn.busy) return;
    const id = setInterval(() => setClockTick((tick) => tick + 1), 1000);
    return () => clearInterval(id);
  }, [turn.busy]);

  const screenView = renderScreen(
    {
      ...(logScreen === undefined ? {} : { log: logScreen }),
      diffOpen,
      ...(question === undefined ? {} : { question }),
      sessionsOpen: sessionPicker,
      sessions: sessionList,
      modelsOpen: modelPicker,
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
      logHeader: () => sessionHeaderLine({ version: packageVersion(), model: status.model, endpoint: endpointOf() }),
      logLines: (n) => tailLog(logRef.current, n),
      refreshHealth: () => { void refreshHealth(); },
      invalidateHealth: () => { healthToken.current++; },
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
      closeConfig: () => setConfigOpen(false),
      closeProviders: () => setScreen(undefined),
    },
  );
  if (consentFolder !== undefined) {
    return <ConsentScreen kind="trust" theme={theme} cwd={consentFolder} onDecision={(accept) => consentBridge?.answer(accept)} />;
  }
  if (screenView !== undefined) return screenView;

  // Four TUIX zones (#635): the components only render `renderTimelineZones` lines.
  const timelineStatus = { model: status.model, mode, costUsd: status.costUsd };
  const timelineExpanded: TimelineView["expanded"] = { tools: turn.toolsExpanded, reasoning: turn.reasoningExpanded };
  // Zone 2 is one line (#729): `▸ thinking` before the turn produces content, `▸ responding`
  // while the answer streams. Both live in the timeline, never in a separate box.
  const liveState: TimelineState = !turn.busy
    ? { kind: "done" }
    : turn.liveTimeline !== undefined && turn.liveTimeline.turn.entries.length > 0
      ? { kind: "streaming", partial: "" }
      : { kind: "thinking", elapsedMs: clockTick * 1000 };
  const liveView = turn.liveTimeline?.view(liveState, timelineStatus, timelineExpanded);
  const liveViewWithVerbosity = liveView === undefined ? undefined : { ...liveView, verbosity };
  const composerMark = renderTimelineZones({ state: { kind: "done" }, status: timelineStatus }, width).composer[0] ?? "❯";
  const inputLines = input.split("\n");
  // Live-area cap (#726, #784): the body never grows past the rows left after the chrome this
  // component draws in the dynamic frame. Ink bounds only the dynamic frame against the
  // viewport (`staticOutput` is separate), so the committed `<Static>` scrollback is terminal
  // scrollback and is never priced here. Each term is priced in wrapped rows, not in entries:
  // the composer grows with the input, the completions, an approval and the hint wrap at the
  // terminal width (`composerChromeRows`), the status line wraps on a long path, and the queue
  // notice, the hidden-history marker and the mode banner are occasional lines of the same
  // dynamic frame.
  const statusText = [
    footerModel(status.model),
    footerBase({ place, tokensIn: status.tokensIn, tokensOut: status.tokensOut, costUsd: status.costUsd }),
    ...(budget === undefined ? [] : [budgetSegment(budget)]),
    `mode: ${mode}`,
  ].join(" · ");
  const banner = modeBanner(mode);
  // F12 (#895, #512): two sides of values, fitted to the terminal width.
  const footer = footerColumns({
    model: footerModel(status.model),
    place,
    costUsd: status.costUsd,
    ...(budget === undefined ? {} : { budget: budgetSegment(budget) }),
    mode,
  }, width);
  const footerRight: Array<{ key: string; text: string; style: { color?: string; dimColor?: boolean } }> = [];
  if (footer.cost !== undefined) footerRight.push({ key: "cost", text: footer.cost, style: { dimColor: true } });
  if (footer.budget !== undefined) {
    const tone = budget === undefined ? undefined : budgetColor(budget, colors);
    footerRight.push({ key: "budget", text: footer.budget, style: tone === undefined ? { dimColor: true } : { color: tone } });
  }
  const modeTone = modeColor(mode, colors);
  footerRight.push({ key: "mode", text: footer.mode, style: modeTone === undefined ? {} : { color: modeTone } });
  const liveRows = liveAreaBudget(rows, {
    composerLines: question === undefined
      ? composerChromeRows(input, turn.busy, suggestions, win, width)
      : approvalRows(question.text, width, question.diff !== undefined),
    statusLines: estimateRows(statusText, width),
    toastLines: toasts.reduce((total, toast) => total + estimateRows(toastLine(toast), width), 0),
    extraLines: (turn.queued > 0 ? estimateRows(`queue: ${turn.queued} queued (sent at the end of the turn)`, width) : 0)
      + (hiddenEntries > 0 ? estimateRows(`… ${hiddenEntries} earlier messages`, width) : 0)
      // Q4 (#838): the panel is chrome, not live timeline; price the editor row too so typing
      // "other…" never grows the frame past the viewport.
      + (pendingQuestion === undefined ? 0 : questionPanelRows(pendingQuestion.question, width, true))
      + (banner === undefined ? 0 : estimateRows(banner, width)),
  });
  return (
    <Box flexDirection="column">
      {turn.liveTimeline === undefined && entries.every((entry) => entry.kind === "info")
        ? <TimelineZone view={{ state: { kind: "empty" }, status: timelineStatus }} width={width} zone="identity" />
        : null}
      {hiddenEntries > 0 ? <Text dimColor>{`… ${hiddenEntries} earlier messages`}</Text> : null}
      <Static items={entries}>
        {(entry, index) => <EntryLine key={index} entry={entry} colors={colors} expanded={timelineExpanded} verbosity={verbosity} />}
      </Static>
      {/* Q4 (#838): the pending question is the first dynamic block, above the live timeline. */}
      {pendingQuestion === undefined ? null : (
        <QuestionPanel
          key={pendingQuestion.question.id}
          question={pendingQuestion.question}
          width={width}
          colors={colors}
          onAnswer={(answer) => pendingQuestion.resolve(answer)}
          onDismiss={() => pendingQuestion.resolve(QUESTION_DISMISSED_RESULT)}
        />
      )}
      {/* #784: when the dynamic chrome alone fills the viewport the live zone is dropped (contract in viewport.ts). */}
      {liveViewWithVerbosity !== undefined && liveRows > 0
        ? <TimelineZone view={liveViewWithVerbosity} width={width} zone="timeline" maxLiveRows={liveRows} colors={colors} answerAsComponent />
        : null}
      {toasts.map((toast) => (
        <Text key={toast.id} color={toast.kind === "error" ? colors.error : toast.kind === "warning" ? colors.warning : colors.accent}>
          {toastLine(toast)}
        </Text>
      ))}
      {turn.queued > 0 ? <Text color={colors.warning}>{`queue: ${turn.queued} queued (sent at the end of the turn)`}</Text> : null}
      {banner === undefined ? null : (
        // Persistent alert banner (#270, #714): the risk stays visible while bypass is on.
        <Text color={modeColor(mode, colors)}>{banner}</Text>
      )}
      <Composer
        colors={colors}
        mode={mode}
        {...(question === undefined ? {} : { question })}
        input={input}
        inputLines={inputLines}
        composerMark={composerMark}
        busy={turn.busy}
        suggestions={suggestions}
        selectedIndex={selectedIndex}
        win={win}
      />
      <Box flexDirection="row" justifyContent="space-between">
        <Text dimColor>
          <FooterModel model={footer.model} tint={tint} />
          {footer.place === "" ? null : ` · ${footer.place}`}
        </Text>
        <Text>
          {footerRight.map((part, index) => (
            <Text key={part.key} {...part.style}>{index === 0 ? part.text : ` · ${part.text}`}</Text>
          ))}
        </Text>
      </Box>
    </Box>
  );
}
