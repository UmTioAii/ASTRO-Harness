/**
 * Pure timeline renderer (#595): maps conversation state to terminal lines.
 * No Ink import, no TTY, no I/O; the Ink zones only compose these strings.
 * Contract: docs/adr/0035-tui-timeline.md.
 */
import { sanitizeBlockLine, sanitizeBlockText, sanitizePromptBlockText, stripAnsi, sanitizeOneLine } from "../sanitize-external";
import { LOGO_ROWS, LOGO_WORD } from "./logo-grid";
import { capLiveLines, wrapToRows } from "./viewport";
import { fitMarkdownToRows, markdownRows } from "./markdown-model";

export type TimelineToolStatus = "running" | "ok" | "failed";
export type TimelineTurnStatus = "running" | "done" | "failed" | "cancelled";

export type TimelineEntry =
  | { kind: "reasoning"; text: string; durationMs?: number }
  | { kind: "tool"; callId: string; name: string; arguments: string; status: TimelineToolStatus; durationMs?: number }
  | { kind: "answer"; markdown: string }
  | { kind: "error"; message: string; hint?: string }
  | { kind: "notice"; message: string }
  | { kind: "question"; id: string; header: string; question: string; options: readonly { label: string; description: string }[]; multiple: boolean; answers: readonly string[]; resolved: boolean };

export interface TimelineTurn {
  readonly id: string;
  readonly prompt: string;
  readonly entries: readonly TimelineEntry[];
  readonly status: TimelineTurnStatus;
}

export type TimelineState =
  | { readonly kind: "empty" }
  | { readonly kind: "thinking"; readonly elapsedMs: number }
  | { readonly kind: "streaming"; readonly partial: string }
  | { readonly kind: "approval"; readonly question: string; readonly answerHint?: string }
  | { readonly kind: "error"; readonly message: string; readonly hint?: string }
  | { readonly kind: "done" };

export interface TimelineView {
  readonly state: TimelineState;
  readonly turn?: TimelineTurn;
  readonly status: { model: string; mode: string; costUsd?: number | null };
  /** ctrl+o expands tool output, ctrl+t expands reasoning; both collapsed by default. */
  readonly expanded?: { tools?: boolean; reasoning?: boolean };
  /** Verbosity level: minimal | standard | full. Default standard. */
  readonly verbosity?: "minimal" | "standard" | "full";
  /** #916: glyph on the activity line; the app passes a braille spinner frame only on a TTY outside `minimal`. Default `▸`. */
  readonly activityGlyph?: string;
  /** Tool bodies by `callId` (the id on `tool.start` and `tool.end`); read only when expanded. */
  readonly results?: Readonly<Record<string, string>>;
}

export const COMPOSER_PROMPT = "❯";

/** Width bands from the TUIX spec: 120+, 80–119, 60–79, below 60. */
export function timelineLayout(width: number) {
  const w = Math.max(1, Math.floor(width));
  if (w >= 120) {
    return { contentWidth: Math.min(100, w - 2), indent: "  ", durations: true, fullModel: true, blockLogo: true };
  }
  if (w >= 80) return { contentWidth: w, indent: "", durations: true, fullModel: true, blockLogo: true };
  if (w >= 60) return { contentWidth: w - 2, indent: "  ", durations: false, fullModel: false, blockLogo: true };
  return { contentWidth: w, indent: "", durations: false, fullModel: false, blockLogo: false };
}

/** East Asian wide/emoji, and the East-Asian-Ambiguous glyphs this renderer emits, take two columns. */
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1f9ff}]/u;
const AMBIGUOUS = /[·•…→▸▀▄█✓✔✗❯▌]/;

/**
 * Columns one character takes under this renderer's conservative convention: East-Asian
 * wide and ambiguous glyphs count two. Exported so the width guard prices rows with the
 * rule the renderer clips with, rather than a private copy of the glyph set.
 */
export function cellWidth(char: string): number {
  return WIDE.test(char) || AMBIGUOUS.test(char) ? 2 : 1;
}

