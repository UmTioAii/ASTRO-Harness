/** Sanitized chat session persistence (T1): schema 1, atomic write. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ChatMessage } from "../providers/types";
import type { SessionSnapshot } from "./agent-session";
import { ARTIFACT_REF_PATTERN, SHA256_HEX } from "../internal-ids";
import { redactSecrets } from "../sanitize-external";

const SECRET_KEY = /(token(?!s)|secret|password|api[-_]?key|access[-_]?key)/i;

export interface SessionRecord {
  schemaVersion: 1;
  id: string;
  startedAt: string;
  model: string;
  messages: ChatMessage[];
  turns: number;
  /** Rounds executed in the session (#594); optional for records written before this field existed. */
  rounds?: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  /** Name given by the user in the picker (`/sessions`, #64). */
  name?: string;
  /** Origin when the session was resumed from another. */
  resumedFrom?: { id: string; startedAt: string };
  /** Chain of resumed sessions, oldest to newest (ADR-0010/#392). */
  lineage?: string[];
}

export interface SessionSummary {
  path: string;
  id: string;
  startedAt: string;
  model: string;
  turns: number;
  costUsd: number | null;
  name?: string;
}

/** Maximum session name length (characters). */
export const MAX_SESSION_NAME = 60;

/** C0/C1/DEL, line separators and invisible formatters (bidi, zero-width…). */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/u;

/** Normalizes a name; invalid becomes `undefined` (tolerant read, #64). */
function normalizeName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.trim();
  // ZWJ/ZWNJ are legitimate (compound emoji, Persian/Indic); the rest of the class stays blocked
  const visible = clean.replace(/[\u200c\u200d]/g, "");
  if (clean === "" || [...clean].length > MAX_SESSION_NAME || visible === "" || INVISIBLE.test(visible)) return undefined;
  return clean;
}

/** Name from the user: invalid is an error (strict write, #64). */
function requireName(value: string): string {
  const clean = normalizeName(value);
  if (clean === undefined) throw new Error("invalid session name");
  return clean;
}

/** Sanitized session name for writing by any session backend. */
export function sanitizeSessionName(value: string): string {
  const sanitized = sanitizeValue(requireName(value));
  const stored = typeof sanitized === "string" ? normalizeName(sanitized) : undefined;
  if (stored === undefined) throw new Error("invalid session name");
  return stored;
}

const ROLES = new Set(["system", "user", "assistant", "tool"]);

/** Session size cap on disk, on read and on write. */
export const MAX_SESSION_BYTES = 5 * 1024 * 1024;

