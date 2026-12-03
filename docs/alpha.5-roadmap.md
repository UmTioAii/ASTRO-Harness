# alpha.5 roadmap — realignment

> Current roadmap. Issues, ADRs and specs are linked in §6; the phase table is the source
> of truth for what is open. The F0–F7 history lives in `docs/roadmap.md`.

This document exists because the harness had drifted off course. It is not a task list: it is
the product contract, and each phase below derives from it.

## 1. Mission

ASTRO is a **governance** harness: cost, tokens, quota, response and trail under control, with
good tools and multi-agent over multi-model, multi-provider.

The differentiator is not "having chat". It is the user being able to answer, at any moment:
*how much I spent, who I talked to, what the agent saw, what it did and why.* A harness that
only chats already exists for free.

## 2. Two audiences, explicit

The harness has **two** usage profiles. They are not "difficulty levels": they are different
contracts.

| | **Default** (regular user) | **Control** (wants control) |
|---|---|---|
| Wants | to use the LLM and solve the task | to control cost, model, limit, account, policy |
| Sees turn/round numbers? | **never** | in `/config`, `/usage` and in the report |
| Cost on screen | **yes, when the model has a registered price**; hidden when free or price unknown | yes, per turn/session/week/month, with and without price |
| Configures in `/config` | model, provider, theme, permission, trusted folder | everything in Default **plus** budget, quota, turn ceiling, rounds (advanced), fallback, multi-agent |
| Product default | **it is** | must be chosen explicitly |

**Product decision:** the product default is **Default**. #607 already delivered the switch
(`DEFAULT_PRESET = "default"`, `src/core/config.ts:145`); Control is explicit opt-in, with a
warning in `/config` that it exposes limits and cost.

### Switching profiles

- `/config preset control` (or `astro config preset control`) promotes the project to
  Control, with a confirmation listing what starts to exist: budget, quota, turn ceiling,
  round valve and detailed cost. Reversible with `preset default`.
- It is written to the project's `astro.config.json`; `--global` applies everywhere.
- The active profile shows in the footer. In Default there is no shortcut to Control outside
  `/config` — promotion is an explicit act, not an accidental click.

### Initial setup (first run)