/** True for the East-Asian-Ambiguous glyphs this renderer emits: the set can drift, so it is exported. */
export function isAmbiguous(char: string): boolean {
  return AMBIGUOUS.test(char);
}

export function displayWidth(text: string): number {
  let total = 0;
  for (const char of text) total += cellWidth(char);
  return total;
}

export function clipLine(text: string, max: number): string {
  if (max < cellWidth("…")) return "";
  if (displayWidth(text) <= max) return text;
  const budget = max - cellWidth("…");
  let out = "";
  let used = 0;
  for (const char of text) {
    const step = cellWidth(char);
    if (used + step > budget) break;
    out += char;
    used += step;
  }
  return `${out}…`;
}

/** One-line field: invisible marks and secrets removed (I-03), whitespace collapsed. */
function inline(text: string): string {
  return sanitizeOneLine(text);
}

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  return ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}

export function toolLabel(name: string, argumentsJson: string): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (typeof parsed === "object" && parsed !== null) args = parsed as Record<string, unknown>;
  } catch {
    return name;
  }
  const path = typeof args.path === "string" ? args.path : undefined;
  const command = typeof args.command === "string" ? args.command : undefined;
  if (command !== undefined) return `${name === "run_command" ? "command" : name}: ${command}`;
  if (path === undefined) return name;
  if (typeof args.diff !== "string") return `${name} ${path}`;
  const diffLines = args.diff.split("\n");
  const adds = diffLines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length;
  const removes = diffLines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length;
  return `${name} ${path} (+${adds} −${removes})`;
}

/**
 * F7 (#849): executing tools draw a bordered container: a full header, a height-capped
 * body and one cut marker. Read tools stay one line. `TOOL_BODY_ROWS` is the collapsed
 * tail; `ctrl+o` (or `verbosity: full`) reveals the whole body.
 */
const CONTAINER_TOOLS = new Set(["run_command", "write_file", "edit"]);
export const TOOL_BODY_ROWS = 6;

/** `run_command` shows the shell form; the other containers keep the derived label. */
function containerLabel(name: string, argumentsJson: string): string {
  if (name === "run_command") {
    try {
      const parsed: unknown = JSON.parse(argumentsJson);
      if (typeof parsed === "object" && parsed !== null && typeof (parsed as { command?: unknown }).command === "string") {
        return `$ ${(parsed as { command: string }).command}`;
      }
    } catch {
      // Fall through to the derived label; the arguments are model output.
    }
  }
  return toolLabel(name, argumentsJson);
}

/** Plain-text answer projection; `markdown.tsx` keeps owning the styled Ink rendering. */
function answerLines(markdown: string): string[] {
  const out: string[] = [];
  let fence = false;
  for (const raw of stripAnsi(markdown).split(/\r?\n/)) {
    if (/^\s*(`{3,}|~{3,})/.test(raw)) {
      fence = !fence;
      continue;
    }
    const line = raw.trimEnd();
    if (line.trim() === "") out.push("");
    else out.push(fence ? line : line.replace(/^#{1,6}\s+/, "").replace(/^\s*[-*]\s+/, "• ").replace(/\*\*|__|`/g, ""));
  }
  while (out.at(-1) === "") out.pop();
  while (out[0] === "") out.shift();
  return out;
}

const GLYPH: Record<TimelineToolStatus, string> = { running: "▸", ok: "✓", failed: "✗" };

/**
 * #915: theme-token name of a row span. Every token is a `ThemeColors` key; only
 * `src/tui/theme.ts` names the raw colors behind them.
 */
export type TimelineSpanToken = "toolBar" | "success" | "error" | "userBar" | "divider" | "reasoning";

/**
 * #915: one styled segment of a rendered row. `start`/`end` are string indices into the
 * line (what `String.slice` consumes), so the Ink shell can slice rows directly.
 */
export interface TimelineRowSpan { readonly start: number; readonly end: number; readonly token: TimelineSpanToken }

/** #915: the span-returning twin of `renderTimeline` — same lines, plus per-row spans. */
export interface SpannedTimeline {
  readonly lines: readonly string[];
  readonly spans: ReadonlyArray<readonly TimelineRowSpan[]>;
}

