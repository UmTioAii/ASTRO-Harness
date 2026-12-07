/**
 * Reconstrução da árvore de agentes (F-22, I-19): o ledger é a única fonte —
 * audit nunca é lido. Lacuna ou árvore quebrada vira `replay_incomplete`.
 */
import type { Ledger, LedgerAgentEntry, RunState } from "./ledger";
import { DEFAULT_MAX_PER_ACCOUNT, assertAccountAvailable, accountRefOf, findAgentLock } from "./agent-lock";

/** Replay incompleto: árvore quebrada ou evento ausente (nunca resume parcial). */
export class ReplayIncompleteError extends Error {
  readonly code = "replay_incomplete";
  constructor(message: string) {
    super(message);
    this.name = "ReplayIncompleteError";
  }
}

export interface AgentNode {
  agent_id: string;
  parent_agent_id?: string;
  session_id: string;
  need?: string;
  model?: string;
  provider?: string;
  credentialRef?: string;
  profile?: string;
  /** Identidade original do `created`; o resume compara com a config (não com o swap runtime). */
  originModel?: string;
  originProvider?: string;
  originCredentialRef?: string;
  createdSeq: number;
  destroyedSeq?: number;
  reason?: string;
}

export interface AgentTree {
  run: string;
  nodes: AgentNode[];
  roots: string[];
  active: AgentNode | undefined;
}

export interface ResumePlan {
  run: string;
  state: RunState;
  tree: AgentTree;
  agent: AgentNode;
}

function eventsOfRun(ledger: Ledger, run: string): LedgerAgentEntry[] {
  const events = ledger.readAllEntries().filter((e): e is LedgerAgentEntry => e.kind === "agent" && e.run === run);
  if (events.some((e) => typeof e.seq !== "number")) {
    throw new ReplayIncompleteError(`run "${run}" has an "agent" event without seq; replay incomplete`);
  }
  return events.sort((a, b) => a.seq - b.seq);
}
/** Reconstrói a árvore de agentes de um run a partir dos eventos `agent`. */
export function rebuildAgentTree(ledger: Ledger, run: string): AgentTree {
  const events = eventsOfRun(ledger, run);
  if (events.length === 0) throw new ReplayIncompleteError(`run "${run}" has no "agent" events; replay incomplete`);

  const nodes = new Map<string, AgentNode>();
  for (const event of events) {
    if (event.session_id !== run) {
      throw new ReplayIncompleteError(`"agent" event of run "${run}" with session_id "${event.session_id}"; replay incomplete`);
    }
    if (event.event === "created") {
      const existing = nodes.get(event.agent_id);
      if (existing !== undefined) {
        if (existing.destroyedSeq === undefined) throw new ReplayIncompleteError(`agent "${event.agent_id}" created twice; replay incomplete`);
        // Reabertura (handoff de volta): mantém raiz/pai original.
        delete existing.destroyedSeq;
        delete existing.reason;
        continue;
      }
      if (event.parent_agent_id !== undefined && !nodes.has(event.parent_agent_id)) {
        throw new ReplayIncompleteError(`agent "${event.agent_id}" references missing parent "${event.parent_agent_id}"; replay incomplete`);
      }
      nodes.set(event.agent_id, {
        agent_id: event.agent_id,
        ...(event.parent_agent_id === undefined ? {} : { parent_agent_id: event.parent_agent_id }),
        session_id: event.session_id,
        ...(event.need === undefined ? {} : { need: event.need }),
        ...(event.model === undefined ? {} : { model: event.model }),
        ...(event.provider === undefined ? {} : { provider: event.provider }),
        ...(event.credentialRef === undefined ? {} : { credentialRef: event.credentialRef }),
        ...(event.profile === undefined ? {} : { profile: event.profile }),
        ...(event.model === undefined ? {} : { originModel: event.model }),
        ...(event.provider === undefined ? {} : { originProvider: event.provider }),
        ...(event.provider === undefined ? {} : { originCredentialRef: event.credentialRef }),
        createdSeq: event.seq,
      });
      continue;
    }
    const node = nodes.get(event.agent_id);
    if (node === undefined) throw new ReplayIncompleteError(`agent "${event.agent_id}" destroyed without created; replay incomplete`);
    if (event.event === "identity") {
      if (event.model !== undefined) node.model = event.model;
      if (event.provider !== undefined) {
        node.provider = event.provider;
        node.credentialRef = event.credentialRef;
      }
      if (event.profile !== undefined) node.profile = event.profile;
      continue;
    }
    if (node.destroyedSeq !== undefined) throw new ReplayIncompleteError(`agent "${event.agent_id}" destroyed twice; replay incomplete`);
    node.destroyedSeq = event.seq;
    if (event.reason !== undefined) node.reason = event.reason;
  }

  const ordered = [...nodes.values()].sort((a, b) => a.createdSeq - b.createdSeq);
  const roots = ordered.filter((n) => n.parent_agent_id === undefined).map((n) => n.agent_id);
  if (roots.length !== 1) throw new ReplayIncompleteError(`run "${run}" has ${roots.length} roots; replay incomplete`);
  const active = ordered.filter((n) => n.destroyedSeq === undefined);
  let activeAgent = active[0];
  if (active.length > 1) {
    // Spawn runtime cria o filho antes do handoff: pai + filho ativos formam
    // uma cadeia. A retomada usa a raiz da cadeia; ativos irmãos/independentes
    // continuam sendo replay incompleto.
    const activeIds = new Set(active.map((node) => node.agent_id));
    const activeRoots = active.filter(
      (node) => node.parent_agent_id === undefined || !activeIds.has(node.parent_agent_id),
    );
    if (activeRoots.length !== 1) {
      throw new ReplayIncompleteError(`run "${run}" has ${active.length} active agents; replay incomplete`);
    }
    const root = activeRoots[0]!;
    const byId = new Map(ordered.map((node) => [node.agent_id, node]));
    // Spawn é serial: no máximo um filho ativo por pai (cadeia linear).
    const activeChildren = new Map<string, number>();
    for (const node of active) {
      if (node.parent_agent_id === undefined || !activeIds.has(node.parent_agent_id)) continue;
      const count = (activeChildren.get(node.parent_agent_id) ?? 0) + 1;
      activeChildren.set(node.parent_agent_id, count);
      if (count > 1) {
        throw new ReplayIncompleteError(`run "${run}" has ${active.length} active agents; replay incomplete`);
      }
    }
    for (const node of active) {
      let current: AgentNode | undefined = node;
      const seen = new Set<string>();
      while (current !== undefined && current.agent_id !== root.agent_id) {
        if (seen.has(current.agent_id)) {
          throw new ReplayIncompleteError(`run "${run}" has a parent cycle; replay incomplete`);
        }
        seen.add(current.agent_id);
        current = current.parent_agent_id === undefined ? undefined : byId.get(current.parent_agent_id);
      }
      if (current === undefined) {
        throw new ReplayIncompleteError(`run "${run}" has an active agent outside the chain; replay incomplete`);
      }
    }
    activeAgent = root;
  }
  return { run, nodes: ordered, roots, active: activeAgent };
}

