/**
 * Tool `todo_write` (F-17, #539): o plano do run deixa de ser prosa e passa a
 * ter forma estável que a sessão pode renderizar depois (T2) e que a auditoria
 * registra por contagem, nunca por texto (I-03).
 */
import { redactSecrets } from "../sanitize-external";
import type { AuditLike, Tool, ToolContext, ToolResult } from "./types";

export type TodoStatus = "pending" | "in_progress" | "done";

/** Closed vocabulary of the item's status. */
export const TODO_STATUSES: readonly TodoStatus[] = ["pending", "in_progress", "done"];

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

/** Plan ceiling: above it the run is using the tool as a notepad. */
export const MAX_TODO_ITEMS = 50;
/** Ceiling of one item; the rest is cut before returning to the model. */
export const MAX_TODO_CONTENT_LENGTH = 200;
/** Stable code of the input error (D-18: classified error, never a raw `throw`). */
export const TODO_INVALID_INPUT = "invalid_input";

/**
 * Plano em memória, por run. Vive no processo que executa o run e nunca é
 * gravado em disco: sobrevive aos turnos da mesma sessão (o chat reusa o
 * `runId`) e não cruza runs, porque a chave é o `ctx.run` — um filho de `task`
 * tem run próprio e enxerga o próprio plano, vazio. O plano é do run, não do
 * agente: um run multi-agent (planner/coder) compartilha a mesma lista.
 */
export class TodoPlanStore {
  readonly #plans = new Map<string, readonly TodoItem[]>();

  get(run: string): readonly TodoItem[] {
    return this.#plans.get(run) ?? [];
  }

  /** An empty plan takes no input: clearing frees the run's key. */
  set(run: string, items: readonly TodoItem[]): void {
    if (items.length === 0) this.#plans.delete(run);
    else this.#plans.set(run, items);
  }

  clear(): void {
    this.#plans.clear();
  }
}

/** Input validation error; converted into a `ToolResult` before leaving the tool. */
class TodoInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TodoInputError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasUnknownField(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).some((key) => !allowed.includes(key));
}

/**
 * Corta por code point: a redação pode aumentar a string e um `slice` por
 * unidade UTF-16 guardaria metade de um par surrogate. `Array.from` nunca
 * separa o par (mesmo padrão de `boundHookToolResult` em `src/chat/hooks.ts`).
 */
function truncateCodePoints(value: string, limit: number): string {
  const points = Array.from(value);
  return points.length <= limit ? value : points.slice(0, limit).join("");
}

/**
 * Valida e sanitiza o plano inteiro antes de qualquer efeito: erro não muda
 * nada. Mensagens citam índice e campo, nunca o texto do item (I-03).
 */
function parsePlan(input: unknown): TodoItem[] {
  if (!isRecord(input)) {
    throw new TodoInputError('invalid input: expected an object { items: [...] }');
  }
  if (hasUnknownField(input, ["items"])) {
    throw new TodoInputError('invalid input: unknown field (only "items" is allowed)');
  }
  const raw = input.items;
  if (!Array.isArray(raw)) {
    throw new TodoInputError('invalid input: "items" must be a list');
  }
  if (raw.length > MAX_TODO_ITEMS) {
    throw new TodoInputError(`plan too large: ${raw.length} items (maximum ${MAX_TODO_ITEMS})`);
  }

  const items: TodoItem[] = [];
  const seen = new Set<string>();
  raw.forEach((value, index) => {
    const position = index + 1;
    if (!isRecord(value)) {
      throw new TodoInputError(`item ${position}: expected an object { content, status }`);
    }
    if (hasUnknownField(value, ["content", "status"])) {
      throw new TodoInputError(`item ${position}: unknown field (allowed: "content" and "status")`);
    }
    if (typeof value.content !== "string") {
      throw new TodoInputError(`item ${position}: "content" must be a string`);
    }
    const trimmed = value.content.trim();
    if (trimmed.length === 0) {
      throw new TodoInputError(`item ${position}: "content" cannot be empty`);
    }
    if (trimmed.length > MAX_TODO_CONTENT_LENGTH) {
      throw new TodoInputError(`item ${position}: "content" exceeds ${MAX_TODO_CONTENT_LENGTH} characters`);
    }
    if (typeof value.status !== "string" || !(TODO_STATUSES as readonly string[]).includes(value.status)) {
      throw new TodoInputError(`item ${position}: invalid "status" (use "pending", "in_progress" or "done")`);
    }
    // Duplicata é comparada no texto trimado, antes da redação: duas chaves
    // diferentes caem no mesmo `[REDACTED]` e não podem virar o mesmo item.
    if (seen.has(trimmed)) {
      throw new TodoInputError(`item ${position}: "content" repeats a previous item`);
    }
    seen.add(trimmed);
    // Redige antes de guardar: o plano alimenta a UI e o próximo prompt (I-03).
    items.push({ content: truncateCodePoints(redactSecrets(trimmed), MAX_TODO_CONTENT_LENGTH), status: value.status as TodoStatus });
  });
  return items;
}

