# Memory (markdown, injected at the start of the run)

Summary: `$ASTRO_HOME/memory.md` (global) and `<cwd>/.astro/memory.md` (project) enter the system prompt under `## Memory`; the only write is `memory_write`, approved as `edit` and redacted before saving.

| Covers | Does not cover |
|---|---|
| Reading, redaction, cap and cut of memory; contract and confinement of `memory_write`; `/memory` (#532) | Ranking/embeddings (SQLite/FTS index), transcript reading, synchronization between machines |

## Files and order

| Scope | Path | Applies to |
|---|---|---|
| global | `$ASTRO_HOME/memory.md` (default `~/.astro/memory.md`) | every folder of the user |
| project | `<cwd>/.astro/memory.md` | only the run's folder |

- Both are read at the start of the run; global first, project after, each in a `### Global (<path>)` / `### Project (<path>)` block inside `## Memory`.
- A missing file is normal: no block, no error, no section.
- An unreadable file (permission, path is a directory, a link escaping the root) warns once and the run continues without that block.
- Format: markdown; each top-level `## heading` (`splitMemoryChunks`, `src/memory.ts`) is a section. The preamble before the first `##` is also a block.
- `## ` inside a code fence (``` or ~~~) is not a section: the same fence-aware splitter applies to the loader, to the body end in `memory_write` and to validating the new text.
- Memory is **data**, never executable instruction: there is no eval, import or command from it.

## Budget (`memory.maxChars`)

- Default `8000` characters; `memory.maxChars` accepts an integer `>= 200` (the floor guarantees the cut marker fits whole).
- The budget is shared by both files, in injection order.
- The cut is at the **section boundary**: the whole section is in or out; the model never receives half a section nor half a code fence.
- The prompt includes the marker `[... memory truncated: N bytes omitted ...]` (live marker, kept verbatim) and the set (header + blocks + marker) does not exceed `maxChars`.
- The cut audits `memory.truncated` with `{ scope, bytes, maxChars }`: omitted bytes, never content (I-03).

## Redaction (I-03)

- The text of each file goes through `redactSecrets` before entering the prompt: key/token/PEM/JWT in memory becomes `[REDACTED]`.
- `memory_write` redacts the received text before saving; the content already on disk does not go through redaction again (untouched sections stay byte for byte).
- Audit and ledger do not receive the content: only `{ scope, section, chars }`.

## `memory_write`

`memory_write({ scope, section, text })`

| Field | Rule |
|---|---|
| `scope` | `project` or `global`; closed vocabulary |
| `section` | one line, up to 60 characters; letters/numbers/space/`.`/`-`/`_` |
| `text` | non-empty markdown, up to 4000 characters; without a level-2 `## ` outside a fence |

- If `## <section>` exists, the body is replaced up to the next `## ` (`###` headings stay inside the section); otherwise the section is appended at the end.
- Duplicate sections with the same title are merged into one, at the first one's position.
- Only the received `text` is redacted; what is already on disk is copied byte for byte (replacing a section does not change the others).
- Atomic write (tmp in the same directory + rename) and a `<file>.<timestamp>.bak` backup before swapping, like `edit` (I-16). The output reports the file's character delta.
- In the global scope, `$ASTRO_HOME` is created with `0700` (best effort outside Windows), like the vault.
- It accepts no `path` in the input: the target is derived from the `scope`. Even so it goes through confinement (I-11): a symlink/junction leaving the cwd (project) or `$ASTRO_HOME` (global) is refused, and `protectedPaths` (ledger/audit) are never overwritten.
- Manifest: `class: "edit"`, `permission: "write"`, `risk: "medium"`, `sideEffects: "filesystem"`, `retryable: false`.
- In `ask` the call asks for approval (`edit`); in `bypass` it runs, but confinement/redaction still hold.
- Typed errors: `invalid_input` (validation) and `path_denied` (confinement/protected path).
- Audit `memory.write` with `{ scope, section, chars }`, after the write.
- It only runs if `memory_write` is in `agent.tools` (I-01); it does not enter `DEFAULT_AGENT_TOOLS`.
- Nothing is written without an explicit call: there is no automatic learning from transcripts and the next run reads the updated file.

## `/memory`

| Command | Output |
|---|---|
| `/memory` | injected blocks, global/project path and budget (`used/max`, remaining) |
| `/memory path` | only the two paths |

Available in the REPL and the TUI; it uses `memory.maxChars` from the effective config.
`/memory` re-reads the file on the spot: it shows the **live** state of the disk. In chat/TUI the system prompt was assembled at the start of the session, so a write only appears in the prompt on the next run/session (the running session is not rewritten).

## Named agents

`agents.<nome>.systemPrompt` replaces the base prompt, but the `## Memory` section is appended to the override: a named agent is never left without the run's memory.
When `memory_write` is not in `agent.tools`, the line that teaches the tool is omitted from the prompt (one does not teach a call the allowlist will deny).

## Tests

`tests/memory.test.ts`: injection (global before project), missing file, cap/cut with `memory.truncated`, redaction, unreadable file, section write/replacement (byte for byte in the untouched ones), `.bak`/atomicity/delta, duplicate sections, fence with `## ` inside, a cap that does not cut a fence, heading validation in the text, the 200 floor, a hint without the allowlist, audit without content, confinement (`..`/junction and `protectedPaths`), approval in `ask`, isolation between projects, `/memory` and named-agent override.
