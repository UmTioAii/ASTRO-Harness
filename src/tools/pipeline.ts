import type { Tool, ToolContext, ToolResult } from "./types";
import { ToolError } from "./types";

/**
 * Tool `pipeline` — composição de tools em sequência, numa única call.
 *
 * Cada step executa uma tool já registrada no executor da sessão, respeitando a
 * MESMA allowlist do agent (I-01): sub-tool fora da allowlist é negada. O output
 * de um step vira o campo `stdin` do input do step seguinte. Falha em qualquer
 * step interrompe o pipeline com erro acumulado.
 */

const MAX_STEPS = 10;

function failure(message: string): ToolResult {
  return { output: message, isError: true };
}

interface PipelineStep {
  tool: string;
  input: Record<string, unknown>;
}

interface PipelineInput {
  steps: PipelineStep[];
}

function parseInput(input: unknown): PipelineInput {
  if (typeof input !== "object" || input === null) {
    throw new ToolError("invalid input: expected an object with { steps }");
  }
  const raw = input as { steps?: unknown };
  if (!Array.isArray(raw.steps)) {
    throw new ToolError('"steps" must be a list of { tool, input }');
  }
  if (raw.steps.length === 0) {
    throw new ToolError('"steps" cannot be empty');
  }
  if (raw.steps.length > MAX_STEPS) {
    throw new ToolError(`"steps" accepts at most ${MAX_STEPS} steps (received: ${raw.steps.length})`);
  }

  const steps: PipelineStep[] = raw.steps.map((step, index) => {
    if (typeof step !== "object" || step === null) {
      throw new ToolError(`steps[${index}] must be an object { tool, input }`);
    }
    const s = step as { tool?: unknown; input?: unknown };
    if (typeof s.tool !== "string" || s.tool.length === 0) {
      throw new ToolError(`steps[${index}].tool must be a non-empty string`);
    }
    if (s.tool === "pipeline") {
      throw new ToolError("pipeline cannot be a sub-tool of a pipeline (no recursion)");
    }
    if (typeof s.input !== "object" || s.input === null || Array.isArray(s.input)) {
      throw new ToolError(`steps[${index}].input must be an object`);
    }
    return { tool: s.tool, input: s.input as Record<string, unknown> };
  });

  return { steps };
}

/** Composition of tools in sequence; sub-tools go through the agent's allowlist. */
export const pipelineTool: Tool = {
  manifest: {
    name: "pipeline",
    description:
      "Runs a sequence of tools in a single call. The output of each step becomes the field " +
      "'stdin' of the next step's input. A failure in any step interrupts the pipeline. " +
      "Sub-tools must be on the agent's allowlist; pipeline cannot be nested.",
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: "Sequential steps: [{ tool, input }]. Maximum of 10.",
          items: {
            type: "object",
            properties: {
              tool: { type: "string", description: "Name of the tool to run." },
              input: { type: "object", description: "Input of the tool; it receives 'stdin' from the previous step." },
            },
            required: ["tool", "input"],
          },
        },
      },
      required: ["steps"],
    },
    risk: "high",
    permission: "write",
    class: "shell",
    timeoutMs: 120_000,
    retryable: false,
    idempotent: false,
    sideEffects: "process",
  },

  async execute(input, ctx): Promise<ToolResult> {
    try {
      const { steps } = parseInput(input);

      const executor = ctx.executor;
      if (executor === undefined) {
        return failure("pipeline requires an executor in the context (the session must run it via ToolExecutor)");
      }

      const outputs: { step: number; tool: string; isError: boolean }[] = [];
      let previousOutput: string | undefined;

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;

        // Cancelamento entre steps (I-19): não inicia o próximo após o abort.
        if (ctx.signal?.aborted === true) {
          return {
            output: JSON.stringify({
              pipeline: "cancelled",
              cancelledStep: i,
              tool: step.tool,
              steps: outputs,
            }),
            isError: true,
          };
        }

        const stepInput: Record<string, unknown> = { ...step.input };
        if (previousOutput !== undefined) {
          stepInput.stdin = previousOutput;
        }

        let result: ToolResult;
        try {
          result = await executor.run(ctx, {
            id: `pipeline-${i}`,
            name: step.tool,
            arguments: JSON.stringify(stepInput),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result = { output: message, isError: true };
        }

        const isError = result.isError === true;
        outputs.push({ step: i, tool: step.tool, isError });

        // Auditoria: um evento pipeline.step por step (D-09)
        executor.audit.append({
          run: ctx.run,
          agent: ctx.agent,
          tipo: "pipeline.step",
          payload: { step: i, tool: step.tool, isError },
        });

        if (isError) {
          return {
            output: JSON.stringify({
              pipeline: "failed",
              failedStep: i,
              tool: step.tool,
              error: result.output,
              steps: outputs,
            }),
            isError: true,
          };
        }

        previousOutput = result.output;
      }

      // Output final: resultado do último step
      return { output: previousOutput ?? "" };
    } catch (error) {
      if (error instanceof ToolError) return failure(error.message);
      const message = error instanceof Error ? error.message : String(error);
      return failure(`error in the pipeline: ${message}`);
    }
  },
};
