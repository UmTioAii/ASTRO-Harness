/**
 * Cofre local de credenciais (ADR-0019, #311, I-03): `~/.astro/vault.json`
 * (`ASTRO_HOME` sobrescreve), dir 0700, arquivo 0600, escrita atômica.
 * Windows: DPAPI via PowerShell (segredo só por env do filho); fora: "plain"
 * 0600 com aviso. O segredo nunca vai para log/audit/erro/prompt.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, win32 } from "node:path";
import { astroHomePath } from "./astro-home";
import { withFileLock } from "./file-lock";
import { isVaultId, looksLikeSecret } from "./secrets";

export type VaultScheme = "dpapi" | "plain";

export interface VaultCredential {
  /** `cred-<uuid>`; nunca vai para path de arquivo. */
  id: string;
  providerId: string;
  /** Metadado em claro; com cara de segredo é recusado (I-03). */
  label: string;
  scheme: VaultScheme;
  /** dpapi: blob base64; plain: valor em claro. Nunca logado (I-03). */
  secret: string;
  /**
   * Opaque random revision (PL-3): set on create/rotate with `randomUUID`,
   * never a hash of the secret. Absent on legacy entries until first rotation.
   */
  revision?: string;
  createdAt: string;
  lastUsedAt: string;
  active: boolean;
}

// Public view without secret or revision (listing/TUI); the value exists only in memory (I-03).
export type VaultPublic = Omit<VaultCredential, "secret" | "revision">;

/** Revision marker for legacy entries persisted before PL-3; changes on first rotation. */
export const VAULT_LEGACY_REVISION = "legacy";

/**
 * Typed conflict when a rollback's expected vault state changed externally (PL-5, #668).
 * The message is static: it never carries a secret, ID or revision (I-03).
 */
export class VaultRollbackConflictError extends Error {
  readonly code = "vault_rollback_conflict";
  constructor() {
    super("vault rollback conflict: the credential state changed since the transaction");
    this.name = "VaultRollbackConflictError";
  }
}

/** Exact state a transaction captured at create time, consumed by `Vault.rollbackCreated`. */
export interface VaultRollbackState {
  providerId: string;
  /** Transaction-created credential: deleted only if ID, opaque revision and active state match. */
  created: { id: string; revision: string };
  /** Previous active credential at transaction time: restored only if ID/revision match and it is still inactive. */
  previous?: { id: string; revision: string };
}

export interface VaultStore {
  version: 1;
  credentials: VaultCredential[];
}

/** DPAPI shells out to PowerShell; a cold start can exceed the 1s file-lock default. */
export const VAULT_LOCK_TIMEOUT_MS = 60_000;

export function vaultPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(astroHomePath(env), "vault.json");
}

export function defaultScheme(platform: NodeJS.Platform = process.platform): VaultScheme {
  return platform === "win32" ? "dpapi" : "plain";
}

export interface VaultBackend {
  scheme: VaultScheme;
  protect(secret: string): string;
  unprotect(stored: string): string;
}

function dpapiEntropy(): string {
  const user = process.env.USERNAME ?? process.env.USER ?? "unknown";
  return `astro:${user}`;
}

// Segredo só por env (ASTRO_VAULT_*); PS 5.1 usa assembly System.Security, pwsh 7 o próprio.
const DPAPI_LOAD =
  "try { Add-Type -AssemblyName System.Security.Cryptography.ProtectedData -ErrorAction Stop } " +
  "catch { Add-Type -AssemblyName System.Security };";
const DPAPI_PROTECT_SCRIPT =
  DPAPI_LOAD +
  "[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect(" +
  "[System.Text.Encoding]::UTF8.GetBytes($env:ASTRO_VAULT_SECRET), " +
  "[System.Text.Encoding]::UTF8.GetBytes($env:ASTRO_VAULT_ENTROPY), " +
  "[System.Security.Cryptography.DataProtectionScope]::CurrentUser))";
const DPAPI_UNPROTECT_SCRIPT =
  DPAPI_LOAD +
  "[System.Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect(" +
  "[Convert]::FromBase64String($env:ASTRO_VAULT_BLOB), " +
  "[System.Text.Encoding]::UTF8.GetBytes($env:ASTRO_VAULT_ENTROPY), " +
  "[System.Security.Cryptography.DataProtectionScope]::CurrentUser))";

