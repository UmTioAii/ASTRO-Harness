# Spec — attachments (ADR-0026, #392)

> Summary: typed attachment model, paths/limits, image store, REPL+TUI surfaces and lifecycle, in 4 slices.
> Status: approved for implementation · Date: 2026-11-08 · Base: `main` @ `8070a98` · ADR: `0026-anexos-modelo-limites-paths.md`

## Objective

Implement ADR-0026 in full, in sequential slices. An attachment is born **only** from a human surface (`/attach`, `/paste`); never from model, tool, plugin, skill or subagent (I-01/I-02). `@path` in the editor remains a mere mention.

**Out of scope:** event bus/timeline (ADR-0020/0021 not implemented) and clipboard image (deferred by the ADR).

## Model (`src/attachments/model.ts`, pure)

```ts
type AttachmentKind = "text" | "image" | "directory";

interface Attachment {
  kind: AttachmentKind;
  path?: string;      // canonical realpath; absent only for an image rehydrated by ref
  name: string;
  sizeBytes: number;  // payload that enters the prompt
  mediaType: string;  // text/*, image/png|jpeg|webp|gif, inode/directory
  range?: { start: number; end: number };  // 1-based, text only
  ref?: string;       // opaque, persisted images only
  hash?: string;      // SHA-256 of the stored bytes, images with a ref only
}

interface LoadedAttachment extends Attachment {
  data: string;       // redacted text | base64 | listing; never persisted
}

type AttachmentMeta = Pick<Attachment, "kind" | "name" | "sizeBytes" | "mediaType" | "range" | "ref" | "hash">;
```

- `detectKind(header)`: PNG/JPEG/WEBP/GIF signature; otherwise valid UTF-8 without NUL → `text/plain`; otherwise rejected binary. SVG is text.
- `parseRange("10:40", total)`: 1-based inclusive; `10` = line 10.
- `dedupeKey()`: text/directory `realpath+range`; image/clipboard `hash`. Counts once toward the turn cap.

| Limit | Value |
|---|---|
| per attachment | 20 MiB |
| per turn | 40 MiB |
| directory | 500 entries after filters |
| image | 25 MPx, 8192 px on the longest side, 20 MiB decoded |

## Message and providers

`ChatMessage` gains two **additive** fields; `content: string` does not change (consumed by `context-guard`, `compaction/engine`, `export`, `chat/store`, `agent-session`).

```ts
interface ChatMessage {
  content: string;
  attachments?: AttachmentMeta[];  // persistable metadata
  images?: ImagePart[];            // runtime only: { mediaType, dataBase64 }
}
```

- Text and directory are materialized into `content` with the header `[attachment: <name> (lines a-b)]` (`name` is the basename, not the full path).
- Image goes into `images[]` + `attachments[]`; never into `content`.
- `openai-compat.ts`: `content: [{type:"text",text},{type:"image_url",image_url:{url:"data:<mt>;base64,<b64>"}}]`.
- `codex-oauth.ts`: `content: [{type:"input_text",text},{type:"input_image",image_url:"data:..."}]`.
- `vision` enters `CAPABILITY_KEYS` (`src/capabilities.ts`). A message with an image and a model without `capabilities.vision === true` → `vision_unsupported` before the call.
- `context-guard.ts`: fixed cost per image (`ceil(bytes/4)`), without decoding.

## Paths (`src/attachments/load.ts`)

1. expands `~`, resolves relative to the cwd;
2. `classify(realpath)` with **`artifactRoot: null`** — the root is destination/`ref`, never source;
3. `hard-block` → `attachment_hard_blocked`, no override (not even `bypass`);
4. outside the cwd (case-fold win32/darwin) → `confirmOutsideCwd(absolute realpath)`, callback injected by the surface; denied/no TTY → `attachment_outside_denied` and stops (I-19);
5. directory → non-recursive listing, 500 after filters, hidden files only with `attachments.directory.showHidden`;
6. file → header → text (range, `redactSecrets`, UTF-8; 0 bytes ok) | image (validates header; 0 bytes rejected) | binary (`attachment_unsupported_binary`);
7. validates per-attachment and per-turn limits.

`loadPastedText(text)`: clipboard without path, dedupe by hash.

