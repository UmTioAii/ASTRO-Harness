import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolveWritableWithin } from "./paths";
import { ToolError, type Tool, type ToolResult } from "./types";

function failure(message: string): ToolResult {
  return { output: message, isError: true };
}

type DiffLineType = "context" | "remove" | "add";

interface DiffLine {
  type: DiffLineType;
  text: string;
}

interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

interface EditInput {
  path: string;
  diff: string;
}

function parseInput(input: unknown): EditInput {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("invalid input: expected an object with { path, diff }");
  }
  const raw = input as { path?: unknown; diff?: unknown };
  if (typeof raw.path !== "string" || raw.path.length === 0) {
    throw new ToolError('"path" must be a non-empty string');
  }
  if (typeof raw.diff !== "string" || raw.diff.length === 0) {
    throw new ToolError('"diff" must be a non-empty string');
  }
  return { path: raw.path, diff: raw.diff };
}

/** Extracts the start and count from "@@ -start[,count] +start[,count] @@". */
function parseHunkHeader(line: string): { oldStart: number; oldCount: number; newStart: number; newCount: number } {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (match === null) {
    throw new ToolError(`invalid hunk header: "${line}"`);
  }
  return {
    oldStart: Number(match[1]),
    oldCount: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newCount: match[4] === undefined ? 1 : Number(match[4]),
  };
}

/** Parses the unified diff into hunks; it ignores ---/+++ lines and metadata. */
function parseDiff(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;

  const rawLines = diff.split(/\r?\n/);
  // The last empty line is an artifact of the final \n of the diff, not an empty context
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

  for (const line of rawLines) {
    if (line.startsWith("@@")) {
      if (current !== null) hunks.push(current);
      const header = parseHunkHeader(line);
      current = { ...header, lines: [] };
      continue;
    }
    if (current === null) continue; // ---/+++ lines and context before the first hunk

    if (line.startsWith("+")) {
      current.lines.push({ type: "add", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      current.lines.push({ type: "remove", text: line.slice(1) });
    } else if (line.startsWith(" ") || line.length === 0) {
      current.lines.push({ type: "context", text: line.startsWith(" ") ? line.slice(1) : "" });
    }
    // metadata lines (\ No newline at end of file) are ignored
  }
  if (current !== null) hunks.push(current);

  if (hunks.length === 0) {
    throw new ToolError("malformed diff: no hunk found (expected '@@ ... @@')");
  }
  return hunks;
}

/** Checks whether the hunk applies in `lines` at position `pos` (0-based). */
function hunkMatchesAt(lines: string[], pos: number, hunk: Hunk): boolean {
  let cursor = pos;
  for (const dl of hunk.lines) {
    if (dl.type === "context" || dl.type === "remove") {
      if (cursor >= lines.length) return false;
      const actual = lines[cursor] ?? "";
      if (actual !== dl.text) return false;
      cursor++;
    }
    // add: it consumes no line of the original file
  }
  return true;
}

/** Finds the position (0-based) where the hunk applies, with a fuzzy search. Returns -1 if it does not apply. */
function findHunkPosition(lines: string[], hunk: Hunk): number {
  const declared = hunk.oldStart - 1;
  if (declared >= 0 && declared <= lines.length && hunkMatchesAt(lines, declared, hunk)) {
    return declared;
  }
  // fuzzy: it looks for the first remove/context line at any position
  const firstRemove = hunk.lines.find((l) => l.type === "remove" || l.type === "context");
  if (firstRemove === undefined) {
    // insertion-only hunk: it applies at the declared position
    return Math.min(Math.max(declared, 0), lines.length);
  }
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === firstRemove.text && hunkMatchesAt(lines, i, hunk)) {
      return i;
    }
  }
  return -1;
}

/** Applies all the hunks to a copy of the lines; it throws ToolError on failure. */
function applyHunks(lines: string[], hunks: Hunk[]): string[] {
  const result = [...lines];
  // It applies from the last hunk to the first so it does not invalidate the following positions
  const sorted = [...hunks].sort((a, b) => b.oldStart - a.oldStart);

  for (const hunk of sorted) {
    const pos = findHunkPosition(result, hunk);
    if (pos === -1) {
      const first = hunk.lines.find((l) => l.type === "remove" || l.type === "context");
      throw new ToolError(
        `hunk @@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@ ` +
          `does not match the file (expected context: "${first?.text ?? ""}")`,
      );
    }

    // It replaces the old block with the new one
    const oldBlock: string[] = [];
    const newBlock: string[] = [];
    for (const dl of hunk.lines) {
      if (dl.type === "context") {
        oldBlock.push(dl.text);
        newBlock.push(dl.text);
      } else if (dl.type === "remove") {
        oldBlock.push(dl.text);
      } else {
        newBlock.push(dl.text);
      }
    }
    result.splice(pos, oldBlock.length, ...newBlock);
  }

  return result;
}

/** Surgical edit via unified diff, with automatic backup and rollback. */
export const editTool: Tool = {
  manifest: {
    name: "edit",
    description:
      "Applies a unified diff patch to an existing file. It creates a .bak backup before applying; " +
      "it rolls back if any hunk does not match.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path, relative to the working directory.",
        },
        diff: {
          type: "string",
          description: "Unified diff (git diff format) with the hunks to apply.",
        },
      },
      required: ["path", "diff"],
    },
    risk: "high",
    permission: "write",
    class: "edit",
    timeoutMs: 30_000,
    retryable: false,
    idempotent: false,
    sideEffects: "filesystem",
  },

  async execute(input, ctx): Promise<ToolResult> {
    let path: string;
    try {
      const parsed = parseInput(input);
      path = parsed.path;
      const absPath = resolveWritableWithin(ctx.cwd, parsed.path, ctx.protectedPaths ?? []);

      if (!existsSync(absPath)) {
        return failure(`file does not exist: ${parsed.path}`);
      }

      const original = readFileSync(absPath, "utf8");
      const hunks = parseDiff(parsed.diff);

      // It applies in memory; a failure here does not touch the file
      const lines = original.split(/\r?\n/);
      // a diff of a file ending with \n produces a split with a last empty line; we normalize
      const hadTrailingNewline = original.endsWith("\n");
      const working = hadTrailingNewline ? lines.slice(0, -1) : lines;

      const applied = applyHunks(working, hunks);
      const newContent = applied.join("\n") + (hadTrailingNewline ? "\n" : "");

      if (newContent === original) {
        return { output: "no change applied (diff produces identical content)" };
      }

      // Timestamped backup before writing
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backupPath = `${absPath}.${timestamp}.bak`;
      copyFileSync(absPath, backupPath);

      // It writes the new content (only if all the hunks applied)
      writeFileSync(absPath, newContent, "utf8");

      return {
        output: JSON.stringify({
          path: parsed.path,
          hunksApplied: hunks.length,
          backup: backupPath,
        }),
      };
    } catch (error) {
      if (error instanceof ToolError) return failure(error.message);
      const message = error instanceof Error ? error.message : String(error);
      return failure(`error applying the patch: ${message}`);
    }
  },
};