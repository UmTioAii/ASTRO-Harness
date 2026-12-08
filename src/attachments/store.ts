/** Artifact store de anexos de imagem (ADR-0026, #392): raiz validada, hash e GC. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { ARTIFACT_KEY_PATTERN, ARTIFACT_REF_PATTERN, SHA256_HEX } from "../internal-ids";
import { canonicalize, isWithin } from "../tools/paths";
import { defaultCheckPrivate, hardenWindowsAcl, type WindowsAcl, windowsAclIsPrivate } from "./acl";
import { AttachmentError, MAX_ATTACHMENT_BYTES } from "./model";

export interface ResolveArtifactRootInput {
  /** `--artifact-root` (maior precedência). */
  flag?: string | undefined;
  env?: NodeJS.ProcessEnv;
  astroHome: string;
}

export interface ArtifactValidationContext {
  cwd: string;
  astroHome: string;
  protectedPaths?: readonly string[];
  /** Checagem de privacidade injetável (teste); ausente usa modo/ACL da plataforma. */
  checkPrivate?: (path: string) => boolean;
  /** Endurecimento win32 injetável (teste); ausente usa `hardenWindowsAcl`. Nunca via env. */
  hardenPrivate?: (path: string) => WindowsAcl;
}

export interface ArtifactOwner {
  sessionId?: string;
  runId: string;
  /** Linhagem de sessões retomadas (ADR-0010). */
  lineage?: readonly string[];
}

export interface ArtifactStoreOptions extends ArtifactValidationContext {
  ttlDays?: number;
  maxBytes?: number;
  now?: () => number;
}

export interface StoredArtifact {
  ref: string;
  hash: string;
  bytes: number;
}

export interface ArtifactMeta {
  schema: "artifact/v1";
  ref: string;
  hash: string;
  bytes: number;
  mediaType: string;
  sessionId?: string;
  runId: string;
  lineage?: readonly string[];
  createdAt: string;
}

/** Marcador do último GC (escrito em `gc.json`; lido pelo doctor). */
export interface GcMarker {
  at: string;
  removed: number;
}

const GC_FILE = "gc.json";
const DEFAULT_TTL_DAYS = 7;
const DEFAULT_MAX_BYTES = 1024 ** 3;

/** Ausente de verdade: só ENOENT/ENOTDIR vira `attachment_artifact_missing`. */
function isMissingFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Marcador de GC puro e read-only; ausente/inválido é `undefined`, nunca cria a raiz. */
export function readGcMarker(root: string): GcMarker | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(root, GC_FILE), "utf8")) as Partial<GcMarker>;
    if (typeof raw.at !== "string" || Number.isNaN(Date.parse(raw.at))) return undefined;
    if (typeof raw.removed !== "number" || !Number.isInteger(raw.removed) || raw.removed < 0) return undefined;
    return { at: raw.at, removed: raw.removed };
  } catch {
    return undefined;
  }
}

function fold(path: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
}

