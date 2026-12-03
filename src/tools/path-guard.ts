import { lstatSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { createLexicalHardBlockPrefilter, createPathClassifier } from "../path-class";
import { resolveArtifactRoot, resolveAstroHome } from "../permissions";
import { isWithin } from "./paths";
import { ToolError } from "./types";

/** Absolute path shown as relative to the cwd, always with "/" (never echoes content). */
export function relativePath(cwd: string, abs: string): string {
  const rel = relative(cwd, abs);
  return rel === "" ? "." : rel.split(sep).join("/");
}

/** Same real path, with case-fold on the ADR-0027 platforms. */
export function isSamePath(a: string, b: string): boolean {
  return isWithin(a, b) && isWithin(b, a);
}

export interface PathGuardContext {
  cwd: string;
  protectedPaths?: readonly string[];
}

interface Guards {
  /** Isolated node: **always** classified (the lexical prefilter does not see ADS). */
  node: (abs: string) => void;
  /** Descendant: the cheap prefilter only decides whether the classification is worth paying for. */
  descendant: (abs: string) => void;
}

/**
 * Classifiers of the hard-block floor (#535). `allowCritical` does not enter: the
 * flag authorizes point read/write, never removal/renaming of a critical
 * path.
 */
function guardsFor(ctx: PathGuardContext): Guards {
  const astroHome = resolveAstroHome();
  const protectedPaths = ctx.protectedPaths ?? [];
  const classifier = createPathClassifier({
    cwd: ctx.cwd,
    astroHome,
    protectedPaths,
    artifactRoot: resolveArtifactRoot(),
  });
  const prefilter = createLexicalHardBlockPrefilter({ cwd: ctx.cwd, astroHome, protectedPaths });
  const node = (abs: string): void => {
    if (classifier(abs) === "hard-block") {
      throw new ToolError(`refused: path blocked (hard-block): ${relativePath(ctx.cwd, abs)}`);
    }
  };
  return {
    node,
    // The prefilter is lexical: it does not know the NTFS ADS form (`.env::$DATA`), which
    // the classifier's `stripAds` reduces to `.env`. That is why the root uses `node`.
    descendant: (abs) => {
      if (prefilter(abs)) node(abs);
    },
  };
}

/** Refuses the node if it is a hard-block; it does not scan descendants (the destination of `move_path`). */
export function assertPathNotHardBlocked(target: string, ctx: PathGuardContext): void {
  guardsFor(ctx).node(target);
}

/**
 * Fixed floor of the destructive tools (#535): the target — and, when it is a
 * directory, every descendant — cannot fall into `hard-block` (ADR-0027),
 * killing `delete_path({ path: "projeto", recursive: true })` and
 * `move_path({ from: "projeto" })` over a tree with `.env`/`.git`/
 * `protectedPaths`. It runs before any mutation, so the refusal leaves the
 * tree intact. A symlink is not followed: `Dirent.isDirectory()` is false for a
 * link, and the walk never leaves the cwd (I-11).
 */
export function assertNoHardBlocked(target: string, ctx: PathGuardContext): void {
  const guards = guardsFor(ctx);
  guards.node(target);
  // The destination of `move_path` may not exist yet: there is only a tree to scan if it is a directory.
  let isDirectory = false;
  try {
    isDirectory = lstatSync(target).isDirectory();
  } catch {
    return;
  }
  if (!isDirectory) return;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new ToolError(`refused: could not inspect: ${relativePath(ctx.cwd, dir)}`);
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      guards.descendant(abs);
      if (entry.isDirectory()) walk(abs);
    }
  };
  walk(target);
}

/** errno code of the FS error, or "" when there is none. */
export function fsErrorCode(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "";
}

/**
 * FS error message without the raw OS text (#535): only a known code
 * mapped + relative path (`target`). `EEXIST`/`ENOTDIR` = the path crosses a
 * file; `ENOENT` = it vanished midway; `EXDEV`/`EACCES`/`EPERM`/`EBUSY` = a fixed
 * message; the rest = only the code, never `error.message` (which brings an absolute path).
 */
export function fsFailure(action: "move" | "remove", error: unknown, target: string): string {
  const path = target === "" ? "path" : target;
  switch (fsErrorCode(error)) {
    case "EEXIST":
    case "ENOTDIR":
      return action === "move"
        ? `the destination crosses a file: ${path}`
        : `the path crosses a file: ${path}`;
    case "ENOENT":
      return `path does not exist: ${path}`;
    case "EXDEV":
      return "the operation does not cross different filesystems (EXDEV)";
    case "EACCES":
    case "EPERM":
    case "EBUSY":
      return `permission denied by the filesystem: ${path}`;
    default: {
      const code = fsErrorCode(error);
      return code === "" ? `error while ${action === "move" ? "moving" : "removing"}` : `error while ${action === "move" ? "moving" : "removing"}: ${code}`;
    }
  }
}
