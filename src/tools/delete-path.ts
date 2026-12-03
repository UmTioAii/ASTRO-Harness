import { lstatSync, rmSync } from "node:fs";
import { isAbsolute } from "node:path";
import { assertNoHardBlocked, fsFailure, isSamePath, relativePath } from "./path-guard";
import { resolveWritableWithin } from "./paths";
import { ToolError, type Tool, type ToolResult } from "./types";

function failure(message: string): ToolResult {
  return { output: message, isError: true };
}

interface DeleteInput {
  path: string;
  recursive: boolean;
}

function parseInput(input: unknown): DeleteInput {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("invalid input: expected an object with { path, recursive? }");
  }
  const raw = input as { path?: unknown; recursive?: unknown };
  if (typeof raw.path !== "string" || raw.path.length === 0) {
    throw new ToolError('"path" must be a non-empty string');
  }
  if (raw.recursive !== undefined && typeof raw.recursive !== "boolean") {
    throw new ToolError('"recursive" must be a boolean');
  }
  return { path: raw.path, recursive: raw.recursive === true };
}

/**
 * Removes a file or directory inside the cwd (#535). The `delete` class keeps
 * approval in `ask` and in `allow-edits` (MATRIX); a directory requires
 * `recursive: true`, and the prompt marks the recursive removal. `.astro/`,
 * `protectedPaths` and any tree with a hard-block are refused before the
 * removal (ADR-0027, I-11).
 */
export const deletePathTool: Tool = {
  manifest: {
    name: "delete_path",
    description:
      "Removes a file from the working directory. Removing a directory (with all its content) " +
      "requires recursive: true; it refuses a reserved path and a tree containing hard-block/protected " +
      "(e.g. .env, .git).",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to remove, relative to the working directory.",
        },
        recursive: {
          type: "boolean",
          description: "Removes the directory and all its content (default: false).",
        },
      },
      required: ["path"],
    },
    risk: "high",
    permission: "write",
    class: "delete",
    timeoutMs: 10_000,
    retryable: false,
    idempotent: false,
    sideEffects: "filesystem",
  },

  async execute(input, ctx): Promise<ToolResult> {
    /** Relative target for the FS error message (never the OS absolute path). */
    let display = "";
    try {
      const { path, recursive } = parseInput(input);
      if (isAbsolute(path)) {
        throw new ToolError(`an absolute path is not accepted: ${path}; use a path relative to the cwd`);
      }
      const target = resolveWritableWithin(ctx.cwd, path, ctx.protectedPaths ?? []);
      display = relativePath(ctx.cwd, target);
      if (isSamePath(target, ctx.cwd)) {
        throw new ToolError("refused: the working directory cannot be removed");
      }

      let stats;
      try {
        stats = lstatSync(target);
      } catch {
        return failure(`path does not exist: ${path}`);
      }
      assertNoHardBlocked(target, ctx);

      if (stats.isDirectory()) {
        if (!recursive) {
          return failure(`"${path}" is a directory; removing it requires recursive: true`);
        }
        rmSync(target, { recursive: true });
        return { output: `directory removed (recursive): ${relativePath(ctx.cwd, target)}` };
      }
      if (!stats.isFile() && !stats.isSymbolicLink()) {
        return failure(`unsupported path type for removal: ${path}`);
      }
      rmSync(target);
      return { output: `file removed: ${relativePath(ctx.cwd, target)}` };
    } catch (error) {
      if (error instanceof ToolError) return failure(error.message);
      return failure(fsFailure("remove", error, display));
    }
  },
};
