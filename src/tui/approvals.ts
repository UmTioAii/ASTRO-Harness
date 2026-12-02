/**
 * Per-UI approval broker (#770, spec §5): pending questions form a FIFO queue
 * keyed by `ApprovalRequestKey`; the UI renders only the head, each answer
 * resolves exactly its own key, and `drain` settles whole scopes. A late or
 * drained response is stale and resolves nothing.
 */
import type { SwapApprover, SwapRequest } from "../approval";
import type { BudgetDecider, BudgetStatus } from "../budget";
import { budgetChoice, budgetPrompt, isYes, swapPrompt, toolChoice, toolPrompt } from "../chat/approvers";
import type { ToolApprover } from "../tools/executor";
import type { ApprovalRequestKey } from "../tools/types";

export interface ApprovalQuestion {
  text: string;
  /** Anexo do diff da tool `edit` para o overlay da TUI (#64); já chega redacted (I-03). */
  diff?: { path: string; content: string };
  /** Exact routing key of this pending approval (#770); absent = parent foreground question. */
  key?: ApprovalRequestKey;
  resolve(answer: string): void;
}

/**
 * Scope settled by `ApprovalBridge.drain` (#770): `"foreground"` covers the
 * parent's own (keyless or childless) requests, a `generation` scope covers
 * exactly one child session/generation, and `"parent"` covers every pending
 * request of this per-UI parent epoch.
 */
export type ApprovalDrainScope =
  | "foreground"
  | { kind: "generation"; sessionID: string; generation: number }
  | { kind: "parent" };

export interface ApprovalBridge {
  approveSwap: SwapApprover;
  onBudgetExceeded: BudgetDecider;
  /** Aprovação de tool/file (PERM-04, #265): mesma pergunta do REPL, na linha da TUI. */
  approveTool: ToolApprover;
  /** Pergunta crua (ex.: trust da pasta, #267): publica na linha da TUI e resolve com o texto digitado. */
  askText(text: string): Promise<string>;
  /** Registra o ouvinte da pergunta pendente (chamado com undefined ao responder). */
  subscribe(listener: (question: ApprovalQuestion | undefined) => void): void;
  current(): ApprovalQuestion | undefined;
  /** Pending approvals in FIFO order (#770); the UI renders only the head. */
  pending(): readonly ApprovalQuestion[];
  /**
   * Entrega a resposta digitada: sem `key` resolve a cabeça da fila; com
   * `key` resolve apenas o pedido pendente com exatamente essa chave. Uma
   * resposta tardia (chave já respondida, drenada ou expirada) não resolve nada.
   */
  answer(text: string, key?: ApprovalRequestKey): void;
  /**
   * Nega (resposta vazia) todos os pedidos pendentes no escopo e espera a
   * liquidação deles (#770). `"foreground"` preserva aprovações de background
   * (ESC); `{ kind: "parent" }` drena toda a época do pai deste broker.
   */
  drain(scope: ApprovalDrainScope): Promise<void>;
}

interface PendingEntry {
  question: ApprovalQuestion;
  /** Resolves when the entry leaves the queue (answer, abort, drain). */
  settled: Promise<void>;
}

/** Exact key equality: every field must match (#770). */
function sameKey(a: ApprovalRequestKey, b: ApprovalRequestKey): boolean {
  return a.parentSessionID === b.parentSessionID
    && a.childSessionID === b.childSessionID
    && a.generation === b.generation
    && a.run === b.run
    && a.agent === b.agent
    && a.callId === b.callId;
}

function inScope(entry: PendingEntry, scope: ApprovalDrainScope): boolean {
  const key = entry.question.key;
  if (scope === "foreground") return key === undefined || key.childSessionID === undefined;
  if (scope.kind === "generation") {
    return key !== undefined && key.childSessionID === scope.sessionID && key.generation === scope.generation;
  }
  return true; // "parent": this per-UI broker owns exactly one parent epoch
}

export function createApprovalBridge(): ApprovalBridge {
  const queue: PendingEntry[] = [];
  let listener: ((question: ApprovalQuestion | undefined) => void) | undefined;
  let lastNotified: ApprovalQuestion | undefined;
  let hasNotified = false;

  /** Notifies only when the FIFO head changes; the UI always sees the head. */
  const notify = (): void => {
    const head = queue[0]?.question;
    if (hasNotified && head === lastNotified) return;
    hasNotified = true;
    lastNotified = head;
    listener?.(head);
  };

  const ask = (
    text: string,
    diff?: { path: string; content: string },
    signal?: AbortSignal,
    key?: ApprovalRequestKey,
  ): Promise<string> => new Promise((resolve) => {
    let settled = false;
    let onAbort: (() => void) | undefined;
    let markSettled!: () => void;
    const entry: PendingEntry = { question: undefined as unknown as ApprovalQuestion, settled: undefined as unknown as Promise<void> };
    const finish = (answer: string): void => {
      if (settled) return;
      settled = true;
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
      const index = queue.indexOf(entry);
      if (index >= 0) queue.splice(index, 1);
      markSettled();
      notify();
      resolve(answer);
    };
    entry.settled = new Promise<void>((done) => { markSettled = done; });
    entry.question = {
      text,
      ...(diff === undefined ? {} : { diff }),
      ...(key === undefined ? {} : { key }),
      resolve: finish,
    };
    // Espera do gate cancelada ou expirada (#526): o pedido sai da fila e nega.
    onAbort = (): void => finish("");
    if (signal?.aborted === true) {
      finish("");
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    queue.push(entry);
    notify();
  });

  return {
    approveSwap: async (request: SwapRequest) => isYes(await ask(swapPrompt(request))),
    onBudgetExceeded: async (status: BudgetStatus) => budgetChoice(await ask(budgetPrompt(status))),
    approveTool: async (request, wait, key) => toolChoice(await ask(toolPrompt(request), request.diff, wait?.signal, key), request.perCall === true, request.action === "shell"),
    askText: (text) => ask(text),
    subscribe: (fn) => {
      listener = fn;
      lastNotified = queue[0]?.question;
      hasNotified = true;
      fn(lastNotified);
    },
    current: () => queue[0]?.question,
    pending: () => queue.map((entry) => entry.question),
    answer: (text, key) => {
      if (key !== undefined) {
        const entry = queue.find((candidate) => candidate.question.key !== undefined && sameKey(candidate.question.key, key));
        // Late/stale responses resolve nothing (#770).
        entry?.question.resolve(text);
        return;
      }
      queue[0]?.question.resolve(text);
    },
    drain: async (scope) => {
      const drained = queue.filter((entry) => inScope(entry, scope));
      for (const entry of drained) entry.question.resolve("");
      await Promise.all(drained.map((entry) => entry.settled));
    },
  };
}