/** Count per status: it is all the audit can know about the plan (I-03). */
function countByStatus(items: readonly TodoItem[]): Record<string, number> {
  return {
    total: items.length,
    pending: items.filter((entry) => entry.status === "pending").length,
    in_progress: items.filter((entry) => entry.status === "in_progress").length,
    done: items.filter((entry) => entry.status === "done").length,
  };
}

export interface TodoWriteDeps {
  audit: AuditLike;
  /** State of the run; injected by the session to survive the chat's turns. */
  store?: TodoPlanStore;
}

/**
 * Cria a tool com o plano do run em memória. A tool não escreve arquivo: o
 * manifesto não pede aprovação de escrita e o confinamento de caminho (I-11)
 * não tem o que restringir. `sideEffects: "none"` descreve a tool, não o
 * executor: saída acima do cap ainda pode virar artefato em `.astro/outputs`
 * pelo caminho comum de toda tool (CMP-10/ADR-0015), já redigida.
 */
export function createTodoWriteTool(deps: TodoWriteDeps): Tool {
  const store = deps.store ?? new TodoPlanStore();

  return {
    manifest: {
      name: "todo_write",
      description:
        "Replaces the run plan with a list of items {content, status: pending|in_progress|done}. " +
        "Returns the current plan with counts; items: [] clears it. It writes no file.",
      parameters: {
        type: "object",
        properties: {
          items: {
            type: "array",
            maxItems: MAX_TODO_ITEMS,
            description: `Full plan of the run (replaces the previous one; [] clears it). Maximum ${MAX_TODO_ITEMS} items.`,
            items: {
              type: "object",
              properties: {
                content: {
                  type: "string",
                  description: `What needs to be done (up to ${MAX_TODO_CONTENT_LENGTH} characters).`,
                },
                status: {
                  type: "string",
                  enum: [...TODO_STATUSES],
                  description: "State of the item.",
                },
              },
              required: ["content", "status"],
              additionalProperties: false,
            },
          },
        },
        required: ["items"],
        additionalProperties: false,
      },
      risk: "low",
      permission: "read",
      class: "read_common",
      timeoutMs: 5_000,
      retryable: true,
      idempotent: true,
      // Efeito medido é o da tool (estado do run); o artefato de saída é do executor (CMP-10).
      sideEffects: "none",
    },

    async execute(input: unknown, ctx: ToolContext): Promise<ToolResult> {
      try {
        const items = parsePlan(input);
        // Só contagens: o texto do item é saída do modelo e não vai para o audit.
        const counts = countByStatus(items);
        // Audit antes de mudar o estado: se o append falhar (fail-closed do
        // lock), o plano continua o anterior e nada muda sem registro.
        deps.audit.append({ run: ctx.run, agent: ctx.agent, tipo: "todo.updated", payload: { ...counts } });
        store.set(ctx.run, items);
        return { output: JSON.stringify({ ...counts, items }) };
      } catch (error) {
        // Só a validação é `invalid_input`; falha inesperada não se disfarça de entrada ruim.
        if (error instanceof TodoInputError) {
          return { output: `todo_write: ${redactSecrets(error.message)}`, isError: true, code: TODO_INVALID_INPUT };
        }
        const message = error instanceof Error ? error.message : String(error);
        return { output: `todo_write: internal failure: ${redactSecrets(message)}`, isError: true };
      }
    },
  };
}
