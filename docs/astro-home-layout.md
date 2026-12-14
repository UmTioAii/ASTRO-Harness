# State layout in `$ASTRO_HOME`

Skills, sessions and TUI state live in `$ASTRO_HOME` (#468, S2 of #401); the project key is the path, with a hash only above the ceiling.

| Covers | Does not cover |
|---|---|
| Skill roots, sessions per project, theme, project key and what stays in the project's `.astro/` | Config precedence (`docs/adr/0029-config-global-home.md`), skill format (`docs/skills.md`), first run (#469) |

## Layout

`$ASTRO_HOME` is `ASTRO_HOME` when set, otherwise `~/.astro` (`src/astro-home.ts`). A relative value resolves against the process cwd, so every state path is absolute.

| Path | Content | Owner |
|---|---|---|
| `$ASTRO_HOME/skills/<nome>/` | user skill (`user/<nome>`) | `skills` CLI, loader |
| `$ASTRO_HOME/projects/<chave>/skills/<nome>/` | project skill (`project/<nome>`) | `skills` CLI, loader |
| `$ASTRO_HOME/projects/<chave>/sessions.db` | SQLite session store of the project | `/sessions`, `/resume`, auto-save |
| `$ASTRO_HOME/projects/<chave>/sessions/` | v1 JSON that the SQLite imports and reconciles | `src/chat/session-api.ts` |
| `$ASTRO_HOME/tui.json` | TUI global preferences + last used `lastModel`/`lastProvider` (user state, #1027) | user edits; the TUI writes only `lastModel`/`lastProvider` |
| `$ASTRO_HOME/projects/<chave>/tui.json` | project override (theme, favorites, recents, verbosity, tint) | only the TUI writes |

- Private state: directory 0700 and file 0600 (POSIX) where the content is state; on Windows the profile's inherited ACL applies.
- `$ASTRO_HOME` is hard-blocked outside the `artifactRoot` (ADR-0027): tools, shell and attachments stay without access to these roots.
- Nothing is created outside `$ASTRO_HOME` because of this layout, and no legacy file is removed. See "Migration" below.

## Project key

`projectKey(projectPath)` (`src/home-layout.ts`) is the canonical path, escaped byte by byte:

| Step | Rule |
|---|---|
| absolute | `resolve(path)` |
| separator | `\` becomes `/` only on win32 (where `\` is a separator); on POSIX `\` is a literal character |
| case | folded on `win32` and `darwin` (`foldPathCase`, the same rule as `src/path-class.ts`); preserved elsewhere |
| `/` (separator) | `_s` |
| `[A-Za-z0-9.-]` | the character itself |
| anything else (including `_`) | `_x<hex>` per UTF-8 byte, always two digits |

The escape is injective — `_s` and `_x..` never collide, and the hex has fixed width —, so `/a/b`, `/a_b`, `/\x01f` and `/\x1f` land in distinct keys: two projects never share a directory. Case folding tracks the filesystem: on APFS/NTFS the same directory typed with another case is the same project (otherwise sessions and skills would "disappear"); on Linux, `/A` and `/a` remain distinct projects.

Above `PROJECT_KEY_MAX_BYTES` (120 bytes, below the 255 limit of a directory name) the key becomes `sha256-<32 hex>` of the canonical path. The cut is exact: at the ceiling it is still the readable path, one byte above it is already a hash. Deterministic and stable across runs.

## Theme and precedence

`loadTuiConfig(cwd)` merges layers: project override > `$ASTRO_HOME/tui.json` > default (`dark`). Each field wins on its own; a list present in the project — including an empty one — replaces the global one, so favorites can be cleared in a project. Exception (#1027): `lastModel`/`lastProvider` are global user state, so the **global** layer wins for them and a project-layer value is only a legacy fallback. An absent, invalid file or one escaping `$ASTRO_HOME` via a link counts as empty (tolerant read); on write, the guard runs before any `mkdir` and a target that escapes is refused (`state path outside $ASTRO_HOME` — live message, I-11) without leaving a directory outside the home. The write splits by field: `lastModel`/`lastProvider` are merged into the global file (other global fields are preserved, project values are never copied), every other field records only the project layer.

## Scope and permissions

- Every state root is validated against the canonical `$ASTRO_HOME` before creating anything: `ensureDirInside` checks the deepest existing ancestor, creates with `0700` and checks again; a pre-existing junction in `projects/<chave>` or in `sessions/` is refused (`isInsideHome`), and the legacy-copy purge deletes nothing outside the home.
- `SessionApi`, `saveTuiConfig` and skill installation share the same helpers (`ensureAstroHome`/`ensureDirInside`/`ensurePrivateDir`), so home, `projects/`, the project key and the skill root are born `0700` (state files `0600` on POSIX).

## What stays in the project's `.astro/`

The cwd's `.astro/` is the project layer and is not moved: `ledger`/`audit` (defaults `paths.*`), the project's `memory.md`, `compaction/`, `exports/`, `outputs/` and the `loop-guard` checkpoints (ADR-0010), which stay in `<cwd>/.astro/sessions/<run>/<agent>/`. None of them starts living in `$ASTRO_HOME` in this slice.

## Migration

Nothing is migrated, copied or deleted (#468, out of scope). By legacy path:

| Location | After #468 |
|---|---|
| `~/.astro/skills` | stays the user's skill root while `ASTRO_HOME` is not set (it is the same `$ASTRO_HOME/skills` of the default); with `ASTRO_HOME` set, the root becomes the new home's and the old one is not read |
| `<cwd>/.astro/skills` | no longer read (the project root is the key under `$ASTRO_HOME`); the directory stays intact |
| `<cwd>/.astro/sessions.db` | no longer read or written; the file stays intact |
| `<cwd>/.astro/sessions/` | stays the `loop-guard` checkpoint store (ADR-0010) and **cannot be deleted**; the session v1 JSON that lived here is no longer imported |
| `<cwd>/.astro/tui.json` | no longer read or written; the file stays intact |

The absence of creation at first run is #469.
