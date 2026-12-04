import { isAbsolute, relative, resolve, sep } from "node:path";
import { createPathClassifier } from "../path-class";
import { PATH_HARD_BLOCKED, denyDisplayPath, resolveArtifactRoot, resolveAstroHome } from "../permissions";
import { redactSecrets } from "../sanitize-external";
import { canonicalize, isWithin, resolveWithin } from "./paths";
import { sanitizedEnv } from "./run-command";
import { ToolError, type Tool, type ToolContext, type ToolResult } from "./types";

/** Output ceiling of the tool; the executor applies the token cap on top (CMP-10). */
const MAX_OUTPUT = 10_000;
/** Status entry ceiling: a huge repository never becomes giant output. */
const MAX_STATUS_ENTRIES = 500;
/** Commit-ish accepted in `base`: only 40 hexadecimals, never a flag/revision expression. */
const COMMIT_SHA = /^[0-9a-f]{40}$/i;

/**
 * Variables that redirect the repository, inject config or swap the diff
 * program: dropped before git is spawned (no `--no-index`, no external diff,
 * no network).
 */
const DROP_ENV = /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE|GIT_COMMON_DIR|GIT_CONFIG|GIT_CONFIG_SYSTEM|GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_(KEY|VALUE)_\d+|GIT_EXTERNAL_DIFF|GIT_DIFF_OPTS|GIT_PAGER|GIT_SSH_COMMAND)$/i;

/** Typed tool error: becomes a `ToolResult` with `code`, never a throw to the executor. */
class GitToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "GitToolError";
  }
}

interface GitOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

function failure(message: string): ToolResult {
  return { output: message, isError: true };
}

function objectInput(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("invalid input: expected an object");
  }
  return input as Record<string, unknown>;
}

/**
 * git environment (I-03): the same shell sanitizer removes secrets, and git
 * runs with no global/system config, no pager, no prompt and no lazy fetch.
 * Result: read-only, deterministic and network-free.
 */
export function gitEnv(ctx: ToolContext): Record<string, string> {
  const source = sanitizedEnv((ctx.env ?? process.env) as NodeJS.ProcessEnv, ctx.secretEnvNames ?? []);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (!DROP_ENV.test(name)) env[name] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_LITERAL_PATHSPECS = "1";
  env.GIT_PAGER = "cat";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
  return env;
}

/** Reads the subprocess pipe; `stdout`/`stderr` are only streams with `"pipe"`. */
async function streamText(stream: number | ReadableStream<Uint8Array> | undefined): Promise<string> {
  return stream === undefined || typeof stream === "number" ? "" : new Response(stream).text();
}

/** Runs `git` by argv (never shell), with a confined cwd, timeout and cancellation. */
async function runGit(args: readonly string[], ctx: ToolContext, timeoutMs: number): Promise<GitOutcome> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn({
      // `--literal-pathspecs` is defense in depth against magic pathspec:
      // `:(top)`, `:/`, `:(exclude)` and `:(glob)` are no longer interpreted.
      cmd: ["git", "--literal-pathspecs", ...args],
      cwd: ctx.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: gitEnv(ctx),
    });
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      throw new GitToolError("git_unavailable", "git not found on PATH; install Git to use git_status/git_diff");
    }
    throw error;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const kill = (): void => {
    try {
      proc.kill();
    } catch {
      // already exited
    }
  };
  const onAbort = (): void => kill();
  if (ctx.signal?.aborted === true) kill();
  else ctx.signal?.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(kill, timeoutMs);

  try {
    const code = await proc.exited;
    const [stdout, stderr] = await Promise.all([
      streamText(proc.stdout),
      streamText(proc.stderr),
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timeout);
    ctx.signal?.removeEventListener("abort", onAbort);
  }
}

/** A git error becomes a typed result: a missing repo has a stable code. */
function gitFailure(outcome: GitOutcome): ToolResult | undefined {
  if (outcome.code === 0) return undefined;
  const detail = redactSecrets(outcome.stderr.trim());
  const suffix = detail.length > 0 ? `: ${detail}` : "";
  if (/not a git repository/i.test(detail)) {
    return {
      output: `not a git repository (git_not_repo); run git init or use another cwd${suffix}`,
      isError: true,
      code: "git_not_repo",
    };
  }
  return { output: `git failed (code ${outcome.code})${suffix}`, isError: true, code: "git_failed" };
}

