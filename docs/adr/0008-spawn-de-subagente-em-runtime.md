# ADR-0008: spawn de subagente em runtime com teto, ciclo de vida e kind `agent`

- Status: aceita
- Data: 2026-10-28
- Issue: #119
- Decisões relacionadas: D-07, D-10, ADR-0006, ADR-0007, ADR-0009

## Contexto

Hoje "a LLM nunca cria agente em runtime" (`src/agent-manager.ts:15`): só existem agents declarados na config. Isso trava a delegação dinâmica por `need` (C4a, #128). A troca dessa regra não pode abrir bypass de allowlist (I-01), escopo maior que o do pai (I-02), canal p2p (I-18) nem placement irreproduzível (I-06).

## Decisão

**Tools (A1).** A LLM ganha exatamente duas, ambas sob a allowlist como qualquer tool (I-01): `list_model_candidates({need, requires?})` devolve o snapshot ranqueado de candidatos da pool; `spawn_agent({need, task, model?, reason?, tools?, maxSteps?, snapshot_id?})` (`maxTurns` continua aceito como alias obsoleto de `maxSteps`) devolve `{agent_id, model, profile, status: "active"}`, com profile derivado do modelo pela pool (ADR-0007), fixado no spawn. Códigos: `invalid_need` (need fora do vocabulário declarado), `invalid_model_choice` (modelo fora do snapshot, ou tentativa de passar provider/credentialRef/profile fora da pool/parâmetros de chamada — A3), `invalid_request` (escopo/teto inválido, ex.: subagente tentando spawnar), `candidate_set_changed` (snapshot diverge da pool atual), `no_candidates` (snapshot vazio), `spawn_limit_exceeded` (teto de A2), `spawn_unavailable` (tool chamada no caminho single/chat), `account_locked` (conta já presa), `default_rank` (sem `model`, rank 1 do snapshot é a escolha registrada). Ranking e snapshot são do ADR-0011 (#120).

**Tetos (A2, Q-02; ADR-0037).** `agents.maxActive` é o teto de agentes vivos do run (pai incluso) e a requisição explícita de concorrência; o default é 2. O teto de spawns por run é `spawn.maxActive` (#552, só no preset `control`), clampado no teto fixo de 8 (`DEFAULT_MAX_SPAWNS_PER_RUN`); ausente, o default é 8. A conta é compartilhada até `spawn.maxConcurrent` (default 2; `agents.maxActive` vence quando declarado) e o modelo pede um número em `spawn_agent.concurrency`, truncado no teto e informado no resultado. A validação antiga `max_active_exceeds_accounts` (que exigia `maxActive <= contas declaradas` na carga) foi removida: uma conta pode atender várias execuções. O teto de execuções é contado por conta, o mesmo unit do lock e de `astro locks`.

**Escolha do modelo (A3).** A LLM só escolhe dentro do snapshot devolvido por `list_model_candidates`; nunca define provider, `credentialRef`, profile fora da pool nem parâmetros de chamada.

**Ciclo de vida e kind `agent` (A5, PS-5).** O ledger ganha o kind `agent` (aditivo, D-10): `event` (`created`|`destroyed`|`identity`), `agent_id`, `parent_agent_id`, `session_id`, `need`, `model`, `provider`, `credentialRef`, `profile`, `reason` (na destruição, a causa: loop sem tool call, `max_rounds`, orchestrator (S-10, #127) ou `crash_recovered` do ADR-0009). Ordem do destroy: ledger `agent.destroyed` → audit `agent.destroyed` (padrão do `AgentManager`) → liberar lock — a própria escrita do `agent.destroyed` (ADR-0009), sem segundo mecanismo → parar chamadas → persistir histórico (PS-2).

**Herança e comunicação (A10, A8/A9).** Subagente NÃO herda o profile do pai; herda teto: `tools?` ⊆ allowlist do pai, `maxSteps?` e orçamento nunca maiores que os dele (I-02). Recebe `HandoffArtifactV1` (ADR-0006) com a task + `AGENTS.md`, nunca mensagens do orchestrator nem histórico da sessão (A9); comunicação só via handoff do orchestrator (I-18), sem canal p2p. ADR-0036 amends this clause for the opt-in child bus: it is bounded, direct-addressed and copies every message to the parent, so it stays orchestrator-mediated. A9 vale para **qualquer** agent, declarado ou spawned (#551): na 1ª visita de um agent o histórico da sessão é descartado e o receptor recebe só o system prompt próprio + o artefato; em visita de volta, retorna o estado salvo do próprio agent.

**Serial por default; paralelo opt-in (A11, Q-12).** O default continua um subagente por vez; `spawn.parallel: true` habilita o fan-out de `task` (lista `tasks`). `agents.maxActive` (default 2) limita os agentes vivos do run, pai incluso: o fan-out usa `maxActive - locks vivos`, e o `task` single (`agent`/`prompt`) consome o mesmo slot somente com `spawn.parallel: true`; sem a flag, o serial pré-#499 não é barrado por slot. Com `spawn.parallel: true` e `maxActive=1`, o pai já ocupa o slot e toda chamada `task` é recusada (fail-closed). `agents.maxActive: 1` também recusa um `task` serial, porque o pai em espera mantém a única execução da conta; o default 2 preserva o caminho serial. Jobs da mesma conta compartilham até o limite por provider da ADR-0037 (default dois) em vez de serializar no lock A4; o grupo usa a conta do lock no início do job e um fallback (A7) pode mover a conta durante a execução, então a autoridade final é sempre o lock, que recusa colisão acima do limite. Um move de fallback/profile muda a conta do agente de forma atômica e gated, então nunca há dois locks na mesma conta ao mesmo tempo. Falha ou aborto de um filho não cancela os irmãos; o resultado sai na ordem de entrada. Testes cobrem `maxActive=2` (pai + um filho) e 3 (dois filhos). O entryAgent default continua `planner` (Q-03).

**Emendas.** I-01 estende-se a agents nascidos em runtime: a declaração efetiva do subagente (tools, teto, orçamento, sandbox) deriva do `spawn_agent` e é sempre ⊆ à do pai; nada fora dela é acessível. I-06 estende a reprodução ao runtime: `snapshot_id` + escolha registrada no ledger reproduzem o placement; `candidate_set_changed` detecta divergência (composição com ADR-0011, #120). Para subagentes nascidos em runtime, esta decisão substitui a cláusula "a LLM nunca escolhe modelo em runtime" do ADR-0007, que segue valendo para agents declarados na config; a auditabilidade exigida lá é preservada por `snapshot_id` + escolha registrada no ledger (I-06).

**Implementação (S-11, #128; A11, #452).** `src/spawn.ts` registra o filho, adquire a conta (A4), fixa modelo/profile/tools/teto e devolve `{agent_id, model, profile, status:"active"}`; o handoff executa o filho em série. `maxSpawnsPerRun` fixo em 8, `maxActive` declarado ou default 2, tools ⊆ pai, `maxSteps` ≤ pai, comunicação só com o pai (A8), filho não spawna neto e limpeza dos filhos ao fim do run (A5). O filho recebe task + `AGENTS.md` no system prompt, sem o histórico do orchestrator (A9). No caminho single/chat a tool responde `spawn_unavailable` antes de adquirir conta. O fan-out v2 (`src/fan-out.ts`) roda `task.tasks` com teto `maxActive`, compartilha a conta até o limite da ADR-0037 e mantém ledger/audit ordenados por filho; providers de filhos cross-account são escopados ao `childRun` (fallback/move nunca tocam o pai), a reserva de budget entra no filho e `resume` retoma só o run pai - nenhum filho pendente é reexecutado. Filho de `task` também não recebe `spawn_agent` (sem neto) nem o `budgetDecide` interativo do pai: sem decisor, o limite/teto para e grava a decisão não-interativa.

## Consequências

- Ganho: delegação dinâmica auditável, com teto, sem bypass de escopo e reproduzível.
- Custo: S-11 (#128) implementa as tools; `loadConfig` valida contas; `AgentManager` estende o ciclo com o kind `agent`.
- Invariantes afetadas: I-01 e I-06 emendadas (acima); I-02 mantida via teto herdado; I-18 intocada.

## Amendment (#696/#703): background subagent runtime

Tasks 2–3 of #680 add `src/subagents/runtime.ts` and `coordinator.ts`, a process-local runtime for the new `subagent` tool (spec `docs/superpowers/specs/2026-11-25-subagents-design.md` §4/§5). They extend this ADR's runtime clause for background delegation only:

- Each open parent epoch holds one root slot, even idle; each non-settled generation holds another. The atomic process-local check-and-reserve covers both the root cap (`agents.maxActive`, parent included) and the per-run spawn cap (`spawn.maxActive` clamped); the precheck refusal is `spawn_limit_exceeded`. Parent IDs are unique while open: duplicates fail `invalid_request` before reservation and reopen only after close cleanup removes the ID.
- Admission returns `running` only after the reservation, the child/observer registration and the recheck of closing; any failure or closing before start rolls back every reservation and never starts the worker. A continuation during provisional admission is refused `child_settling` without queueing or reserving.
- A child runs serial turns in one generation with at most one queued follow-up. Pause, cancel or close drops that prompt and marks the sole outcome `queuedFollowUpDropped`; a settled generation retains an immutable resume snapshot, consumed only by a successful next start.
- Foreground deadlines include admission and start. Timeout is classified and never auto-wakes, ordinary cancellation is non-error, explicit waits are independently cancellable, and settlement releases the active generation slot exactly once. Worker failure exposes only `child_failed` with the fixed `child generation failed` message, never raw exception text.
- The tool stays unregistered; legacy `task`/fan-out, `spawn.parallel` and lock behavior are unchanged. The generation factory, cross-process account lease and inbox land in Tasks 4–7 of the plan.

## Alternativas descartadas

- Manter "LLM nunca cria agente em runtime": trava C4a (#128) e a escalada de esforço da trilha.
- Spawn herdando o profile do pai: contradiz A10 e o per-fallback do ADR-0007.
- Canal p2p entre subagentes: escapa do orchestrator; viola I-18.
- Paralelismo sem opt-in e sem baseline de custo por conta: o default segue serial; o v2 exige `spawn.parallel: true` (A11, #452).
