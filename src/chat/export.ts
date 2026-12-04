/** Session export to Markdown, confined to the cwd (I-11). */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ChatMessage } from "../providers/types";
import type { SessionSnapshot } from "./agent-session";
import { resolveWithin } from "../tools/paths";
import { attachmentSizeLabel } from "../attachments/render";
import { redactSecrets } from "../sanitize-external";
import { filterSubagentMessages } from "../subagents/persistence";

const SYSTEM = new Set(["system"]);

function roleTitle(role: ChatMessage["role"]): string {
  return role === "user" ? "User" : role === "assistant" ? "Assistant" : "Tool";
}

function toolSummary(call: { name: string; id: string; arguments: string }): string {
  const args = redactSecrets(call.arguments).trim();
  const short = args.length > 200 ? `${args.slice(0, 200)}…` : args;
  return `- \`${call.name}\` (${call.id}): \`${short}\``;
}

/** Strips controls/newlines and redacts before interpolating metadata into the Markdown. */
function safeLabel(value: string): string {
  return redactSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/gu, " ");
}

/** Attachment metadata; `ref`/hash, never bytes, path or content (ADR-0026). */
function attachmentLines(message: ChatMessage): string[] {
  if (message.attachments === undefined || message.attachments.length === 0) return [];
  const lines = ["Attachments:", ""];
  for (const attachment of message.attachments) {
    const range = attachment.range === undefined ? "" : ` - lines ${attachment.range.start}-${attachment.range.end}`;
    const ref = attachment.ref === undefined ? "" : ` - ref ${safeLabel(attachment.ref)}`;
    lines.push(`- ${safeLabel(attachment.kind)} ${safeLabel(attachment.name)} (${attachmentSizeLabel(attachment)}, ${safeLabel(attachment.mediaType)})${range}${ref}`);
  }
  lines.push("");
  return lines;
}

/** Conversation Markdown (without the system prompt) with session metadata. */
export function renderMarkdown(snapshot: SessionSnapshot): string {
  const cost = snapshot.costUsd === null ? "n/a" : `US$ ${snapshot.costUsd.toFixed(6)}`;
  const header = [
    `# Session ${snapshot.id}`,
    "",
    `- Started: ${snapshot.startedAt}`,
    `- Model: ${snapshot.model}`,
    `- Turns: ${snapshot.turns}`,
    `- Tokens: ${snapshot.tokensIn} in / ${snapshot.tokensOut} out`,
    `- Cost: ${cost}`,
    ...(snapshot.resumedFrom === undefined
      ? []
      : [`- Resumed from: ${snapshot.resumedFrom.id} (${snapshot.resumedFrom.startedAt})`]),
    "",
  ];
  const body: string[] = [];
  // Task 9 (#773, spec §5): defense in depth — `subagent` calls/results are
  // filtered to ID/generation/promptHash/delivery metadata even when the
  // snapshot comes straight from the store.
  for (const message of filterSubagentMessages(snapshot.messages)) {
    if (SYSTEM.has(message.role)) continue;
    body.push(`## ${roleTitle(message.role)}`, "", redactSecrets(message.content).trim(), "");
    if (message.attachments !== undefined && message.attachments.length > 0) {
      body.push(...attachmentLines(message));
    }
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      body.push("Tool calls:", "");
      for (const call of message.toolCalls) body.push(toolSummary(call));
      body.push("");
    }
  }
  return `${header.join("\n")}\n${body.join("\n")}`.trimEnd() + "\n";
}

/** Path inside the cwd (real, no symlink/junction) and outside the harness state. */
export function exportPath(cwd: string, snapshot: SessionSnapshot, target?: string): string {
  const requested = target ?? join(".astro", "exports", `${snapshot.startedAt.replace(/[:.]/g, "-")}-${snapshot.id}.md`);
  let path: string;
  try {
    path = resolveWithin(cwd, requested);
  } catch {
    throw new Error("export path outside the cwd");
  }
  const parts = relative(resolve(cwd), path).split(sep);
  const folding = process.platform === "win32" || process.platform === "darwin";
  // Win32 normalizes trailing dots/spaces: `.astro.` and `.astro ` are the same directory.
  const normalize = (value: string | undefined): string | undefined =>
    folding ? value?.toLowerCase().replace(/[ .]+$/, "") : value;
  const same = (value: string | undefined, expected: string): boolean => normalize(value) === expected;
  if (same(parts[0], ".astro") && !same(parts[1], "exports")) {
    throw new Error("reserved harness path; use .astro/exports");
  }
  return path;
}

/** Writes the Markdown atomically and returns the path. */
export function exportSession(snapshot: SessionSnapshot, cwd: string, target?: string): string {
  const path = exportPath(cwd, snapshot, target);
  if (target !== undefined && existsSync(path)) {
    throw new Error("file already exists; choose another path");
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, renderMarkdown(snapshot), { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // the tmp file was never created
    }
    throw error;
  }
  return path;
}
