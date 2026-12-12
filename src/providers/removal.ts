/**
 * PL-5 guarded provider/credential removal (#668): preflight → interactive
 * confirmation → synchronous guarded commit.
 *
 * `preflightRemoval` reports safe blockers (references that survive the removal,
 * shared credential refs, a revealed/shadowing layer) plus a random non-secret
 * `operationId`. Between preflight and commit the caller asks the user;
 * `commitRemoval` then revalidates turn activity, account locks, references and
 * the credential revision under the target lock — synchronously, with no await
 * between revalidation and the atomic `mutate()` — and audits every outcome as
 * `<kind>.remove.requested/.denied/.failed/.completed`. Payloads never carry
 * secrets, revisions or raw lock values (I-03); the revision check rides a
 * non-enumerable closure so `JSON.stringify(preflight)` stays clean.
 *
 * Sources are read from the raw project/global/store layers: the merge-level
 * narrowing validation (`assertNarrowed`) is a load-time policy, and a shared
 * credential across endpoints is exactly what the blockers must report.
 */
import { randomUUID } from "node:crypto";
import type { Auditor } from "../audit";
import { isPlainObject } from "../core/config";
import { FileLockError } from "../file-lock";
import { isVaultCredentialRef, VAULT_REF_PREFIX } from "../secrets";
import { inventoryReferences, type ReferenceSourceSet } from "./references";
import { referenceSourcesForRemoval } from "./profiles";

export type RemovalKind = "provider" | "credential";
export type RemovalOutcome = "removed" | "denied" | "failed" | "committed_audit_incomplete";

export interface RemovalBlocker {
  readonly kind: string;
  readonly layer?: string;
  readonly source?: string;
  readonly pointer?: string;
  readonly displayRef?: string;
  readonly reason: string;
}

export interface RemovalPreflight {
  readonly operationId: string;
  readonly kind: RemovalKind;
  readonly target: string;
  readonly allowed: boolean;
  readonly blockers: readonly RemovalBlocker[];
  readonly expectedRevision?: string;
}

/** Structural vault view: only what removal needs, never a write path. */
export interface RemovalVaultView {
  read(id: string): { value: string; revision?: string } | undefined;
}

export interface RemovalInput {
  readonly kind: RemovalKind;
  readonly target: string;
  readonly configPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly run: string;
  readonly vault?: RemovalVaultView;
  /**
   * The project layer's presence, evaluated at the moment of the read: a layer that
   * never existed may be absent, a layer known and gone now is unreadable (#974).
   */
  readonly allowMissingProject?: () => boolean;
}

export interface RemovalContext {
  readonly run: string;
  readonly auditor: Auditor;
  isTurnActive(): boolean;
  accountLocks(): readonly { accountRef: string }[];
  readSources(): ReferenceSourceSet;
  withTargetLock<T>(critical: () => T): T;
  mutate(): void;
}

/** Preflight input + commit context handed to one interactive removal. */
export interface RemovalSupport {
  readonly input: RemovalInput;
  readonly context: RemovalContext;
}

/** Hidden (non-enumerable) revalidation state carried by the preflight. */
const REVALIDATE = Symbol("astro.removal.revalidate");

interface RevalidationState {
  readonly input: RemovalInput;
  readonly watched: { credId: string; revision: string | undefined } | undefined;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined;
}

/** Layer that defines the provider today; its own model entries leave with it. */
function definingLayer(sources: ReferenceSourceSet, target: string): string | undefined {
  for (const layer of [sources.project, sources.global]) {
    if (layer !== undefined && recordOf(recordOf(layer.value.providers)?.[target]) !== undefined) return layer.layer;
  }
  const store = sources.store?.value;
  if (sources.store?.includeProviders === true) {
    if (Array.isArray(store?.profiles)) {
      if (store.profiles.some((profile) => recordOf(profile)?.id === target)) return "store";
    } else if (recordOf(recordOf(store?.providers)?.[target]) !== undefined) return "store";
  }
  return undefined;
}

/** `credentialRef` of the provider entry named `target`, across layers. */
function providerCredentialRef(sources: ReferenceSourceSet, target: string): string | undefined {
  for (const layer of [sources.project, sources.global]) {
    const ref = recordOf(recordOf(layer?.value.providers)?.[target])?.credentialRef;
    if (typeof ref === "string") return ref;
  }
  const store = sources.store?.value;
  if (Array.isArray(store?.profiles)) {
    const profile = store.profiles.map(recordOf).find((entry) => entry?.id === target);
    if (typeof profile?.credentialRef === "string") return profile.credentialRef;
  } else {
    const ref = recordOf(recordOf(store?.providers)?.[target])?.credentialRef;
    if (typeof ref === "string") return ref;
  }
  return undefined;
}

