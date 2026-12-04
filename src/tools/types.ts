import type { CallJournal } from "../call-id";
import type { AgentPermission, ApprovalDetail, PermissionMode } from "../permissions";

/** External effects a tool may cause (F-10, I-12): closed vocabulary. */
export type SideEffects = "none" | "filesystem" | "network" | "process";

/** Action class for the permission gate (PERM-02, #264): closed vocabulary. */
export type ToolClass =
  | "read_common"
  | "read_critical"
  | "edit"
  | "delete"
  | "shell"
  | "identity_swap";

const TOOL_CLASS_SET: ReadonlySet<string> = new Set([
  "read_common", "read_critical", "edit", "delete", "shell", "identity_swap",
]);

/** Runtime guard: plugin manifests never pass through the typechecker (#264). */
export function isToolClass(value: unknown): value is ToolClass {
  return typeof value === "string" && TOOL_CLASS_SET.has(value);
}

/** Mandatory metadata of a tool (I-12). */
export interface ToolManifest {
  name: string;
  description: string;
  parameters: object;
  risk: "low" | "medium" | "high";
  permission: string;
  /** Action class consumed by the gate (PERM-01); write/critical-read refine it by path. */
  class: ToolClass;
  /** Hard execution bound in ms; `0` disables it (interactive tools waiting on a human). */
  timeoutMs: number;
  retryable: boolean;
  /** Repetir a mesma chamada deixa o sistema no mesmo estado (F-10). */
  idempotent: boolean;
  /** O que a tool pode mutar fora da conversa (F-10). */
  sideEffects: SideEffects;
  /** Output ceiling declared by the tool (S6, #603); absent = no ceiling of its own. */
  output?: ToolOutputCeiling;
}

/** Output ceiling of a tool (S6, #603). */
export interface ToolOutputCeiling {
  /** Ceiling in estimated tokens (~4 chars/token), the same estimator as CMP-10. */
  maxTokens: number;
  /** How the model asks for the omitted remainder. */
  hint: string;
}

/** Live tool signal for the turn observer (#600); absent = no observer. */
export type ToolLifecycleEvent =
  | { phase: "start"; callId: string; name: string; arguments: string }
  | { phase: "end"; callId: string; isError: boolean; durationMs: number };

/**
 * Routing scope of one approval request (#770, spec §5): the parent session
 * owns every key, and a subagent generation adds its own child session ID and
 * generation. Absent scope means the parent's own foreground run.
 */
export interface ApprovalScope {
  parentSessionID: string;
  childSessionID?: string;
  generation?: number;
}

/**
 * Exact routing key of one pending approval (#770): scope plus the executing
 * run, agent and call ID. Each UI response resolves only its own key; late
 * responses are stale and resolve nothing.
 */
export interface ApprovalRequestKey extends ApprovalScope {
  run: string;
  agent: string;
  callId: string;
}

/**
 * Execution context of a tool.
 *
 * `executor` is injected by the ToolExecutor when calling `tool.execute` and
 * lets composition tools (e.g. pipeline) run sub-tools honoring the SAME agent
 * allowlist (I-01), the manifest timeout and auditing. Ordinary tools ignore
 * the field.
 */
export interface ToolContext {
  cwd: string;
  run: string;
  agent: string;
  /** Run environment; `run_command` uses this map instead of `process.env` when present. */
  env?: Record<string, string | undefined>;
  /** Paths write tools may not change (ledger/audit). */
  protectedPaths?: readonly string[];
  /** Exact variable names that must be removed from the shell (e.g. credentialRef). */
  secretEnvNames?: readonly string[];
  /** Session executor; present only when called through the ToolExecutor. */
  executor?: ToolExecutorLike;
  /** Cooperative cancellation (TUI/`!cmd`): the tool must stop its work. */
  signal?: AbortSignal;
  /** Current step of the session; present when the session enables dedup (F-03). */
  step?: number;
  /** Results journal by call_id; present when the session enables dedup (F-03). */
  journal?: CallJournal;
  /** Named agents available; lets the handoff tool validate the destination (F-23). */
  knownAgents?: readonly string[];
  /** Effective allowlist of the current agent (I-02): ceiling for subagent spawn. */
  allow?: readonly string[];
  /** Step ceiling of the current agent: a subagent never receives more. */
  maxSteps?: number;
  /** Output token ceiling (CMP-10), already resolved for the current model. */
  outputLimitTokens?: number;
  /** Permission profile of the executor calling the tool (#58). */
  permission?: AgentPermission;
  /** `allow-critical` allowlist of the CLI (ADR-0027, #391 slice 5a): absolute realpaths that release the configurable tier. */
  allowCritical?: readonly string[];
  /** `allow-sensitive` allowlist of the CLI (ADR-0027): promotes normal to sensitive in the gate/read_file. */
  allowSensitive?: readonly string[];
  /** Live tool signal for the turn observer (#600); absent = no observer. */
  onToolEvent?: (event: ToolLifecycleEvent) => void;
  /**
   * Routing scope of this run's approvals (#770, spec §5): the executor keys
   * every pending approval with it, so a per-UI broker can route answers and
   * drain scopes. Absent = the parent's own foreground run.
   */
  approvalScope?: ApprovalScope;
}

