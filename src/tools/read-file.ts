import { readFileSync } from "node:fs";
import { join } from "node:path";
import { astroHomePath } from "../astro-home";
import { resolveEntropyThreshold } from "../core/config";
import { shannonEntropyBitsPerChar } from "../entropy";
import { classifyPath } from "../path-class";
import { redactSecrets } from "../sanitize-external";
import { estimateTokens } from "../tokens";
import { failureFrom } from "./contract";
import { resolveWithin } from "./paths";
import { ToolError, type Tool, type ToolResult } from "./types";

const PAGE_LINES = 350;
const OVERLAP_LINES = 10;
const MIN_STEP = 50;

function failure(message: string): ToolResult {
  return { output: message, isError: true };
}

interface ReadInput {
  path: string;
  offset?: number;
}

function readInput(input: unknown): ReadInput {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("invalid input: expected an object with { path }");
  }
  const raw = input as { path?: unknown; offset?: unknown };
  if (typeof raw.path !== "string" || raw.path.length === 0) {
    throw new ToolError("invalid input: \"path\" must be a non-empty string");
  }
  if (
    raw.offset !== undefined &&
    (typeof raw.offset !== "number" || !Number.isInteger(raw.offset) || raw.offset < 1)
  ) {
    throw new ToolError('"offset" must be an integer >= 1 (start line, 1-based)');
  }
  return { path: raw.path, ...(raw.offset === undefined ? {} : { offset: raw.offset }) };
}

/** Lines of the file, without the empty element produced by the final break. */
function fileLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Read page (CMP-11): 350 lines, overlap 10, header with the next
 * offset. Above the output cap, it shrinks in steps of 50 lines (down to 50).
 */
function page(lines: string[], offset: number | undefined, capTokens: number | undefined): string {
  const total = lines.length;
  const start = offset ?? 1;
  if (total === 0) return "lines 0-0 of 0";
  if (start > total) return `end of file (${total} lines)`;

  let size = PAGE_LINES;
  for (;;) {
    const end = Math.min(start + size - 1, total);
    const next = end < total ? Math.max(start + 1, end - (OVERLAP_LINES - 1)) : undefined;
    const header = next === undefined
      ? `lines ${start}-${end} of ${total}`
      : `lines ${start}-${end} of ${total}; to continue, offset ${next}`;
    const text = [header, ...lines.slice(start - 1, end)].join("\n");
    if (capTokens === undefined || estimateTokens(text) <= capTokens || size <= MIN_STEP) return text;
    size = Math.max(MIN_STEP, size - MIN_STEP);
  }
}

/**
 * Fail-closed denial of the `sensitive` tier (ADR-0027, #391 slice 3b): it cites
 * the reported path and the class, never the content (I-03).
 */
function sensitiveDeny(path: string, reason: string): ToolResult {
  return failure(`read denied (sensitive class): "${path}" — ${reason}; content not returned (fail-closed, ADR-0027)`);
}

/** Reads a text file confined to the working directory, with pagination. */
export const readFileTool: Tool = {
  manifest: {
    name: "read_file",
    description: "Reads a text file from the working directory, in pages of up to 350 lines.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path, relative to the working directory.",
        },
        offset: {
          type: "integer",
          minimum: 1,
          description: "Start line (1-based) to continue reading; default 1.",
        },
      },
      required: ["path"],
    },
    risk: "low",
    permission: "read",
    class: "read_common",
    timeoutMs: 5_000,
    retryable: true,
    idempotent: true,
    sideEffects: "none",
  },

  async execute(input, ctx): Promise<ToolResult> {
    try {
      const { path, offset } = readInput(input);
      const resolved = resolveWithin(ctx.cwd, path);
      const env = ctx.env ?? process.env;
      // ADR-0027: classifies over the realpath. In this slice only the
      // `sensitive` tier goes through the entropy gate (`hard-block` is from slice 1;
      // `normal` does not apply entropy).
      const pathClass = classifyPath({
        realPath: resolved,
        cwd: ctx.cwd,
        astroHome: astroHomePath(env),
        ...(ctx.protectedPaths === undefined ? {} : { protectedPaths: ctx.protectedPaths }),
        ...(ctx.allowCritical === undefined ? {} : { allowCritical: ctx.allowCritical }),
        ...(ctx.allowSensitive === undefined ? {} : { allowSensitive: ctx.allowSensitive }),
      });
      if (pathClass === "sensitive") {
        let raw: string;
        try {
          raw = readFileSync(resolved, "utf8");
        } catch {
          // Without inspectable content the entropy is inconclusive: it denies (fail-closed).
          return sensitiveDeny(path, "unreadable content");
        }
        // Entropy is computed on the RAW content, before redacting, only to decide;
        // the returned output is always redacted (I-03).
        const threshold = resolveEntropyThreshold({ env });
        if (threshold === null) {
          return sensitiveDeny(path, "invalid configured entropy threshold");
        }
        if (shannonEntropyBitsPerChar(raw) >= threshold) {
          return sensitiveDeny(path, "content entropy above the threshold (possible secret)");
        }
        return { output: page(fileLines(redactSecrets(raw)), offset, ctx.outputLimitTokens) };
      }
      // ADR-0027: redacts the ENTIRE file before paginating — a secret does not enter
      // the context even if it is on disk (I-03), a block cut at the page
      // border does not leak, and the token ceiling of `page` counts the redacted text.
      const lines = fileLines(redactSecrets(readFileSync(resolved, "utf8")));
      return { output: page(lines, offset, ctx.outputLimitTokens) };
    } catch (error) {
      if (error instanceof ToolError) return failureFrom(error);
      const message = error instanceof Error ? error.message : String(error);
      return failure(`error reading the file: ${message}`);
    }
  },
};
