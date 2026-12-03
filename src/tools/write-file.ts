import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { failureResult } from "./contract";
import { resolveWritableWithin } from "./paths";
import { ToolError, type Tool, type ToolResult } from "./types";

function writeInput(input: unknown): { path: string; content: string } {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("invalid input: expected an object with { path, content }");
  }
  const { path, content } = input as { path?: unknown; content?: unknown };
  if (typeof path !== "string" || path.length === 0) {
    throw new ToolError("invalid input: \"path\" must be a non-empty string");
  }
  if (typeof content !== "string") {
    throw new ToolError("invalid input: \"content\" must be a string");
  }
  return { path, content };
}

/** Writes a text file confined to the working directory. */
export const writeFileTool: Tool = {
  manifest: {
    name: "write_file",
    description: "Writes a text file in the working directory, creating directories if needed.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path, relative to the working directory.",
        },
        content: {
          type: "string",
          description: "Full content to write into the file.",
        },
      },
      required: ["path", "content"],
    },
    risk: "medium",
    permission: "write",
    class: "edit",
    timeoutMs: 5_000,
    retryable: false,
    idempotent: true,
    sideEffects: "filesystem",
  },

  async execute(input, ctx): Promise<ToolResult> {
    let path: string;
    let content: string;
    try {
      ({ path, content } = writeInput(input));
    } catch (error) {
      return failureResult(error instanceof Error ? error.message : String(error), "invalid");
    }
    let target: string;
    try {
      target = resolveWritableWithin(ctx.cwd, path, ctx.protectedPaths ?? []);
    } catch (error) {
      // I-11: a confinement or reserved-path refusal is a denial, not a failure.
      return failureResult(error instanceof Error ? error.message : String(error), "denied");
    }
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, "utf8");
      return { output: `file written: ${path}` };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failureResult(`error writing the file: ${message}`, "failed");
    }
  },
};