/** Validates a record from disk (it may have been hand-edited). */
function parseRecord(raw: unknown): SessionRecord {
  if (raw === null || typeof raw !== "object") throw new Error("invalid session record");
  const record = raw as Partial<SessionRecord>;
  if (record.schemaVersion !== 1) throw new Error("unsupported session schema");
  if (typeof record.id !== "string" || !/^[A-Za-z0-9-]+$/.test(record.id)) throw new Error("invalid session id");
  if (typeof record.startedAt !== "string" || Number.isNaN(Date.parse(record.startedAt))) throw new Error("invalid session start");
  if (typeof record.model !== "string" || record.model === "") throw new Error("invalid session model");
  if (!Array.isArray(record.messages)) throw new Error("invalid session messages");
  const messages = record.messages.map((message) => {
    if (message === null || typeof message !== "object") throw new Error("invalid session message");
    const item = message as Partial<ChatMessage>;
    if (typeof item.role !== "string" || !ROLES.has(item.role) || typeof item.content !== "string") {
      throw new Error("invalid session message");
    }
    if (item.toolCallId !== undefined && typeof item.toolCallId !== "string") {
      throw new Error("invalid session toolCallId");
    }
    if (item.role === "tool" && typeof item.toolCallId !== "string") {
      throw new Error("tool message without toolCallId");
    }
    if (item.toolCalls !== undefined) {
      if (!Array.isArray(item.toolCalls)) throw new Error("invalid session toolCalls");
      for (const call of item.toolCalls) {
        if (call === null || typeof call !== "object") throw new Error("invalid session toolCall");
        if (typeof call.id !== "string" || typeof call.name !== "string" || typeof call.arguments !== "string") {
          throw new Error("invalid session toolCall");
        }
      }
    }
    if (item.attachments !== undefined) {
      if (!Array.isArray(item.attachments)) throw new Error("invalid session attachments");
      for (const attachment of item.attachments) {
        if (attachment === null || typeof attachment !== "object") throw new Error("invalid session attachment");
        const meta = attachment as Record<string, unknown>;
        if (meta.kind !== "text" && meta.kind !== "image" && meta.kind !== "directory") {
          throw new Error("invalid session attachment: kind");
        }
        if (typeof meta.name !== "string" || typeof meta.mediaType !== "string") {
          throw new Error("invalid session attachment: name/mediaType");
        }
        if (typeof meta.sizeBytes !== "number" || !Number.isFinite(meta.sizeBytes) || meta.sizeBytes < 0) {
          throw new Error("invalid session attachment: sizeBytes");
        }
        if (meta.range !== undefined) {
          if (meta.range === null || typeof meta.range !== "object") throw new Error("invalid session attachment: range");
          const range = meta.range as Record<string, unknown>;
          if (typeof range.start !== "number" || typeof range.end !== "number") {
            throw new Error("invalid session attachment: range");
          }
        }
        if (meta.ref !== undefined && typeof meta.ref !== "string") throw new Error("invalid session attachment: ref");
        if (meta.hash !== undefined && typeof meta.hash !== "string") throw new Error("invalid session attachment: hash");
      }
    }
    return item as ChatMessage;
  });
  const number = (value: unknown, name: string): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`invalid session ${name}`);
    return value;
  };
  const costUsd = record.costUsd === null || record.costUsd === undefined
    ? null
    : number(record.costUsd, "cost");
  const name = normalizeName(record.name);
  const rounds = record.rounds === undefined ? undefined : number(record.rounds, "rounds");
  return {
    schemaVersion: 1,
    id: record.id,
    startedAt: record.startedAt,
    model: record.model,
    messages,
    turns: number(record.turns, "turns"),
    ...(rounds === undefined ? {} : { rounds }),
    tokensIn: number(record.tokensIn, "tokens"),
    tokensOut: number(record.tokensOut, "tokens"),
    costUsd,
    ...(name === undefined ? {} : { name }),
    ...parseResumedFrom(record.resumedFrom),
    ...parseLineage(record.lineage),
  };
}

function parseLineage(value: unknown): { lineage?: string[] } {
  if (value === undefined) return {};
  if (!Array.isArray(value)) throw new Error("invalid session lineage");
  if (value.length > 32) throw new Error("session lineage exceeds 32 ids");
  const ids = value.map((id) => {
    if (typeof id !== "string" || !/^[A-Za-z0-9-]+$/.test(id)) throw new Error("invalid session lineage");
    return id;
  });
  return { lineage: [...new Set(ids)] };
}

function parseResumedFrom(value: unknown): { resumedFrom?: { id: string; startedAt: string } } {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object") throw new Error("invalid session origin");
  const origin = value as { id?: unknown; startedAt?: unknown };
  if (typeof origin.id !== "string" || !/^[A-Za-z0-9-]+$/.test(origin.id)) {
    throw new Error("invalid session origin");
  }
  if (typeof origin.startedAt !== "string" || Number.isNaN(Date.parse(origin.startedAt))) {
    throw new Error("invalid session origin");
  }
  return { resumedFrom: { id: origin.id, startedAt: origin.startedAt } };
}

/** Chat message object: only in it is `attachments` the harness collection. */
function isMessageObject(value: Record<string, unknown>): boolean {
  return value.role === "system" || value.role === "user" || value.role === "assistant" || value.role === "tool";
}