/**
 * Safe blockers for a target. Provider removal blocks on surviving references:
 * model selections `target/*` and profile selections naming it (any layer), and
 * provider declarations outside the provider's own defining layer — plus a
 * revealed project layer shadowing the stored provider. Credential removal
 * blocks only on shared refs (`vault:<id>` referenced more than once or from
 * the project layer).
 */
function blockersFor(sources: ReferenceSourceSet, kind: RemovalKind, target: string): RemovalBlocker[] {
  const blockers: RemovalBlocker[] = [];
  const inventory = inventoryReferences(sources);
  if (kind === "provider") {
    const selfLayer = definingLayer(sources, target);
    for (const descriptor of inventory.descriptors) {
      const ref = descriptor.displayRef;
      if (ref === undefined) continue;
      if (descriptor.kind === "model" && ref.startsWith(`${target}/`)) {
        blockers.push({ kind: descriptor.kind, layer: descriptor.layer, source: descriptor.source, pointer: descriptor.pointer, displayRef: ref, reason: "model selection survives the removal" });
      } else if (descriptor.kind === "profile" && ref === target) {
        blockers.push({ kind: descriptor.kind, layer: descriptor.layer, source: descriptor.source, pointer: descriptor.pointer, displayRef: ref, reason: "profile selection survives the removal" });
      } else if (descriptor.kind === "provider" && ref === target && descriptor.layer !== selfLayer) {
        blockers.push({ kind: descriptor.kind, layer: descriptor.layer, source: descriptor.source, pointer: descriptor.pointer, displayRef: ref, reason: "declared outside the removed provider's own layer" });
      }
    }
    if (recordOf(recordOf(sources.project?.value.providers)?.[target]) !== undefined) {
      blockers.push({ kind: "provider", layer: "project", source: sources.project?.source, pointer: `/providers/${target}`, reason: "project layer shadows the stored provider" });
    }
  } else {
    const wanted = `${VAULT_REF_PREFIX}${target}`;
    const refs = inventory.descriptors.filter((d) => d.kind === "credential" && d.displayRef === wanted);
    if (refs.length > 1 || (refs.length === 1 && refs[0]!.layer === "project")) {
      for (const descriptor of refs) {
        blockers.push({ kind: "credential", layer: descriptor.layer, source: descriptor.source, pointer: descriptor.pointer, displayRef: descriptor.displayRef, reason: "shared credential reference" });
      }
    }
  }
  return blockers;
}

/** Account refs a live lock on the target would hold (credentialRef or `provider:<id>`). */
function accountRefsOf(sources: ReferenceSourceSet, kind: RemovalKind, target: string): string[] {
  if (kind === "credential") return [`${VAULT_REF_PREFIX}${target}`];
  const refs = [`provider:${target}`];
  const credentialRef = providerCredentialRef(sources, target);
  if (credentialRef !== undefined) refs.push(credentialRef);
  return [...new Set(refs)];
}

/** Raw layer read: never runs merge-level narrowing, fails closed on unreadable layers. */
function readSourcesOf(input: RemovalInput): ReferenceSourceSet {
  return referenceSourcesForRemoval({
    configPath: input.configPath,
    env: input.env,
    // Evaluated now, never from a snapshot: the commit's fallback must see the
    // layer as it is, not as the preflight saw it (#974).
    allowMissing: input.allowMissingProject?.() === true,
  });
}

function readRevision(vault: RemovalVaultView | undefined, credId: string): string | undefined {
  try {
    return vault?.read(credId)?.revision;
  } catch {
    return undefined;
  }
}

/**
 * Preflight: safe blockers + random non-secret `operationId` (+ `expectedRevision`
 * for credential targets). Never throws on unreadable sources: fails closed with
 * a blocker. The input and the revision re-check ride a non-enumerable closure so
 * the serialized preflight never carries a revision or secret (I-03).
 */