const WINDOWS_ROOT = "C:\\Windows";

/**
 * Trusted system roots for PowerShell: the drive of the running binary (which
 * the environment cannot spoof) and the conventional `C:\Windows`. `SystemRoot`
 * and `windir` are deliberately ignored because a repo `.env` can set them
 * (#605, I-03); if neither root has the binary, resolution refuses.
 */
function defaultSystemRoots(): string[] {
  const drive = /^([A-Za-z]:)[\\/]/.exec(process.execPath)?.[1];
  return drive === undefined || drive.toUpperCase() === "C:"
    ? [WINDOWS_ROOT]
    : [win32.join(`${drive}\\`, "Windows"), WINDOWS_ROOT];
}

/**
 * Resolves the Windows PowerShell executable from a trusted system root. PATH,
 * the cwd, `SystemRoot` and `windir` are never consulted: a planted
 * `powershell.exe` must not receive the DPAPI secret (#605, I-03).
 */
export function resolvePowerShell(
  opts: { platform?: NodeJS.Platform; roots?: readonly string[] } = {},
): string {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") throw new Error("PowerShell is only used for DPAPI on Windows");
  const roots = opts.roots ?? defaultSystemRoots();
  for (const root of roots) {
    if (!isAbsolute(root)) throw new Error(`PowerShell not found: system root "${root}" is not absolute`);
    const exe = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (existsSync(exe)) return exe;
  }
  throw new Error(`PowerShell not found under ${roots.join(", ")}`);
}

function runDpapi(script: string, envExtra: Record<string, string>): string {
  if (process.platform !== "win32") throw new Error("DPAPI is only available on Windows (the vault uses plain mode elsewhere)");
  return execFileSync(resolvePowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    maxBuffer: 1 << 20,
    stdio: ["ignore", "pipe", "ignore"], // stderr pode conter o segredo (I-03)
    env: { ...process.env, ASTRO_VAULT_ENTROPY: dpapiEntropy(), ...envExtra },
  });
}

/** Cifra com DPAPI (Windows) via PowerShell; devolve blob base64. */
export function dpapiProtect(secret: string): string {
  const blob = runDpapi(DPAPI_PROTECT_SCRIPT, { ASTRO_VAULT_SECRET: secret }).trim();
  if (blob === "") throw new Error("DPAPI returned an empty blob while encrypting");
  return blob;
}

/** Decifra blob DPAPI. Falha → erro genérico: nunca incluir saída (pode conter o segredo). */
export function dpapiUnprotect(blob: string): string {
  try {
    return runDpapi(DPAPI_UNPROTECT_SCRIPT, { ASTRO_VAULT_BLOB: blob }).replace(/\r?\n$/, "");
  } catch {
    throw new Error("failed to decrypt the credential in the vault (DPAPI)");
  }
}

const ROOT_KEYS = new Set(["version", "credentials"]);
const CRED_KEYS = new Set(["id", "providerId", "label", "scheme", "secret", "revision", "createdAt", "lastUsedAt", "active"]);

function fail(message: string): never {
  throw new Error(message);
}

