# Documentation map

Purpose: point to the right document for each task.

| Covers | Does not cover |
|---|---|
| Index of the `docs/` documents | The content of the documents themselves |

| File | When to read | Lines |
|---|---|---|
| `AGENTS.md` | Always, at the start of any session | ~92 |
| `docs/CONTRIBUTING-DOCS.md` | Before writing or reviewing any document | ~26 |
| `docs/implementation-guide.md` | **First doc when implementing an issue**: TDD, flow, double review, code patterns | ~130 |
| `docs/workflow.md` | When opening a branch, commit or PR (flow detail) | ~82 |
| `docs/review-checklist.md` | When reviewing a PR | ~43 |
| `docs/invariants.md` | When touching secrets, tools, paths, cost, approval or audit | ~39 |
| `docs/security-threat-matrix.md` | When evaluating threat, mitigation or security coverage (I-01/I-03/I-11/I-15) | ~43 |
| `docs/decisions.md` | When you need the reason for a choice (D-xx) | ~85 |
| `docs/config-parity.md` | When deciding where a setting lives, who reads/writes it, or what wins between flag and saved value (D-31, D-CFG2/Q-10) | ~111 |
| `docs/astro-home-layout.md` | When moving skills, sessions or TUI state, or touching the project key in `$ASTRO_HOME` (#468) | ~68 |
| `docs/adr/` | New architectural decision or review of an old one | 1 per file |
| `docs/adr/0029-config-global-home.md` | Global config, precedence and `$ASTRO_HOME` migration (#401) | S1 |
| `docs/adr/0030-presets-simple-control-e-nome-de-profile.md` | Simple/Control presets and the `profile` vs `preset` boundary (#478) | ~45 |
| `docs/adr/0031-shell-no-host-com-aprovacao-por-comando.md` | `auto` as the shell default: Docker when available, host with approval as fallback, and what is lost without Docker (#474); **superseded by ADR-0034** | ~38 |
| `docs/adr/0034-host-shell-default-consent-audit.md` | Host shell as the default path: ordered rules, scanner, approvals, risk consent and hashed audit (#599); deny-final and env-gate clauses **superseded by ADR-0038** (#714) | ~60 |
| `docs/adr/0038-blocked-shell-commands-ask.md` | Blocked shell commands ask in `ask`/`allow-edits`; `bypass` free pass; `always` prefix rules, layer fallback and audit (#714) | ~35 |
| `docs/adr/0040-credential-export-policy.md` | Credentials never leave through a common API or diagnostic; any export is a separate explicit operation with its own consent and audit (#668) | ~20 |
| `docs/adr/0041-provider-model-credential-lifecycle.md` | Atomic turn/attempt boundaries and safe provider, model and credential lifecycle policies (#668) | ~49 |
| `docs/adr/0042-skill-system-layers-and-invocation.md` | Skill layers (AGENTS/memory/agent/SKILL), catalog in the prompt, argument boundary, compaction survival, composition and parser (#929) | ~60 |
| `docs/adr/0043-codex-oauth-credential-ownership.md` | Codex OAuth grant owned by ASTRO and stored in its vault; `~/.codex/auth.json` stays read-only (proposed, issue not opened) | ~52 |
| `docs/adr/0033-turn-round-limits-and-profiles.md` | Turn/round limits, schema 2 aliases and Default/Control precedence (#594) | ~16 |
| `docs/adr/0035-tui-timeline.md` | Timeline contract shared by the pure renderer and turn events: entries, ordering, labels, redaction, width bands (#595) | ~39 |
| `docs/adr/0036-agents-handoff-and-resume-levels.md` | Agents, child handoff and the L1/L2/L3 resume levels (#602) | ~45 |
| `docs/adr/0037-per-account-concurrency-and-bounded-agents.md` | Per-account concurrency, bounded spawn and shared-account budget (#602) | ~38 |
| `docs/adr-audit-alpha5.md` | Before alpha.6: honest status of every ADR against the code, verified findings and fix waves (#775) | ~119 |
| `docs/superpowers/plans/` | When executing a planning front; roadmap of open issues in `2026-11-01-roadmap-execucao-issues-abertas.md` | 1 per front |
| `docs/superpowers/plans/2026-11-26-subagents.md` | Background subagents implementation: two phases, twelve TDD tasks and real dev-path acceptance (#680) | ~150 |
| `docs/superpowers/plans/2026-11-30-shell-blocked-commands-ask.md` | #714 implementation plan: Tasks 1-9, TDD RED/GREEN per task | ~136 |
| `docs/superpowers/specs/` | Before implementing an approved front; attachments in `2026-11-08-anexos-attachments-design.md` (#392) | 1 per front |
| `docs/alpha.5-roadmap.md` | History: order, dependencies and decisions of the alpha.5 package (shipped, #903) | ~317 |
| `docs/alpha.6-roadmap.md` | **Current roadmap**: status per slice, resolved decisions (cards, snapshot, export, broken references) and delivery constraints | ~51 |
| `docs/alpha.6-provider-lifecycle.md` | Provider, model and credential lifecycle: what alpha.6 adopts, rejects and still has to decide (#668) | ~58 |
| `docs/superpowers/specs/2026-11-27-provider-lifecycle-design.md` | #668: turn/config snapshots, broken references, attempts, removal, doctor and served models | ~109 |
| `docs/superpowers/plans/2026-11-28-provider-lifecycle.md` | #668: task-by-task RED/GREEN implementation and review plan | ~140 |
| `docs/superpowers/specs/2026-11-21-limits-and-profiles.md` | S1/P0: limits, schema 2.0.0 and Default/Control profiles | ~127 |
| `docs/superpowers/specs/2026-11-21-setup-wizard.md` | S1b/P0: first-run setup by layer (#611) | ~76 |
| `docs/superpowers/specs/2026-11-21-host-shell.md` | S2/P0.5: host shell, scanner and approvals; env-gate clause superseded by ADR-0038 (#714) | ~132 |
| `docs/superpowers/specs/2026-11-30-shell-blocked-commands-ask.md` | #714: mode matrix, 3-option prompt contract, bypass free pass, audit (ADR-0038) | ~66 |
| `docs/superpowers/specs/2026-11-21-turn-events.md` | S5a/P1: live turn events and the reasoning channel | ~92 |
| `docs/superpowers/specs/2026-11-21-tuix-design.md` | S5/P2: continuous-flow TUIX timeline | ~150 |
| `docs/superpowers/specs/2026-12-01-tuix-question-design.md` | `question` tool + TUIX timeline visual identity (#739) | ~109 |
| `docs/superpowers/specs/2026-11-21-model-catalog.md` | S3/P3: model facts, offers and overrides | ~86 |
| `docs/superpowers/specs/2026-12-01-model-cards-runtime-authority.md` | alpha.6: the card as the single runtime source and the closing of the 11 broken/missing edges (#766) | ~69 |
| `docs/superpowers/specs/2026-11-21-agents-and-handoff.md` | S4/P4: agents, concurrency and handoff | ~107 |
| `docs/superpowers/specs/2026-11-25-subagents-design.md` | Read-only background subagent runtime, admission, lifecycle and parent delivery (#680) | ~113 |
| `docs/superpowers/specs/2026-11-21-tools-contract.md` | S6/P5: tool output contract | ~45 |
| `docs/superpowers/specs/2026-11-21-web-tools.md` | S7/P5.5: search, fetch, cache and citations | ~63 |
| `docs/superpowers/specs/2026-11-21-carry-over.md` | P6: closing the four security gaps and CI (#605) | ~36 |
| `docs/superpowers/specs/2026-11-21-docs-and-public-repo.md` | S8/P7: translation, README and repository hygiene | ~70 |
| `docs/roadmap.md` | History of the completed phases (F0–F7) | ~91 |
| `docs/roadmap-complementar.md` | History: planned items of layers 0–3 (F-xx, T, C, P) | ~127 |
| `docs/providers.md` | Provider identity, credentials and vault, catalog seeds, fallback, cheap/strong routing | ~143 |
| `docs/providers-runtime.md` | Runtime per call (call profile, token counting, judge, streaming), provider/tool SDK, creating a provider, plugin trust and manual smoke | ~116 |
| `docs/provider-cards.md` | When moving/editing model cards, adding a provider or reading the card contract (#553) | ~53 |
| `docs/doctor.md` | When using or changing `astro doctor`: checks, `--online` and the `doctor/v1` format (#61) | ~107 |
| `docs/tui-layout.md` | When changing the TUI header, footer, error, warning or progress (#480) | ~126 |
| `docs/tui-identity.md` | Theme tokens, per-theme values, the contrast contract (F5, #808), the 5-row lockup grid (F6, #846) and the provider palette (tuix-rescue D5, #866) | ~75 |
| `docs/tuix-rescue-roadmap.md` | **Completed** (#898): historical plan of the TUIX rescue F0-F13 — decisions D1-D6 and the corrected issue map (#719); current TUI state in `docs/tui-layout.md`/`docs/tui-identity.md` | ~94 |
| `docs/tuix-rescue-foundation.md` | F0 decisions/contract and F1 TUI test network of the rescue roadmap (#719) | ~38 |
| `docs/tuix-rescue-timeline.md` | F2 live area cap, F3 single source, F4 stream/commit rendering (#719) | ~66 |
| `docs/tuix-rescue-identity.md` | F5 theme tokens and F6 five-row logo lockup (#719) | ~51 |
| `docs/tuix-rescue-blocks.md` | F7 tool and command containers, F8 user messages and reasoning (#719) | ~46 |
| `docs/tuix-rescue-consents.md` | F9 consent screen and F10 Ink setup (S1b) (#719) | ~63 |
| `docs/tuix-rescue-polish.md` | F11 provider colors, F12 footer, F13 closing checklist (#719) | ~62 |
| `docs/skills.md` | When creating, installing, reviewing or invoking a skill (`/<name>`) | ~36 |
| `docs/ci.md` | When touching a workflow, investigating a CI failure or deciding on a merge | ~65 |
| `docs/eval.md` | When running `eval`/`bench`, reading success rate, the provider/model filter or the CI schedule (`#59`) | ~69 |
| `docs/release.md` | When preparing, publishing or rolling back an npm version (#230) | ~150 |
| `docs/mcp.md` | When configuring MCP servers, transports, reconnection or the trust model | ~77 |
| `docs/web-tools.md` | When configuring `webSearch` or using `web_search`/`search_and_read`/`web_fetch` | ~60 |
| `docs/todo-write.md` | When using or changing `todo_write` (run plan, F-17) | ~49 |
| `docs/run-tests.md` | When configuring `run.tests` or using/changing `run_tests` (F-15, #538) | ~60 |
| `docs/tools-contract.md` | When creating/changing a tool: ceiling, marker, redaction and failure taxonomy (#603) | ~45 |
| `docs/memory.md` | When using or changing persistent memory and `memory_write` (#532) | ~77 |
| `docs/terms.md` | When touching the terms text, the per-version acceptance or the `state.json` record (#479) | ~86 |
| `docs/subagents-migration.md` | Migrating to background subagents (#680): default allowlist, epoch handle, legacy `task` delegation, limits and smoke | ~57 |

References used across the documents:

- `D-xx`: decision, in `docs/decisions.md`.
- `I-xx`: invariant, in `docs/invariants.md`.
- `ADR-NNNN`: architectural decision, in `docs/adr/`.
- `#n`: GitHub issue or PR.
- `F0`–`F7`: completed phase, in `docs/roadmap.md`.
- `F-xx`: Layer 0 item, in `docs/roadmap-complementar.md`.
- `T1`–`T4`, `C1`–`C7`, `P-01`–`P-04`: layer 1–3 items, in `docs/roadmap-complementar.md`.
