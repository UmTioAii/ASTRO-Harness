import { HandoffError, validateHandoffDraft, type HandoffDraft } from "../handoff/types";
import type { Tool, ToolContext, ToolManifest, ToolResult } from "./types";

/** Tool input: destination + content of the artifact declared by the sender. */
export interface HandoffInput extends HandoffDraft {
  to: string;
  /** Paths (relative to the cwd) cited in the handoff; digested by the runtime (F-25). */
  artifacts?: string[];
}

export const handoffManifest: ToolManifest = {
  name: "handoff",
  description: "Transfers control to another agent named in the configuration.",
  parameters: {
    type: "object",
    properties: {
      to: { type: "string", description: "Destination agent name (must exist in agents)" },
      task: { type: "string" }, objective: { type: "string" }, decisions: { type: "array", items: { type: "string" } }, constraints: { type: "array", items: { type: "string" } }, next_steps: { type: "array", items: { type: "string" } }, open_questions: { type: "array", items: { type: "string" } }, artifacts: { type: "array", items: { type: "string" } },
    },
    required: ["to", "task", "objective", "decisions", "constraints", "next_steps"],
    additionalProperties: false,
  },
  risk: "medium",
  permission: "handoff",
  // The identity swap is approved by the swap gate (F-19), not by the tool class:
  // keeping `read_common` preserves the swap's pending instead of a deny at the permission gate.
  class: "read_common",
  timeoutMs: 5000,
  retryable: false,
  idempotent: true,
  sideEffects: "none",
};

/** Handoff tool — the real execution is done by the multi-agent runtime. */
export const handoffTool: Tool = {
  manifest: handoffManifest,
  async execute(input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const raw = (typeof input === "object" && input !== null ? input : {}) as Partial<HandoffInput>;
    if (typeof raw.to !== "string" || raw.to.trim().length === 0) throw new HandoffError("handoff_artifact_mismatch", "the 'to' field (string) is mandatory");
    const draft = validateHandoffDraft(raw);
    if (raw.artifacts !== undefined && (!Array.isArray(raw.artifacts) || raw.artifacts.some((p) => typeof p !== "string"))) throw new HandoffError("handoff_artifact_mismatch", "the 'artifacts' field must be a list of paths");
    if (ctx.knownAgents !== undefined && !ctx.knownAgents.includes(raw.to)) throw new HandoffError("handoff_target_not_found", `destination agent "${raw.to}" not found in the configuration`);
    return { output: JSON.stringify({ handoff: true, to: raw.to, draft, ...(raw.artifacts === undefined ? {} : { artifacts: raw.artifacts }) }), isError: false };
  },
};
