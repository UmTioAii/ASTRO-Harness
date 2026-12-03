import { copyFileSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { assertNoHardBlocked, assertPathNotHardBlocked, fsErrorCode, fsFailure, isSamePath, relativePath } from "./path-guard";
import { canonicalize, isWithin, resolveWritableWithin } from "./paths";
import { ToolError, type Tool, type ToolResult } from "./types";

function failure(message: string): ToolResult {
  return { output: message, isError: true };
}

interface MoveInput {
  from: string;
  to: string;
  overwrite: boolean;
}

function parseInput(input: unknown): MoveInput {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("invalid input: expected an object with { from, to, overwrite? }");
  }
  const raw = input as { from?: unknown; to?: unknown; overwrite?: unknown };
  if (typeof raw.from !== "string" || raw.from.length === 0) {
    throw new ToolError('"from" must be a non-empty string');
  }
  if (typeof raw.to !== "string" || raw.to.length === 0) {
    throw new ToolError('"to" must be a non-empty string');
  }
  if (raw.overwrite !== undefined && typeof raw.overwrite !== "boolean") {
    throw new ToolError('"overwrite" must be a boolean');
  }
  return { from: raw.from, to: raw.to, overwrite: raw.overwrite === true };
}

/**
 * Moves/renames a file or directory inside the cwd (#535). Source and
 * destination go through `resolveWritableWithin` (I-11 + `.astro/`/
 * `protectedPaths`); the source tree is scanned against the hard-block
 * (`.env`/`.git`/protected), the destination only has its root classified (a
 * destination directory is never replaced), `overwrite` only replaces a file —
 * with a `.bak` backup — and the destination cannot fall inside its own source
 * (a junction included). No symlink is followed out of the cwd.
 */
export const movePathTool: Tool = {
  manifest: {
    name: "move_path",
    description:
      "Moves or renames a file/directory inside the working directory, creating the destination " +
      "directories. It refuses moving a tree containing a hard-block/protected path (e.g. .env, " +
      ".git) and does not cross filesystems (EXDEV). An existing destination is only replaced with " +
      "overwrite: true (a file), with a .bak backup of the previous destination.",
    parameters: {
      type: "object",
      properties: {
        from: {
          type: "string",
          description: "Source path, relative to the working directory.",
        },
        to: {
          type: "string",
          description: "Destination path, relative to the working directory.",
        },
        overwrite: {
          type: "boolean",
          description: "Replaces an existing destination file, keeping the previous one in .bak (default: false).",
        },
      },
      required: ["from", "to"],
    },
    risk: "medium",
    permission: "write",
    class: "edit",
    timeoutMs: 10_000,
    retryable: false,
    idempotent: false,
    sideEffects: "filesystem",
  },

  async execute(input, ctx): Promise<ToolResult> {
    /** Relative destination for the FS error message (never the OS absolute path). */
    let display = "";
    try {
      const { from, to, overwrite } = parseInput(input);
      for (const [field, value] of [["from", from], ["to", to]] as const) {
        if (isAbsolute(value)) {
          throw new ToolError(`${field} absolute is not accepted: ${value}; use a path relative to the cwd`);
        }
      }
      const protectedPaths = ctx.protectedPaths ?? [];
      const source = resolveWritableWithin(ctx.cwd, from, protectedPaths);
      const destination = resolveWritableWithin(ctx.cwd, to, protectedPaths);
      display = relativePath(ctx.cwd, destination);
      if (isSamePath(source, ctx.cwd)) {
        throw new ToolError("refused: the working directory cannot be moved");
      }

      try {
        lstatSync(source);
      } catch {
        return failure(`source does not exist: ${from}`);
      }

      const realSource = canonicalize(source);
      const realDestination = canonicalize(destination);
      if (isSamePath(realSource, realDestination)) {
        return failure(`no change: source and destination are the same path: ${from}`);
      }
      // No `isDirectory()` guard: a junction/symlink as source reports
      // `isDirectory() === false`, but `realSource` is already the real target — moving
      // `link` to `link/sub` would create a loop inside the target itself (#535).
      if (isWithin(realSource, realDestination)) {
        return failure(`refused: destination inside its own source: ${to}`);
      }

      // Source floor before any mutation: the moved tree cannot carry
      // `.env`/`.git`/protectedPaths out of the protection (#535).
      assertNoHardBlocked(source, ctx);

      // Destination existence before any scan: a destination directory
      // is refused without a walk (it is never replaced) and the cost of a large
      // tree never enters the error path.
      let destinationExists = false;
      let destinationDir = false;
      try {
        const stats = lstatSync(destination);
        destinationExists = true;
        destinationDir = stats.isDirectory();
      } catch {
        destinationExists = false;
      }
      if (destinationExists) {
        if (!overwrite) {
          return failure(`destination already exists: ${to} (use overwrite: true to replace a file)`);
        }
        if (destinationDir) {
          return failure(`destination is a directory; overwrite only replaces a file: ${to}`);
        }
      }
      // Destination root: the bar catches `keys/x.txt`/`.git/x` even before the path exists.
      assertPathNotHardBlocked(destination, ctx);

      mkdirSync(dirname(destination), { recursive: true });

      let backup: string | undefined;
      if (destinationExists) {
        // Same backup convention as `edit` (#535): the overwritten destination
        // stays recoverable; `allow-edits` approves the overwrite as critical_write.
        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        backup = `${destination}.${timestamp}.bak`;
        copyFileSync(destination, backup);
        try {
          // `rename` replaces an existing file on both OSes; it only falls back to
          // unlink+retry when the OS refuses the direct swap (e.g. a read-only file).
          renameSync(source, destination);
        } catch (error) {
          const code = fsErrorCode(error);
          if (code !== "EEXIST" && code !== "EPERM") throw error;
          rmSync(destination);
          renameSync(source, destination);
        }
      } else {
        renameSync(source, destination);
      }

      const moved = `moved: ${relativePath(ctx.cwd, source)} -> ${relativePath(ctx.cwd, destination)}`;
      return {
        output: backup === undefined
          ? moved
          : `${moved} (previous destination in ${relativePath(ctx.cwd, backup)})`,
      };
    } catch (error) {
      if (error instanceof ToolError) return failure(error.message);
      return failure(fsFailure("move", error, display));
    }
  },
};