/** Strict vault validation; never interpolates values into the message (I-03). */
export function validateVaultStore(raw: unknown): VaultStore {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(`"store" must be an object`);
  const root = raw as Record<string, unknown>;
  for (const key of Object.keys(root)) {
    if (!ROOT_KEYS.has(key)) fail("vault store contains an unknown field");
  }
  if (root.version !== 1) fail(`"version" must be 1`);
  if (!Array.isArray(root.credentials)) fail(`"credentials" must be a list`);
  const credentials: VaultCredential[] = [];
  const ids = new Set<string>();
  for (const entry of root.credentials) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) fail("credential must be an object");
    const cred = entry as Record<string, unknown>;
    for (const key of Object.keys(cred)) {
      if (!CRED_KEYS.has(key)) fail("credential contains an unknown field");
    }
    if (typeof cred.id !== "string" || !isVaultId(cred.id)) fail(`"id" is invalid`);
    if (ids.has(cred.id)) fail(`"id" is duplicated`);
    if (typeof cred.providerId !== "string" || cred.providerId.trim() === "") fail(`"providerId" is invalid`);
    if (typeof cred.label !== "string" || cred.label.trim() === "") fail(`"label" is invalid`);
    if (looksLikeSecret(cred.label)) fail(`"label" looks like a secret`);
    if (cred.scheme !== "dpapi" && cred.scheme !== "plain") fail(`"scheme" must be "dpapi" or "plain"`);
    if (typeof cred.secret !== "string" || cred.secret === "") fail(`"secret" is invalid`);
    if (cred.revision !== undefined && (typeof cred.revision !== "string" || cred.revision === "")) fail(`"revision" is invalid`);
    if (typeof cred.createdAt !== "string" || typeof cred.lastUsedAt !== "string") fail("invalid dates");
    if (typeof cred.active !== "boolean") fail(`"active" must be a boolean`);
    ids.add(cred.id);
    credentials.push(cred as unknown as VaultCredential);
  }
  return { version: 1, credentials };
}

