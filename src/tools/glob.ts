import { lstatSync, readdirSync, statSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_OUTPUT_LIMIT } from "../output-limit";
import { failureFrom } from "./contract";
import { resolveWithin, canonicalize, isWithin } from "./paths";
import { ToolDeniedError, ToolError, type Tool, type ToolResult } from "./types";

/** Result ceiling (#534): above it the output is truncated with an explicit notice. */
const MAX_RESULTS = 500;

/** Reserve of the JSON envelope + `notice` in the output character budget. */
const OUTPUT_RESERVE_CHARS = 256;

/** Same noise directories that `grep`/`list_dir` ignore (opt-in via `includeIgnored`). */
const SKIP_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", ".astro", "dist", "coverage", ".worktrees"]);

function failure(message: string): ToolResult {
  return { output: message, isError: true };
}

/**
 * A `..` that would climb above the root is refused; `a/../b` stays valid. The
 * check is lexical, so the error is clear: the walk never leaves the root (I-11).
 */
function escapesRoot(pattern: string): boolean {
  let depth = 0;
  for (const segment of pattern.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") {
      depth++;
      continue;
    }
    if (depth === 0) return true;
    depth--;
  }
  return false;
}

/**
 * Absolute prefix in the Windows format (drive `C:\`/`C:x` and any leading `\`).
 * `isAbsolute` is platform-dependent: on POSIX `C:\Windows\**` would become a
 * literal relative pattern and escape the refusal (ubuntu CI, #573).
 */
const WINDOWS_ABSOLUTE = /^[A-Za-z]:|^\\/;

/**
 * A segment with glob syntax (`*`, `?`, `[]`, `{}`) is not literal; `..`
 * is not either, so a `**` followed by `..` never collapses.
 */
function isLiteralSegment(segment: string): boolean {
  return segment !== ".." && !/[*?[\]{}]/.test(segment);
}

/**
 * Normalizes the pattern before it becomes a `Bun.Glob` (#573 review A): `\` becomes `/`,
 * the leading `./` and the trailing `/` disappear and `literal/..` collapses. The SAME
 * text feeds the matcher and the literal prefix: Bun normalizes none of it — `./src/*.ts`
 * would only match `./src/...`, `\` is an escape even on Windows and `..` stays literal.
 */
function normalizePattern(pattern: string): string {
  const segments: string[] = [];
  for (const segment of pattern.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." && segments.length > 0 && isLiteralSegment(segments.at(-1)!)) {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

function parseInput(input: unknown): { pattern: string; path: string; includeIgnored: boolean } {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("invalid input: expected an object with { pattern }");
  }
  const raw = input as { pattern?: unknown; path?: unknown; includeIgnored?: unknown };
  if (typeof raw.pattern !== "string" || raw.pattern.length === 0) {
    throw new ToolError('"pattern" must be a non-empty string');
  }
  if (isAbsolute(raw.pattern) || WINDOWS_ABSOLUTE.test(raw.pattern)) {
    // S6/I-03: the policy refusal is typed and does not echo the input pattern.
    throw new ToolDeniedError("an absolute pattern is not allowed");
  }
  if (raw.pattern.startsWith("~") || escapesRoot(raw.pattern)) {
    throw new ToolDeniedError("pattern outside the working directory");
  }
  return {
    pattern: normalizePattern(raw.pattern),
    path: typeof raw.path === "string" && raw.path.length > 0 ? raw.path : ".",
    includeIgnored: raw.includeIgnored === true,
  };
}

/** Literal prefix of the normalized pattern (`src/tools/*.ts` → `src/tools`), so it does not scan the rest of the tree. */
function literalPrefix(pattern: string): string {
  const segments = pattern.split("/").filter((segment) => segment !== "" && segment !== ".");
  const literal: string[] = [];
  for (const segment of segments) {
    if (/[*?[\]{}]/.test(segment)) break;
    literal.push(segment);
  }
  return literal.join("/");
}

/** Path relative to the root, with the `/` separator (the pattern and output format). */
function relativePosix(root: string, target: string): string {
  return relative(root, target).split(sep).join("/");
}

/**
 * Walks from `start` the files whose path relative to `root` matches
 * the pattern. A symlink is not followed, so nothing outside the root enters the list.
 */
function collect(root: string, start: string, matcher: Bun.Glob, includeIgnored: boolean): string[] {
  const files: string[] = [];
  let startStats: Stats;
  try {
    startStats = lstatSync(start);
  } catch {
    return files; // non-existent literal prefix: no result
  }
  // A symlink at the walk root is not followed, even pointing inside.
  if (startStats.isSymbolicLink()) return files;
  // A literal pattern pointing at a file: it matches its own path.
  if (!startStats.isDirectory()) {
    const candidate = relativePosix(root, start);
    if (startStats.isFile() && matcher.match(candidate)) files.push(candidate);
    return files;
  }

  const stack: string[] = [start];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable directory: skip
    }
    for (const entry of entries) {
      // A symlink is not followed: the target may be outside the cwd.
      if (entry.isSymbolicLink()) continue;
      const absPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (includeIgnored || !SKIP_DIRS.has(entry.name)) stack.push(absPath);
      } else if (
        entry.isFile() &&
        (includeIgnored || !SKIP_DIRS.has(entry.name)) &&
        matcher.match(relativePosix(root, absPath))
      ) {
        files.push(relativePosix(root, absPath));
      }
    }
  }
  return files;
}