/**
 * The input path becomes a relative pathspec inside the cwd (I-11): absolute,
 * `..` and a token starting with `-` are refused, so they never become a git
 * option.
 */
function relativePath(cwd: string, raw: unknown): string {
  if (raw === undefined || raw === "") return ".";
  if (typeof raw !== "string") throw new ToolError("invalid path: expected a string");
  if (raw.includes("\0")) throw new ToolError("invalid path: contains a null byte");
  if (raw.startsWith("-")) throw new ToolError(`invalid path: cannot start with "-": ${raw}`);
  // A magic pathspec (`:(top)`, `:/`, `:(exclude)`, `:(glob)`) would escape the cwd.
  if (raw.startsWith(":")) throw new ToolError(`invalid path: magic pathspec is not accepted: ${raw}`);
  if (isAbsolute(raw)) throw new ToolError(`invalid path: use a path relative to the cwd: ${raw}`);
  const target = resolveWithin(cwd, raw);
  const value = relative(resolve(cwd), target);
  return value.length === 0 ? "." : value.split(sep).join("/");
}

/** `base`/`ref` accept only a 40-hexadecimal commit; validated identically. */
function commitBase(input: Record<string, unknown>): string | undefined {
  const raw = input.base ?? input.ref;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !COMMIT_SHA.test(raw)) {
    throw new ToolError("invalid base: use a 40-hexadecimal commit (no branch names, flags or metacharacters)");
  }
  if (input.base !== undefined && input.ref !== undefined) {
    const base = String(input.base).toLowerCase();
    const ref = String(input.ref).toLowerCase();
    if (base !== ref) throw new ToolError("invalid base: \"base\" and \"ref\" diverge");
  }
  return raw.toLowerCase();
}

interface StatusEntry {
  index: string;
  worktree: string;
  path: string;
}

/** Splits `count` fields by space; the rest (with spaces) is the path. */
function splitFields(record: string, count: number): string[] {
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < count; i++) {
    const space = record.indexOf(" ", start);
    if (space < 0) return [];
    fields.push(record.slice(start, space));
    start = space + 1;
  }
  fields.push(record.slice(start));
  return fields;
}

/**
 * Parse of `git status --porcelain=v2 -z`: `1` ordinary, `2` rename/copy (with
 * the source path in the next NUL record), `u` unmerged, `?`/`!` without XY.
 * `prefix` (`--show-prefix`) converts the repo path into the cwd path (I-11).
 */
function parseStatus(stdout: string, prefix: string): StatusEntry[] {
  const strip = (path: string): string =>
    prefix.length > 0 && path.startsWith(prefix) ? path.slice(prefix.length) : path;
  const records = stdout.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i] ?? "";
    if (record.length === 0) continue;
    const tag = record[0];
    if (tag === "1" || tag === "2") {
      const fields = splitFields(record, tag === "1" ? 8 : 9);
      const xy = fields[1];
      const path = fields[fields.length - 1];
      if (xy === undefined || path === undefined || fields.length < 9) continue;
      const index = xy[0] ?? ".";
      const worktree = xy[1] ?? ".";
      if (tag === "2") {
        const from = records[++i] ?? "";
        entries.push({ index, worktree, path: `${strip(from)} -> ${strip(path)}` });
      } else {
        entries.push({ index, worktree, path: strip(path) });
      }
    } else if (tag === "u") {
      const fields = splitFields(record, 10);
      const xy = fields[1];
      const path = fields[fields.length - 1];
      if (xy === undefined || path === undefined || fields.length < 11) continue;
      entries.push({ index: xy[0] ?? "U", worktree: xy[1] ?? "U", path: strip(path) });
    } else if (tag === "?" || tag === "!") {
      entries.push({ index: tag, worktree: tag, path: strip(record.slice(2)) });
    }
  }
  return entries;
}

/**
 * Parse of `git diff --name-status -z`: `status\0path\0`, and in rename/copy
 * `status\0old\0new\0`. Returns every path for the security classification.
 */
function parseNameStatus(stdout: string): string[] {
  const parts = stdout.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    if (status === undefined || status.length === 0) continue;
    const first = parts[i++];
    if (first === undefined) break;
    paths.push(first);
    if (status.startsWith("R") || status.startsWith("C")) {
      const second = parts[i++];
      if (second !== undefined) paths.push(second);
    }
  }
  return paths;
}

