# ADR-0042: skill system — layers, invocation boundary and progressive disclosure

- Status: accepted (design; runtime slices follow)
- Date: 2026-12-11
- Issue: #929
- Related decisions: ADR-0036, ADR-0035, D-24, I-01, I-03, I-04, I-11

## Context

Four instruction layers share the prompt: `AGENTS.md` (always on), `memory.md` (persistent, budgeted, model-written), `agents.<name>` (declarative role, ADR-0036) and `SKILL.md` (human `/name`). Today `resolveTaskSkill` replaces `/name args` with the whole `SKILL.md` body as a user message, `$ARGUMENTS` is raw substitution, and no skill metadata reaches the system prompt. G9–G13/M1 of #929 name the gaps.

## Decisions

### D-S1 — Layer ownership and precedence

| Layer | Owner | Trigger | Persistence | Prompt cost |
|---|---|---|---|---|
| `AGENTS.md` | human, repo | always | file | full, every turn |
| `memory.md` | model, budgeted | always | `$ASTRO_HOME` | capped |
| `agents.<name>` | human, config | `when` / `spawn_agent` | config + artifact | one role |
| `SKILL.md` | human, `/name` | explicit | file | body on demand |

Precedence: `AGENTS.md` constraints > `memory.md` facts > agent role > skill procedure. A skill or agent never widens `agent.tools`, approvals or paths (I-01/I-11). Criterion: a run with all four layers asserts the system-prompt order and that a skill tool outside the allowlist fails closed.

### D-S2 — Catalog in the system prompt (metadata only)

The system prompt carries one line per skill (`name — description`, source, requested tools), capped at 100 skills / 4 KiB and 200 chars per description, with controls/bidi stripped and newlines collapsed; the body never loads before invocation. Catalog text is data, never an instruction (D-S1). Criterion: the prompt contains the sanitized metadata and not the `SKILL.md` body.

### D-S3 — Arguments

`$ARGUMENTS` stays the only substitution in the first slice, capped at 4 KiB with typed `skill_arguments_too_large`; named arguments (`{{name}}`) require a manifest schema and an unknown name fails closed. The argument is user text, never a tool or policy instruction. Criterion: a 5 KiB argument errors; `{{x}}` without a schema stays literal.

### D-S4 — Compaction survival

An invoked skill records `SkillIntent {name, sha256, argumentsHash}` in the turn state; the compactor re-injects one intent line (`skill: name@sha256`) and never duplicates the body. Restoring it audits `skill.intent.restored {name, sha256}` (no body, no arguments). Criterion: after compaction the intent survives, the body appears once and the audit record exists.

### D-S5 — Composition and assets

`requires: [name@range]` composes skills by appending bodies; cycles and missing ranges fail closed (`skill_dependency_missing`), and every composed skill is validated against `agent.tools` and audited `skill.loaded` before the turn. Files under `assets/` are readable only through the normal file tools and never auto-executed; `scripts` keep the `run_command` path with sandbox, approval and timeout (ADR-0034/ADR-0038). Criterion: a missing or unallowlisted dependency errors before the turn; an asset read is audited as a tool call.

### D-S6 — Progressive disclosure (M1)

Catalog (metadata) → invocation (body) → assets/scripts (tools). This is the only growth order that keeps the system prompt bounded as the library grows.

### D-S7 — Command parser

The parser is `/^(?:project|user\/)?[a-z0-9][a-z0-9_-]*` plus optional arguments. `/etc/passwd` is a prompt, but `/regulamento interno` matches as name `regulamento` + arguments and today throws when the name is unknown. G13 stays open: only a name that resolves in the registry is a skill command; an unresolved `/word` falls through to the prompt, and slice S5 tests both cases.

| Slice (each with its own issue, RED and review cycle) | Acceptance |
|---|---|
| S1 catalog | metadata in the system prompt; body on demand |
| S2 arguments | 4 KiB cap, named-argument schema, typed errors |
| S3 compaction | `SkillIntent` survives compaction without duplicating the body |
| S4 composition/assets | `requires` resolution and read-only assets |
| S5 parser | `/etc/passwd` and an unresolved `/word args` both reach the model as prompts |

## Consequences

The prompt stops growing with the skill library and skills keep I-01/I-03/I-04 because tools, sanitization and audit paths do not change. The cost is one metadata line per skill and one manifest field (`requires`); the layer table removes the AGENTS.md/memory/agent/skill ambiguity.
