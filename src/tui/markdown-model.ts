/**
 * Pure markdown model for the TUI (F4, #807): the typed lines, the rendered blocks and the
 * rendered row count. No Ink import, so the pure timeline (`timeline.ts`) can price a live
 * answer with the exact height the Ink `<Markdown>` will draw.
 */
import { estimateRows, wrapToRows } from "./viewport";

export type MarkdownLine =
  | { kind: "text"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "bullet"; text: string }
  | { kind: "code"; text: string }
  | { kind: "blank" };

const HEADING = /^#{1,6}\s+(.*)$/;
const BULLET = /^\s*[-*]\s+(.*)$/;
// Modelo pode devolver escapes ANSI/controle: não deixamos vazar para o terminal.
const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const FENCE = /^(`{3,}|~{3,})/;

/** Converte o texto em linhas tipadas; cercas ``` viram linhas de código. */
export function markdownLines(markdown: string): MarkdownLine[] {
  const out: MarkdownLine[] = [];
  let fence: { char: string; length: number } | undefined;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.replace(ANSI, "").replace(CONTROL, "").trimEnd();
    const marker = FENCE.exec(line.trimStart());
    if (marker !== null) {
      const token = marker[1]!;
      if (fence === undefined) {
        fence = { char: token[0]!, length: token.length };
        continue;
      }
      if (token[0] === fence.char && token.length >= fence.length) {
        fence = undefined;
        continue;
      }
    }
    if (fence !== undefined) {
      out.push({ kind: "code", text: line });
      continue;
    }
    if (line.trim() === "") {
      out.push({ kind: "blank" });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      out.push({ kind: "heading", text: heading[1]! });
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet !== null) {
      out.push({ kind: "bullet", text: bullet[1]! });
      continue;
    }
    out.push({ kind: "text", text: line });
  }
  while (out.at(-1)?.kind === "blank") out.pop();
  while (out[0]?.kind === "blank") out.shift();
  return out;
}

/** One rendered block: a code box (its lines) or one styled line. Shared by renderer and height probe. */
export type MdBlock =
  | { readonly kind: "code"; readonly lines: readonly string[] }
  | { readonly kind: "heading" | "bullet" | "blank" | "text"; readonly text: string };

/** The blocks of a markdown text, in render order; the single source for `<Markdown>` and `markdownRows`. */
export function markdownBlocks(text: string): MdBlock[] {
  const out: MdBlock[] = [];
  let code: string[] = [];
  const flush = (): void => {
    if (code.length === 0) return;
    out.push({ kind: "code", lines: code });
    code = [];
  };
  for (const line of markdownLines(text)) {
    if (line.kind === "code") {
      code.push(line.text);
      continue;
    }
    flush();
    if (line.kind === "heading") out.push({ kind: "heading", text: line.text });
    else if (line.kind === "bullet") out.push({ kind: "bullet", text: line.text });
    else if (line.kind === "blank") out.push({ kind: "blank", text: " " });
    else out.push({ kind: "text", text: line.text });
  }
  flush();
  return out;
}

/**
 * Rows `<Markdown>` occupies at `width` (#818): a code block draws its lines wrapped inside the
 * box (borders + `paddingX` cost four columns) plus the two border rows; a styled line wraps at
 * the full width (a bullet keeps its `• ` prefix). Width-aware so a long answer never overflows.
 */
export function markdownRows(text: string, width: number): number {
  const columns = Math.max(1, width);
  return markdownBlocks(text).reduce((total, block) => {
    if (block.kind === "code") {
      return total + 2 + block.lines.reduce((sum, line) => sum + estimateRows(line, Math.max(1, columns - 4)), 0);
    }
    if (block.kind === "blank") return total + 1;
    return total + estimateRows(block.kind === "bullet" ? `• ${block.text}` : block.text, columns);
  }, 0);
}

/**
 * F4 (#807): the longest tail of `text` whose rendered height fits `budget` rows at `width`.
 * Whole lines are dropped from the top, so a capped live answer keeps its tail and never
 * overflows the viewport; the caller draws the `… N lines above` marker for what was removed.
 */
export function fitMarkdownToRows(text: string, budget: number, width: number): string {
  if (budget <= 0) return "";
  if (markdownRows(text, width) <= budget) return text;
  const lines = text.split("\n");
  for (let start = 1; start < lines.length; start++) {
    const tail = lines.slice(start).join("\n");
    if (markdownRows(tail, width) <= budget) return tail;
  }
  // A single logical line can be taller than the whole budget once it wraps (#818). No suffix
  // fits, so clip the last line to its final rows; the result is plain text of at most `budget`
  // rows, so the caller's composition still holds the hard cap.
  const last = lines.at(-1) ?? "";
  if (last === "") return "";
  return wrapToRows(last, Math.max(1, width)).slice(-budget).join("\n");
}