**Typed errors** (`AttachmentError`): `attachment_hard_blocked`, `attachment_outside_denied`, `attachment_too_large`, `attachment_turn_too_large`, `attachment_unsupported_binary`, `attachment_image_invalid`, `attachment_artifact_missing`, `attachment_range_invalid`, `attachment_directory_too_large`, `attachment_root_invalid`. The message cites the path, never the content.

## Config (`src/config.ts`, `attachments` section)

`image.autoResize` (false), `directory.showHidden` (false), `artifactTtlDays` (7), `artifactMaxBytes` (1 GiB). `artifactRoot` **is not** a config key.

## Store and image (`src/attachments/store.ts`)

- `resolveArtifactRoot({flag, env})`: **flag > env > `join(ASTRO_HOME,"attachments")`**; `~` expanded; empty/whitespace-only env = absent; `--artifact-root` flag in `src/cli.ts`.
- `validateArtifactRoot()`: absolute after expansion; ≠ `$ASTRO_HOME`; outside the cwd/worktree/`.git`; not an ancestor/descendant of `vault.json`, `providers.json`, `trusted.json`, ledger, sessions, the cwd's `.astro`; dedicated (no state file); private (0700 POSIX / owner-only ACL on Windows).
- Layout: `session-<sha256("session\0"+id)>/` or `run-<sha256("run\0"+runId)>/`; file = SHA-256 of the bytes after `autoResize`; sidecar `meta.json` with `{ref,hash,bytes,mediaType,sessionId,lineage,createdAt}`; 0600/0700 on POSIX.
- GC: 7-day TTL by mtime, only `session-*`/`run-*` with harness metadata; never the current turn's ref nor a foreign file; at the 1 GiB ceiling **rejects the new attachment**.
- Rehydration revalidates root and SHA-256; missing/expired → typed error and stop.
- Approval per turn: one batch with path/bytes/MPx and “not redactable”; any rejection rejects the turn; without TTY it denies and stops. Audit `attachment.approved` with `ref`/hash/bytes, without content.

## Surfaces

- `/attach <path> [start:end]`; without args, lists pending; `/detach [n|all]` removes before sending; `/paste` clipboard text.
- REPL: `src/chat/commands.ts` + `src/chat/repl.ts`. TUI: `src/tui/editor.ts` + `src/tui/app.tsx`, `/attach` completion via the fuzzy from `src/tui/files.ts`; text `Ctrl+V` stays in the prompt.
- Pending attachments show name/size and clear after the turn.

## Lifecycle

`chat/store.ts` and `chat/export.ts` persist only metadata; `resume.ts`/`session-api.ts` rehydrate the image from the store and validate the hash; `doctor` shows the root realpath, the invalidity reason, TTL and last GC. Compaction discards image bytes; the metadata remains.

## Slices (4 PRs, RED before GREEN)

| Slice | Deliverable | RED |
|---|---|---|
| 1 | model + paths + limits + config | `tests/attachment-model.test.ts`, `tests/attachment-load.test.ts` |
| 2 | text end to end (REPL+TUI) | `tests/attachment-commands.test.ts`, `tests/attachment-session.test.ts` |
| 3 | image + store + providers | `tests/attachment-artifact.test.ts`, `tests/attachment-vision.test.ts` |
| 4 | resume/export/doctor/audit | `tests/attachment-resume.test.ts`, `tests/attachment-doctor.test.ts` |

## Acceptance criteria

- [ ] Attachment only via `/attach`/`/paste`; `@path` does not read.
- [ ] Hard-block without override; outside the cwd requires confirmation; without TTY it denies and stops.
- [ ] Limits of 20/40 MiB, 500 entries, 25 MPx/8192 px enforced with a typed error.
- [ ] Text redacted before entering the prompt.
- [ ] Image only on a model with `capabilities.vision`; correct wire on both providers.
- [ ] Store: flag>env>default, validated root, verified hash, TTL/GC, 1 GiB ceiling.
- [ ] Image approval per turn, one per batch, audit without content.
- [ ] Resume rehydrates and fails typed if missing/expired; `doctor` reports it.
- [ ] Store/export/ledger metadata only; no secret in log/error/prompt (I-03).
- [ ] `bun test` and `bun run typecheck` green on each slice.