function expandHome(input: string): string {
  const match = /^~([^\\/]*)([\\/][\s\S]*)?$/.exec(input);
  if (!match) return input;
  if (match[1] === "") return match[2] ? join(homedir(), match[2].slice(1)) : homedir();
  const info = userInfo();
  if (match[1] !== info.username) return input; // `~outro` não resolve; validação rejeita relativo
  return join(info.homedir, match[2]?.slice(1) ?? "");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Raiz efetiva: flag > env (vazio/só espaços = ausente) > `$ASTRO_HOME/attachments`. */
export function resolveArtifactRoot(input: ResolveArtifactRootInput): string {
  const flag = input.flag?.trim();
  if (flag !== undefined && flag !== "") return expandHome(flag);
  const env = input.env?.ASTRO_ARTIFACT_ROOT?.trim();
  if (env !== undefined && env !== "") return expandHome(env);
  return join(input.astroHome, "attachments");
}

/** Privacidade default: 0700 no POSIX; DACL owner-only no Windows (ver `./acl`). */

/** Validates the root before any write/rehydration; fails typed, never relaxes. */
export function validateArtifactRoot(root: string, context: ArtifactValidationContext): void {
  const expanded = expandHome(root);
  if (!isAbsolute(expanded)) {
    throw new AttachmentError("attachment_root_invalid", `artifact root must be absolute: ${root}`);
  }
  const real = canonicalize(expanded);
  const astroHome = canonicalize(context.astroHome);
  const cwd = canonicalize(context.cwd);
  const folded = fold(real);

  if (folded === fold(astroHome)) {
    throw new AttachmentError("attachment_root_invalid", "artifact root cannot be ASTRO_HOME itself");
  }
  if (isWithin(fold(cwd), folded) || isWithin(folded, fold(cwd))) {
    throw new AttachmentError("attachment_root_invalid", `artifact root must be outside the cwd: ${real}`);
  }
  if (existsSync(join(real, ".git"))) {
    throw new AttachmentError("attachment_root_invalid", `artifact root cannot be a git worktree: ${real}`);
  }
  const statePaths = [
    join(astroHome, "vault.json"),
    join(astroHome, "providers.json"),
    join(astroHome, "trusted.json"),
    join(astroHome, "state.json"),
    join(astroHome, "tui.json"),
    join(astroHome, "skills"),
    join(astroHome, "projects"),
    join(astroHome, "sessions"),
    join(astroHome, "ledger.jsonl"),
    join(astroHome, "audit.jsonl"),
    join(cwd, ".astro"),
    join(cwd, ".git"),
    ...(context.protectedPaths ?? []).map((path) => (isAbsolute(path) ? path : join(cwd, path))),
  ];
  if (statePaths.some((path) => isWithin(fold(canonicalize(path)), folded) || isWithin(folded, fold(canonicalize(path))))) {
    throw new AttachmentError("attachment_root_invalid", `artifact root conflicts with harness state: ${real}`);
  }
  const checkPrivate = context.checkPrivate ?? defaultCheckPrivate;
  if (!checkPrivate(real)) {
    throw new AttachmentError("attachment_root_invalid", `artifact root must be private (0700/ACL): ${real}`);
  }
}

function ownerKey(owner: ArtifactOwner): string {
  return owner.sessionId === undefined
    ? `run-${sha256(Buffer.from(`run\u0000${owner.runId}`, "utf8"))}`
    : `session-${sha256(Buffer.from(`session\u0000${owner.sessionId}`, "utf8"))}`;
}

/** Artifact store: validates the root on construction and revalidates every ref on read. */
export class ArtifactStore {
  readonly root: string;
  readonly #context: ArtifactValidationContext;
  readonly #ttlMs: number;
  readonly #maxBytes: number;
  readonly #now: () => number;

  constructor(root: string, options: ArtifactStoreOptions) {
    const { cwd, astroHome, protectedPaths, checkPrivate, hardenPrivate } = options;
    this.#context = {
      cwd,
      astroHome,
      ...(protectedPaths === undefined ? {} : { protectedPaths }),
      ...(checkPrivate === undefined ? {} : { checkPrivate }),
      ...(hardenPrivate === undefined ? {} : { hardenPrivate }),
    };
    try {
      const target = canonicalize(expandHome(root));
      const existed = existsSync(target);
      validateArtifactRoot(root, this.#context);
      this.root = target;
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      // A newly created root inherits the parent ACL: harden and revalidate on every
      // platform, closing the TOCTOU between the pre-check ENOENT and the mkdir. A
      // pre-existing root already passed the pre-check.
      if (!existed) {
        if (process.platform === "win32") {
          const harden = this.#context.hardenPrivate ?? hardenWindowsAcl;
          let acl: WindowsAcl;
          try {
            acl = harden(this.root);
          } catch {
            this.#invalidRoot();
          }
          if (!windowsAclIsPrivate(acl.sddl, acl.userSid)) this.#invalidRoot();
        }
        const checkPrivate = this.#context.checkPrivate ?? defaultCheckPrivate;
        if (!checkPrivate(this.root)) this.#invalidRoot();
      }
    } catch (error) {
      throw error instanceof AttachmentError ? error : new AttachmentError("attachment_root_invalid", `could not prepare the artifact root: ${error instanceof Error ? error.message : String(error)}`, root);
    }
    this.#ttlMs = (options.ttlDays ?? DEFAULT_TTL_DAYS) * 24 * 60 * 60 * 1000;
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.#now = options.now ?? Date.now;
  }

  /** Root created but unsafe: removes the empty directory (best effort) and fails typed. */
  #invalidRoot(): never {
    try { rmdirSync(this.root); } catch { /* empty; best effort */ }
    throw new AttachmentError("attachment_root_invalid", `artifact root must be private (0700/ACL): ${this.root}`);
  }

  /** Bytes já usados por artefatos do harness. */
  usageBytes(): number {
    let total = 0;
    for (const key of this.#keys()) {
      for (const name of readdirSync(join(this.root, key))) {
        if (!SHA256_HEX.test(name)) continue;
        total += statSync(join(this.root, key, name)).size;
      }
    }
    return total;
  }

  /** Writes the bytes and the metadata; refuses above the store ceiling. Idempotent by hash. */
  save(owner: ArtifactOwner, bytes: Uint8Array, mediaType: string): StoredArtifact {
    const key = ownerKey(owner);
    const hash = sha256(bytes);
    const dir = join(this.root, key);
    const path = join(dir, hash);
    const metaPath = join(dir, `${hash}.json`);
    const ref = `${key}/${hash}`;
    const bytesExist = existsSync(path);
    if (bytesExist && existsSync(metaPath)) return { ref, hash, bytes: bytes.length };
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentError("attachment_too_large", `artifact exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
    }
    if (!bytesExist && this.usageBytes() + bytes.length > this.#maxBytes) {
      throw new AttachmentError("attachment_too_large", `artifact store reached the ${this.#maxBytes}-byte ceiling`);
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!bytesExist) this.#writeAtomic(path, bytes);
    const meta: ArtifactMeta = {
      schema: "artifact/v1",
      ref,
      hash,
      bytes: bytes.length,
      mediaType,
      ...(owner.sessionId === undefined ? {} : { sessionId: owner.sessionId }),
      runId: owner.runId,
      ...(owner.lineage === undefined ? {} : { lineage: owner.lineage }),
      createdAt: new Date(this.#now()).toISOString(),
    };
    this.#writeAtomic(metaPath, JSON.stringify(meta));
    return { ref, hash, bytes: bytes.length };
  }

  /** Reads and validates the artifact metadata; missing or tampered ref/sidecar fails typed. */
  meta(ref: string): ArtifactMeta {
    if (!ARTIFACT_REF_PATTERN.test(ref)) {
      throw new AttachmentError("attachment_image_invalid", `invalid artifact ref: ${ref}`);
    }
    const [key, hash] = ref.split("/") as [string, string];
    const path = join(this.root, key, `${hash}.json`);
    const rel = relative(this.root, path);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new AttachmentError("attachment_image_invalid", `ref outside the artifact root: ${ref}`);
    }
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if (isMissingFile(error)) {
        throw new AttachmentError("attachment_artifact_missing", `missing metadata: ${ref}`);
      }
      throw new AttachmentError("attachment_image_invalid", `unreadable metadata: ${ref}`);
    }
    let meta: ArtifactMeta;
    try {
      meta = JSON.parse(raw) as ArtifactMeta;
    } catch {
      throw new AttachmentError("attachment_image_invalid", `unreadable metadata: ${ref}`);
    }
    if (
      meta === null || typeof meta !== "object" || meta.schema !== "artifact/v1" ||
      meta.ref !== ref || meta.hash !== hash || typeof meta.mediaType !== "string" ||
      typeof meta.bytes !== "number" || !Number.isFinite(meta.bytes) || meta.bytes < 0 ||
      typeof meta.runId !== "string" || typeof meta.createdAt !== "string" ||
      (meta.sessionId !== undefined && typeof meta.sessionId !== "string") ||
      (meta.lineage !== undefined && (!Array.isArray(meta.lineage) ||
        meta.lineage.some((id) => typeof id !== "string" || !/^[A-Za-z0-9-]+$/.test(id))))
    ) {
      throw new AttachmentError("attachment_image_invalid", `tampered metadata: ${ref}`);
    }
    return meta;
  }

  /** Marcador do último GC; ausente/inválido é `undefined`. */
  lastGc(): GcMarker | undefined {
    return readGcMarker(this.root);
  }

  /** Reads and validates the hash; a missing/tampered ref fails typed. */
  read(ref: string): Uint8Array {
    if (!ARTIFACT_REF_PATTERN.test(ref)) {
      throw new AttachmentError("attachment_image_invalid", `invalid artifact ref: ${ref}`);
    }
    const [key, hash] = ref.split("/") as [string, string];
    const path = join(this.root, key, hash);
    const rel = relative(this.root, path);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new AttachmentError("attachment_image_invalid", `ref outside the artifact root: ${ref}`);
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(readFileSync(path));
    } catch (error) {
      if (isMissingFile(error)) {
        throw new AttachmentError("attachment_artifact_missing", `artifact missing or expired: ${ref}`);
      }
      throw new AttachmentError("attachment_image_invalid", `unreadable artifact: ${ref}`);
    }
    if (sha256(bytes) !== hash) {
      throw new AttachmentError("attachment_image_invalid", `artifact hash mismatch: ${ref}`);
    }
    return bytes;
  }

  /** Remove artefatos expirados do harness; nunca o ref atual nem arquivo alheio. */
  gc(currentRefs: readonly string[] = []): string[] {
    const keep = new Set(currentRefs);
    const removed: string[] = [];
    const cutoff = this.#now() - this.#ttlMs;
    for (const key of this.#keys()) {
      const dir = join(this.root, key);
      for (const name of readdirSync(dir)) {
        if (!SHA256_HEX.test(name)) continue;
        const ref = `${key}/${name}`;
        if (keep.has(ref)) continue;
        const metaPath = join(dir, `${name}.json`);
        let meta: Partial<ArtifactMeta>;
        try {
          meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<ArtifactMeta>;
        } catch {
          continue; // sem metadado do harness: não é nosso
        }
        if (meta.schema !== "artifact/v1" || meta.ref !== ref) continue;
        if (statSync(join(dir, name)).mtimeMs >= cutoff) continue;
        unlinkSync(join(dir, name));
        unlinkSync(metaPath);
        removed.push(ref);
      }
    }
    this.#writeAtomic(
      join(this.root, GC_FILE),
      JSON.stringify({ at: new Date(this.#now()).toISOString(), removed: removed.length }),
    );
    return removed;
  }

  /** Escrita atômica do harness: tmp exclusivo + rename; limpa o tmp em erro. */
  #writeAtomic(path: string, data: string | Uint8Array): void {
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* melhor esforço */ }
      throw error;
    }
  }

  #keys(): string[] {
    try {
      return readdirSync(this.root).filter((name) => ARTIFACT_KEY_PATTERN.test(name));
    } catch {
      return [];
    }
  }
}
