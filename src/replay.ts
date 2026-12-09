/**
 * Replay / time-travel (F6-5): relê as métricas de um run no log de auditoria
 * (run.completed: steps, tokens, custo) e re-executa a MESMA tarefa com a
 * mesma config, comparando os números. O texto da tarefa não é persistido
 * (só taskHash — D-11), então o replay recebe a tarefa de volta como
 * argumento; o diff é sobre métricas e resposta final.
 */
import { Auditor } from "./audit";
import type { SwapApprover } from "./approval";
import type { BudgetDecider } from "./budget";
import type { TrustAsk } from "./trust";
import type { NoProgressDecider } from "./loop-guard";
import { runTask } from "./core/app";

/** Métricas do run original, extraídas do evento run.completed. */
export interface OriginalRunMetrics {
  steps: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
}

/** Extrai as métricas de um run do log de auditoria; null se o run não existe. */
export function findRunMetrics(auditPath: string, runId: string): OriginalRunMetrics | null {
  return findRunMetricsIn(new Auditor(auditPath).readAll(), runId);
}

/** Same lookup over an already-read audit, so a caller does not read the file twice. */
function findRunMetricsIn(
  events: ReturnType<Auditor["readAll"]>,
  runId: string,
): OriginalRunMetrics | null {
  const completed = events.find((event) => event.run === runId && event.tipo === "run.completed");
  if (completed === undefined) return null;

  const p = completed.payload as {
    steps?: unknown;
    tokensIn?: unknown;
    tokensOut?: unknown;
    costUsd?: unknown;
  };
  return {
    steps: Number(p.steps ?? 0),
    tokensIn: Number(p.tokensIn ?? 0),
    tokensOut: Number(p.tokensOut ?? 0),
    costUsd:
      p.costUsd === null || p.costUsd === undefined || typeof p.costUsd !== "number"
        ? null
        : p.costUsd,
  };
}

export interface ReplayMetrics {
  steps: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  final: string;
}

export interface ReplayResult {
  runId: string;
  original: OriginalRunMetrics;
  replay: ReplayMetrics;
  /** Métricas e custo idênticos ao run original. */
  identical: boolean;
}

export interface ReplayOptions {
  configPath: string;
  auditPath: string;
  runId: string;
  task: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Gate de aprovação de troca (F-19); sem ele o runtime nega. */
  approveSwap?: SwapApprover;
  /** Decisor de budget (B4); ausente = não interativo. */
  onBudgetExceeded?: BudgetDecider;
  /** Pergunta de trust da pasta (I-11, #267); ausente = não interativo. */
  trustAsk?: TrustAsk;
  /** Decisor de não-progresso do loop (L6, #135); ausente = para seguro. */
  onNoProgress?: NoProgressDecider;
}

/** Re-executa a tarefa do run e compara com as métricas originais. */
export async function replayRun(opts: ReplayOptions): Promise<ReplayResult> {
  // One snapshot for both lookups: the audit is append-only but the file can grow.
  const events = new Auditor(opts.auditPath).readAll();
  const original = findRunMetricsIn(events, opts.runId);
  if (original === null) {
    // #859: a run ended by `run.cancelled` has no completed metrics to compare.
    const cancelled = events.find((event) => event.run === opts.runId && event.tipo === "run.cancelled");
    if (cancelled !== undefined) {
      // The reason is a closed literal today; allowlist it so a future emitter
      // cannot put a path, prompt or message into the error (I-03/I-11).
      const reason = typeof cancelled.payload.reason === "string" && /^[a-z_]{1,32}$/.test(cancelled.payload.reason)
        ? cancelled.payload.reason
        : "cancelled";
      throw new Error(`run "${opts.runId}" ended cancelled (${reason}); it has no completed metrics to replay`);
    }
    throw new Error(`run "${opts.runId}" not found in the audit at "${opts.auditPath}"`);
  }

  const report = await runTask({
    configPath: opts.configPath,
    task: opts.task,
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    ...(opts.env === undefined ? {} : { env: opts.env }),
    ignoreStoredSelection: true,
    ...(opts.approveSwap === undefined ? {} : { approveSwap: opts.approveSwap }),
    ...(opts.onBudgetExceeded === undefined ? {} : { onBudgetExceeded: opts.onBudgetExceeded }),
    ...(opts.trustAsk === undefined ? {} : { trustAsk: opts.trustAsk }),
    ...(opts.onNoProgress === undefined ? {} : { onNoProgress: opts.onNoProgress }),
  });

  const costMatches =
    original.costUsd === null
      ? report.costUsd === null
      : report.costUsd !== null && Math.abs(original.costUsd - report.costUsd) < 1e-9;

  const identical =
    original.steps === report.steps &&
    original.tokensIn === report.tokensIn &&
    original.tokensOut === report.tokensOut &&
    costMatches;

  return {
    runId: opts.runId,
    original,
    replay: {
      steps: report.steps,
      tokensIn: report.tokensIn,
      tokensOut: report.tokensOut,
      costUsd: report.costUsd,
      final: report.final,
    },
    identical,
  };
}