/** Sanitizes JSON strings structurally (including `toolCalls.arguments`). */
function sanitizeValue(value: unknown, key?: string, attachmentMeta = false, harness = true): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, key, attachmentMeta, harness));
  if (value !== null && typeof value === "object") {
    const message = harness && isMessageObject(value as Record<string, unknown>);
    return Object.fromEntries(Object.entries(value).map(([childKey, item]) => [
      childKey,
      SECRET_KEY.test(childKey)
        ? "[REDACTED]"
        : sanitizeValue(item, childKey, attachmentMeta || (message && childKey === "attachments"), harness),
    ]));
  }
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      // toolCalls/content JSON is model output: it never inherits trust from
      // `attachments`; forged ref/hash here are redacted (#252).
      return JSON.stringify(sanitizeValue(JSON.parse(text), key, false, false));
    } catch {
      // not JSON: falls through to textual redaction
    }
  }
  const field = (key ?? "").toLowerCase();
  if (field === "ref") {
    const shaped = ARTIFACT_REF_PATTERN.test(value);
    if (attachmentMeta && shaped) return value;
    return shaped ? "[REDACTED]" : redactSecrets(value);
  }
  if (field === "hash") {
    const shaped = SHA256_HEX.test(value);
    if (attachmentMeta && shaped) return value;
    return shaped ? "[REDACTED]" : redactSecrets(value);
  }
  return redactSecrets(value);
}

/** Converts the runtime snapshot into the persisted record (the snapshot carries no `name`). */
export function toSessionRecord(snapshot: SessionSnapshot): SessionRecord {
  // `preset` is live config, not session data: never persist a stale profile.
  const { preset: _preset, ...record } = snapshot;
  return { schemaVersion: 1, ...record };
}

/** Reason for refusing to delete a still-live session; `undefined` allows the deletion (#366). */
export function activeSessionRefusal(snapshot: SessionSnapshot, id: string): string | undefined {
  if (id === snapshot.id) return "cannot delete the current session";
  // resume writes a new id, but resumedFrom/lineage still point at the origin (#366)
  if (id === snapshot.resumedFrom?.id) return "cannot delete the resumed origin (the conversation continues from it)";
  return undefined;
}

/** Validates and sanitizes a v1 record for persistence or migration. */
export function sanitizeSessionRecord(value: unknown): SessionRecord {
  const record = sanitizeValue(parseRecord(value)) as SessionRecord;
  if (INVISIBLE.test(record.model)) throw new Error("invalid session model");
  if (INVISIBLE.test(record.startedAt)) throw new Error("invalid session start");
  const name = normalizeName(record.name);
  if (name === undefined) delete record.name;
  else record.name = name;
  return record;
}

export class SessionStore {
  constructor(readonly root: string) {}

