Reusable skills in the `SKILL.md` format (C1, #55): loading, installation, CLI, invocation via `/<nome>` and permissions.

| Covers | Does not cover |
|---|---|
| SKILL.md, skills CLI, `/<nome>`, permissions, sha256 | The YAML parser itself (`src/skills/loader.ts`), the registry (`registry.ts`) |

## Roots, manifest and runtime

- Roots (#468): `project` = `$ASTRO_HOME/projects/<chave>/skills/`, `user` = `$ASTRO_HOME/skills/` — the cwd and `homedir()` do not decide the root, only the project key does (`docs/astro-home-layout.md`). Each skill is `<root>/<name>/SKILL.md`, with key `fonte/nome` (`project/commit`; live key notation, kept verbatim); a pure name only resolves when unique. Directory or `SKILL.md` links (symlink/junction) are not followed (I-03).
- Frontmatter: `name` (`^[a-z0-9][a-z0-9_-]*$`), `description`, `version` and the prompt (after `---`) are mandatory; `permissions` with deny defaults (`tools: []`, `network: false`, `filesystem: none`); `scripts` optional. A 1MB ceiling per SKILL.md on read and install; a remote download cuts the stream past the ceiling (it does not buffer the whole body); the origin and each redirect hop (maximum 5, `redirect: manual`) go through `outboundUrlProblem` and the resolved DNS, so a 302 to loopback/metadata is refused before the request (#256).
- Parser: maps, block lists (both styles), scalars and inline arrays, no dependency. Limitations: no block scalar/escapes; a duplicate key uses the last; a first item key with a block value is rejected; a sequence of sequences becomes a scalar; an over-indented key or item (indent greater than the frame's first child and divergent) is rejected with `frontmatter inválido: indentação inconsistente` (#112 — live error message, kept verbatim); reserved Windows names (`con`, `nul`) pass the regex; a source-file inside the destination does not touch the overlap guard.

```
---
name: commit
description: Creates a commit
version: 1.0.0
permissions:
  tools: [read_file, run_command]   # ⊆ agent allowlist (I-01)
  network: false
  filesystem: write                  # none | read | write
scripts:
  - name: status
    command: git status --short      # runnable via run_command (sandbox/timeout, F4-6)
---
Skill prompt. Arguments: $ARGUMENTS
```

## CLI and runtime

- CLI (`bun src/cli.ts skills <subcommand> [--user] [--force]`): `list`, `show <nome>`, `validate <nome>`, `install <url|caminho>`, `remove <nome>`, `verify <nome>`. Install writes `<nome>/.sha256` (hash of the text without BOM, recalculated the same way in `verify`); an existing one requires `--force`; source×destination overlap is rejected by physical identity (case-, 8.3-, `\\?\`-, subst-, junction-immune). A manual skill (no sidecar) fails `verify`. A package install (directory) rejects any symlink/junction instead of copying the target (#256). At load, a skill with a sidecar present and a divergent sha256 is ignored with a warn; a manual skill without a sidecar loads (#256).
- Runtime: the task `/<nome> args` (or `/project/<nome>`) resolves to the skill — the model receives the prompt with `$ARGUMENTS` substituted and the declared scripts appended. A skill's tools outside the agent's allowlist fail the run before any call (I-01); a missing/ambiguous skill likewise. Audit: `skill.loaded` {name, version, sha256, source} on invocation, `skill.installed` on install; task/prompt are never persisted (I-04).

## Example and references

- `examples/skills/commit/SKILL.md` — `astro skills install examples/skills/commit` (or copy to `$ASTRO_HOME/skills/commit/`) and invoke `/commit`.
- #55 (C1), PR #111 (C1a), PR #113 (C1b), issue #112, #468 (roots under `$ASTRO_HOME`); I-01/I-03/I-04/I-11/I-14 in `docs/invariants.md`; code in `src/skills/`.