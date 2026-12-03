/**
 * Atomic process-local outcome delivery (#708, Task 4 of #680; spec §5).
 * One parent-epoch inbox arbitrates observers and independent waiters, retains
 * overflow, and serializes bounded notifications without changing settled data.
 */
import { createHash } from "node:crypto";
import { limitSubagentEnvelopeBytes } from "../output-limit";
import { normalizeSubagentResult, SETTLED_STATUSES, xmlSafeJson, type SubagentErrorCode, type SubagentResult } from "./types";

export type DeliveryState = "unclaimed" | "inbox-claimed" | "wait-claimed" | "delivered" | "deferred";
export type DeferredReason = "overflow" | "wake-failed";

export interface OutcomeRecord {
  readonly parentSessionID: string;
  readonly sessionID: string;
  readonly generation: number;
  readonly outcome: SubagentResult;
  readonly state: DeliveryState;
  readonly deferredReason?: DeferredReason;
}

export interface OutcomeSettlement {
  readonly record: OutcomeRecord;
  /** True only for the observer that won the atomic inbox claim. */
  readonly deliver: boolean;
}

export interface ParentInbox {
  readonly parentSessionID: string;
  register(sessionID: string, generation: number, preclaim?: boolean): OutcomeRecord;
  update(sessionID: string, generation: number, outcome: SubagentResult): boolean;
  preclaim(sessionID: string, generation: number): boolean;
  settle(sessionID: string, generation: number, outcome: SubagentResult, observer?: boolean): OutcomeSettlement;
  discard(sessionID: string, generation: number, outcome: SubagentResult): void;
  claim(record: OutcomeRecord): boolean;
  delivered(record: OutcomeRecord): boolean;
  deferred(record: OutcomeRecord, reason: DeferredReason): boolean;
  rearm(qualifyWakeFailures?: boolean): OutcomeRecord[];
  get(sessionID: string, generation?: number): OutcomeRecord | undefined;
  ready(): OutcomeRecord[];
  /** Task 9 (#773): settled records not yet delivered (spec §5 handoff guard). */
  undelivered(): OutcomeRecord[];
  wait(sessionID: string, generation?: number, signal?: AbortSignal, timeoutMs?: number): Promise<SubagentResult>;
}

export const SUBAGENT_NOTIFICATION_LIMITS = { payloadBytes: 8_192, batchBytes: 32_768, inboxEntries: 32 } as const;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;

class MutableOutcomeRecord implements OutcomeRecord {
  state: DeliveryState = "unclaimed";
  deferredReason?: DeferredReason;
  constructor(
    readonly parentSessionID: string,
    readonly sessionID: string,
    readonly generation: number,
    public outcome: SubagentResult,
  ) {}
}

interface Waiter {
  done: boolean;
  published: boolean;
  result: SubagentResult;
  resolve: (outcome: SubagentResult) => void;
}

interface Entry {
  readonly record: MutableOutcomeRecord;
  readonly waiters: Set<Waiter>;
  settled: boolean;
  sourceOutcome?: SubagentResult;
}

const key = (sessionID: string, generation: number): string => JSON.stringify([sessionID, generation]);
const active = (sessionID: string, generation: number): SubagentResult =>
  Object.freeze({ isError: false, sessionID, generation, status: "running" });
const identifiedFailure = (code: SubagentErrorCode, sessionID: string, generation: number): SubagentResult => Object.freeze({
  isError: true, code, sessionID, generation, status: "failed", truncated: false, error: code.replaceAll("_", " "),
});

/** One sanitized publication per ingress; mismatched identities fail closed instead of changing the record key. */
function publicOutcome(sessionID: string, generation: number, outcome: SubagentResult): SubagentResult {
  const normalized = normalizeSubagentResult(outcome);
  return Object.freeze(normalized.sessionID === sessionID && normalized.generation === generation
    ? normalized
    : normalizeSubagentResult(undefined));
}