/** Cofre ausente é vazio; corrompido/inválido é erro só com o caminho (I-03). */
export function loadVault(path: string = vaultPath()): VaultStore {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { version: 1, credentials: [] };
    throw new Error(`invalid vault at "${path}": ${error instanceof Error ? error.message : String(error)}`);
  }
  if (text.trim() === "") return { version: 1, credentials: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`invalid vault at "${path}": invalid JSON`); // parser detail can be a secret (I-03)
  }
  try {
    return validateVaultStore(parsed);
  } catch (error) {
    throw new Error(`invalid vault at "${path}": ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function saveVault(store: VaultStore, path: string = vaultPath()): void {
  const valid = validateVaultStore(store);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    try { chmodSync(dir, 0o700); } catch { /* melhor esforço */ }
  }
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(valid, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* tmp já não existe */ }
    throw error;
  }
}

export interface VaultMeta {
  path: string;
  exists: boolean;
  /** Backend da plataforma (modo do cofre). */
  scheme: VaultScheme;
  /** true quando o modo é plain (aviso visível obrigatório, ADR-0019). */
  plain: boolean;
  credentials: number;
  active: number;
}

export function vaultMeta(path: string = vaultPath(), platform: NodeJS.Platform = process.platform): VaultMeta {
  const scheme = defaultScheme(platform);
  if (!existsSync(path)) {
    return { path, exists: false, scheme, plain: scheme === "plain", credentials: 0, active: 0 };
  }
  const store = loadVault(path);
  return {
    path,
    exists: true,
    scheme,
    plain: scheme === "plain" || store.credentials.some((c) => c.scheme === "plain"),
    credentials: store.credentials.length,
    active: store.credentials.filter((c) => c.active).length,
  };
}

export function vaultPlainWarning(meta: VaultMeta): string | undefined {
  if (!meta.exists || !meta.plain) return undefined;
  return `warning: credential vault in "plain" mode (no OS encryption) at ${meta.path} (file 0600); on Windows the secret is encrypted with DPAPI`;
}

/** Backend real da plataforma; injetável em testes via `Vault`. */
export function defaultBackend(platform: NodeJS.Platform = process.platform): VaultBackend {
  if (platform === "win32") return { scheme: "dpapi", protect: dpapiProtect, unprotect: dpapiUnprotect };
  return { scheme: "plain", protect: (s) => s, unprotect: (s) => s };
}

/** Credencial resolvida: o valor (`value`) só existe em memória durante o uso (I-03). */
export interface VaultEntry {
  id: string;
  providerId: string;
  label: string;
  scheme: VaultScheme;
  value: string;
  /** Opaque revision (PL-3); `VAULT_LEGACY_REVISION` until the first rotation. */
  revision: string;
}

export class Vault {
  constructor(
    readonly path: string = vaultPath(),
    readonly backend: VaultBackend = defaultBackend(),
    private readonly options: { lockTimeoutMs?: number } = {},
  ) {}

  #load(): VaultStore {
    return loadVault(this.path);
  }

  /**
   * Serializes read-modify-write across processes (#605, I-03). The lock lives
   * next to the vault, like audit/ledger, and is created with the owning PID;
   * a live holder makes the write fail closed instead of losing an update.
   * The wait covers a PowerShell cold start because `create`/`rotate` protect
   * the secret inside this section on Windows.
   */
  #write<T>(critical: () => T): T {
    mkdirSync(dirname(this.path), { recursive: true });
    return withFileLock(`${this.path}.lock`, critical, {
      timeoutMs: this.options.lockTimeoutMs ?? VAULT_LOCK_TIMEOUT_MS,
    });
  }

  /** Listing without secret or revision (safe for TUI/log). */
  list(): VaultPublic[] {
    return this.#load().credentials.map(({ secret: _secret, revision: _revision, ...rest }) => rest);
  }

  /** Cria credencial cifrada e a deixa ativa (desativa as demais do mesmo provider). */
  create(input: { providerId: string; label: string; secret: string }, now: Date = new Date()): VaultPublic {
    if (input.secret.trim() === "") throw new Error("an empty secret is not accepted by the vault");
    if (looksLikeSecret(input.label)) throw new Error(`"label" looks like a secret; not saved (I-03)`);
    return this.#write(() => {
      const store = this.#load();
      const ts = now.toISOString();
      const cred: VaultCredential = {
        id: `cred-${randomUUID()}`,
        providerId: input.providerId,
        label: input.label,
        scheme: this.backend.scheme,
        secret: this.backend.protect(input.secret),
        revision: randomUUID(),
        createdAt: ts,
        lastUsedAt: ts,
        active: true,
      };
      for (const c of store.credentials) {
        if (c.providerId === input.providerId) c.active = false;
      }
      store.credentials.push(cred);
      saveVault(store, this.path);
      const { secret: _secret, revision: _revision, ...pub } = cred;
      return pub;
    });
  }

  /** Re-cifra o segredo de uma credencial existente. */
  rotate(id: string, secret: string, now: Date = new Date()): void {
    if (secret.trim() === "") throw new Error("an empty secret is not accepted by the vault");
    this.#write(() => {
      const store = this.#load();
      const cred = store.credentials.find((c) => c.id === id);
      if (cred === undefined) throw new Error("credential not found in the vault");
      cred.scheme = this.backend.scheme;
      cred.secret = this.backend.protect(secret);
      cred.revision = randomUUID(); // rotation always issues a fresh opaque revision (PL-3)
      cred.lastUsedAt = now.toISOString();
      saveVault(store, this.path);
    });
  }

  /**
   * CR-3 (#963): guarded compare-and-set rotation under the vault lock. The
   * secret is re-encrypted only if the entry still exists with `expectedRevision`;
   * a stale revision (another process rotated first) or an unknown id returns
   * `false` and mutates nothing, so a refresh never overwrites a newer lineage or
   * resurrects a deleted entry. Legacy entries compare as `VAULT_LEGACY_REVISION`.
   */
  // Arrow field on purpose: callers may extract it and call it detached, so it
  // must keep `this` bound to the instance (same idiom as `removeExpected`).
  rotateExpected = (id: string, expectedRevision: string, secret: string, now: Date = new Date()): boolean => {
    if (secret.trim() === "") throw new Error("an empty secret is not accepted by the vault");
    return this.#write(() => {
      const store = this.#load();
      const cred = store.credentials.find((c) => c.id === id);
      if (cred === undefined) return false;
      if ((cred.revision ?? VAULT_LEGACY_REVISION) !== expectedRevision) return false;
      cred.scheme = this.backend.scheme;
      cred.secret = this.backend.protect(secret);
      cred.revision = randomUUID();
      cred.lastUsedAt = now.toISOString();
      saveVault(store, this.path);
      return true;
    });
  };

  /** Deixa `id` ativa e desativa as demais do mesmo provider (uma ativa por provider). */
  activate(id: string): void {
    this.#write(() => {
      const store = this.#load();
      const cred = store.credentials.find((c) => c.id === id);
      if (cred === undefined) throw new Error("credential not found in the vault");
      for (const c of store.credentials) {
        if (c.providerId === cred.providerId) c.active = c.id === id;
      }
      saveVault(store, this.path);
    });
  }

  /** Remove a credencial; retorna false se não existia. */
  remove(id: string): boolean {
    return this.#write(() => {
      const store = this.#load();
      const next = store.credentials.filter((c) => c.id !== id);
      if (next.length === store.credentials.length) return false;
      saveVault({ version: 1, credentials: next }, this.path);
      return true;
    });
  }

  /**
   * PL-5 (#668): guarded compare-and-delete, run inside the existing `#write`
   * vault lock (never nest it). The credential is deleted only if its id exists
   * and its current opaque revision still equals `expectedRevision`; a stale
   * revision (external rotation) or an unknown id returns `false` and mutates
   * nothing, so the current secret is preserved. Legacy entries without a
   * persisted revision compare as `VAULT_LEGACY_REVISION`, like `#entry`.
   */
  // Arrow field on purpose: tests extract and call it detached (`removeExpected(...)`),
  // so it must keep `this` bound to the instance.
  removeExpected = (id: string, expectedRevision: string): boolean => {
    return this.#write(() => {
      const store = this.#load();
      const cred = store.credentials.find((c) => c.id === id);
      if (cred === undefined) return false;
      if ((cred.revision ?? VAULT_LEGACY_REVISION) !== expectedRevision) return false;
      saveVault({ version: 1, credentials: store.credentials.filter((c) => c.id !== id) }, this.path);
      return true;
    });
  };

  /**
   * Atomic compare-and-delete rollback of a transaction-created credential (PL-5, #668).
   * Under the vault lock, in one mutation: the created credential is removed only if its
   * ID, opaque revision and active state still match `state`; the previous active
   * credential is restored only if its ID/revision match and it is still inactive.
   * Any mismatch throws `VaultRollbackConflictError` and mutates nothing, so an external
   * rotation/activation never loses or reactivates another credential. No secret or
   * revision enters the error (I-03); the vault file keeps `revision` by design.
   */
  rollbackCreated(state: VaultRollbackState): void {
    this.#write(() => {
      const store = this.#load();
      // Legacy entries have no revision on disk; normalize like `#entry` does.
      const revisionOf = (c: VaultCredential | undefined): string | undefined =>
        c === undefined ? undefined : c.revision ?? VAULT_LEGACY_REVISION;
      const created = store.credentials.find((c) => c.id === state.created.id);
      if (
        created === undefined
        || created.providerId !== state.providerId
        || revisionOf(created) !== state.created.revision
        || created.active !== true
      ) {
        throw new VaultRollbackConflictError();
      }
      if (state.previous === undefined) {
        // No active credential existed at transaction time: nothing else may be active now.
        if (store.credentials.some((c) => c.providerId === state.providerId && c.id !== created.id && c.active)) {
          throw new VaultRollbackConflictError();
        }
      } else {
        const previous = store.credentials.find((c) => c.id === state.previous!.id);
        if (
          previous === undefined
          || previous.providerId !== state.providerId
          || revisionOf(previous) !== state.previous!.revision
          || previous.active !== false
        ) {
          throw new VaultRollbackConflictError();
        }
      }
      store.credentials = store.credentials.filter((c) => c.id !== created.id);
      if (state.previous !== undefined) {
        for (const c of store.credentials) {
          if (c.providerId === state.providerId) c.active = c.id === state.previous!.id;
        }
      }
      saveVault(store, this.path);
    });
  }

  /** Resolve a credencial ATIVA do provider; valor só em memória (I-03). */
  resolve(providerId: string): VaultEntry | undefined {
    const cred = this.#load().credentials.find((c) => c.providerId === providerId && c.active);
    return cred === undefined ? undefined : this.#entry(cred);
  }

  /** Lê uma credencial por id; valor só em memória (I-03). */
  read(id: string): VaultEntry | undefined {
    const cred = this.#load().credentials.find((c) => c.id === id);
    return cred === undefined ? undefined : this.#entry(cred);
  }

  #entry(cred: VaultCredential): VaultEntry {
    return {
      id: cred.id,
      providerId: cred.providerId,
      label: cred.label,
      scheme: cred.scheme,
      value: this.backend.unprotect(cred.secret),
      revision: cred.revision ?? VAULT_LEGACY_REVISION,
    };
  }
}

