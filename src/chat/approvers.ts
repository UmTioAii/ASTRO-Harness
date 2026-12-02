/** Interactive deciders for chat (TTY): same readline as the REPL, no extra TTY. */
import type { SwapApprover, SwapRequest } from "../approval";
import type { BudgetDecider, BudgetStatus } from "../budget";
import type { PermissionApproval, ToolPermissionRequest } from "../permissions";
import { trustChoice, trustPrompt, type TrustAsk } from "../trust";
import type { ToolApprover } from "../tools/executor";
import type { ReplIO } from "./repl";

export function isYes(answer: string | null): boolean {
  return answer !== null && /^(s|sim|y|yes)$/i.test(answer.trim());
}

export function budgetChoice(answer: string | null): "continue_same" | "lower_effort" | "stop" {
  const choice = (answer ?? "").trim().toLowerCase();
  if (choice === "c" || choice === "continuar" || choice === "continue") return "continue_same";
  if (choice === "l" || choice === "baixar" || choice === "lower") return "lower_effort";
  return "stop";
}

export function swapPrompt(request: SwapRequest): string {
  const from = `${request.from.provider}/${request.from.model ?? "?"}`;
  const to = `${request.to.provider}/${request.to.model ?? "?"}`;
  const cost = request.costDeltaUsd === undefined || request.costDeltaUsd === null
    ? ""
    : `; cost delta US$${request.costDeltaUsd.toFixed(2)}/1M`;
  return `swap ${from} -> ${to} (${request.reason}${cost}). approve? [s/N] `;
}

export function budgetPrompt(status: BudgetStatus): string {
  const limit = status.limitUsd === null ? "no limit" : `US$ ${status.limitUsd}`;
  return `budget exhausted (${status.estimate} / ${limit}). [c] continue, [l] lower, [p] stop: `;
}

/**
 * Tool/file approval prompt (PERM-04, #265): the options sit on one line.
 * Shell actions (#714) get a 3-option prompt — `[a] allow once, [d] deny once,
 * [p] always (project)` — and render the block code as `blocked: <code>` when
 * `detail.reason` is present; file tools keep the 4-option `s/a/r/n` shape.
 * The material argument (`request.detail`, #536) goes in parentheses; without
 * it the prompt is exactly the plain form. When the action requires per-call
 * approval (#474, host shell), the prompt names the prefix rule `p` would
 * persist (#650).
 */
export function toolPrompt(request: ToolPermissionRequest): string {
  if (request.action === "shell") {
    const detail = request.detail === undefined
      ? ""
      : `, ${request.detail.kind === "command" ? "command" : "path"} \`${request.detail.value}\``;
    const reason = request.detail?.reason === undefined ? "" : `, blocked: ${request.detail.reason}`;
    const saves = request.detail?.saves === undefined || request.perCall !== true
      ? ""
      : `, p saves \`${request.detail.saves}\``;
    return `tool "${request.name}" (action ${request.action}, mode ${request.mode}${detail}${reason}${saves}). [a] allow once, [d] deny once, [p] always (project): `;
  }
  const detail = request.detail === undefined
    ? ""
    : `, ${request.detail.kind === "command" ? "command" : "path"} \`${request.detail.value}\``;
  const saves = request.detail?.saves === undefined || request.perCall !== true
    ? ""
    : `, always saves \`${request.detail.saves}\``;
  const choices = request.perCall === true && request.detail?.saves !== undefined
    ? "[s] once, [a] always (saves a prefix rule), [r] reject, [n] deny"
    : "[s] once, [a] always, [r] reject, [n] deny";
  return `tool "${request.name}" (action ${request.action}, mode ${request.mode}${detail}${saves}). ${choices}: `;
}

/**
 * Maps the tool prompt answer (PERM-04, #265, #599, #714). File tools:
 * `s`/`once` approves once; `a`/`always` approves always (saved shell prefix
 * rule, session grant); `S` is the legacy spelling but stays call-scoped in
 * `perCall`; `r`/`reject` denies and cancels the session's pending approvals.
 * Shell prompts (`shell = true`) offer only `a`/`s` (once), `d`/`n` (deny this
 * call, nothing persisted) and `p` (`always`, project layer). Any other
 * answer denies (fail-closed, #546).
 */
export function toolChoice(answer: string | null, perCall = false, shell = false): PermissionApproval {
  const raw = (answer ?? "").trim();
  const word = raw.toLowerCase();
  if (shell) {
    if (word === "a" || word === "s") return "once";
    if (word === "p") return "always";
    return false;
  }
  if (word === "a" || word === "always") return "always";
  if (raw === "S") return perCall ? true : "always";
  if (raw === "s" || word === "once") return "once";
  if (word === "r" || word === "reject") return "reject";
  return false;
}

export function chatApprovers(
  io: ReplIO,
  interactive: boolean,
): { approveSwap?: SwapApprover; onBudgetExceeded?: BudgetDecider; approveTool?: ToolApprover; trustAsk?: TrustAsk } {
  if (!interactive) return {};
  const ask = (prompt: string): Promise<string | null> => (io.readFresh ?? io.read).call(io, prompt);
  return {
    approveSwap: async (request) => isYes(await ask(swapPrompt(request))),
    onBudgetExceeded: async (status) => budgetChoice(await ask(budgetPrompt(status))),
    // #526: tool approval is the only cancelable wait (gate timeout/abort).
    // #770: the routing key is accepted for contract parity; the REPL reads
    // one line at a time, so keyed FIFO routing belongs to the per-UI TUI broker.
    approveTool: async (request, wait, _key) => {
      const prompt = toolPrompt(request);
      // With `readCancelable` the wait leaves the queue on abort/timeout. Older
      // IOs, without the method, keep the plain read: there is no way to remove
      // the waiter, so a late line can be lost — only the real node-io cancels.
      const answer = io.readCancelable !== undefined
        ? await io.readCancelable(prompt, wait?.signal)
        : await ask(prompt);
      // #526: the question left the queue without an answer. Close the prompt
      // line (the next text does not stick to it) and name the limit on timeout.
      if (answer === null && io.readCancelable !== undefined) {
        const notice = wait?.timedOut === true && wait.timeoutMs !== undefined
          ? `approval of "${request.name}" timed out after ${wait.timeoutMs}ms`
          : `approval of "${request.name}" cancelled without an answer`;
        // The node-io `write` already closes the line: only the leading break separates it from the prompt.
        io.write(`\n${notice}`);
      }
      return toolChoice(answer, request.perCall === true, request.action === "shell");
    },
    trustAsk: async (cwd) => trustChoice(await ask(trustPrompt(cwd))),
  };
}
