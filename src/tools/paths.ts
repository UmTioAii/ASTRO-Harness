import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { ToolDeniedError, ToolError } from "./types";

const RESERVED_DIR = ".astro";

export function canonicalize(target: string, seen = new Set<string>()): string {
  let current = resolve(target);
  const suffix: string[] = [];

  // `realpath` only works on existing paths. For writes, it climbs to the
  // nearest existing ancestor and recomposes the rest. If the component itself
  // is a pending symlink/junction, `realpath` fails with ENOENT; in that case we
  // resolve the link manually so it is not treated as a literal.
  while (true) {
    try {
      return resolve(realpathSync.native(current), ...suffix.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;

      let linkTarget: string | undefined;
      try {
        if (lstatSync(current).isSymbolicLink()) {
          if (seen.has(current)) {
            throw new ToolError(`symlink cycle: ${current}`);
          }
          seen.add(current);
          linkTarget = readlinkSync(current);
        }
      } catch (linkError) {
        const linkCode = (linkError as NodeJS.ErrnoException).code;
        if (linkCode !== "ENOENT" && linkCode !== "ENOTDIR") throw linkError;
      }

      if (linkTarget !== undefined) {
        const resolvedTarget = isAbsolute(linkTarget)
          ? linkTarget
          : resolve(dirname(current), linkTarget);
        return resolve(canonicalize(resolvedTarget, seen), ...suffix.reverse());
      }

      const parent = dirname(current);
      if (parent === current) throw error;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Like `canonicalize`, but preserves `..` until the realpath (I-11): each segment
 * resolves over the already-real path, so `x/../.netrc` with `x` junctioned to
 * `$HOME/AppData` lands on the real `~/.netrc`, not on `cwd/.netrc`.
 */
export function realpathPreservingDots(target: string, cwd: string): string {
  const raw = isAbsolute(target) ? target : cwd + sep + target;
  const root = parse(raw).root;
  let current = root;
  for (const part of raw.slice(root.length).split(/[\\/]+/)) {
    if (part === "" || part === ".") continue;
    current = part === ".." ? dirname(current) : canonicalize(join(current, part));
  }
  return current;
}

export function isWithin(root: string, target: string): boolean {
  const comparableRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const comparableTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const rel = relative(comparableRoot, comparableTarget);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

/**
 * Resolves `p` relative to `cwd` and guarantees the result stays inside `cwd`.
 * The check uses the real path, so symlinks/junctions do not escape the cwd.
 * Throws `ToolDeniedError` (message without the path, S6/I-03) for `../` and
 * external absolute paths.
 */
export function resolveWithin(cwd: string, p: string): string {
  const root = resolve(cwd);
  const target = resolve(root, p);
  if (!isWithin(canonicalize(root), canonicalize(target))) {
    throw new ToolDeniedError("path outside the working directory");
  }
  return target;
}

/**
 * Confinement of a derived target (I-11, #532): unlike `resolveWithin`, the
 * path does not come from the model's input - it was already computed under
 * `root` (the cwd for project memory, `$ASTRO_HOME` for the global one). The
 * check exists because the realpath can still leave the root through a symlink
 * or junction, and because `protectedPaths` (ledger/audit) are never
 * overwritten. Throws `ToolError` without citing content (I-03).
 */
export function assertConfinedPath(
  root: string,
  target: string,
  protectedPaths: readonly string[] = [],
): string {
  const canonicalRoot = canonicalize(root);
  const canonicalTarget = canonicalize(target);
  if (!isWithin(canonicalRoot, canonicalTarget)) {
    throw new ToolDeniedError("reserved harness path: target outside the allowed root");
  }
  const protectedTargets = protectedPaths.map((path) => canonicalize(resolve(root, path)));
  if (protectedTargets.some((path) => isWithin(path, canonicalTarget))) {
    throw new ToolDeniedError("reserved harness path: Audit/ledger are not memory");
  }
  return target;
}

/**
 * Like `resolveWithin`, but it also refuses the harness state directory.
 * The agent may read the workspace, but it cannot overwrite audit/ledger.
 */
export function resolveWritableWithin(
  cwd: string,
  p: string,
  protectedPaths: readonly string[] = [],
): string {
  const target = resolveWithin(cwd, p);
  const canonicalTarget = canonicalize(target);
  const reserved = [
    resolve(cwd, RESERVED_DIR),
    ...protectedPaths.map((path) => resolve(cwd, path)),
  ];
  if (reserved.some((path) => isWithin(canonicalize(path), canonicalTarget))) {
    // Without the model's path: the refusal does not echo the input (I-03, S6).
    throw new ToolDeniedError("reserved harness path");
  }
  return target;
}