  /** Saved sessions, most recent first; invalid files are ignored. */
  list(): SessionSummary[] {
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return [];
    }
    const out: SessionSummary[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const path = join(this.root, name);
      try {
        const record = this.#read(path);
        out.push({
          path, id: record.id, startedAt: record.startedAt, model: record.model,
          turns: record.turns, costUsd: record.costUsd,
          ...(record.name === undefined ? {} : { name: record.name }),
        });
      } catch {
        // corrupted or other-schema file: not listed
      }
    }
    return out.sort((a, b) =>
      b.startedAt.localeCompare(a.startedAt) || a.path.localeCompare(b.path));
  }

  /** Loads by id, index is not accepted here; also accepts a relative `.json` name. */
  load(ref: string): { record: SessionRecord; path: string } {
    const found = this.list().find((item) => item.id === ref);
    const path = found?.path ?? (ref.endsWith(".json") ? this.#inside(ref) : undefined);
    if (path === undefined) throw new Error(`session "${ref}" not found`);
    return { record: this.readByPath(path), path };
  }

  /** Reads a known file without listing or opening the other records. */
  readByPath(path: string): SessionRecord {
    return this.#read(this.#inside(path));
  }

  /** Removes all files representing a duplicated session identity. */
  deleteById(id: string): boolean {
    const paths = this.list().filter((item) => item.id === id).map((item) => item.path);
    for (const path of paths) unlinkSync(path);
    return paths.length > 0;
  }

  /** Renames the session in its own file (atomic, no duplicate) and returns the summary (#64). */
  rename(ref: string, name: string): SessionSummary {
    const { record, path } = this.load(ref);
    const stored = sanitizeSessionName(name);
    const updated: SessionRecord = { ...record, name: stored };
    const json = JSON.stringify(sanitizeValue(updated), null, 2);
    if (Buffer.byteLength(json, "utf8") > MAX_SESSION_BYTES) {
      throw new Error("session too large to write (max 5 MB)");
    }
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, json, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* preserves the original error */ }
      throw error;
    }
    return {
      path, id: record.id, startedAt: record.startedAt, model: record.model,
      turns: record.turns, costUsd: record.costUsd, name: stored,
    };
  }

  #inside(path: string): string {
    const root = resolve(this.root);
    const candidate = resolve(root, path);
    if (candidate !== root && !candidate.startsWith(root + sep)) {
      throw new Error("session path outside the directory");
    }
    return candidate;
  }

  #read(path: string): SessionRecord {
    const real = realpathSync(path);
    const root = realpathSync(this.root);
    if (real !== root && !real.startsWith(root + sep)) throw new Error("session path outside the directory");
    if (statSync(real).size > MAX_SESSION_BYTES) throw new Error("session too large");
    const raw: unknown = JSON.parse(readFileSync(real, "utf8"));
    const record = sanitizeValue(parseRecord(raw)) as SessionRecord;
    // sanitization may decode JSON escapes and release controls into rendered
    // fields: reject the file with invisible model/startedAt and revalidate the name
    if (INVISIBLE.test(record.model)) throw new Error("invalid session model");
    if (INVISIBLE.test(record.startedAt)) throw new Error("invalid session start");
    const name = normalizeName(record.name);
    if (name === undefined) delete record.name;
    else record.name = name;
    return record;
  }

  /** Writes the sanitized session; name `<startedAt>-<id>.json`, atomic (tmp+rename). */
  write(snapshot: Omit<SessionRecord, "schemaVersion" | "name">): string {
    const stamp = snapshot.startedAt.replace(/[:.]/g, "-");
    if (!/^[A-Za-z0-9-]+$/.test(snapshot.id) || !/^[A-Za-z0-9-]+$/.test(stamp)) {
      throw new Error("session with invalid id/startedAt for the file name");
    }
    mkdirSync(this.root, { recursive: true });
    const path = join(this.root, `${stamp}-${snapshot.id}.json`);
    // the snapshot carries no `name`: keep the name given by rename on auto-save (#64)
    let name: string | undefined;
    try {
      if (existsSync(path)) name = this.#read(path).name;
    } catch {
      name = undefined; // unreadable file does not block auto-save
    }
    // `name` from a JS caller is discarded: only `rename` changes the name (runtime)
    const base = { ...snapshot } as Record<string, unknown>;
    delete base.name;
    delete base.preset;
    const record = sanitizeValue(parseRecord({ schemaVersion: 1, ...base, ...(name === undefined ? {} : { name }) })) as SessionRecord;
    // never writes a file that #read would refuse (saved but invisible session)
    if (record.model === "" || INVISIBLE.test(record.model)) throw new Error("invalid session model");
    const json = JSON.stringify(record, null, 2);
    if (Buffer.byteLength(json, "utf8") > MAX_SESSION_BYTES) {
      throw new Error("session too large to write (max 5 MB)");
    }
    // unpredictable tmp + wx: does not follow a link planted next to the file (I-11)
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, json, { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* preserves the original error */ }
      throw error;
    }
    return path;
  }
}

export function sessionSummaryLine(
  item: Pick<SessionSummary, "id" | "startedAt" | "model" | "turns" | "costUsd" | "name">,
  index: number,
): string {
  const cost = item.costUsd === null ? "n/a" : `US$ ${item.costUsd.toFixed(6)}`;
  const label = item.name === undefined ? item.id : `${item.name} (${item.id})`;
  return `${index + 1}. ${item.startedAt} ${label} ${item.model} turns=${item.turns} cost=${cost}`;
}