# ADR-0027: security — path classes, hard-block, redaction and sandbox

- Status: accepted
- Date: 2026-11-05
- Issue: #384
- Related decisions: ADR-0019, ADR-0023, ADR-0026, ADR-0031, I-01, I-03, I-11
- Superseded by ADR-0038 (#714) in the command path-token clause only: hard-block path tokens inside a `run_command` command are an askable prompt in `ask`/`allow-edits` (a free pass in `bypass`); the immutable hard-block for file tools stays final in all modes.
- Amendment: `tools.run_command.sandbox: "auto"` (#474, ADR-0031) was the default — Docker when available, otherwise host with per-command approval; amended by ADR-0034/#599: `"auto"`/absent now means `host` with per-command approval, `true`/`"docker"` still requires Docker (`sandbox_required_for_shell` without a Docker binary) and `false` = `off`.

## Context

The current classifier (`src/permissions.ts`) covers `.astro`/`.git`, critical names and secret patterns, but the permission matrix still releases `read_critical`/`critical_write` in `bypass`; `redactSecrets` covers known prefixes/env, not entropy; `run_command` truncates before redacting; and the sandbox does not mount the hard-block. ADR-0026 depends on this one to implement attachment reads with a safe path. Redaction is defense in layers, never coverage: a pattern list does not replace a path block.

## Decision

**Classes and precedence.** `hard-block > sensitive > normal`, on the `realpath`, with case-folding on win32/darwin and `~` expanded; symlink resolved first. Overlap between the default lists is resolved by precedence. A **literal** allowlist entry (no glob) or any `allow-critical` entry that overlaps the immutable tier is rejected with `allow_invalid`, and the CLI exits before starting the run. A **glob** match in a hard-block tier invalidates the whole `allow-sensitive` entry, which is ignored (fail-closed) with a warning and audit, without aborting; the same applies to a nonexistent literal at load.

- **Immutable hard-block (no override):** `.env` and `.env.*` except the templates named below; `.ssh/`; `id_rsa`; `id_ed25519`; `*.pem`; `*.key`; `.aws/credentials`; `.gnupg/`; `.kube/config`; `$ASTRO_HOME/keys/`; `vault.json`; `auth.json`; `astro.config.json`; `~/.netrc`; `~/.npmrc`; `~/.docker/config.json`; `~/.config/gh/hosts.yml`; `*.p12`; `*.pfx`; `*.jks`; `*.kdbx`; the cwd's `.astro`; `.git`; `protectedPaths`; all of `$ASTRO_HOME` outside the `artifactRoot`. No tool reads, writes, lists content or diffs them; valid in **all** modes, `bypass` included. A denial cites the path and class, never the content.
- **Configurable hard-block (default, releasable by exact path):** paths matching `CRITICAL_PATH_PATTERN` (`src/permissions.ts`, referenced by symbol, regex not transcribed here) and not in the immutable tier. The pattern covers the term embedded in the name (`mysecret.txt`, `apikey.txt`) with a non-letter boundary, so `keyboard`/`monkey`/`tokenizer` stay out. Hard-blocked by default; only `allow-critical` reclassifies them.
- **sensitive:** `.env.example` and names ending in `.env.example`, `.example`, `.sample`, `.template` or `.dist`, plus what the user declares in `allow-sensitive`. Output always redacted by patterns + entropy; never verbatim.
- **normal:** no class gate; pattern redaction still applies to all output and diffs (below).

**Single exemption (ADR-0026).** The validated `artifactRoot` is the only subtree exempt from the hard-block, only as an artifact destination and read by revalidated `ref` (hash, session/lineage, root revalidated); never a source for `/attach`/`/paste`, `read_file` or shell. The root regime (dedication, permissions, TTL/GC, revalidation) is owned by ADR-0026; here only the exemption and the segment comparison on the realpath (`isWithin`/`relative` without `..`, never `startsWith`).

**Release.** `allow-sensitive` (globs, up to 64 entries) and `allow-critical --i-understand` (absolute file realpath, no directory, basename or glob, up to 64 entries; `--i-understand` required on every invocation) come **only from CLI flags**; there is no security config file in this version (versioning in ADR-0028). `allow-sensitive` only promotes to sensitive and never releases a hard-block. `allow-critical` is evaluated before classification, only on the configurable tier; an invalid entry (format, limit, directory, glob) or one matching the immutable tier fails `allow_invalid`, and the CLI exits before the run; an entry that does not match the configurable tier is ignored with a warning. A released path becomes `normal` (patterns only, no entropy). Each release emits `security.allowlist_applied` at load (entry and result) and per match (resolved realpath and class), with the rule's fixed reason and origin (flag), no secret.

**Redaction.** Applies to **all** output and **all** diffs: `read_file` applies patterns always and patterns + entropy in sensitive (`security.entropyThreshold`, user flag/env, never from the project config); entropy is best-effort and, when inconclusive, the read is **denied** (fail-closed), never returned unredacted; `run_command` redacts stdout/stderr **before** truncation, uses only patterns (entropy in shell false-positives on hash/UUID/base64) and stores the already-redacted `output-limit` artifact; `grep`, `lsp`, web, tool output and compaction redact before context/prompt/summary. Writes to sensitive follow the matrix as `critical_write` (approval outside `bypass`) and the diff comes out redacted. A secret never reaches context, log, audit, ledger or memory (I-03). The non-redactable image exception is I-03's only one and follows ADR-0026.

**Diffs.** hard-block (immutable and configurable): no content; the timeline records `[critical file changed — content omitted]` with the path and tool call on the denied attempt. Sensitive: line-by-line redacted diff. Normal: pattern-redacted.

**Shell and sandbox.** Shell requires a sandbox (I-11). The image carries **only** the toolchain (`bun`, `tsc`) and dependencies installed from `package.json`/lockfile — **never** project code nor any hard-block item; the code comes from the cwd bind, the `.dockerignore` mirrors the hard-block list and a CI test proves no copy in the image (build pinned by digest, reported in `doctor`). The container runs with `--tmpfs /tmp` and a writable cache/HOME so `bun test` and `bun run typecheck` work as today. For each hard-block item **inside the cwd** (recursive, any depth, submodules included), the sandbox mounts a mask according to `stat` — a file becomes an empty `ro` file, a directory an empty `ro` tree — and re-evaluates the cwd on every execution; an item created after start stays out of the mount (the sources are empty, so there is no pre-existing content to leak). `.git` is masked the same way (file in a worktree, tree in a repo): **git does not run in the sandbox**, not even for reads, and the worktree gitdir is not mounted; worktrees and commits are the user's on the host. The `artifactRoot` is masked wherever it is (never a shell source). Items outside the cwd (`~/.ssh`, `.aws`, `$ASTRO_HOME/keys`) are not mounted; the hard-block holds at dispatch and `doctor` declares the missing mount. The mask sources are created by the harness with 0700 on POSIX or owner-only ACL on Windows, outside the cwd and the `artifactRoot`, and removed at the end of each execution, including on failure and timeout. The substring scan covers all hard-block items and is defense in depth/UX, never the boundary. With `sandbox: false`, `run_command` **does not execute** (`sandbox_required_for_shell`, I-19); the file tools keep hard-block + redaction, and the boot/banner warns.

**Errors.** `path_hard_blocked`, `allow_invalid`, `sandbox_required_for_shell` — typed classes (owned by `src/permissions.ts`/`src/tools/`), message in Portuguese: path relative inside the cwd, `<fora do cwd>` ("outside cwd") for an external path — the placeholder is a live code literal in `src/permissions.ts:500,508`, kept verbatim — the raw input when there is no realpath (glob/directory/relative), and the mode in `sandbox_required_for_shell`; never echoes content.

## Consequences

- Gain: explicit classes, a block that no mode can bypass and redaction on all output; ADR-0026 unblocked.
- Cost: with `sandbox: false` there is no shell and the agent does not run git (worktree/commit are the user's); toolchain image with a supply chain; lists/entropy in the config; sandbox mounts; POSIX/Windows tests.
- Invariants affected: I-03 (owns the text), I-11 (path/sandbox), I-01 (allowlist); I-19 (graceful stop) on refusals.

## Rejected alternatives

- Redaction as coverage: does not detect a secret with no known pattern.
- `allow-critical` removing the immutable hard-block: turns a cloned config into a bypass.
- A git gate inside the sandbox: flags, hooks and the worktree gitdir reopen content reads.
- Entropy in `run_command`: false positives on hash/UUID/base64.
- Mount only, without a dispatch hard-block: files outside the container escape.
- Keeping `bypass` reading a critical path: the mode becomes an I-03 bypass.