Full contract and acceptance criteria in
`docs/superpowers/specs/2026-11-21-setup-wizard.md` (#611). Summary: it always runs on the
first execution and per layer (global/project), absorbs `ensureFirstRunConfig` (#559), writes
nothing without a TTY and reuses the existing provider wizard instead of creating a third flow.

## 3. The limits model, chewed up

Three things, three scopes. None of them is "amount of work": they are **event counters**.

| Event | Definition | Scope | Who counts it today |
|---|---|---|---|
| **Turn** | your prompt → final answer. Contains N model calls and M tools. | session | `#turns` (`src/chat/agent-session.ts:200`) — **no ceiling** |
| **Round** | one model call + the tools it requested | within a turn | `for (let step…)` (`src/core/session.ts:503`) — **is the current ceiling** |
| **Tool** | one tool execution | within a round | has no counter of its own |

### Concrete example

Request: *"refactor module X"*. The model calls the LLM 14 times and runs 31 tools before
answering.

- That is **1 turn**, with **14 rounds** and **31 tools**.
- Today: `agent.maxSteps = 500` counts the 14 rounds. A turn that needs 600 rounds **dies in
  the middle of the reasoning** and the session can have infinite turns.
- New: `run.maxTurns = 500` counts **turns**; the round valve only exists to say "this turn
  went into a loop".

### Why the two do not fight

They do not compete: they **multiply**. The worst case is `turns × rounds`, and no normal usage
delta gets close to either of them. The rule that avoids the conflict:

- **Turn is policy** — it talks to the user, appears in Control, disappears in Default.
- **Round is a safety valve** — it is not a budget; it fires only when the turn does not
  converge. The main loop detection remains `noProgressSegments` (ADR-0014); the valve is the
  last resort.
- Setting a low round limit is possible in Control, but `/config` warns that it cuts
  legitimate reasoning.

### Naming decision in code

`step` is the wrong name for round and collides with SDK vocabulary (the OpenAI Agents SDK
`max_turns` counts LLM calls, exactly our round). Rename `step` → `round` in code and
diagnostics; `turn` stays reserved for the turn.

## 4. No counter in the conversation

Explicit decision: **the TUIX does not show step, round or tool counts.**

What it shows:
- the timeline (prompt → collapsible reasoning → tools with state → answer);
- an activity indicator, without a number;
- when a limit is **reached**, a human sentence: *"stopped here: this task did not converge"*,
  with the possible action (`/config`, continue, see report);
- cost in Default when there is a registered price; windows and detailed counters only in
  Control.

Progress numbers live in `/usage`, `/config`, in the report and in the audit — never in the
conversation.

### `/usage`

Default and Control show input, output and written tokens and the accumulated cost of the model
and the session. Control adds turns/rounds, windows (session/week/month) and remaining budget;
Default never shows counters. A model without a registered price shows `n/a`, without breaking
the sum.

## 5. References and what we adapt

| Source | What it has | What we adopt | What we **do not** copy |
|---|---|---|---|
| OpenAI Agents SDK | `max_turns` per run, `None` disables it, `MaxTurnsExceeded` with a handler that returns a controlled answer | typed error + handler that closes the turn with a human message instead of a stack | exposing `max_turns` as a user config knob |
| opencode | config with `tool_output`, `compaction`, `subagent_depth`, `permissions`; **zero** loop knobs | the idea: the loop belongs to the harness; the user configures output, context and policy | the config form (JSONC with `$schema`) — our ADR-0028 already defines ours |
| Claude Code | `--max-turns` as a non-interactive execution flag | flag for script/CI mode, where there is no human to decide | turning that into project config |
| opencode — catalog | `providers/<vendor>.ts` is transport only; facts come from the models.dev snapshot (`core/src/models-dev/snapshot.txt`) | the transport ≠ facts separation | depending on an external snapshot: we want curation (effort/tools) |
| opencode — subagent | background child session, `sessionID` returned immediately, `<background-result>` notice when idle, `subagent` with the same `sessionID` for follow-up, `subagent_depth` default 1 | the child does not block the parent; the child is resumable; depth 1 | always running in background: we want foreground when the parent depends on the result |
| opencode — retry | 429 `retry-after` with a 15 min cap, exponential 2s→10s, 10 attempts, jitter, a separate budget for unreachable network (`model-retry.ts`) | a reactive backstop identical in spirit | — |
| openclaude — catalog | `src/integrations/models/<family>.ts` with `defineModel` + capability flags | typed curation per family | `brandId`/`classification` as separate axes: we do not need them |
| openclaude — agents | `agentRouting` (agent type → model/provider key) and `agentModels` (route with or without its own credential); `maxSteps` in the frontmatter that, when exceeded, **asks the child for a summary** | routing per agent and forced summary instead of death | API key in `settings.json` in plain text |
| openclaude — smart routing | classifies the turn as simple/strong, one decision per turn, off by default | "one decision per unit, no flapping" | heuristic classifier by prompt size: we have explicit `modelRouting` |
| Anthropic — multi-agent | orchestrator + workers; brief with objective, output format, tools and boundaries; effort rules by task size; cost of 15× tokens vs chat; failure from "excessive updates" between agents | mandatory brief, effort scale, explicit cost and message ceiling between children | parallelism as the default: in code, most tasks are not parallelizable |
| OpenAI Agents SDK — handoff | handoff is a **tool** (`transfer_to_<agent>`), transfers the conversation, with `input_filter` to decide what the receiver sees | handoff as an explicit tool and a filter of what crosses over | transferring the entire history: our child is born with a brief, not a transcript |
| A2A (protocol) | `Task` (lifecycle), `Message`, `Part`, `Artifact`; streaming and webhook | the artifact/task vocabulary; the artifact is the result container | HTTP transport and Agent Card: we are a local process, not a federation |

House rule: **their idea, organization and code; our implementation**, adapted to our contract
(ADR, invariants I-01/I-03/I-11, deny-by-default allowlist).

## 6. Fases e specs

Cada fase tem spec própria, e a spec é dona do contrato. Este documento fica com a ordem, as
decisões e os riscos; o detalhe implementável vive nas specs.

```
P0   contrato de limites + perfil Default/Control
 |
P0.5 shell no host (sem Docker): regras + scanner + aprovação
 |
P1   fundação da timeline (eventos por turno)
 |
P2   TUIX (espinha dorsal) ──── P3  catálogo de modelos + adapters
 |                              |
 |                              P4  agentes, subagentes, concorrência
P5   tools
 |
P5.5 web (search + fetch)
 |
P6   carry-over de segurança/CI
 |
P7   docs, README e repo público
```

**Ordem:** P0 e P0.5 primeiro (contrato), **P2 em paralelo com P3/P4** porque a TUIX é a
espinha dorsal e não pode esperar o catálogo, **P5/P5.5 depois**, **P7 por último** (traduzir
documento que ainda muda é desperdício).

| ID/fase | Issue | Status | Spec | ADR | Depende de |
|---|---|---|---|---|---|
| S1/P0 | [#594](https://github.com/UmTioAii/ASTRO-Harness/issues/594) | concluído | `2026-11-21-limits-and-profiles.md` | [ADR-0033](adr/0033-turn-round-limits-and-profiles.md) | — |
| S1b/P0 | [#611](https://github.com/UmTioAii/ASTRO-Harness/issues/611) | implementado em [#627](https://github.com/UmTioAii/ASTRO-Harness/pull/627); issue aberta | `2026-11-21-setup-wizard.md` | — | #594 |
| S2/P0.5 | [#599](https://github.com/UmTioAii/ASTRO-Harness/issues/599) | concluído | `2026-11-21-host-shell.md` | [ADR-0034](adr/0034-host-shell-default-consent-audit.md), supersede [ADR-0031](adr/0031-shell-no-host-com-aprovacao-por-comando.md) | #594 |
| S5a/P1 | [#600](https://github.com/UmTioAii/ASTRO-Harness/issues/600) | concluído | `2026-11-21-turn-events.md` | [ADR-0020](adr/0020-event-bus-contrato-timeline.md) | #594 |
| S5/P2 | [#595](https://github.com/UmTioAii/ASTRO-Harness/issues/595) | concluído | `2026-11-21-tuix-design.md` | [ADR-0035](adr/0035-tui-timeline.md) | #594, #600 |
| S3/P3 | [#601](https://github.com/UmTioAii/ASTRO-Harness/issues/601) | concluído | `2026-11-21-model-catalog.md` | — | #594 |
| S4/P4 | [#602](https://github.com/UmTioAii/ASTRO-Harness/issues/602) | concluído | `2026-11-21-agents-and-handoff.md` | [ADR-0036](adr/0036-agents-handoff-and-resume-levels.md), [ADR-0037](adr/0037-per-account-concurrency-and-bounded-agents.md) | #594, #601 |
| S6/P5 | [#603](https://github.com/UmTioAii/ASTRO-Harness/issues/603) | concluído | `2026-11-21-tools-contract.md` | — | — |
| S7/P5.5 | [#604](https://github.com/UmTioAii/ASTRO-Harness/issues/604) | concluído | `2026-11-21-web-tools.md` | — | #603 |
| P6 | [#605](https://github.com/UmTioAii/ASTRO-Harness/issues/605) | concluído | `2026-11-21-carry-over.md` | — | #604 |
| S8/P7 | [#606](https://github.com/UmTioAii/ASTRO-Harness/issues/606) | em andamento | `2026-11-21-docs-and-public-repo.md` | — | todas |

Specs em `docs/superpowers/specs/`; ADRs em `docs/adr/`. P0 a P6 estão concluídas; resta
P7 (#606). Correções ainda abertas no marco: #611, #629, #635, #650 e #661. Aceite e ADR
ficam na spec/issue dona do contrato.

### P6 — Carry-over verificado

Critérios de aceite em `docs/superpowers/specs/2026-11-21-carry-over.md`. Quatro itens:
lock no read-modify-write do cofre, redação no primeiro espaço, `powershell` pelo PATH e CI
sem execução em tag nem `bun audit`.

Descartados após verificação: IPv4 alternativo no guard de URL (o `URL` canonicaliza),
`bypass` sem prompt (exige `ASTRO_HOST_SHELL_CONFIRM_BYPASS=1`), "AGENTS diz zero deps"
(o doc já declara Ink/React como exceção).

### Contratos existentes que este pacote muda

| Documento | O que muda |
|---|---|
| `docs/adr/0014` e `docs/adr/0030` | perdem "turno é unidade de interação, não de limite" (P0, ADR-0033) |
| `docs/adr/0031` | superado: shell no host por padrão; Docker fica inativo e só o alias legado mantém o sentido antigo (P0.5, ADR-0034) |
| `docs/adr/0033` | linha do shell: `shell.mode` é `host`/`off`; `sandbox` legado mantém o sentido de schema 1, exceto `"auto"`/ausente, que passam a host por decisão do alpha.5 (P0.5, ADR-0034) |
| `docs/adr/0028` "Guardas de segurança" | nenhum alias ou migração rebaixa o valor efetivo de uma chave de segurança; o alias do shell obedece (P0.5) |
| `docs/invariants.md` I-11 | reescrito: shell no host com aprovação por comando é o padrão; `sandbox: true`/`"docker"` ainda exige Docker (P0.5, ADR-0034) |
| `docs/adr/0009` A4 | revogado: concorrência por conta com reserva somada (P4, ADR-0037) |
| `docs/adr/0008` | o alias `maxTurns` do filho passa a significar turnos (P0) |
| `docs/tui-layout.md` | reescrito no PR de P2, não no P7 |
| `docs/provider-cards.md` | ganha a camada de fatos (P3) |
| `docs/security-threat-matrix.md` | reescrito no PR de P0.5 |
| `docs/config-parity.md` | schema 2.0.0 e os aliases (P0) |

## 7. Processo

- No máximo duas issues **em andamento** por vez; as demais ficam planejadas. A próxima
  dupla só começa com as duas mergeadas, respeitando as dependências da tabela.
- Duas revisões de contexto fresco por PR, com mutação declarada.
- Alvo 200 linhas, teto 400 com justificativa.
- ADR novo para: limites e perfis (0033), shell no host (0034, supersede 0031),
  timeline e eventos (0035), agentes e handoff (0036), concorrência por conta (0037,
  supersede A4 do 0009).
- RED observável em toda issue; suíte completa + typecheck verdes para fechar.

## 8. Decisões

Resolvidas:

1. **Perfil**: `preset: "default" | "control"`, com **default** como padrão do produto
   (`simple` aceito como alias) e troca explícita via `/config preset control`.
2. **`run.maxTurns`**: default **500**, com 250 / 500 / 1000 / ilimitado (aviso de gastos).
3. **Válvula de rodadas**: default **500**, com 100 / 200 / 500 / ilimitado (aviso de
   gastos e loop).
4. **Setup**: sempre na primeira execução e por camada (global/projeto); fluxo curto quando
   o provider vem do ambiente, com opção de trocar; sem TTY não pergunta e não escreve.
5. **Custo no Default**: aparece quando o modelo tem preço cadastrado.
6. **Scanner de shell**: tokenizer próprio, sem dependência.
7. **`always`**: grava a regra de prefixo no **projeto**.
8. **Shell e permissão**: allowlist pré-aprova, todo o resto pergunta (inclusive perigoso);
   o harness não impede, avisa; consentimento de risco no setup; `bypass` exige aceite,
   aviso persistente e `ASTRO_HOST_SHELL_CONFIRM_BYPASS=1`.
9. **TUIX**: reescrever `src/tui` no lugar, sem `v2` atrás de flag.
10. **Catálogo**: TS tipado, em três camadas — `src/models/catalog.ts` (fatos do modelo,
    arquivo único) + `src/providers/<p>/<p>_models.ts` (oferta/preço + `overrides`, nome
    que já existe no #553) + `adapter.ts` (transporte/limites).
11. **Concorrência**: **2 agentes por provider** nos dois perfis (teto = nº de providers
    cadastrados), editável em `/config`; Control ajusta por provider, com budget e ledger
    como freio. Sem limitador proativo de RPM/TPM nesta fase — o retry reativo cobre.
12. **Retorno do subagente**: caminho feliz devolve **resumo** (não persistido); artefato
    de handoff só em exceção, no nível compacto de 512 tokens.
13. **Retomada**: `task.resume` (L2) explícito; L3 automático; L1 só por pedido do pai.
14. **Filhos conversando**: barramento por run, endereçamento direto, sem broadcast,
    limitado, com cópia de toda mensagem ao pai e artefato como payload.
15. **Profundidade**: **1, sem neto, nos dois perfis** — não configurável.
16. **Quantidade**: pedido explícito do usuário > `/config` > 2. O modelo **pede**, o
    harness concede até o teto e registra `agent.spawn` (pedido, concedido, motivo).
    Texto livre no prompt não é expandido por heurística do harness.

Resolvidas pela auditoria:

17. **Schema 2.0.0**: `run.maxTurns` volta com significado novo, então config `1.x` que
    declara a chave **falha** e pede confirmação explícita de versão. Nunca reinterpretar
    em silêncio.
18. **Alias, não reescrita**: chave antiga (`agent.maxSteps`, `sandbox`) carrega com aviso;
    `config migrate` não reescreve valor do usuário (contrato do ADR-0028 mantido).
19. **Docker inativo**: `shell.mode` só aceita `"host"` ou `"off"` no alpha.5; o caminho
    Docker fica no código, sem ser selecionável, com testes. Um `sandbox` legado mantém o
    sentido de schema 1 (`true`/`"docker"` recusa sem Docker), porque alias nunca rebaixa
    segurança. Reativar ou remover é issue pós-release.
20. **Concorrência revoga ADR-0009/A4**: exclusividade por credencial vira concorrência
    controlada por conta, com reserva de budget somada por conta. ADR-0037.
21. **Idioma**: inglês é a língua do repositório — docs, ADRs, README, UI, erros e código
    novo. Só a conversa fica em pt-BR. Comentário legado se traduz ao tocar no arquivo, sem
    onda dedicada; não bloqueia release nem anúncio. Exceção única e rastreada: este roadmap
    e as specs `2026-11-21-*.md` ficam em português até a tradução do P7 (#606).

Nenhuma decisão pendente. O roadmap está fechado para virar issue.

## 9. Auditoria (2026-11-21)

Método: cada referência conferida no arquivo e na linha; cada contrato afirmado confrontado
com o ADR/doc que é dono do assunto; viabilidade checada contra o código real; sustentabilidade
medida (tamanho, testes, acoplamento).

**Referências conferidas no commit do planejamento e atualizadas quando #607/#608 moveram o
código.** `agent-session.ts:200`, `config.ts:145`, `session.ts:503`, `fan-out.ts:94`,
`openai-compat.ts:314`, `sanitize-external.ts:54`, `task.ts:3`, `run.tsx:212`, `vault.ts:76`,
`compact.ts:16`, `spawn.ts:297`, mais `config.ts:105-125`, `config.ts:1325-1338`,
`session.ts:196-204`.

**Corrigido neste documento:** duas fases **ausentes** do pacote apesar de pedidas — web
(`web_search`/`web_fetch`, agora P5.5) e docs/README/repo público (agora P7); colisão
`maxTurns` (rodadas × turnos), contradição com `config-parity.md:99`/ADR-0028 sobre
migração, ausência de título na seção P1, nome `models.ts` contra `docs/provider-cards.md`,
contagem de RED (2 → 5), e os três conflitos de ADR (0014/0030, 0031, 0009).

**Riscos aceitos, com motivo:**

| Risco | Por que fica |
|---|---|
| Documento de ~316 linhas contra o limite de 150 | é plano temporário: cada fase, ao ser mergeada, troca a própria entrada por um resumo e o link do ADR. O tamanho cai sozinho. Já está no `docs/INDEX.md` com a exceção registrada |
| TUIX mexe em 33 arquivos de teste (~6,2k linhas; `tui-app.test.tsx` tem 1718) | reescrita visual quebra snapshot por definição; o custo é declarado na issue, não descoberto no PR |
| Scanner de shell próprio é código de segurança novo | fail-closed + matriz de teste dedicada; sem isso não entra |
| Concorrência dobra gasto concorrente | é o motivo de a reserva passar a somar por conta (decisão 20) |
| 9 specs + 5 ADRs (~1,2k linhas novas de doc) | um dono por assunto; ADR ≤60 linhas, spec ≤150 |