/**
 * ADR-0027: no tool reads hard-block content, not even through a diff. Every
 * changed path is classified over its realpath (junction/symlink included); a
 * single hard-block refuses the whole diff before any content is produced.
 */
function hardBlockedPath(paths: readonly string[], repoRoot: string, ctx: ToolContext): string | undefined {
  if (paths.length === 0) return undefined;
  const env = ctx.env ?? process.env;
  const classify = createPathClassifier({
    cwd: ctx.cwd,
    astroHome: resolveAstroHome(env),
    protectedPaths: ctx.protectedPaths,
    artifactRoot: resolveArtifactRoot(env),
  });
  const root = canonicalize(ctx.cwd);
  for (const path of paths) {
    const absolute = resolve(repoRoot, path);
    // Real containment (I-11): a junction/symlink leaving the cwd is refused
    // before the name, because the name can be common (`leak.txt`) and look normal.
    if (!isWithin(root, canonicalize(absolute))) return denyDisplayPath(ctx.cwd, absolute);
    if (classify(absolute) === "hard-block") return denyDisplayPath(ctx.cwd, absolute);
  }
  return undefined;
}

/**
 * Status envelope with a byte cap (not only an entry-count cap): 500 long
 * paths must not become 100k of output. `total`/`truncated` preserve the real
 * count when the cut happens.
 */
function boundedStatus(entries: StatusEntry[], total: number): string {
  const serialize = (kept: StatusEntry[]): string => {
    const result: Record<string, unknown> = { clean: total === 0, entries: kept };
    if (total > kept.length) {
      result.total = total;
      result.truncated = true;
    }
    return JSON.stringify(result);
  };
  const budget = MAX_OUTPUT - 128;
  const kept: StatusEntry[] = [];
  let used = 0;
  for (const entry of entries.slice(0, MAX_STATUS_ENTRIES)) {
    const cost = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
    if (used + cost > budget) break;
    kept.push(entry);
    used += cost;
  }
  let output = serialize(kept);
  while (kept.length > 0 && Buffer.byteLength(output, "utf8") > MAX_OUTPUT) {
    kept.pop();
    output = serialize(kept);
  }
  return output;
}

/** Binary content (NUL/control) never reaches the context: it becomes `(binary)`. */
function sanitizeBinary(body: string): string {
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(body)) return "(binary)";
  return body.replace(/^Binary files .* differ\r?$/gm, "(binary)");
}

/** Structured diff envelope; `truncated` is a field, not header text. */
function diffEnvelope(staged: boolean, base: string | undefined, truncated: boolean, diff: string): string {
  return JSON.stringify({ staged, base: base ?? null, truncated, diff });
}

/**
 * Diff in a JSON envelope with a byte-measured cap (the body can grow with the
 * JSON escape). Above the cap it is cut with an explicit marker.
 */
function boundedDiff(raw: string, staged: boolean, base: string | undefined): string {
  const body = sanitizeBinary(redactSecrets(raw).replace(/\r\n/g, "\n"));
  const complete = diffEnvelope(staged, base, false, body);
  if (Buffer.byteLength(complete, "utf8") <= MAX_OUTPUT) return complete;

  const marker = (omitted: number): string => `\n[... diff truncated: ${omitted} characters omitted ...]`;
  const build = (keep: number): string =>
    diffEnvelope(staged, base, true, body.slice(0, keep) + marker(body.length - keep));
  // Largest prefix whose envelope still fits the cap (JSON escape included).
  let low = 0;
  let high = body.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(build(middle), "utf8") <= MAX_OUTPUT) low = middle;
    else high = middle - 1;
  }
  return build(low);
}

