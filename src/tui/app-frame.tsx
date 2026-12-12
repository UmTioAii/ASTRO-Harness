/** F13 (#897): the dynamic frame composition, kept out of app.tsx's state machine. */
import { Box, Static, Text } from "ink";
import type { ReactElement } from "react";
import type { ApprovalQuestion } from "./approvals";
import type { Entry } from "./commands";
import { Composer } from "./composer";
import { EntryLine } from "./entries";
import { hiddenCount } from "./history";
import { FooterView } from "./footer-view";
import { modeColor } from "./footer";
import { QuestionPanel } from "./question-panel";
import type { PendingQuestion } from "./question-bridge";
import type { ThemeColors, TimelineVerbosity } from "./theme";
import type { TimelineView } from "./timeline";
import { TimelineZone } from "./timeline-zones";
import { toastLine, type Toast } from "./toasts";
import type { Window } from "./viewport";

export interface AppFrameProps {
  width: number;
  entries: Entry[];
  showIdentity: boolean;
  identityView: TimelineView;
  /** #908: history window; entries beyond it are counted by the marker. */
  historyLimit: number;
  pendingQuestion?: PendingQuestion;
  liveView?: TimelineView;
  liveRows: number;
  /** #912: row budget for the question panel; the panel windows its rows to it. */
  panelMaxRows?: number;
  timelineExpanded: TimelineView["expanded"];
  verbosity: TimelineVerbosity;
  colors: ThemeColors;
  toasts: readonly Toast[];
  queued: number;
  banner?: string;
  mode: string;
  question?: ApprovalQuestion;
  input: string;
  inputLines: readonly string[];
  composerMark: string;
  busy: boolean;
  suggestions: readonly string[];
  selectedIndex: number;
  win: Window;
  /** #914: provider identity for the footer's first left segment. */
  footerProvider?: string;
  footerModel: string;
  footerPlace: string;
  costUsd: number | null;
  budgetText?: string;
  budgetTone?: string;
  tint?: (key: string) => string;
  /** S-1 (#907): the open full screen; it replaces the dynamic chrome below the transcript. */
  screen?: ReactElement;
  /**
   * #920: test seam for the `<Static>` render callback. It fires once per entry
   * render, so a remount (which re-renders every entry) becomes observable.
   */
  onEntryRender?: (id: string) => void;
}

export function AppFrame({
  width, entries, showIdentity, identityView, historyLimit, pendingQuestion, liveView, liveRows, panelMaxRows,
  timelineExpanded, verbosity, colors, toasts, queued, banner, mode, question, input, inputLines,
  composerMark, busy, suggestions, selectedIndex, win, footerProvider, footerModel, footerPlace, costUsd,
  budgetText, budgetTone, tint, screen, onEntryRender,
}: AppFrameProps): ReactElement {
  // #908: the `<Static>` receives the full, monotonic entries array keyed by stable ids,
  // so every append prints exactly once (no skip, no reprint). The hidden-history marker
  // is NOT a Static item — Ink slices <Static> by count, so items[0] could never update
  // live; it is rendered here, by the Static-owning component, as the first line of the
  // live area directly below the committed transcript.
  const hidden = hiddenCount(entries.length, historyLimit);
  // #920: questions queued behind the current one, shown above an open screen.
  const pendingRemaining = pendingQuestion === undefined ? 0 : pendingQuestion.total - pendingQuestion.index + 1;
  return (
    <Box flexDirection="column">
      {/* #907: the transcript keeps one `<Static>` for the whole session. */}
      {showIdentity ? <TimelineZone view={identityView} width={width} zone="identity" /> : null}
      <Static items={entries}>
        {(entry) => {
          // #920: the seam fires per render; a remount re-renders every entry.
          if (entry.id !== undefined) onEntryRender?.(entry.id);
          return <EntryLine key={entry.id} entry={entry} colors={colors} expanded={timelineExpanded} verbosity={verbosity} />;
        }}
      </Static>
      {hidden > 0 ? <Text dimColor>{`… ${hidden} earlier messages`}</Text> : null}
      {/* #920: with a screen open the dynamic chrome is replaced, so the risk
          banner and the pending-question signal render above it instead. */}
      {screen !== undefined && banner !== undefined ? (
        <Text color={modeColor(mode, colors)}>{banner}</Text>
      ) : null}
      {screen !== undefined && pendingQuestion !== undefined ? (
        <Text dimColor>{`… ${pendingRemaining} pending question${pendingRemaining === 1 ? "" : "s"}`}</Text>
      ) : null}
      {screen === undefined ? (
        <>
          {/* Q4 (#838): the pending question is the first dynamic block, above the live timeline. */}
          {pendingQuestion === undefined ? null : (
            <QuestionPanel
              key={pendingQuestion.question.id}
              question={pendingQuestion.question}
              width={width}
              colors={colors}
              progress={{ index: pendingQuestion.index, total: pendingQuestion.total }}
              maxRows={panelMaxRows}
              onAnswer={(answer) => pendingQuestion.resolve(answer)}
              onDismiss={() => pendingQuestion.dismiss()}
            />
          )}
          {/* #784: when the dynamic chrome alone fills the viewport the live zone is dropped (contract in viewport.ts). */}
          {liveView !== undefined && liveRows > 0
            ? <TimelineZone view={liveView} width={width} zone="timeline" maxLiveRows={liveRows} colors={colors} answerAsComponent />
            : null}
          {toasts.map((toast) => (
            <Text key={toast.id} color={toast.kind === "error" ? colors.error : toast.kind === "warning" ? colors.warning : colors.accent}>
              {toastLine(toast)}
            </Text>
          ))}
          {queued > 0 ? <Text color={colors.warning}>{`queue: ${queued} queued (sent at the end of the turn)`}</Text> : null}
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
            busy={busy}
            suggestions={suggestions}
            selectedIndex={selectedIndex}
            win={win}
          />
          <FooterView
            {...(footerProvider === undefined ? {} : { provider: footerProvider })}
            model={footerModel}
            place={footerPlace}
            costUsd={costUsd}
            {...(budgetText === undefined ? {} : { budgetText })}
            {...(budgetTone === undefined ? {} : { budgetTone })}
            mode={mode}
            colors={colors}
            {...(tint === undefined ? {} : { tint })}
            width={width}
          />
        </>
      ) : screen}
    </Box>
  );
}