/** Rendered body plus the structural pin flags the live-area cap needs (#726). */
interface RenderedTimeline {
  readonly lines: readonly string[];
  readonly priorities: readonly number[];
  /** F8 (#870): indices of the expanded reasoning body lines, for the Ink tint. */
  readonly reasoningRows: readonly number[];
  /** #915: per-row spans, parallel to `lines`. */
  readonly spans: ReadonlyArray<readonly TimelineRowSpan[]>;
}

/** `renderTimeline` keeps its public shape (plain strings); the flags stay internal to the cap. */
export function renderTimeline(view: TimelineView, width: number): string[] {
  return [...renderTimelineWithFlags(view, width).lines];
}

/** #915: the same render as `renderTimeline`, plus the row spans parallel to the lines. */
export function renderTimelineSpans(view: TimelineView, width: number): SpannedTimeline {
  const rendered = renderTimelineWithFlags(view, width);
  return { lines: [...rendered.lines], spans: rendered.spans.map((row) => [...row]) };
}

function renderTimelineWithFlags(view: TimelineView, width: number): RenderedTimeline {
  const layout = timelineLayout(width);
  const verbosity = view.verbosity ?? "standard";
  // #916: the activity-line glyph; a spinner frame arrives only via the live view, never via `<Static>`.
  const glyph = view.activityGlyph ?? "▸";
  const lines: string[] = [];
  /** Priorities parallel to lines (#726): 0 survives first (a refusal, an error), 1 is its body or hint. */
  const priorities: number[] = [];
  /** F8 (#870): the expanded reasoning body rows, parallel to `lines`. */
  const reasoningRows: number[] = [];
  /** #915: row spans, parallel to `lines`. */
  const spans: TimelineRowSpan[][] = [];
  const push = (text: string, priority = -1): void => {
    lines.push(text);
    priorities.push(priority);
    spans.push([]);
  };
  /** #915: styles the whole just-pushed row (from the indent on) with `token`. */
  const spanRow = (token: TimelineSpanToken): void => {
    const line = lines[lines.length - 1]!;
    spans[spans.length - 1] = [{ start: layout.indent.length, end: line.length, token }];
  };
  /** #915: styles only the first `chars` after the indent of the just-pushed row (the `▌ ` bar). */
  const spanPrefix = (chars: number, token: TimelineSpanToken): void => {
    const line = lines[lines.length - 1]!;
    spans[spans.length - 1] = [{ start: layout.indent.length, end: Math.min(line.length, layout.indent.length + chars), token }];
  };
  const add = (text: string, priority = -1): void => { push(`${layout.indent}${clipLine(inline(text), layout.contentWidth)}`, priority);
  };
  /** Sanitizes per line, then indents, so block indentation and relative indent survive. */
  const addBlock = (text: string, pad = "", priority = -1): void => { push(`${layout.indent}${pad}${clipLine(sanitizeBlockLine(text), layout.contentWidth - pad.length)}`, priority);
  };
  const time = (ms: number | undefined): string =>
    layout.durations && ms !== undefined && ms > 0 ? ` · ${formatDuration(ms)}` : "";
  /** F7 (#849): one bordered row, right-aligned at `layout.contentWidth` display columns. */
  const inner = Math.max(1, layout.contentWidth - 4);
  const border = (left: string, right: string): string =>
    `${layout.indent}${left}${"─".repeat(Math.max(0, layout.contentWidth - 2))}${right}`;
  const boxRow = (text: string): string => {
    const clipped = clipLine(text, inner);
    return `${layout.indent}│ ${clipped}${" ".repeat(Math.max(0, inner - displayWidth(clipped)))} │`;
  };
  /**
   * #915: the dim divider that opens each turn, as wide as a container border. Built in
   * display columns (`─` is East-Asian-Ambiguous), never by string length, so the
   * `displayWidth <= width` guarantee holds in every width band.
   */
  const turnDivider = (): string => {
    const target = displayWidth(layout.indent) + layout.contentWidth;
    let row = layout.indent;
    while (displayWidth(row) + cellWidth("─") <= target) row += "─";
    return row;
  };

  // Determine expansion based on verbosity and explicit expanded flags
  const reasoningExpanded = verbosity === "full" || view.expanded?.reasoning === true;
  const toolsExpanded = verbosity === "full" || view.expanded?.tools === true;
  
  const entry = (item: TimelineEntry): void => {
    switch (item.kind) {
      case "reasoning":
        // minimal: skip reasoning entirely
        if (verbosity === "minimal") return;
        add(`▸ reasoning${time(item.durationMs)}`);
        // Whole-block redaction before splitting: a multi-line secret dies here (I-03).
        if (reasoningExpanded) for (const line of sanitizeBlockText(item.text).split("\n")) { reasoningRows.push(lines.length); addBlock(line, "  "); spanRow("reasoning"); }
        return;
      case "tool": {
        // minimal: skip tool entries entirely
        if (verbosity === "minimal") return;
        // A failed tool is evidence that a dangerous call did not run: it is pinned.
        const headerPriority = item.status === "failed" ? 0 : -1;
        const bodyPriority = item.status === "failed" ? 1 : -1;
        // #915: the body takes the status tone; a running body stays on the tool bar tone.
        const bodyToken: TimelineSpanToken = item.status === "failed" ? "error" : item.status === "ok" ? "success" : "toolBar";
        const body = view.results !== undefined && Object.hasOwn(view.results, item.callId) ? view.results[item.callId] : undefined;
        if (!CONTAINER_TOOLS.has(item.name) || layout.contentWidth < 6) {
          add(`${GLYPH[item.status]} ${toolLabel(item.name, item.arguments)}${time(item.durationMs)}`, headerPriority);
          spanRow("toolBar");
          if (toolsExpanded && body !== undefined) {
            // Per-line sanitizing alone leaves a secret spanning lines intact (I-03).
            for (const line of sanitizeBlockText(body).split("\n")) { addBlock(line, "  ", bodyPriority); spanRow(bodyToken); }
          }
          return;
        }
        // Container header: the full command or derived label, then status and duration at the end.
        const duration = layout.durations && item.durationMs !== undefined && item.durationMs > 0 ? ` ${formatDuration(item.durationMs)}` : "";
        const header = `${containerLabel(item.name, item.arguments)} · ${GLYPH[item.status]}${duration}`;
        push(border("╭", "╮"), -1);
        spanRow("toolBar");
        for (const row of wrapToRows(inline(header), inner)) { push(boxRow(row), headerPriority); spanRow("toolBar"); }
        if (body !== undefined) {
          // Whole-block redaction before splitting: a multi-line secret dies here (I-03).
          const all = sanitizeBlockText(body).split("\n");
          // A trailing newline is not a row: it would spend a body slot and skew the marker.
          if (all.length > 1 && all.at(-1) === "") all.pop();
          const hidden = toolsExpanded ? 0 : Math.max(0, all.length - TOOL_BODY_ROWS);
          if (hidden > 0) { push(boxRow(`… ${hidden} lines above`), bodyPriority); spanRow(bodyToken); }
          for (const line of hidden > 0 ? all.slice(-TOOL_BODY_ROWS) : all) { push(boxRow(line), bodyPriority); spanRow(bodyToken); }
        }
        push(border("╰", "╯"), -1);
        spanRow("toolBar");
        return;
      }
      case "answer":
        for (const line of answerLines(item.markdown)) addBlock(line);
        return;
      case "error":
        add(`✗ ${item.message}`, 0);
        if (item.hint !== undefined) add(`→ ${item.hint}`, 1);
        return;
      case "notice":
        add(`· ${item.message}`, 1);
        return;
      case "question": {
        // #911: one line per question entry, pinned (priority 0) so it survives the live-area
        // cap exactly like a failed tool or an error (ADR-0035, #726).
        if (item.resolved) {
          // Committed identity (Q5, #841, #911): one line with the header and `→ labels`
          // together — never the option list, never the question body.
          add(`❓ ${item.header} → ${item.answers.length === 0 ? "Unanswered" : item.answers.join(", ")}`, 0);
          return;
        }
        add(`question: ${item.header} (pending)`, 0);
        return;
      }
    }
  };

  if (view.state.kind === "empty") {
    const logo = layout.blockLogo && layout.contentWidth >= displayWidth(LOGO_ROWS[0]!) ? LOGO_ROWS : [LOGO_WORD];
    // One pad from the widest line: the block stays centered and aligned in both width models.
    const pad = Math.max(0, Math.floor((layout.contentWidth - Math.max(...logo.map(displayWidth))) / 2));
    for (const line of logo) push(`${layout.indent}${" ".repeat(pad)}${clipLine(line.trimEnd(), layout.contentWidth - pad)}`);
    push("");
  } else {
    if (view.turn !== undefined) {
      // #915: a dim divider opens each turn — live and committed paths alike, because both
      // render through this function (app-frame for the live zone, EntryLine for `<Static>`).
      push(turnDivider(), -1);
      spanRow("divider");
      // #1002: the full user prompt, wrapped into bar rows — never clipped with `…`
      // (the prompt is the user's own words; truncating hides what was asked).
      // sanitizePromptBlockText redacts whole-block AND cross-line tokens before
      // splitting, so a secret spanning lines dies here (I-03).
      const bar = "▌ ";
      const promptBudget = layout.contentWidth - displayWidth(bar);
      if (promptBudget < 2) {
        // Degenerate width (≤4 columns): a 1-column budget cannot fit any width-2
        // glyph (wrapToRows would not make progress), so the width-honoring clip
        // is the only option left (#751 contract).
        add(`▌ ${view.turn.prompt}`);
        spanPrefix(2, "userBar");
      } else {
        const promptLines = sanitizePromptBlockText(view.turn.prompt).split("\n");
        while (promptLines.at(-1) === "") promptLines.pop();
        for (const line of promptLines) {
          for (const row of wrapToRows(sanitizeBlockLine(line), promptBudget)) {
            push(`${layout.indent}${bar}${row}`);
            spanPrefix(bar.length, "userBar");
          }
        }
      }
      for (const item of view.turn.entries) entry(item);
    }
    if (view.state.kind === "thinking") add(`${glyph} thinking${time(view.state.elapsedMs)}`);
    if (view.state.kind === "streaming") {
      // One activity line. The live answer itself arrives as a turn entry above this line,
      // because the app streams `partial: ""` and lets the store hold the text (#729);
      // `partial` is only non-empty for direct renderer calls.
      add(`${glyph} responding`);
      for (const line of answerLines(view.state.partial)) addBlock(line);
    }
    if (view.state.kind === "error") {
      // Same contract as an error entry: a refusal and its hint are pinned.
      add(`✗ ${view.state.message}`, 0);
      if (view.state.hint !== undefined) add(`→ ${view.state.hint}`, 1);
    }
    push("");
  }

  if (view.state.kind === "approval") {
    add(view.state.question);
    add(view.state.answerHint ?? "[y] approve · [n] deny · [esc] cancel");
  } else {
    add(COMPOSER_PROMPT);
  }
  const model = layout.fullModel ? view.status.model : (view.status.model.split("/").at(-1) ?? view.status.model);
  const parts = [model, view.status.mode];
  if (view.status.costUsd !== null && view.status.costUsd !== undefined) {
    parts.push(`US$ ${view.status.costUsd.toFixed(6)}`);
  }
  add(parts.join(" · "));
  return { lines, priorities, reasoningRows, spans };
}