/** First segment excluded by default in the relative path, if any (opt-in via `includeIgnored`). */
function skippedSegment(relativePath: string): string | undefined {
  return relativePath.split("/").find((segment) => SKIP_DIRS.has(segment));
}

/**
 * Fills `files` respecting the result cap and the executor's character budget
 * (#573 review A): 500 monorepo paths can exceed 8000
 * tokens and `limitToolOutput` would swap the JSON for head/tail, breaking the
 * contract. The same budget covers the envelope and the `notice`.
 */
function fitResults(matches: readonly string[], capTokens: number): { files: string[]; truncated: boolean } {
  const budgetChars = Math.max(64, capTokens * 4 - OUTPUT_RESERVE_CHARS);
  const files: string[] = [];
  let used = 0;
  for (const file of matches.slice(0, MAX_RESULTS)) {
    const cost = file.length + 3; // quotes + comma in the JSON array
    if (files.length > 0 && used + cost > budgetChars) break;
    used += cost;
    files.push(file);
  }
  return { files, truncated: files.length < matches.length };
}

/** Searches files by glob pattern inside the cwd, with relative paths and a cap of 500. */
export const globTool: Tool = {
  manifest: {
    name: "glob",
    description:
      "Searches files by glob pattern (e.g. \"src/**/*.ts\") inside the working directory; it returns sorted relative paths, at most 500.",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Glob pattern relative to the cwd (e.g. \"src/**/*.ts\"). An absolute pattern or one with `..` outside the cwd is refused.",
        },
        path: {
          type: "string",
          description: "Subdirectory relative to the cwd to search (default: \".\").",
        },
        includeIgnored: {
          type: "boolean",
          description: "Includes .git, node_modules, .astro, dist, coverage and .worktrees (default: false).",
        },
      },
      required: ["pattern"],
    },
    risk: "low",
    permission: "read",
    class: "read_common",
    // As in `grep`, the walk is synchronous: this ceiling declares the maximum cost of the
    // call (the executor cannot preempt `readdirSync`).
    timeoutMs: 10_000,
    retryable: true,
    idempotent: true,
    sideEffects: "none",
  },

  async execute(input, ctx): Promise<ToolResult> {
    try {
      const { pattern, path, includeIgnored } = parseInput(input);
      const root = resolveWithin(ctx.cwd, path);
      let stats: Stats;
      try {
        stats = statSync(root);
      } catch {
        return failure(`path does not exist: ${path}`);
      }
      if (!stats.isDirectory()) return failure(`path is not a directory: ${path}`);

      const matcher = new Bun.Glob(pattern);
      const prefix = literalPrefix(pattern);
      const start = prefix.length === 0 ? root : resolve(root, prefix);
      // The default exclusion applies to `path` and to the pattern prefix:
      // `includeIgnored` is the only opt-in (there is no silent exception).
      if (!includeIgnored) {
        const skipped = skippedSegment(relativePosix(ctx.cwd, root)) ?? skippedSegment(relativePosix(root, start));
        if (skipped !== undefined) {
          return failure(`directory excluded by default: ${skipped}; use includeIgnored: true`);
        }
      }
      // A literal prefix can cross a link out of the cwd
      // (`escape/fora.ts`); the realpath of the start must stay inside the root.
      if (!isWithin(canonicalize(root), canonicalize(start))) {
        return failure(`path outside the working directory: ${pattern}`);
      }

      const matches = collect(root, start, matcher, includeIgnored)
        // Paths relative to the cwd: the model uses them directly in read_file.
        .map((file) => relativePosix(ctx.cwd, join(root, file)))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const total = matches.length;
      const { files, truncated } = fitResults(matches, ctx.outputLimitTokens ?? DEFAULT_OUTPUT_LIMIT.maxTokens);
      const notice = truncated
        ? `truncated result: showing ${files.length} of ${total} files; refine the pattern or use "path" to see the rest`
        : undefined;

      return { output: JSON.stringify({ files, total, truncated, ...(notice === undefined ? {} : { notice }) }) };
    } catch (error) {
      if (error instanceof ToolError) return failureFrom(error);
      const message = error instanceof Error ? error.message : String(error);
      return failure(`error in glob: ${message}`);
    }
  },
};