/**
 * Executor surface composition tools may use.
 * Defined here (instead of importing ToolExecutor) to avoid a cyclic import.
 */
export interface ToolExecutorLike {
  run(ctx: ToolContext, call: { id: string; name: string; arguments: string }): Promise<ToolResult>;
  defs(): { name: string; description: string; parameters: object }[];
  /** Session audit, for composition tools to log their own events. */
  audit: AuditLike;
  /**
   * Resolved permission mode of the executor (#474). The host reads it from here
   * — never from global state — to know whether the gate already decided (#714:
   * in `bypass` the shell-class hints are a free pass, no extra confirmation).
   */
  readonly permissionMode?: PermissionMode;
}

/** Auditor surface for composition tools. */
export interface AuditLike {
  append(event: { run: string; agent?: string; tipo: string; payload?: Record<string, unknown> }): unknown;
}

/** Tool result; errors come back to the model as a result, not as an exception. */
export interface ToolResult {
  output: string;
  isError?: boolean;
  /** Stable code for a policy error (ADR-0027): path_hard_blocked, allow_invalid, sandbox_required_for_shell, invalid_manifest. */
  code?: string;
  /** Stable code from the taxonomy (S6, #603); `code` remains the policy reason. */
  failure?: ToolFailure;
  /** What was omitted and how to ask for the remainder (S6, #603). */
  truncation?: TruncationInfo;
  /** Provisional `subagent` result (#680, spec §2): the generation has not settled. */
  transient?: true;
}

/** Closed failure taxonomy (S6, #603): stable code, never prose. */
export type ToolFailure = "denied" | "failed" | "timeout" | "invalid";

/** What a truncation removed and how to recover it (S6, #603). */
export interface TruncationInfo {
  removed: number;
  total: number;
  /** Unit of the numbers: `entries`, `results`, `lines`. */
  unit: string;
  hint: string;
}

/**
 * Decision the tool owns before the permission matrix (#599): ordered shell
 * rules and the compound scanner run here. Blocked shell commands arrive as
 * `ask` carrying a `code` (#714); the only final `deny` hints are the consent
 * deny and `allow_invalid`. In `bypass` a shell-class hint (`ask`/`deny`) is
 * a free pass (#714) — except the consent deny and `allow_invalid`, which stay
 * final in every mode. The executor still applies the path hard-block first
 * (skipped for `run_command`, whose path tokens are this hint, #714).
 */
export interface ToolPermissionHint {
  decision: "allow" | "ask" | "deny";
  /** Stable policy code for a deny (never the raw command). */
  code?: string;
  /** Sanitized message for a deny; never the raw command. */
  message?: string;
  /** Policy origin for the audit record (#599 review); `path_hard_blocked` is the run_command path-token block (#714). */
  origin?: "rule" | "external_directory" | "unparsable" | "approval" | "consent" | "path_hard_blocked";
}

/** Sanitized record of a tool-owned decision (#599); shell decisions hash the command. */
export interface ToolDecisionAudit {
  decision: "allow" | "ask" | "deny";
  origin?: ToolPermissionHint["origin"] | "mode";
  grant?: "once" | "always";
  /** `always` was requested but the prefix could not be persisted. */
  degraded?: boolean;
  /** Stable reason code; never the command. */
  reason?: string;
}

/** Result of persisting an `always` approval (#599); failure carries a stable reason. */
export type ApprovalSave =
  | { ok: true; pattern: string }
  | { ok: false; reason: string };

/** Contract of a tool the agent can execute. */
export interface Tool {
  manifest: ToolManifest;
  execute(input: unknown, ctx: ToolContext): Promise<ToolResult>;
  /** Tool-owned policy before the mode matrix (#599); absent = matrix only. */
  permissionHint?(input: unknown, ctx: ToolContext): ToolPermissionHint | undefined;
  /**
   * Sanitized audit record of the decision the tool owns (#599): the executor
   * appends `{ tipo, payload }` for every shell decision. The payload carries a
   * command hash, never the command or the output (D-11, I-03).
   */
  decisionAudit?(
    input: unknown,
    ctx: ToolContext,
    outcome: ToolDecisionAudit,
  ): { tipo: string; payload: Record<string, unknown> } | undefined;
  /**
   * Material detail of the call for the approval prompt (#536, #578) when it is
   * not in the input — `run_tests` runs the command from the config, not from
   * the model. The executor normalizes it (single line, redacted, truncated)
   * before the prompt; returning `undefined` falls back to the name mapping.
   */
  approvalDetail?(input: unknown, ctx?: ToolContext): ApprovalDetail | undefined;
  /**
   * Persists an `always` approval for this call (#599) and returns the stored
   * prefix pattern. Only tools whose policy owns a saved list implement it.
   * `session` never reaches this hook: only an explicit `always` may persist.
   */
  rememberApproval?(input: unknown, ctx: ToolContext): ApprovalSave | undefined;
}

/** Validation or policy error of a tool. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

/**
 * Policy refusal (S6, #603): the path was denied by confinement, not by
 * malformed input. The executor maps by cause, not by class.
 */
export class ToolDeniedError extends ToolError {
  constructor(message: string) {
    super(message);
    this.name = "ToolDeniedError";
  }
}