/** The four TUIX zones (#635), split from the rendered frame so Ink only joins strings. */
export interface TimelineZones {
  readonly identity: readonly string[];
  readonly timeline: readonly string[];
  readonly composer: readonly string[];
  readonly status: readonly string[];
  /** F8 (#870): indices in `timeline` that belong to the expanded reasoning body. */
  readonly reasoning: readonly number[];
  /**
   * #915: per-row spans parallel to `timeline`. Remapped after the live-area cap exactly
   * like `reasoning`: kept when the cap left the body intact, dropped (`[]`) when it rewrote
   * the indices.
   */
  readonly spans: ReadonlyArray<readonly TimelineRowSpan[]>;
  /**
   * F4 (#807): when `answerAsComponent` is set and the turn is streaming, the live answer is
   * returned here (with its rendered row count) instead of being projected into `timeline`
   * strings, so the Ink shell renders it with the same `<Markdown>` as the committed answer.
   */
  readonly liveAnswer?: {
    /** The answer text already fitted to the live budget (never taller than the budget). */
    readonly markdown: string;
    /** Rows the untrimmed answer would occupy at this width. */
    readonly rows: number;
    /** Rows dropped above the fitted text; `0` means no `… N lines above` marker. */
    readonly hiddenRows: number;
  };
  /** Rows of the structural fixed tail (activity line + trailing blank) at the end of `timeline`. */
  readonly fixedTailRows?: number;
}

