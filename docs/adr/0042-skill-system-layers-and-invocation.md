# ADR-0042: skill system — layers, invocation boundary and progressive disclosure

One-line summary: four prompt layers, a metadata-only skill catalog, a bounded argument path and durable skill intent, with the parser gap stated openly.

- Status: accepted (design; runtime slices follow)
- 2026-12-11 · Issue: #929
- Related decisions: ADR-0036, ADR-0035, D-24

## Context

Four instruction layers share the prompt: `AGENTS.md` (always on, capped), `memory.md` (persistent, budgeted), `agents.<name>` (declarative role, ADR-0036) and `SKILL.md` (human `/name`). Today `resolveTaskSkill` replaces `/name args` with the whole body as a user message, `$ARGUMENTS` is raw substitution, and no skill metadata reaches the system prompt. G9–G13/M1 of #929 name the gaps.

## Decisions

### D-S1 — Layer ownership and precedence

| Layer | Owner | Trigger | Persistence | Prompt cost |
|---|---|---|---|---|
| `AGENTS.md` | human, repo | always | file | capped at 16,000 chars |
| `memory.md` | model, budgeted | global always; project on a trusted cwd (S1) | `$ASTRO_HOME` + `<cwd>/.astro` | capped |
| `agents.<name>` | human, config | `when` / `spawn_agent` | config + artifact | one role |
| `SKILL.md` | human, `/name` | explicit | file | body on demand |

`AGENTS.md` constraints > `memory.md` facts > agent role > skill procedure; a skill or agent never widens `agent.tools`, approvals or paths (I-01/I-11/I-14). Today `src/core/app.ts` assembles role first and a declared child's `systemPrompt` replaces the base (a spawned child appends), so S1 changes the assembly to base-then-role, gates project memory on a trusted cwd (today it is only confined to the cwd), and tests the order.

### D-S2 — Catalog in the system prompt (metadata only)

One line per skill (`name — description`, source, requested tools), 200 chars per description, controls/bidi stripped and newlines collapsed; the body never loads before invocation, and catalog text is data, never an instruction. Cap: 100 skills / 4 KiB, project before user then name order; entries beyond the cap are omitted with a warning. Criterion: 500 skills stay bounded and metadata-only.

### D-S3 — Arguments

`$ARGUMENTS` stays the only substitution in the first slice, capped at 4 KiB with typed `skill_arguments_too_large`; named arguments (`{{name}}`) require a manifest schema and an unknown name fails closed. The argument is user text, never a tool or policy instruction. Criterion: a 5 KiB argument errors; `{{x}}` without a schema stays literal.

### D-S4 — Compaction survival

An invoked skill records `SkillIntent {name, sha256, argumentsHash}` in the turn state; the compactor re-injects one intent line (`skill: name@sha256`), never the body twice, and audits `skill.intent.restored {name, sha256}` without body or arguments. Criterion: the intent survives, the body appears once and the audit record exists.

### D-S5 — Composition and assets

`requires: [name@range]` appends bodies; cycles and missing ranges fail closed (`skill_dependency_missing`), and every composed skill is validated against `agent.tools` and audited `skill.loaded` before the turn. `assets/` is readable only through the normal file tools; `scripts` keep the `run_command` path with sandbox, approval and timeout (ADR-0034/ADR-0038). Criterion: a missing or unallowlisted dependency errors before the turn.

### D-S6 — Progressive disclosure (M1)

Catalog (metadata) → invocation (body) → assets/scripts (tools). S1 proves the prompt stays bounded at 100 skills / 4 KiB catalog with no body loaded; the library grows without growing the system prompt.

### D-S7 — Command parser

The real pattern is `/^\/((?:project|user)\/[a-z0-9][a-z0-9_-]*|[a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/` (`src/skills/executor.ts`). `/etc/passwd` is a prompt, but `/regulamento interno` matches as name `regulamento` + arguments and today throws when the name is unknown. G13 stays open: only a registry-resolved name is a skill command; an unresolved `/word` falls through to the prompt, and S5 tests both.

| Slice (each with its own issue, RED and review cycle) | Acceptance |
|---|---|
| S1 layers + catalog | base-then-role tested, including a declared child with its own prompt; project memory gated on trust, and omitted with a warning (never silently) when the trust prompt cannot be shown; metadata only and bounded at 4 KiB |
| S2 arguments | 4 KiB cap, named-argument schema, typed errors |
| S3 compaction | `SkillIntent` survives, body once, restore audited |
| S4 composition/assets | `requires` resolution, composed skills validated/audited |
| S5 parser | `/etc/passwd` and an unresolved `/word args` both reach the model as prompts |

## Consequences

The prompt stops growing with the library and skills keep I-01/I-03/I-04 because tools, sanitization and audit do not change. The cost is a metadata line per skill and one manifest field (`requires`); the layer table removes the AGENTS.md/memory/agent/skill ambiguity.
