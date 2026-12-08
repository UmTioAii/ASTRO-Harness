import { Database } from "bun:sqlite";
import { chmodSync, readdirSync, statSync, unlinkSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "../sanitize-external";
import { ensureDirInside, ensurePrivateDir, isInsideHome, projectDataDir } from "../home-layout";
import { MAX_SESSION_BYTES, sanitizeSessionName, SessionStore, sanitizeSessionRecord, type SessionRecord } from "./store";

const DATABASE_SCHEMA_VERSION = 3;
/** Stamp de `SessionStore.write` (startedAt com `:`/`.` trocados por `-`). */
const LEGACY_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?(?:Z|[+-]\d{2}-\d{2})$/;

interface SessionRow {
  record_json: string;
}

interface SessionSummaryRow {
  id: string;
  started_at: string;
  model: string;
  turns: number;
  cost_usd: number | null;
  name: string | null;
}

interface JsonSessionCacheEntry {
  signature: string;
  id?: string;
  startedAt?: string;
}

export interface SessionSummary {
  id: string;
  startedAt: string;
  model: string;
  turns: number;
  costUsd: number | null;
  name?: string;
}

export interface SessionMigrationDiagnostic {
  file: string;
  reason: string;
}

export interface SessionMigrationResult {
  migrated: number;
  skipped: number;
  existing: number;
  diagnostics: SessionMigrationDiagnostic[];
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export interface SessionApiOptions {
  /** `$ASTRO_HOME` dono da raiz; quando presente, nenhum caminho sai dele (I-11). */
  home?: string;
}

/** Opens the SQLite persistence without blocking the chat when the database is unavailable. */
export function openSessionApi(astroDir: string, options: SessionApiOptions = {}): SessionApi | undefined {
  try {
    return new SessionApi(astroDir, options);
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    console.error(
      `warning: SQLite sessions unavailable (${message}); /sessions, /resume, auto-save and /save disabled; use /export to save the transcript`,
    );
    return undefined;
  }
}

/** CRUD and migration of the sanitized session store; the default root comes from `$ASTRO_HOME` (#468). */
export class SessionApi {
  readonly databasePath: string;
  readonly migrationResult: SessionMigrationResult;
  readonly #db: Database;
  readonly #home: string | undefined;
  #jsonFiles = new Map<string, JsonSessionCacheEntry>();

  constructor(readonly astroDir: string = projectDataDir(process.cwd()), options: SessionApiOptions = {}) {
    this.#home = options.home;
    // estado privado: a guarda vem antes de criar (um junction não escapa) e a raiz nasce 0700
    if (this.#home === undefined) ensurePrivateDir(astroDir);
    else ensureDirInside(this.#home, astroDir);
    this.databasePath = join(astroDir, "sessions.db");
    this.#db = new Database(this.databasePath, { create: true });
    try {
      this.#db.exec("PRAGMA busy_timeout = 1000");
      if (process.platform !== "win32") chmodSync(this.databasePath, 0o600);
      this.#initialize();
      this.migrationResult = this.#migrateJsonSessions();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  /** Cria uma sessão; falha se já houver uma sessão com o mesmo id. */
  create(value: SessionRecord): SessionRecord {
    const record = this.#prepare(value);
    const transaction = this.#db.transaction(() => {
      this.#db.run(
        `INSERT INTO sessions (id, started_at, model, turns, cost_usd, name, record_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [record.id, record.startedAt, record.model, record.turns, record.costUsd, record.name ?? null, JSON.stringify(record)],
      );
      this.#markSqliteAuthoritative(record.id);
    });
    transaction();
    return record;
  }

  /** Lista metadados de sessão por início decrescente, sem carregar mensagens. */
  list(): SessionSummary[] {
    this.#migrateJsonSessions();
    const rows = this.#db.query(
      `SELECT id, started_at, model, turns, cost_usd, name
       FROM sessions ORDER BY started_at DESC, id ASC`,
    ).all() as SessionSummaryRow[];
    return rows.map((row) => ({
      id: row.id,
      startedAt: row.started_at,
      model: row.model,
      turns: row.turns,
      costUsd: row.cost_usd,
      ...(row.name === null ? {} : { name: row.name }),
    }));
  }

  /** Loads a session by id. */
  load(id: string): SessionRecord {
    this.#migrateJsonSessions();
    const row = this.#db.query(
      "SELECT record_json FROM sessions WHERE id = ?",
    ).get(id) as SessionRow | null;
    if (row === null) throw new Error(`session "${id}" not found`);
    return this.#decode(row.record_json);
  }

  /** Creates or replaces a session with the same write sanitization as JSON v1. */
  save(value: SessionRecord): SessionRecord {
    // explicit deletion is final for autosave; `create` is the explicit recreation (#428)
    if (this.#isTombstoned(value.id)) throw new Error(`session deleted: ${value.id}`);
    // o snapshot do runtime não carrega `name`: o nome dado no rename sobrevive ao auto-save
    const name = value.name ?? this.#storedName(value.id);
    return this.#writeRecord(this.#prepare(name === undefined ? value : { ...value, name }), true);
  }

  #isTombstoned(id: string): boolean {
    return this.#db.query("SELECT id FROM session_tombstones WHERE id = ?").get(id) !== null;
  }

  /** Nome já gravado da sessão; `undefined` quando não há nome ou não há sessão. */
  #storedName(id: string): string | undefined {
    const row = this.#db.query("SELECT name FROM sessions WHERE id = ?").get(id) as { name: string | null } | null;
    return row?.name ?? undefined;
  }

  #writeRecord(record: SessionRecord, markSqliteAuthoritative: boolean): SessionRecord {
    const transaction = this.#db.transaction(() => {
      this.#db.run(
        `INSERT INTO sessions (id, started_at, model, turns, cost_usd, name, record_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           started_at = excluded.started_at,
           model = excluded.model,
           turns = excluded.turns,
           cost_usd = excluded.cost_usd,
           name = excluded.name,
           record_json = excluded.record_json`,
        [record.id, record.startedAt, record.model, record.turns, record.costUsd, record.name ?? null, JSON.stringify(record)],
      );
      if (markSqliteAuthoritative) this.#markSqliteAuthoritative(record.id);
    });
    transaction();
    return record;
  }

  /** Renomeia uma sessão existente, inclusive quando não há cópia JSON. */
  rename(id: string, name: string): SessionRecord {
    const record = this.load(id);
    const hasJsonCopy = [...this.#jsonFiles.values()].some((entry) => entry.id === id);
    const storedName = sanitizeSessionName(name);
    return this.#writeRecord(
      this.#prepare({ ...record, name: storedName }),
      !hasJsonCopy || record.name !== storedName,
    );
  }

  /** Removes a session; returns false when the id does not exist. */
  delete(id: string): boolean {
    this.#migrateJsonSessions();
    const transaction = this.#db.transaction(() => {
      const deleted = this.#db.run("DELETE FROM sessions WHERE id = ?", [id]).changes > 0;
      if (deleted) {
        this.#db.run("DELETE FROM session_overrides WHERE id = ?", [id]);
        // o tombstone segura a exclusão: a cópia JSON legada não é reimportada (#366)
        this.#db.run("INSERT OR IGNORE INTO session_tombstones (id) VALUES (?)", [id]);
      }
      return deleted;
    });
    const deleted = transaction();
    // Retry the purge even when the row no longer exists: a previous delete may have left the copy.
    if (deleted || this.#isTombstoned(id)) {
      if (!this.#purgeLegacy(id)) {
        // no absolute path and no content; the tombstone still holds while the database exists
        console.warn("warning: legacy session copy not removed; the session will not come back while the database exists");
      }
    }
    return deleted;
  }

  /** Raiz do JSON v1 do projeto; `undefined` quando um link a tira do `$ASTRO_HOME` (I-11). */
  #legacyDir(): string | undefined {
    const dir = join(this.astroDir, "sessions");
    if (this.#home !== undefined && !isInsideHome(this.#home, dir)) return undefined;
    return dir;
  }

  /** Remove cópias legadas por id, inclusive as ilegíveis (nome carrega o id), e confirma o resultado. */
  #purgeLegacy(id: string): boolean {
    const dir = this.#legacyDir();
    // fora do home não se apaga nada: o tombstone ainda segura enquanto o banco existir
    if (dir === undefined) return false;
    try { new SessionStore(dir).deleteById(id); } catch { /* a varredura por nome abaixo cobre */ }
    const suffix = `-${id}.json`;
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith(suffix)) continue;
        // `<stamp>-<id>.json`: sem o stamp exato, `my-s1` casaria com o id `s1`.
        if (!LEGACY_STAMP.test(name.slice(0, -suffix.length))) continue;
        try { unlinkSync(join(dir, name)); } catch { /* confirmado abaixo */ }
      }
      // Só conta como pendente o que tem o stamp do harness; `my-s1` não é cópia de `s1`.
      return !readdirSync(dir).some((name) =>
        name.endsWith(suffix) && LEGACY_STAMP.test(name.slice(0, -suffix.length)));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  close(): void {
    this.#db.close();
  }

  #initialize(): void {
    const row = this.#db.query("PRAGMA user_version").get() as { user_version: number };
    if (row.user_version === 0) {
      const transaction = this.#db.transaction(() => {
        this.#db.exec(`
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY NOT NULL,
            started_at TEXT NOT NULL,
            model TEXT NOT NULL,
            turns INTEGER NOT NULL,
            cost_usd REAL,
            name TEXT,
            record_json TEXT NOT NULL
          );
          CREATE INDEX sessions_started_at ON sessions (started_at DESC, id ASC);
          CREATE TABLE session_overrides (id TEXT PRIMARY KEY NOT NULL);
          CREATE TABLE session_tombstones (id TEXT PRIMARY KEY NOT NULL);
          PRAGMA user_version = ${DATABASE_SCHEMA_VERSION};
        `);
      });
      transaction();
      return;
    }
    if (row.user_version === 2) {
      const transaction = this.#db.transaction(() => {
        this.#db.exec(`
          CREATE TABLE session_overrides (id TEXT PRIMARY KEY NOT NULL);
          CREATE TABLE session_tombstones (id TEXT PRIMARY KEY NOT NULL);
          PRAGMA user_version = ${DATABASE_SCHEMA_VERSION};
        `);
      });
      transaction();
      return;
    }
    if (row.user_version !== DATABASE_SCHEMA_VERSION) {
      throw new Error(
        `unsupported session database schema: ${row.user_version} (expected ${DATABASE_SCHEMA_VERSION})`,
      );
    }
  }

  #migrateJsonSessions(): SessionMigrationResult {
    const legacyDir = this.#legacyDir();
    if (legacyDir === undefined) return { migrated: 0, skipped: 0, existing: 0, diagnostics: [] };
    let files: Dirent[];
    try {
      files = readdirSync(legacyDir, { withFileTypes: true });
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      files = [];
    }

    const store = new SessionStore(legacyDir);
    const nextJsonFiles = new Map(this.#jsonFiles);
    const changedIds = new Set<string>();
    const changedRecords = new Map<string, SessionRecord>();
    const diagnostics: SessionMigrationDiagnostic[] = [];
    let skipped = 0;
    let existing = 0;
    const candidates = files
      .filter((entry) => entry.name.endsWith(".json"))
      .sort((a, b) => a.name.localeCompare(b.name));
    const signatures = new Map<string, string>();
    for (const entry of candidates) {
      if (!entry.isFile()) {
        signatures.set(entry.name, "non-file");
        continue;
      }
      try {
        const stat = statSync(join(legacyDir, entry.name));
        signatures.set(entry.name, `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`);
      } catch (error) {
        if (!isMissingFile(error)) throw error;
        signatures.set(entry.name, "missing");
      }
    }
    if (
      signatures.size === this.#jsonFiles.size &&
      [...signatures].every(([file, signature]) => this.#jsonFiles.get(file)?.signature === signature)
    ) {
      return { migrated: 0, skipped: 0, existing: 0, diagnostics: [] };
    }

    for (const entry of candidates) {
      const signature = signatures.get(entry.name);
      if (signature === undefined) throw new Error("session file signature missing");
      const previous = nextJsonFiles.get(entry.name);
      if (previous?.signature === signature) continue;
      if (previous?.id !== undefined) changedIds.add(previous.id);
      if (!entry.isFile()) {
        skipped++;
        diagnostics.push({ file: entry.name, reason: "not a regular file" });
        nextJsonFiles.set(entry.name, { signature });
        continue;
      }
      try {
        const record = store.readByPath(entry.name);
        nextJsonFiles.set(entry.name, { signature, id: record.id, startedAt: record.startedAt });
        changedRecords.set(entry.name, record);
        changedIds.add(record.id);
      } catch {
        skipped++;
        diagnostics.push({ file: entry.name, reason: "invalid or unreadable record" });
        nextJsonFiles.set(entry.name, { signature });
      }
    }

    for (const [file, cached] of nextJsonFiles) {
      if (!signatures.has(file)) {
        if (cached.id !== undefined) changedIds.add(cached.id);
        nextJsonFiles.delete(file);
      }
    }

    const canonicalFiles = new Map<string, { file: string; startedAt: string }>();
    for (const [file, cached] of nextJsonFiles) {
      if (cached.id === undefined || cached.startedAt === undefined || !changedIds.has(cached.id)) continue;
      const current = canonicalFiles.get(cached.id);
      if (
        current === undefined ||
        cached.startedAt.localeCompare(current.startedAt) > 0 ||
        (cached.startedAt === current.startedAt && file.localeCompare(current.file) < 0)
      ) {
        canonicalFiles.set(cached.id, { file, startedAt: cached.startedAt });
      }
    }
    for (const [file, cached] of nextJsonFiles) {
      if (cached.id === undefined || !changedIds.has(cached.id)) continue;
      if (canonicalFiles.get(cached.id)?.file !== file) {
        skipped++;
        diagnostics.push({ file, reason: "duplicate session id" });
      }
    }

    let migrated = 0;
    const transaction = this.#db.transaction(() => {
      for (const [id, { file }] of canonicalFiles) {
        const record = changedRecords.get(file) ?? store.readByPath(file);
        if (record.id !== id) throw new Error("session id changed during reconciliation");
        const found = this.#db.query("SELECT id FROM sessions WHERE id = ?").get(record.id);
        if (found !== null) existing++;
        if (this.#db.query("SELECT id FROM session_tombstones WHERE id = ?").get(record.id) !== null) continue;
        if (this.#db.query("SELECT id FROM session_overrides WHERE id = ?").get(record.id) !== null) continue;
        this.#db.run(
          `INSERT INTO sessions
           (id, started_at, model, turns, cost_usd, name, record_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             started_at = excluded.started_at,
             model = excluded.model,
             turns = excluded.turns,
             cost_usd = excluded.cost_usd,
             name = excluded.name,
             record_json = excluded.record_json`,
          [
            record.id, record.startedAt, record.model, record.turns, record.costUsd,
            record.name ?? null, JSON.stringify(record),
          ],
        );
        if (found === null) migrated++;
      }
    });
    transaction();
    this.#jsonFiles = nextJsonFiles;
    return { migrated, skipped, existing, diagnostics };
  }

  #markSqliteAuthoritative(id: string): void {
    this.#db.run("DELETE FROM session_tombstones WHERE id = ?", [id]);
    this.#db.run("INSERT OR IGNORE INTO session_overrides (id) VALUES (?)", [id]);
  }

  #prepare(value: SessionRecord): SessionRecord {
    const record = sanitizeSessionRecord(value);
    if (Buffer.byteLength(JSON.stringify(record), "utf8") > MAX_SESSION_BYTES) {
      throw new Error("session too large to save (max 5 MB)");
    }
    return record;
  }

  #decode(json: string): SessionRecord {
    return sanitizeSessionRecord(JSON.parse(json) as unknown);
  }
}
