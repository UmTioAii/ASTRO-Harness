/** Ponte de aprovação para a TUI: pergunta vira linha da interface, resposta vem do Enter. */
import type { SwapApprover, SwapRequest } from "../approval";
import type { BudgetDecider, BudgetStatus } from "../budget";
import { budgetChoice, budgetPrompt, isYes, swapPrompt, toolChoice, toolPrompt } from "../chat/approvers";
import type { ToolApprover } from "../tools/executor";

export interface ApprovalQuestion {
  text: string;
  /** Anexo do diff da tool `edit` para o overlay da TUI (#64); já chega redacted (I-03). */
  diff?: { path: string; content: string };
  resolve(answer: string): void;
}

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
  /** Entrega a resposta digitada; sem pergunta pendente é no-op. */
  answer(text: string): void;
}

export function createApprovalBridge(): ApprovalBridge {
  let pending: ApprovalQuestion | undefined;
  let listener: ((question: ApprovalQuestion | undefined) => void) | undefined;

  const ask = (
    text: string,
    diff?: { path: string; content: string },
    signal?: AbortSignal,
  ): Promise<string> => new Promise((resolve) => {
    let settled = false;
    let onAbort: (() => void) | undefined;
    const finish = (answer: string): void => {
      if (settled) return;
      settled = true;
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
      pending = undefined;
      listener?.(undefined);
      resolve(answer);
    };
    // Espera do gate cancelada ou expirada (#526): descarta a pergunta e nega.
    onAbort = (): void => finish("");
    if (signal?.aborted === true) {
      finish("");
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    pending = {
      text,
      ...(diff === undefined ? {} : { diff }),
      resolve: finish,
    };
    listener?.(pending);
  });

  return {
    approveSwap: async (request: SwapRequest) => isYes(await ask(swapPrompt(request))),
    onBudgetExceeded: async (status: BudgetStatus) => budgetChoice(await ask(budgetPrompt(status))),
    approveTool: async (request, wait) => toolChoice(await ask(toolPrompt(request), request.diff, wait?.signal), request.perCall === true, request.action === "shell"),
    askText: ask,
    subscribe: (fn) => {
      listener = fn;
      fn(pending);
    },
    current: () => pending,
    answer: (text) => pending?.resolve(text),
  };
}