/** Structured repository state: compact entries confined to the cwd. */
export const gitStatusTool: Tool = {
  manifest: {
    name: "git_status",
    description:
      "Shows the structured state of the git repository in the working directory " +
      "(index/worktree per path, rename as \"from -> to\"). Read-only.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Subdirectory relative to the cwd (default: \".\").",
        },
      },
      required: [],
    },
    risk: "low",
    permission: "read",
    class: "read_common",
    timeoutMs: 10_000,
    retryable: true,
    idempotent: true,
    sideEffects: "none",
  },

  async execute(input, ctx): Promise<ToolResult> {
    try {
      const raw = objectInput(input);
      const path = relativePath(ctx.cwd, raw.path);
      // Prefix of the cwd inside the repository: porcelain v2 always reports the
      // path from the repository root, and the output stays relative to the confined cwd.
      const prefixOutcome = await runGit(
        ["--no-pager", "--no-optional-locks", "rev-parse", "--show-prefix"],
        ctx,
        gitStatusTool.manifest.timeoutMs,
      );
      const prefixFailed = gitFailure(prefixOutcome);
      if (prefixFailed !== undefined) return prefixFailed;
      const prefix = prefixOutcome.stdout.trim();
      // `--` + pathspec: git never interprets the path as an option and the cwd is the ceiling.
      const outcome = await runGit(
        ["--no-pager", "--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=normal", "--", path],
        ctx,
        gitStatusTool.manifest.timeoutMs,
      );
      const failed = gitFailure(outcome);
      if (failed !== undefined) return failed;

      const total = parseStatus(outcome.stdout, prefix);
      return { output: boundedStatus(total, total.length) };
    } catch (error) {
      if (error instanceof GitToolError) {
        return { output: error.message, isError: true, code: error.code };
      }
      if (error instanceof ToolError) return failure(error.message);
      const message = error instanceof Error ? error.message : String(error);
      return failure(`error in git_status: ${message}`);
    }
  },
};

/** Unified diff of the worktree or the index, confined to the cwd and bounded. */
export const gitDiffTool: Tool = {
  manifest: {
    name: "git_diff",
    description:
      "Shows the unified diff of the worktree (or the index with staged) confined " +
      "to the working directory. `base` accepts only a 40-hexadecimal commit. " +
      "JSON output {staged, base, truncated, diff}. Read-only.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File or subdirectory relative to the cwd (default: \".\").",
        },
        staged: {
          type: "boolean",
          description: "Compares the index (--cached) instead of the worktree; default false.",
        },
        base: {
          type: "string",
          description: "40-hexadecimal commit to compare against; default the index/worktree.",
        },
        ref: {
          type: "string",
          description: "Alias of `base`, with the same validation.",
        },
      },
      required: [],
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
      const raw = objectInput(input);
      const base = commitBase(raw);
      const staged = raw.staged === true;
      const path = relativePath(ctx.cwd, raw.path);
      const timeout = gitDiffTool.manifest.timeoutMs;
      // Repository root to convert the diff paths (repo-root) into absolute ones.
      const rootOutcome = await runGit(
        ["--no-pager", "--no-optional-locks", "rev-parse", "--show-toplevel"],
        ctx,
        timeout,
      );
      const rootFailed = gitFailure(rootOutcome);
      if (rootFailed !== undefined) return rootFailed;
      const repoRoot = rootOutcome.stdout.trim();

      // Lists the changed paths and blocks hard-block BEFORE producing content.
      const listArgs = [
        "--no-pager", "--no-optional-locks", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--name-status", "-z",
      ];
      if (staged) listArgs.push("--cached");
      if (base !== undefined) listArgs.push(base);
      listArgs.push("--", path);
      const changed = await runGit(listArgs, ctx, timeout);
      const changedFailed = gitFailure(changed);
      if (changedFailed !== undefined) return changedFailed;
      const blocked = hardBlockedPath(parseNameStatus(changed.stdout), repoRoot, ctx);
      if (blocked !== undefined) {
        return {
          output: `diff denied (${PATH_HARD_BLOCKED}): "${blocked}" — hard-block content is not returned (ADR-0027); use \`path\` for the remaining files`,
          isError: true,
          code: PATH_HARD_BLOCKED,
        };
      }

      const args = ["--no-pager", "--no-optional-locks", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative"];
      if (staged) args.push("--cached");
      if (base !== undefined) args.push(base);
      args.push("--", path);
      const outcome = await runGit(args, ctx, timeout);
      const failed = gitFailure(outcome);
      if (failed !== undefined) return failed;
      return { output: boundedDiff(outcome.stdout, staged, base) };
    } catch (error) {
      if (error instanceof GitToolError) {
        return { output: error.message, isError: true, code: error.code };
      }
      if (error instanceof ToolError) return failure(error.message);
      const message = error instanceof Error ? error.message : String(error);
      return failure(`error in git_diff: ${message}`);
    }
  },
};