/**
 * Live-area cap (#726): the body keeps its last `maxRows` lines and carries one marker with
 * how many lines are above, but a line with priority 0 - a failed tool naming the refused
 * command, an error - survives before its own body or hint (priority 1). The committed
 * `<Static>` scrollback is not touched: the cap only applies to the live zones. The priorities
 * come from the entry that produced the line, never from its text.
 */
const NO_PRIORITY = -1;

function capLiveBody(
  body: readonly string[],
  priorities: readonly number[],
  maxRows: number | undefined,
): readonly string[] {
  return maxRows === undefined ? body : capLiveLines(body, maxRows, (_line, index) => priorities[index] ?? NO_PRIORITY);
}

export function renderTimelineZones(view: TimelineView, width: number, maxLiveRows?: number, answerAsComponent = false): TimelineZones {
  // F4 (#807): in component mode the live answer leaves the string projection and is rendered
  // by the Ink shell with `<Markdown>` (the committed-answer renderer). The cap reserves the
  // answer's rendered rows, so the frame still fits the viewport.
  const streamingAnswer = answerAsComponent && view.state.kind === "streaming" && view.turn !== undefined
    ? view.turn.entries.find((item) => item.kind === "answer")
    : undefined;
  const liveAnswer = streamingAnswer !== undefined && streamingAnswer.kind === "answer"
    // I-03: the live answer is redacted exactly like the committed one before it is measured or drawn.
    ? { markdown: sanitizeBlockText(streamingAnswer.markdown), rows: markdownRows(sanitizeBlockText(streamingAnswer.markdown), width) }
    : undefined;
  // In component mode the store holds the answer; any direct `partial` is ignored so the body
  // ends with exactly the activity line and the trailing blank (the structural fixed tail).
  const projected = liveAnswer === undefined || view.turn === undefined
    ? view
    : { ...view, state: { kind: "streaming", partial: "" } as const, turn: { ...view.turn, entries: view.turn.entries.filter((item) => item.kind !== "answer") } };
  const rendered = renderTimelineWithFlags(projected, width);
  // Status is always last; composer is one line, two while an approval owns it.
  const composerLength = view.state.kind === "approval" ? 2 : 1;
  const boundary = rendered.lines.length - 1 - composerLength;
  const body = rendered.lines.slice(0, boundary);
  const priorities = rendered.priorities.slice(0, boundary);
  if (liveAnswer !== undefined && view.state.kind !== "empty") {
    // The activity line and the trailing blank are a fixed tail kept out of the cap, so a long
    // answer never costs the activity line (#784). The tail is structural: the streaming render
    // always ends with exactly those two rows, so no user-controlled glyph decides the split.
    const fixedTail = body.slice(-2);
    const mainBody = body.slice(0, -2);
    const mainPriorities = priorities.slice(0, -2);
    let answerText = liveAnswer.markdown;
    let answerRows = liveAnswer.rows;
    let hiddenRows = 0;
    let cappedMain: readonly string[] = mainBody;
    if (maxLiveRows !== undefined) {
      // Budget for main + marker + answer, after the fixed tail. The answer keeps its tail and
      // the main body gets what is left; when the budget is tiny the answer is trimmed first,
      // then the main body, so the whole composition is a hard cap (#818) even below
      // capLiveLines' two-row floor.
      const region = Math.max(0, maxLiveRows - fixedTail.length);
      const mainReserve = mainBody.length > 0 ? Math.min(1, region) : 0;
      const answerCap = Math.max(0, region - mainReserve);
      if (answerRows > answerCap) {
        const markerRoom = answerCap >= 2 ? 1 : 0;
        const textCap = Math.max(0, answerCap - markerRoom);
        if (textCap === 0) {
          // No room for even one answer row: drop the answer and the marker together, so the
          // row reserved for the main body is not spent on a dangling `… N lines above` (#818).
          answerText = "";
          answerRows = 0;
        } else {
          answerText = fitMarkdownToRows(liveAnswer.markdown, textCap, width);
          answerRows = markdownRows(answerText, width);
          hiddenRows = Math.max(0, liveAnswer.rows - answerRows);
        }
      }
      const answerUsed = answerRows + (hiddenRows > 0 ? 1 : 0);
      const mainBudget = Math.max(0, maxLiveRows - fixedTail.length - answerUsed);
      cappedMain = capLiveBody(mainBody, mainPriorities, mainBudget);
      if (cappedMain.length > mainBudget) {
        cappedMain = mainBudget === 0 ? [] : cappedMain.slice(-mainBudget);
      }
    }
    // Final hard cap (#818): the marker and the fitted answer are drawn outside `timeline`, so
    // the whole composition is checked here. Rows go in this order: marker, answer, main body,
    // then the tail's trailing blank (the activity line is the last thing to survive).
    let tail = fixedTail;
    if (maxLiveRows !== undefined) {
      const totalRows = (): number => cappedMain.length + answerRows + (hiddenRows > 0 ? 1 : 0) + tail.length;
      while (totalRows() > maxLiveRows) {
        if (hiddenRows > 0) hiddenRows = 0;
        else if (answerRows > 0) {
          answerText = "";
          answerRows = 0;
        } else if (cappedMain.length > 0) cappedMain = cappedMain.slice(1);
        else if (tail.length > 0) tail = tail.slice(0, -1);
        else break;
      }
    }
    const reasoning = cappedMain.length === mainBody.length
      ? rendered.reasoningRows.filter((index) => index < mainBody.length)
      : [];
    // #915: spans parallel to `timeline` (cappedMain + tail = the body), dropped when capped.
    const spans = cappedMain.length === mainBody.length
      ? rendered.spans.slice(0, boundary)
      : [];
    return {
      identity: [],
      timeline: [...cappedMain, ...tail],
      composer: rendered.lines.slice(boundary, boundary + composerLength),
      status: rendered.lines.slice(boundary + composerLength),
      liveAnswer: { markdown: answerText, rows: liveAnswer.rows, hiddenRows },
      fixedTailRows: tail.length,
      reasoning,
      spans,
    };
  }
  // Only the live timeline is clipped: the empty-state identity keeps its full wordmark.
  const liveBody = view.state.kind === "empty" ? body : capLiveBody(body, priorities, maxLiveRows);
  // The reasoning tint only applies when the cap kept the body intact; a capped body has new
  // indices (one marker row replaces several), so the Ink shell leaves it unstyled.
  const reasoning = view.state.kind === "empty" || liveBody.length !== body.length
    ? []
    : rendered.reasoningRows.filter((index) => index < boundary);
  // #915: same remap rule for the row spans, parallel to `timeline`.
  const spans = view.state.kind === "empty" || liveBody.length !== body.length
    ? []
    : rendered.spans.slice(0, boundary);
  return {
    identity: view.state.kind === "empty" ? body : [],
    timeline: view.state.kind === "empty" ? [] : liveBody,
    composer: rendered.lines.slice(boundary, boundary + composerLength),
    status: rendered.lines.slice(boundary + composerLength),
    reasoning,
    spans,
  };
}