class Inbox implements ParentInbox {
  readonly #entries = new Map<string, Entry>();
  readonly #latest = new Map<string, number>();
  readonly #ready = new Set<MutableOutcomeRecord>();

  constructor(readonly parentSessionID: string) {}

  register(sessionID: string, generation: number, preclaim = false): OutcomeRecord {
    const existing = this.#entry(sessionID, generation);
    if (existing !== undefined) {
      if (preclaim) this.preclaim(sessionID, generation);
      return existing.record;
    }
    const record = new MutableOutcomeRecord(this.parentSessionID, sessionID, generation, active(sessionID, generation));
    this.#entries.set(key(sessionID, generation), { record, waiters: new Set(), settled: false });
    this.#latest.set(sessionID, Math.max(generation, this.#latest.get(sessionID) ?? 0));
    if (preclaim) record.state = "wait-claimed";
    return record;
  }

  preclaim(sessionID: string, generation: number): boolean {
    const entry = this.#entry(sessionID, generation);
    if (entry === undefined || entry.record.state !== "unclaimed") return false;
    entry.record.state = "wait-claimed";
    return true;
  }

  update(sessionID: string, generation: number, outcome: SubagentResult): boolean {
    const entry = this.#entry(sessionID, generation);
    if (entry === undefined || entry.settled) return false;
    const published = this.#publication(entry, outcome);
    // Close can publish a local cancelled result before the worker boundary.
    // It resolves local waiters but never creates an automatic inbox claim.
    if (SETTLED_STATUSES.has(published.status)) this.#publishLocal(entry, published);
    return true;
  }

  settle(sessionID: string, generation: number, outcome: SubagentResult, observer = true): OutcomeSettlement {
    const entry = this.#entries.get(key(sessionID, generation));
    if (entry === undefined) return { record: identifiedRecord(this.parentSessionID, sessionID, generation, outcome), deliver: false };
    if (entry.settled) return { record: entry.record, deliver: false };

    const published = this.#publication(entry, outcome);
    // Linearization point: result publication and claim selection complete before
    // the runtime performs resource cleanup, audit or any observer callback.
    entry.settled = true;
    if (entry.waiters.size > 0) {
      if (entry.record.state === "unclaimed" || entry.record.state === "wait-claimed") entry.record.state = "wait-claimed";
      this.#publish(entry, published);
      return { record: entry.record, deliver: false };
    }
    if (entry.record.state !== "unclaimed" || !observer) return { record: entry.record, deliver: false };
    return { record: entry.record, deliver: this.claim(entry.record) };
  }

  discard(sessionID: string, generation: number, outcome: SubagentResult): void {
    const id = key(sessionID, generation);
    const entry = this.#entries.get(id);
    if (entry === undefined || entry.settled) return;
    const published = this.#publication(entry, outcome);
    this.#publish(entry, published);
    this.#ready.delete(entry.record);
    this.#entries.delete(id);
    if (this.#latest.get(sessionID) === generation) {
      let latest = 0;
      for (const candidate of this.#entries.values()) {
        if (candidate.record.sessionID === sessionID) latest = Math.max(latest, candidate.record.generation);
      }
      if (latest === 0) this.#latest.delete(sessionID);
      else this.#latest.set(sessionID, latest);
    }
  }

  claim(record: OutcomeRecord): boolean {
    const entry = this.#owned(record);
    if (entry === undefined || !entry.settled || entry.record.state !== "unclaimed") return false;
    if (this.#ready.size >= SUBAGENT_NOTIFICATION_LIMITS.inboxEntries) {
      entry.record.state = "deferred";
      entry.record.deferredReason = "overflow";
      return false;
    }
    entry.record.state = "inbox-claimed";
    this.#ready.add(entry.record);
    return true;
  }

  delivered(record: OutcomeRecord): boolean {
    const entry = this.#owned(record);
    if (entry === undefined) return false;
    if (entry.record.state === "inbox-claimed") {
      this.#ready.delete(entry.record);
      entry.record.state = "delivered";
      return true;
    }
    if (entry.record.state === "wait-claimed") {
      entry.record.state = "delivered";
      return true;
    }
    return entry.record.state === "delivered";
  }