/** Plano determinístico de retomada: último `run_state` + agente a retomar, sem recalcular escolhas. */
export function planResume(ledger: Ledger, run: string): ResumePlan {
  const last = ledger.lastState(run);
  if (last?.state === "completed") throw new ReplayIncompleteError(`run "${run}" already completed; nothing to resume`);
  const tree = rebuildAgentTree(ledger, run);
  // Run interrompido por erro/cancelamento já liberou o lock e fechou o agente.
  // O alvo é o agente registrado no `run_state` (quem foi interrompido), não o
  // último criado: em handoff de volta o nó reaberto mantém o createdSeq
  // original. Sem `run_state`, vale o último evento `agent` do run (reapertura
  // conta), que é onde o crash parou.
  const stateAgent = last?.agent === undefined
    ? undefined
    : tree.nodes.find((node) => node.agent_id === last.agent);
  const lastEvent = eventsOfRun(ledger, run).at(-1);
  const lastTouched = lastEvent === undefined
    ? undefined
    : tree.nodes.find((node) => node.agent_id === lastEvent.agent_id);
  const agent = tree.active ?? stateAgent ?? lastTouched;
  if (agent === undefined) throw new ReplayIncompleteError(`run "${run}" has no agent to resume; replay incomplete`);
  // Um swap de runtime (profile/C6) grava `identity`; a config continua sendo a
  // do `created`. A retomada reabre o agente no primário, então valida contra a
  // identidade original — nunca contra o destino do fallback.
  const resumeAgent: AgentNode = { ...agent };
  if (agent.originModel !== undefined) resumeAgent.model = agent.originModel;
  if (agent.originProvider !== undefined) {
    resumeAgent.provider = agent.originProvider;
    resumeAgent.credentialRef = agent.originCredentialRef;
  }
  return { run, state: last?.state ?? "interrupted", tree, agent: resumeAgent };
}

/**
 * Compara a identidade gravada do agente com a config atual e recusa troca
 * silenciosa de provider/credencial (I-08). Ledger antigo (sem provider) é
 * aceito uma vez e recebe um evento `identity` com a identidade atual.
 */
export function assertResumeIdentity(
  agent: AgentNode,
  expected: { provider: string; credentialRef?: string },
  ledger: Ledger,
  run: string,
  maxConcurrent: number = DEFAULT_MAX_PER_ACCOUNT,
): void {
  const recordedProvider = agent.provider;
  if (recordedProvider !== undefined && recordedProvider !== expected.provider) {
    throw new ReplayIncompleteError(
      `agent "${agent.agent_id}" provider changed (recorded "${recordedProvider}", config "${expected.provider}"); replay incomplete`,
    );
  }
  const recordedCredential = agent.credentialRef;
  if (recordedProvider !== undefined) {
    if (recordedCredential !== expected.credentialRef) {
      const from = recordedCredential ?? "no credential";
      const to = expected.credentialRef ?? "no credential";
      throw new ReplayIncompleteError(
        `agent "${agent.agent_id}" credential changed (recorded "${from}", config "${to}"); replay incomplete`,
      );
    }
    return;
  }

  // O agente legado não gravou provider. Se o run já liberou o lock (erro ou
  // crash recuperado), não há evento a gravar: a recriação adquire a conta
  // pelo caminho normal. Ativo, a conta de destino não pode estar cativa (A4).
  if (findAgentLock(ledger, run, agent.agent_id) === undefined) {
    agent.provider = expected.provider;
    agent.credentialRef = expected.credentialRef;
    return;
  }
  assertAccountAvailable(ledger, accountRefOf(expected), { run, agent_id: agent.agent_id }, maxConcurrent);
  ledger.recordAgentIdentity({
    run,
    agent_id: agent.agent_id,
    session_id: run,
    provider: expected.provider,
    ...(agent.model === undefined ? {} : { model: agent.model }),
    ...(expected.credentialRef === undefined ? {} : { credentialRef: expected.credentialRef }),
    ...(agent.profile === undefined ? {} : { profile: agent.profile }),
  });
  agent.provider = expected.provider;
  agent.credentialRef = expected.credentialRef;
}
