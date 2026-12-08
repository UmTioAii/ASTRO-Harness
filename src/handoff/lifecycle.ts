/**
 * Ciclo de vida do handoff (F-24, ADR-0006): varredura de pendências do run
 * no ledger do cwd corrente e ack do receptor — ler o artefato, validar o
 * schema e gravar `handoff.received` com `receiver_agent`.
 * F-25: recuperação por `source_refs` e saída do `astro handoff show`.
 */
import type { Ledger, LedgerAnyEntry } from "../ledger";
import { redactSecrets } from "../sanitize-external";
import type { ParentSubagentRuntime } from "../subagents/types";
import { validateHandoffArtifact, handoffId as handoffIdOf, HandoffError, type HandoffArtifactV1, type HandoffSourceRefs } from "./types";
import { validateArtifacts } from "./compact";

/**
 * Task 9 (#773, spec §5): stable handoff refusal codes. A handoff is refused
 * while any owned child generation is non-settled or `paused`, or has an
 * undelivered notification (`children_active`), when a paused checkpoint is
 * missing (`checkpoint_missing` — paused checkpoints never transfer), when the
 * receiver account/scope preflight fails (`preflight_failed`, before emitter
 * destruction) or when the parent epoch close already reported `close_timeout`.
 */
export type HandoffRefusalCode = "children_active" | "checkpoint_missing" | "preflight_failed" | "close_timeout";

/** First refusal code for a handoff, or `undefined` when the handoff may proceed. */
export function firstHandoffRefusal(
  subagents: ParentSubagentRuntime | undefined,
  preflightOk: boolean,
): HandoffRefusalCode | undefined {
  const state = subagents?.handoffState?.();
  if (state !== undefined) {
    if (state.childrenActive) return "children_active";
    if (state.checkpointMissing) return "checkpoint_missing";
    if (state.closeTimedOut) return "close_timeout";
  }
  if (!preflightOk) return "preflight_failed";
  return undefined;
}

/** Estado de um handoff na varredura: created sem received é retomável. */
export type HandoffState = "pending" | "completed" | "failed";

export interface HandoffStatus {
  handoff_id: string;
  state: HandoffState;
  artifact: HandoffArtifactV1;
  /** Presente quando `state === "failed"`; razão redigida no ledger. */
  reason?: string;
}

/**
 * Varre os handoffs de um run no ledger informado (paths.ledger do cwd
 * corrente): `pending` (created sem received), `completed` (received) e
 * `failed` (received e depois handoff.failed — terminal, não reexecuta).
 * `handoff.ack_timeout` não muda o estado: o handoff volta a `pending`.
 */
export function scanHandoffs(ledger: Ledger, run?: string): HandoffStatus[] {
  const target = run === undefined ? undefined : redactSecrets(run);
  const byId = new Map<string, HandoffStatus>();
  for (const e of ledger.readHandoffs()) {
    if (target !== undefined && e.run !== target) continue;
    const status = byId.get(e.handoff_id) ?? { handoff_id: e.handoff_id, state: "pending", artifact: e.artifact };
    byId.set(e.handoff_id, status);
    if (e.kind === "handoff.received" && status.state !== "failed") status.state = "completed";
    if (e.kind === "handoff.failed") {
      status.state = "failed";
      if (e.reason !== undefined) status.reason = e.reason;
    }
  }
  return [...byId.values()];
}

/**
 * Receptor confirma o recebimento (F-24): lê o `HandoffArtifact` do ledger
 * pelo `handoff_id`, valida o schema e grava `handoff.received` com
 * `received_at` e `receiver_agent`. Artefato ausente ou inválido falha com
 * código estável; nada é gravado nesse caso.
 */
export function ackHandoff(deps: { ledger: Ledger; run: string; cwd?: string }, handoffId: string, receiverAgent: string): HandoffArtifactV1 {
  const created = deps.ledger
    .readHandoffs()
    .find((e) => e.kind === "handoff.created" && e.handoff_id === handoffId);
  if (created === undefined) {
    // D-18: handoff_mismatch mapeia para invalid_request e NÃO é retryable;
    // só handoff_ack_timeout é transient_rate_limit/retryable (RETRYABLE em types.ts).
    throw new HandoffError("handoff_mismatch", `handoff ${handoffId} not found in the ledger`, { hexIdentifiers: true });
  }
  // Verifier de identidade (F-26): o id gravado precisa casar com o artefato
  if (handoffIdOf(created.artifact) !== handoffId) {
    throw new HandoffError("handoff_mismatch", `handoff_id diverges from the artifact: ${handoffId}`, { hexIdentifiers: true });
  }
  const artifact = validateHandoffArtifact(created.artifact);
  // Recepção (F-25): artefatos citados existem dentro do cwd e o digest bate (I-11)
  if (deps.cwd !== undefined && artifact.artifacts !== undefined) {
    validateArtifacts(deps.cwd, artifact.artifacts);
  }
  deps.ledger.recordHandoff("handoff.received", deps.run, artifact, { agent: receiverAgent, receiverAgent });
  return artifact;
}

/**
 * Recupera o detalhe do intervalo de `source_refs` no ledger (F-25): o
 * receptor com `truncated: true` relê a origem. Ledger estranho → mismatch.
 */
export function readSourceRefs(ledger: Ledger, refs: HandoffSourceRefs): LedgerAnyEntry[] {
  if (refs.ledger_id !== ledger.id()) {
    throw new HandoffError("handoff_mismatch", `source_refs points to another ledger: ${refs.ledger_id}`, { hexIdentifiers: true });
  }
  return ledger.readSeqRange(refs.seq_start, refs.seq_end);
}

/** Saída do `astro handoff show <handoff_id>` (F-25): artefato + compactação. */
export function formatHandoffShow(ledger: Ledger, handoffId: string): string {
  const events = ledger.readHandoffs().filter((e) => e.handoff_id === handoffId);
  if (events.length === 0) {
    throw new HandoffError("handoff_mismatch", `handoff ${handoffId} not found in the ledger`, { hexIdentifiers: true });
  }
  const latest = events.at(-1)!;
  const a = latest.artifact;
  const compaction = a.compaction ?? { strategy: "none" as const, droppedFields: [] };
  return [
    `handoff ${handoffId} [${latest.kind}]`,
    `  run: ${a.run} · from "${a.from}" to "${a.to}" · step ${a.source_step}`,
    `  budget: ${a.budget_spent.tokens} tokens · US$ ${a.budget_spent.usd}`,
    `  compaction: ${compaction.strategy}${compaction.droppedFields.length > 0 ? ` (dropped: ${compaction.droppedFields.join(", ")})` : ""}${a.truncated === true ? ` · truncated (${a.originalTokens} → ${a.returnedTokens} tokens)` : ""}`,
    `  artifacts: ${a.artifacts === undefined || a.artifacts.length === 0 ? "none" : a.artifacts.map((r) => `${r.path} (${r.digest.slice(0, 12)}…)`).join(", ")}`,
    `  artifact: ${JSON.stringify(a)}`,
  ].join("\n");
}