  deferred(record: OutcomeRecord, reason: DeferredReason): boolean {
    const entry = this.#owned(record);
    if (entry === undefined || entry.record.state !== "inbox-claimed") return false;
    this.#ready.delete(entry.record);
    entry.record.state = "deferred";
    entry.record.deferredReason = reason;
    return true;
  }

  rearm(qualifyWakeFailures = false): OutcomeRecord[] {
    const claimed: OutcomeRecord[] = [];
    const claimDeferred = (reason: DeferredReason): void => {
      for (const entry of this.#entries.values()) {
        if (this.#ready.size >= SUBAGENT_NOTIFICATION_LIMITS.inboxEntries) break;
        if (entry.record.state !== "deferred" || entry.record.deferredReason !== reason) continue;
        entry.record.state = "inbox-claimed";
        entry.record.deferredReason = undefined;
        this.#ready.add(entry.record);
        claimed.push(entry.record);
      }
    };
    // A qualified retry gets capacity before ordinary overflow. The default
    // no-argument path remains the Task 4 overflow-only insertion-order walk.
    if (qualifyWakeFailures) claimDeferred("wake-failed");
    claimDeferred("overflow");
    return claimed;
  }

  get(sessionID: string, generation?: number): OutcomeRecord | undefined {
    const selected = generation ?? this.#latest.get(sessionID);
    return selected === undefined ? undefined : this.#entries.get(key(sessionID, selected))?.record;
  }

  ready(): OutcomeRecord[] {
    return [...this.#ready];
  }

  undelivered(): OutcomeRecord[] {
    return [...this.#entries.values()]
      .filter((entry) => entry.settled && entry.record.state !== "delivered")
      .map((entry) => entry.record);
  }

  async wait(sessionID: string, generation?: number, signal?: AbortSignal, timeoutMs?: number): Promise<SubagentResult> {
    const selected = generation ?? this.#latest.get(sessionID);
    const entry = selected === undefined ? undefined : this.#entries.get(key(sessionID, selected));
    if (entry === undefined || selected === undefined) {
      return identifiedFailure(this.#latest.has(sessionID) ? "generation_stale" : "session_missing", sessionID, selected ?? 1);
    }
    if (SETTLED_STATUSES.has(entry.record.outcome.status)) return this.#read(entry.record);
    if (signal?.aborted === true) return entry.record.outcome;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const waiter: Waiter = { done: false, published: false, result: entry.record.outcome, resolve: () => {} };
    const pending = new Promise<SubagentResult>((resolve) => { waiter.resolve = resolve; });
    const finish = (): void => {
      if (waiter.done) return;
      waiter.done = true;
      waiter.result = entry.record.outcome;
      entry.waiters.delete(waiter);
      waiter.resolve(waiter.result);
    };
    onAbort = finish;
    entry.waiters.add(waiter);
    signal?.addEventListener("abort", finish, { once: true });
    timer = setTimeout(finish, timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
    try {
      await pending;
      if (waiter.published && entry.record.state === "wait-claimed") this.delivered(entry.record);
      return waiter.result;
    } finally {
      entry.waiters.delete(waiter);
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    }
  }

  #read(record: MutableOutcomeRecord): SubagentResult {
    // A notification already claimed or deferred stays claimed; local reads do
    // not retract automatic delivery. Only local-delivery states can complete.
    if (record.state === "unclaimed") record.state = "wait-claimed";
    if (record.state === "wait-claimed") this.delivered(record);
    return record.outcome;
  }

  #publishLocal(entry: Entry, outcome: SubagentResult): void {
    if (entry.waiters.size === 0) return;
    if (entry.record.state === "unclaimed" || entry.record.state === "wait-claimed") entry.record.state = "wait-claimed";
    this.#publish(entry, outcome);
  }

  #publish(entry: Entry, outcome: SubagentResult): void {
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const waiter of waiters) {
      if (waiter.done) continue;
      waiter.done = true;
      waiter.published = true;
      waiter.result = outcome;
      waiter.resolve(outcome);
    }
  }

  #publication(entry: Entry, outcome: SubagentResult): SubagentResult {
    if (entry.sourceOutcome === outcome) return entry.record.outcome;
    const published = publicOutcome(entry.record.sessionID, entry.record.generation, outcome);
    entry.sourceOutcome = outcome;
    entry.record.outcome = published;
    return published;
  }

