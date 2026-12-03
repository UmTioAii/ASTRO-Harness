/**
 * Centralized structural persistence filter for `subagent` tool calls and
 * results (#773, Task 9 of #680; spec §5/§6). Before snapshots, exports,
 * compaction or any other derived persistence, every `subagent` call argument
 * and result is rebuilt from a closed allowlist: only IDs, generation,
 * promptHash and delivery metadata survive; free prompt/description text and
 * child `output`/`error` payloads never do. Every allowlisted key is kept only
 * when its value matches the key's closed shape — anything else (object,
 * array, wrong type, overlong or free-text string) is dropped, never coerced.
 * `ToolResult.transient` alone is insufficient — the flag never reaches
 * persisted messages, so the filter is structural, not flag-based.
 * Notification/wait/foreground and automatic-turn content stays process-local
 * and is never reconstructed from a hash.
 */
import { createHash } from "node:crypto";
import type { ChatMessage } from "../providers/types";
import { ACTIVE_STATUSES, CODE_SET, SETTLED_STATUSES, SUBAGENT_LIMITS, xmlSafeJson, type SubagentAction } from "./types";

export const SUBAGENT_TOOL_NAME = "subagent";

/** Closed action values of the `subagent` tool call (spec §2, `SubagentAction`). */
const ACTION_VALUES: ReadonlySet<string> = new Set<SubagentAction>(["wait", "cancel"]);
/** Closed public statuses (spec §2). */
const STATUS_VALUES: ReadonlySet<string> = new Set<string>([...ACTIVE_STATUSES, ...SETTLED_STATUSES]);
const PROMPT_HASH_PATTERN = /^[0-9a-f]{64}$/;

/** Per-key shape validators (fail-closed): a key without a validator is not allowlisted at all. */
const idShape = (value: unknown): boolean =>
  typeof value === "string" && value.length >= 1 && value.length <= SUBAGENT_LIMITS.idMaxChars;
const integerShape = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value);
const booleanShape = (value: unknown): boolean => typeof value === "boolean";
const unionShape = (values: ReadonlySet<string>) => (value: unknown): boolean => typeof value === "string" && values.has(value);
const hashShape = (value: unknown): boolean => typeof value === "string" && PROMPT_HASH_PATTERN.test(value);

/** Closed allowlist of call arguments (spec §5): `prompt` is replaced by its hash, `description` is dropped. `promptHash` is kept so re-filtering stays idempotent. */
const CALL_SHAPES: ReadonlyMap<string, (value: unknown) => boolean> = new Map([
  ["action", unionShape(ACTION_VALUES)],
  ["sessionID", idShape],
  ["agent", idShape],
  ["generation", integerShape],
  ["background", booleanShape],
  ["timeoutMs", integerShape],
  ["promptHash", hashShape],
]);
/** Closed allowlist of result fields (spec §5): `output`/`error` payloads are dropped. */
const RESULT_SHAPES: ReadonlyMap<string, (value: unknown) => boolean> = new Map([
  ["isError", booleanShape],
  ["code", unionShape(CODE_SET)],
  ["sessionID", idShape],
  ["generation", integerShape],
  ["status", unionShape(STATUS_VALUES)],
  ["truncated", booleanShape],
  ["queuedFollowUpDropped", booleanShape],
]);

/** Stable code-only envelope used when a subagent result cannot be parsed (no payload field at all). */
const SAFE_FAILURE = { isError: true, code: "child_failed", status: "failed", truncated: false } as const;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const safeParse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const promptHashOf = (prompt: unknown): Record<string, unknown> =>
  typeof prompt === "string" ? { promptHash: createHash("sha256").update(prompt, "utf8").digest("hex") } : {};

/** Rebuilds a `subagent` call-argument string from the allowlist; unparseable input fails closed to `{}`, and an allowlisted key whose value fails its shape check is dropped. */
export function filterSubagentCallArguments(argumentsText: string): string {
  const raw = asRecord(safeParse(argumentsText));
  if (raw === undefined) return xmlSafeJson({});
  const kept: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    const shape = CALL_SHAPES.get(key);
    if (shape !== undefined && raw[key] !== undefined && shape(raw[key])) kept[key] = raw[key];
  }
  return xmlSafeJson({ ...kept, ...promptHashOf(raw.prompt) });
}

/** Rebuilds a `subagent` result JSON string from the allowlist; unparseable input fails closed to a code-only envelope, and an allowlisted key whose value fails its shape check is dropped. */
export function filterSubagentResultJson(text: string): string {
  const raw = asRecord(safeParse(text));
  if (raw === undefined) return xmlSafeJson(SAFE_FAILURE);
  const kept: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    const shape = RESULT_SHAPES.get(key);
    if (shape !== undefined && raw[key] !== undefined && shape(raw[key])) kept[key] = raw[key];
  }
  return xmlSafeJson(kept);
}

/** Matches each `<background-result>` envelope; an unclosed one runs to the end of the content and is also replaced, so no raw payload passes through unfiltered (fail-closed). */
const NOTIFICATION_ENVELOPE = /<background-result>([\s\S]*?)(?:<\/background-result>|$)/g;

/** Filters every `<background-result>` envelope of a notification/automatic-turn message in place; an unclosed envelope fails closed to the code-only envelope. */
export function filterSubagentNotificationContent(content: string): string {
  if (!content.includes("<background-result>")) return content;
  return content.replace(
    NOTIFICATION_ENVELOPE,
    (_all, inner: string) => `<background-result>${filterSubagentResultJson(inner)}</background-result>`,
  );
}

/**
 * Structural filter over a message list (spec §5): `subagent` tool-call
 * arguments and their tool results are rebuilt from the allowlist (matched by
 * the owning call ID), and any `<background-result>` envelope is filtered in
 * place. Other tools and roles pass through untouched.
 */
export function filterSubagentMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const subagentCallIds = new Set<string>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      if (call.name === SUBAGENT_TOOL_NAME) subagentCallIds.add(call.id);
    }
  }
  return messages.map((message) => {
    const isSubagentResult = message.role === "tool" && message.toolCallId !== undefined && subagentCallIds.has(message.toolCallId);
    const content = isSubagentResult
      ? filterSubagentResultJson(message.content)
      : filterSubagentNotificationContent(message.content);
    const toolCalls = message.toolCalls?.map((call) => call.name === SUBAGENT_TOOL_NAME
      ? { ...call, arguments: filterSubagentCallArguments(call.arguments) }
      : call);
    if (content === message.content && toolCalls === undefined) return message;
    return { ...message, content, ...(toolCalls === undefined ? {} : { toolCalls }) };
  });
}
