import { randomUUID } from "node:crypto";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Auditor } from "../audit";
import { ensurePrivateDir } from "../home-layout";
import { resolvedOutboundUrlProblem } from "../url-safety";
import { parseSkill } from "./loader";
import { SKILL_MAX_BYTES, SKILL_NAME_RE, SkillError, type Skill, type SkillSource } from "./types";

/** Physical identity (dev+ino) of the path if it exists; immune to spelling (case, 8.3, `\\?\`, subst, junction). */
function fileId(path: string): [number, number] | null {
  try { const st = statSync(path); return [st.dev, st.ino]; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return null; } // fail-closed
}

const sameFile = (a: [number, number] | null, b: [number, number] | null) => a !== null && b !== null && a[0] === b[0] && a[1] === b[1];

/** `child` has `ancestorId` among its existing directories (walks up one level at a time). */
function insideExisting(child: string, ancestorId: [number, number]): boolean {
  for (let current = resolve(child); ;) {
    if (sameFile(fileId(current), ancestorId)) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export interface InstallSkillOptions {
  /** http(s) URL or local path of a SKILL.md or skill directory. */
  source: string;
  /** Root that receives `<name>/SKILL.md` (project or user root). */
  root: string;
  /** Source recorded in the manifest and the audit. */
  sourceKind: SkillSource;
  audit?: Auditor;
  run?: string;
  /** Allows replacing an existing installation. */
  force?: boolean;
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface VerifyResult {
  ok: boolean;
  sha256?: string;
  reason?: string;
}

/** Source label for messages: a URL userinfo is stripped so a credential never reaches an error (I-03). */
function displaySource(source: string): string {
  return source.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, "$1");
}
/** Reads the body with a ceiling: aborts the stream past `SKILL_MAX_BYTES`, without buffering everything. */
async function readCappedBody(response: Response, source: string): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > SKILL_MAX_BYTES) {
    throw new SkillError(`skill "${displaySource(source)}": larger than ${SKILL_MAX_BYTES} bytes`);
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > SKILL_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new SkillError(`skill "${displaySource(source)}": larger than ${SKILL_MAX_BYTES} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(body);
}

/** Rejects a package with a link (symbolic/junction): copying the target would escape the installed root. */
function assertNoLinks(directory: string): void {
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".sha256") continue;
      if (entry.isSymbolicLink()) throw new SkillError(`skill: symbolic link is not installed (${entry.name})`);
      if (entry.isDirectory()) pending.push(join(current, entry.name));
    }
  }
}

/** Redirect ceiling for remote installation (#256); every hop is revalidated. */
const MAX_REDIRECTS = 5;

/** Reads the source: http(s) URL (1MB ceiling) or local SKILL.md/directory path. */
async function readSource(
  source: string,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<{ content: string; directory?: string }> {
  if (/^https?:\/\//i.test(source)) {
    let current = source;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      // Revalidate every hop by the literal and the resolved addresses (SSRF/DNS rebinding).
      const problem = await resolvedOutboundUrlProblem(current);
      if (problem !== undefined) throw new SkillError(`skill "${displaySource(source)}": ${problem}`);
      let response: Response;
      try { response = await fetchFn(current, { redirect: "manual" }); } catch (error) {
        const detail = (error instanceof Error ? error.message : String(error)).split(source).join(displaySource(source));
        throw new SkillError(`failed to download skill "${displaySource(source)}": ${detail}`);
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (location === null) throw new SkillError(`skill "${displaySource(source)}": redirect without Location`);
        try { current = new URL(location, current).toString(); }
        catch { throw new SkillError(`skill "${displaySource(source)}": invalid redirect`); }
        continue;
      }
      if (!response.ok) throw new SkillError(`failed to download skill "${displaySource(source)}": HTTP ${response.status}`);
      const content = await readCappedBody(response, source);
      return { content };
    }
    throw new SkillError(`skill "${displaySource(source)}": too many redirects (maximum ${MAX_REDIRECTS})`);
  }

  const absolute = resolve(source);
  if (!existsSync(absolute)) throw new SkillError(`skill "${displaySource(source)}": path not found`);
  const directory = statSync(absolute).isDirectory() ? absolute : undefined;
  const file = directory === undefined ? absolute : join(directory, "SKILL.md");
  if (!existsSync(file)) throw new SkillError(`skill "${displaySource(source)}": SKILL.md not found`);
  const content = readFileSync(file, "utf8");
  if (Buffer.byteLength(content) > SKILL_MAX_BYTES) throw new SkillError(`skill "${file}": larger than ${SKILL_MAX_BYTES} bytes`);
  return { content, ...(directory === undefined ? {} : { directory }) };
}

/** Installs into `<root>/<name>/` with a `.sha256` sidecar; an existing one requires `force`; sha = `parseSkill` (without BOM). */
export async function installSkill(opts: InstallSkillOptions): Promise<Skill> {
  const { content, directory } = await readSource(opts.source, opts.fetchFn ?? fetch);
  const root = resolve(opts.root);
  const parsed = parseSkill(content, opts.sourceKind, join(root, "SKILL.md"));
  const name = parsed.manifest.name;
  if (!SKILL_NAME_RE.test(name)) throw new SkillError(`skill "${name}": invalid name`);

  const targetDir = join(root, name);
  if (directory !== undefined) {
    // Overlap by physical identity (dev+ino): immune to case, 8.3, \\?\, subst and junction.
    const sourceId = fileId(directory);
    const targetId = fileId(targetDir);
    const overlap = sameFile(sourceId, targetId)
      || (targetId !== null && insideExisting(directory, targetId))
      || (sourceId !== null && insideExisting(targetDir, sourceId));
    if (overlap) throw new SkillError(`skill "${name}": source and destination overlap (${directory} x ${targetDir})`);
    assertNoLinks(directory); // before deleting the destination: a package with a link does not install
  }
  if (existsSync(targetDir)) {
    if (opts.force !== true) {
      throw new SkillError(`skill "${name}": already installed at ${targetDir}; use --force to replace`);
    }
    rmSync(targetDir, { recursive: true, force: true });
  }

  if (directory !== undefined) {
    ensurePrivateDir(root);
    cpSync(directory, targetDir, { recursive: true, dereference: false, filter: (path) => basename(path) !== ".sha256" });
  } else {
    ensurePrivateDir(targetDir);
    writeFileSync(join(targetDir, "SKILL.md"), content);
  }

  writeFileSync(join(targetDir, ".sha256"), `${parsed.manifest.sha256}\n`);
  opts.audit?.append({
    run: opts.run ?? `skills-${randomUUID()}`,
    agent: "skills",
    tipo: "skill.installed",
    payload: { name, version: parsed.manifest.version, sha256: parsed.manifest.sha256, source: opts.sourceKind },
  });

  return { ...parsed, manifest: { ...parsed.manifest, path: join(targetDir, "SKILL.md") } };
}

/** Recomputes the sha256 via `parseSkill` and compares it with the installation sidecar. */
export function verifySkill(root: string, name: string): VerifyResult {
  if (!SKILL_NAME_RE.test(name)) return { ok: false, reason: "invalid name" };
  const directory = join(resolve(root), name);
  const file = join(directory, "SKILL.md");
  const sidecar = join(directory, ".sha256");
  if (!existsSync(file)) return { ok: false, reason: `skill "${name}" is not installed` };
  if (!existsSync(sidecar)) return { ok: false, reason: "sha256 not recorded (skill installed without sidecar)" };

  const actual = parseSkill(readFileSync(file, "utf8"), "project", file).manifest.sha256;
  const expected = readFileSync(sidecar, "utf8").trim();
  if (actual !== expected) {
    return { ok: false, sha256: actual, reason: `sha256 mismatch: expected ${expected}` };
  }
  return { ok: true, sha256: actual };
}

/** Removes the installed skill; returns false when it does not exist. */
export function removeSkill(root: string, name: string): boolean {
  if (!SKILL_NAME_RE.test(name)) throw new SkillError(`skill "${name}": invalid name`);
  const directory = join(resolve(root), name);
  if (!existsSync(directory)) return false;
  rmSync(directory, { recursive: true, force: true });
  return true;
}
