import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { redactSecrets } from "../sanitize-external";
import { resolveWithin } from "./paths";
import { ToolError, type Tool, type ToolResult } from "./types";

const PAGE_SIZE = 100;
const SKIP_DIRS = new Set(["node_modules", ".git", ".astro", "dist", "coverage", ".worktrees"]);

function failure(message: string): ToolResult {
  return { output: message, isError: true };
}

interface GrepInput {
  pattern: string;
  path: string;
  flags: string;
  page: number;
}

interface GrepMatch {
  file: string;
  line: number;
  match: string;
}

function parseInput(input: unknown): GrepInput {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("invalid input: expected an object with { pattern }");
  }
  const raw = input as { pattern?: unknown; path?: unknown; flags?: unknown; page?: unknown };
  if (typeof raw.pattern !== "string" || raw.pattern.length === 0) {
    throw new ToolError('"pattern" must be a non-empty string');
  }
  if (
    raw.page !== undefined &&
    (typeof raw.page !== "number" || !Number.isInteger(raw.page) || raw.page < 1)
  ) {
    throw new ToolError('"page" must be an integer >= 1');
  }
  return {
    pattern: raw.pattern,
    path: typeof raw.path === "string" ? raw.path : ".",
    flags: typeof raw.flags === "string" ? raw.flags : "-i",
    page: raw.page ?? 1,
  };
}

function compileRegex(pattern: string, flags: string): RegExp {
  const reFlags = flags.includes("i") ? "i" : "";
  try {
    return new RegExp(pattern, reFlags);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ToolError(`invalid regex: ${detail}`);
  }
}

/** Walks directories inside `root`, ignoring SKIP_DIRS; the callback returns false to stop. */
function walk(root: string, visit: (absPath: string) => boolean): void {
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable directory: skip
    }
    for (const entry of entries) {
      const absPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(absPath);
      } else if (entry.isFile()) {
        if (!visit(absPath)) return;
      }
    }
  }
}

/** Searches for a regex in the workspace files, confined to the cwd. */
export const grepTool: Tool = {
  manifest: {
    name: "grep",
    description: "Searches by regex in the working directory files. Returns {results, total, page, hasMore} with 100 results per page.",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Regex to search (JavaScript RegExp format).",
        },
        path: {
          type: "string",
          description: "Subdirectory relative to the cwd to search (default: \".\").",
        },
        flags: {
          type: "string",
          description: "Regex flags (default: \"-i\" for case-insensitive).",
        },
        page: {
          type: "integer",
          minimum: 1,
          description: "Results page (100 per page); default 1.",
        },
      },
      required: ["pattern"],
    },
    risk: "low",
    permission: "read",
    class: "read_common",
    timeoutMs: 30_000,
    retryable: true,
    idempotent: true,
    sideEffects: "none",
  },

  async execute(input, ctx): Promise<ToolResult> {
    try {
      const { pattern, path, flags, page: pageNumber } = parseInput(input);
      const regex = compileRegex(pattern, flags);
      const root = resolveWithin(ctx.cwd, path);

      const from = (pageNumber - 1) * PAGE_SIZE;
      const to = from + PAGE_SIZE;
      const results: GrepMatch[] = [];
      // `total` requires scanning everything; only the requested page stays in memory. The
      // manifest timeout remains the cost ceiling of the search.
      let total = 0;

      walk(root, (absPath) => {
        let content: string;
        try {
          content = readFileSync(absPath, "utf8");
        } catch {
          return true; // unreadable file: skip
        }
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (!regex.test(lines[i]!)) continue;
          if (total >= from && total < to) {
            // ADR-0027: redact at the source, before assembling the result (I-03).
            results.push({ file: absPath, line: i + 1, match: redactSecrets(lines[i]!) });
          }
          total++;
        }
        return true;
      });

      return {
        output: JSON.stringify({
          results,
          total,
          page: pageNumber,
          hasMore: pageNumber * PAGE_SIZE < total,
        }),
      };
    } catch (error) {
      if (error instanceof ToolError) return failure(error.message);
      const message = error instanceof Error ? error.message : String(error);
      return failure(`error in grep: ${message}`);
    }
  },
};