  #entry(sessionID: string, generation: number): Entry | undefined {
    return this.#entries.get(key(sessionID, generation));
  }

  #owned(record: OutcomeRecord): Entry | undefined {
    const entry = this.#entries.get(key(record.sessionID, record.generation));
    return entry?.record === record && record.parentSessionID === this.parentSessionID ? entry : undefined;
  }
}

function identifiedRecord(parentSessionID: string, sessionID: string, generation: number, outcome: SubagentResult): OutcomeRecord {
  return new MutableOutcomeRecord(parentSessionID, sessionID, generation, publicOutcome(sessionID, generation, outcome));
}

export function createParentInbox(parentSessionID: string): ParentInbox {
  return new Inbox(parentSessionID);
}

function notificationBatch(records: readonly OutcomeRecord[], payloadBytes: number): string {
  return records.map((record) => {
    const limited = limitSubagentEnvelopeBytes({ output: xmlSafeJson(record.outcome) }, payloadBytes);
    return `<background-result>${limited.output}</background-result>`;
  }).join("\n");
}

/** One XML-safe notification batch; fixed metadata and escaping share the byte budget. */
export function serializeSubagentNotificationBatch(records: readonly OutcomeRecord[]): string {
  const fitted = notificationBatch(records, SUBAGENT_NOTIFICATION_LIMITS.payloadBytes);
  if (Buffer.byteLength(fitted, "utf8") <= SUBAGENT_NOTIFICATION_LIMITS.batchBytes) return fitted;
  let low = 0;
  let high = SUBAGENT_NOTIFICATION_LIMITS.payloadBytes;
  let best = notificationBatch(records, 0);
  while (low <= high) {
    const middle = (low + high) >> 1;
    const candidate = notificationBatch(records, middle);
    if (Buffer.byteLength(candidate, "utf8") <= SUBAGENT_NOTIFICATION_LIMITS.batchBytes) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (Buffer.byteLength(best, "utf8") > SUBAGENT_NOTIFICATION_LIMITS.batchBytes) {
    throw new RangeError("notification metadata exceeds the 32 KiB batch limit");
  }
  return best;
}

export function serializeSubagentNotification(record: OutcomeRecord): string {
  return serializeSubagentNotificationBatch([record]);
}

// ---------------------------------------------------------------------------
// Serial parent turns and qualified automatic wakes (#709, Task 5)
// ---------------------------------------------------------------------------

export type ParentWakeFailureCode = "max_turns" | "budget_exceeded" | "permission_denied" | "aborted" | "failed";
export interface ParentWakeOutcome {
  readonly sessionID: string;
  readonly generation: number;
}
export interface ParentWakeAuditEvent {
  readonly parentSessionID: string;
  readonly attempt: number;
  readonly status: "started" | "delivered" | "deferred";
  readonly hash: string;
  readonly outcomes: readonly ParentWakeOutcome[];
  readonly code?: ParentWakeFailureCode;
}

export interface ParentDriverDeps<TOptions = undefined> {
  readonly inbox: ParentInbox;
  submitUser(prompt: string, options: TOptions | undefined): void | Promise<void>;
  submitSynthetic(prompt: string): void | Promise<void>;
  /** Receives only stable IDs, generations, bounded-content hashes and closed codes. */
  audit?(event: ParentWakeAuditEvent): void;
}

export interface ParentDriver<TOptions = undefined> {
  submitUser(prompt: string, options?: TOptions): Promise<void>;
  enqueue(record: OutcomeRecord): void;
  /** Called only after a valid explicit `subagent` call; never starts a nested turn. */
  noteSubagentCall(): void;
  pump(): Promise<void>;
}

interface UserTurn<TOptions> {
  readonly prompt: string;
  readonly options: TOptions | undefined;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

const USER_FAILURE_MESSAGES: Readonly<Record<ParentWakeFailureCode, string>> = {
  max_turns: "parent turn failed: max_turns",
  budget_exceeded: "parent turn failed: budget_exceeded",
  permission_denied: "parent turn failed: permission_denied",
  aborted: "parent turn aborted",
  failed: "parent turn failed",
};

/** Closed user-turn failure; the original provider error is never retained. */
export class ParentDriverError extends Error {
  readonly code: ParentWakeFailureCode;
  constructor(code: ParentWakeFailureCode) {
    super(USER_FAILURE_MESSAGES[code]);
    this.name = "ParentDriverError";
    this.code = code;
  }
}

/** Total classification: hostile accessors and proxies can only produce `failed`. */
function turnFailureCode(error: unknown): ParentWakeFailureCode {
  try {
    if (typeof error === "object" && error !== null) {
      const candidate = error as { code?: unknown; name?: unknown };
      if (candidate.name === "AbortError" || candidate.code === "aborted") return "aborted";
      if (candidate.code === "max_turns" || candidate.code === "budget_exceeded" || candidate.code === "permission_denied") return candidate.code;
    }
  } catch {
    return "failed";
  }
  return "failed";
}

class SerialParentDriver<TOptions> implements ParentDriver<TOptions> {
  readonly #deps: ParentDriverDeps<TOptions>;
  readonly #users: UserTurn<TOptions>[] = [];
  #pending: OutcomeRecord[] = [];
  readonly #pendingSet = new Set<OutcomeRecord>();
  #running?: Promise<void>;
  #scheduled = false;
  #dirty = false;
  #active?: "user" | "synthetic";
  #automaticBlocked = false;
  #qualified = false;
  #retryActive = false;
  #attempt = 0;

  constructor(deps: ParentDriverDeps<TOptions>) {
    this.#deps = deps;
  }

  submitUser(prompt: string, options?: TOptions): Promise<void> {
    const outcome = new Promise<void>((resolve, reject) => {
      this.#users.push({ prompt, options, resolve: () => { resolve(); }, reject });
    });
    // A user arriving while the failed wake itself is active is not subsequent
    // to that failure and therefore does not qualify its retry.
    if (this.#automaticBlocked && this.#active !== "synthetic") this.#qualified = true;
    this.#requestPump();
    return outcome;
  }

  enqueue(record: OutcomeRecord): void {
    this.#addPending([record]);
    this.#requestPump();
  }

  noteSubagentCall(): void {
    if (this.#automaticBlocked && this.#active !== "synthetic") this.#qualified = true;
    this.#requestPump();
  }

  pump(): Promise<void> {
    if (this.#running !== undefined) return this.#running;
    // Install the shared promise before any injected turn can reenter pump().
    const running = Promise.resolve().then(() => this.#drain());
    this.#running = running;
    const cleanup = (): void => {
      if (this.#running === running) this.#running = undefined;
      if (this.#dirty) this.#schedule();
    };
    // The derived cleanup promise must never add an unhandled rejection.
    void running.then(cleanup, cleanup);
    return running;
  }

  #requestPump(): void {
    this.#dirty = true;
    this.#schedule();
  }

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      void this.pump();
    });
  }

  async #drain(): Promise<void> {
    do {
      this.#dirty = false;
      while (true) {
        // A qualified retry gets capacity before ordinary overflow, both at
        // qualification and after every batch that releases ready entries.
        if (this.#retryActive || (this.#automaticBlocked && this.#qualified)) {
          this.#addPending(this.#deps.inbox.rearm(true));
          if (this.#retryActive && !this.#pending.some((record) => record.state === "deferred" && record.deferredReason === "wake-failed")) {
            this.#retryActive = false;
          }
        } else {
          this.#addPending(this.#deps.inbox.rearm());
        }
        const user = this.#users.shift();
        if (user !== undefined) {
          await this.#runUser(user);
          continue;
        }
        if (this.#automaticBlocked) {
          if (!this.#qualified) break;
          this.#qualified = false;
          this.#automaticBlocked = false;
          this.#retryActive = true;
        }
        const batch = this.#batch();
        if (batch.length === 0) break;
        await this.#runSynthetic(batch);
      }
    } while (this.#dirty);
  }

  async #runUser(user: UserTurn<TOptions>): Promise<void> {
    this.#active = "user";
    try {
      await this.#deps.submitUser(user.prompt, user.options);
      user.resolve();
    } catch (error) {
      user.reject(new ParentDriverError(turnFailureCode(error)));
    } finally {
      this.#active = undefined;
    }
  }

  async #runSynthetic(batch: OutcomeRecord[]): Promise<void> {
    this.#active = "synthetic";
    const attempt = ++this.#attempt;
    let prompt: string | undefined;
    try {
      prompt = serializeSubagentNotificationBatch(batch);
      this.#audit("started", attempt, prompt, batch);
      await this.#deps.submitSynthetic(prompt);
      for (const record of batch) this.#deps.inbox.delivered(record);
      this.#discard(batch);
      this.#audit("delivered", attempt, prompt, batch);
    } catch (error) {
      for (const record of batch) this.#deps.inbox.deferred(record, "wake-failed");
      this.#automaticBlocked = true;
      this.#qualified = false;
      this.#retryActive = false;
      if (prompt !== undefined) this.#audit("deferred", attempt, prompt, batch, turnFailureCode(error));
    } finally {
      this.#active = undefined;
    }
  }

  #audit(status: ParentWakeAuditEvent["status"], attempt: number, prompt: string, batch: OutcomeRecord[], code?: ParentWakeFailureCode): void {
    try {
      this.#deps.audit?.({
        parentSessionID: this.#deps.inbox.parentSessionID,
        attempt,
        status,
        hash: createHash("sha256").update(prompt, "utf8").digest("hex"),
        outcomes: batch.map((record) => ({ sessionID: record.sessionID, generation: record.generation })),
        ...(code === undefined ? {} : { code }),
      });
    } catch {
      // Audit failure never controls a parent turn or its delivery state.
    }
  }

  #batch(): OutcomeRecord[] {
    const batch: OutcomeRecord[] = [];
    for (const record of this.#pending) {
      if (record.state === "delivered") {
        this.#pendingSet.delete(record);
        continue;
      }
      if (record.state !== "inbox-claimed") continue;
      batch.push(record);
      if (batch.length === SUBAGENT_NOTIFICATION_LIMITS.inboxEntries) break;
    }
    this.#pending = this.#pending.filter((record) => this.#pendingSet.has(record));
    return batch;
  }

  #discard(batch: OutcomeRecord[]): void {
    for (const record of batch) this.#pendingSet.delete(record);
    this.#pending = this.#pending.filter((record) => this.#pendingSet.has(record));
  }

  #addPending(records: readonly OutcomeRecord[]): void {
    for (const record of records) {
      if (record.parentSessionID !== this.#deps.inbox.parentSessionID || record.state !== "inbox-claimed") continue;
      if (this.#deps.inbox.get(record.sessionID, record.generation) !== record || this.#pendingSet.has(record)) continue;
      this.#pendingSet.add(record);
      this.#pending.push(record);
    }
  }
}

export function createParentDriver<TOptions = undefined>(deps: ParentDriverDeps<TOptions>): ParentDriver<TOptions> {
  return new SerialParentDriver(deps);
}