export function preflightRemoval(input: RemovalInput): RemovalPreflight {
  const operationId = randomUUID();
  let sources: ReferenceSourceSet | undefined;
  try {
    sources = readSourcesOf(input);
  } catch {
    sources = undefined; // fail closed: the commit re-read would deny anyway
  }
  const blockers = sources === undefined
    ? [{ kind: "sources", reason: "reference sources unreadable" }]
    : blockersFor(sources, input.kind, input.target);
  let watched: { credId: string; revision: string | undefined } | undefined;
  if (input.kind === "credential") {
    watched = { credId: input.target, revision: readRevision(input.vault, input.target) };
  } else if (sources !== undefined) {
    const ref = providerCredentialRef(sources, input.target);
    if (ref !== undefined && isVaultCredentialRef(ref)) {
      const credId = ref.slice(VAULT_REF_PREFIX.length);
      watched = { credId, revision: readRevision(input.vault, credId) };
    }
  }
  const preflight: RemovalPreflight = {
    operationId,
    kind: input.kind,
    target: input.target,
    allowed: blockers.length === 0,
    blockers,
    // Enumerable only for credential targets: a provider preflight must not
    // serialize the revision of its (possibly rotated) vault credential.
    ...(input.kind === "credential" && watched?.revision !== undefined ? { expectedRevision: watched.revision } : {}),
  };
  // Non-enumerable: the commit re-reads sources and re-checks the revision from
  // this state, but `JSON.stringify(preflight)` never sees either (I-03).
  Object.defineProperty(preflight, REVALIDATE, { enumerable: false, value: { input, watched } satisfies RevalidationState });
  return preflight;
}

/** Audits `<kind>.remove.denied` (no intent event) and returns "denied". */
export function denyRemoval(preflight: RemovalPreflight, reason: string, context: RemovalContext): "denied" {
  context.auditor.append({
    run: context.run,
    tipo: `${preflight.kind}.remove.denied`,
    payload: { operationId: preflight.operationId, target: preflight.target, reason },
  });
  return "denied";
}

/**
 * Synchronous guarded commit. Order under the target lock: recheck turn/locks/
 * sources/blockers/revision → append `.requested` → atomic `mutate()` → append
 * `.completed` (or best-effort `.failed`). A revalidation denial appends
 * `.denied` without `.requested`; a lock-acquisition failure returns "failed"
 * with no intent; a completion-audit failure after the mutation returns
 * "committed_audit_incomplete" — never retried, never rolled back.
 */
export function commitRemoval(preflight: RemovalPreflight, context: RemovalContext): RemovalOutcome {
  const tipo = (suffix: "requested" | "denied" | "failed" | "completed"): string => `${preflight.kind}.remove.${suffix}`;
  const payload = { operationId: preflight.operationId, target: preflight.target };
  const deny = (reason: string): "denied" => {
    context.auditor.append({ run: context.run, tipo: tipo("denied"), payload: { ...payload, reason } });
    return "denied";
  };
  const state = (preflight as unknown as Record<symbol, unknown>)[REVALIDATE] as RevalidationState | undefined;
  try {
    return context.withTargetLock(() => {
      // No await between these checks and mutate(): synchronous TOCTOU guard.
      if (context.isTurnActive()) return deny("turn_active");
      let locks: readonly { accountRef: string }[];
      try {
        locks = context.accountLocks();
      } catch {
        return deny("locks_unreadable");
      }
      // Prefer the caller-provided re-read; on a merge-level validation failure
      // (e.g. a shared credential across endpoints) fall back to the raw layers,
      // which is exactly what the blockers inventory needs.
      let sources: ReferenceSourceSet;
      try {
        sources = context.readSources();
      } catch {
        if (state === undefined) return deny("sources_unreadable");
        try {
          sources = readSourcesOf(state.input);
        } catch {
          return deny("sources_unreadable");
        }
      }
      if (locks.some((lock) => accountRefsOf(sources, preflight.kind, preflight.target).includes(lock.accountRef))) {
        return deny("account_locked");
      }
      if (blockersFor(sources, preflight.kind, preflight.target).length > 0) return deny("blocked");
      if (state?.watched !== undefined && readRevision(state.input.vault, state.watched.credId) !== state.watched.revision) {
        return deny("state_changed"); // external rotation between preflight and commit
      }
      try {
        context.auditor.append({ run: context.run, tipo: tipo("requested"), payload });
      } catch {
        return "failed"; // intent append failure: zero mutation, no remove events
      }
      try {
        context.mutate();
      } catch {
        try {
          context.auditor.append({ run: context.run, tipo: tipo("failed"), payload });
        } catch { /* best effort: the mutation already failed */ }
        return "failed";
      }
      try {
        context.auditor.append({ run: context.run, tipo: tipo("completed"), payload });
      } catch {
        return "committed_audit_incomplete"; // committed: no retry, no rollback
      }
      return "removed";
    });
  } catch (error) {
    if (error instanceof FileLockError) return "failed"; // target lock unavailable: no intent
    throw error;
  }
}
