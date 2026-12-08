import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SKILL_MAX_BYTES, SKILL_NAME_RE, SkillError, type Skill, type SkillFilesystem, type SkillScript, type SkillSource } from "./types";

type YamlMap = Record<string, unknown>;

function isRecord(value: unknown): value is YamlMap {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Removes an inline comment (`#` at the start or after whitespace), preserving quotes. */
function stripComment(value: string): string {
  const quote = value.charAt(0);
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    return end > 0 && value.slice(end + 1).trim().startsWith("#") ? value.slice(0, end + 1) : value;
  }
  const hash = value.search(/(^|\s)#/);
  return hash < 0 ? value : value.slice(0, hash);
}

function parseScalar(raw: string): unknown {
  const value = stripComment(raw.trim()).trim();
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (value === "[]") return [];
  if (value.startsWith("[") && value.endsWith("]")) {
    return value
      .slice(1, -1)
      .split(",")
      .map((item) => parseScalar(item))
      .filter((item) => item !== "");
  }
  const quote = value.charAt(0);
  if ((quote === '"' || quote === "'") && value.endsWith(quote)) return value.slice(1, -1);
  return value;
}

interface YamlFrame {
  indent: number;
  /** Indent of the key that opened the list (same as `indent` in maps). */
  keyIndent: number;
  value: YamlMap | unknown[];
  /** Indent of the first valid child in this frame; afterwards, only this indent is accepted (#112). */
  childIndent?: number;
}

function nextContentLine(lines: readonly string[], start: number): { indent: number; trimmed: string } | undefined {
  for (let index = start; index < lines.length; index++) {
    const raw = lines[index]!;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    return { indent: raw.length - raw.trimStart().length, trimmed };
  }
  return undefined;
}

/** Minimal frontmatter YAML parser: maps, lists, scalars and inline arrays. */
function parseYaml(text: string): YamlMap {
  const root: YamlMap = {};
  const stack: YamlFrame[] = [{ indent: -1, keyIndent: -1, value: root }];
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;

    // An item belongs to the array whose items share this indent; a key only closes the list at its own key indent (or less).
    const item = trimmed.startsWith("- ");
    const sibling = (f: YamlFrame) => item && Array.isArray(f.value) && indent === f.indent;
    while (stack.length > 1 && indent <= stack.at(-1)!.indent && !sibling(stack.at(-1)!)) {
      const top = stack.at(-1)!;
      if (Array.isArray(top.value) && indent > top.keyIndent) {
        throw new SkillError(`invalid frontmatter: inconsistent indentation at "${trimmed}"`);
      }
      stack.pop();
    }
    const frame = stack.at(-1)!;

    if (item) {
      if (!Array.isArray(frame.value)) {
        if (indent > frame.indent) {
          throw new SkillError(`invalid frontmatter: inconsistent indentation at "${trimmed}"`);
        }
        throw new SkillError("invalid frontmatter: list without a key");
      }
      // Item deeper than the list's first item: merging silently would corrupt the array (#112).
      if (indent > frame.indent) {
        throw new SkillError(`invalid frontmatter: inconsistent indentation at "${trimmed}"`);
      }
      const text = trimmed.slice(2).trim();
      const colon = text.indexOf(":");
      if (colon >= 0) {
        const object: YamlMap = {};
        object[text.slice(0, colon).trim()] = parseScalar(text.slice(colon + 1));
        frame.value.push(object);
        stack.push({ indent, keyIndent: indent, value: object });
      } else {
        frame.value.push(parseScalar(text));
      }
      continue;
    }

    const colon = trimmed.indexOf(":");
    if (colon < 0) throw new SkillError(`invalid frontmatter: expected "key: value" at "${trimmed}"`);
    const key = trimmed.slice(0, colon).trim();
    if (key === "") throw new SkillError("invalid frontmatter: empty key");
    if (key === "__proto__") throw new SkillError('invalid frontmatter: key "__proto__" is not allowed');
    if (!isRecord(frame.value)) throw new SkillError(`invalid frontmatter: "${key}" inside a list`);

    // A key indented deeper than the frame is valid only if it is the first child
    // (defining childIndent) or matches the already-defined childIndent (#112).
    if (indent > frame.indent) {
      if (frame.childIndent === undefined) frame.childIndent = indent;
      else if (indent !== frame.childIndent) {
        throw new SkillError(`invalid frontmatter: inconsistent indentation at "${trimmed}"`);
      }
    }

    const rawValue = trimmed.slice(colon + 1).trim();
    if (rawValue !== "") { frame.value[key] = parseScalar(rawValue); continue; }

    const next = nextContentLine(lines, index + 1);
    const list = next !== undefined && next.indent >= indent && next.trimmed.startsWith("- ");
    const child: YamlMap | unknown[] = list ? [] : {};
    frame.value[key] = child;
    stack.push({ indent: list ? next!.indent : indent, keyIndent: indent, value: child });
  }

  return root;
}

function requiredString(data: YamlMap, key: string, label: string): string {
  const value = data[key];
  if (typeof value !== "string" || value.trim() === "") throw new SkillError(`skill "${label}": "${key}" is required`);
  return value.trim();
}

function parsePermissions(raw: unknown, label: string): Skill["manifest"]["permissions"] {
  if (raw === undefined) return { tools: [], network: false, filesystem: "none" };
  if (!isRecord(raw)) throw new SkillError(`skill "${label}": "permissions" must be an object`);

  const rawTools = raw.tools ?? [];
  if (!Array.isArray(rawTools) || rawTools.some((tool) => typeof tool !== "string" || tool.trim() === "")) throw new SkillError(`skill "${label}": "permissions.tools" must be a list of names`);
  const network = raw.network ?? false;
  if (typeof network !== "boolean") throw new SkillError(`skill "${label}": "permissions.network" must be a boolean`);
  const filesystem = raw.filesystem ?? "none";
  if (filesystem !== "none" && filesystem !== "read" && filesystem !== "write") throw new SkillError(`skill "${label}": "permissions.filesystem" must be none, read or write`);
  return { tools: rawTools.map((tool) => (tool as string).trim()), network, filesystem: filesystem as SkillFilesystem };
}

function parseScripts(raw: unknown, label: string): SkillScript[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new SkillError(`skill "${label}": "scripts" must be a list`);
  return raw.map((item, index) => {
    const script = `${label}/script ${index + 1}`;
    if (!isRecord(item)) throw new SkillError(`skill "${label}": script ${index + 1} must be an object`);
    return { name: requiredString(item, "name", script), command: requiredString(item, "command", script) };
  });
}

/** Parses the content of a SKILL.md; `path` is the absolute path of the file. */
export function parseSkill(content: string, source: SkillSource, path: string): Skill {
  const text = content.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (match === null) throw new SkillError(`skill "${path}": missing or unterminated YAML frontmatter`);

  const data = parseYaml(match[1]!);
  const label = typeof data.name === "string" ? data.name : path;
  const name = requiredString(data, "name", label);
  if (!SKILL_NAME_RE.test(name)) {
    throw new SkillError(`skill "${label}": invalid "name"; use lowercase letters, digits, "-" or "_"`);
  }
  const description = requiredString(data, "description", name);
  const version = requiredString(data, "version", name);
  const prompt = match[2]!.trim();
  if (prompt === "") throw new SkillError(`skill "${name}": empty prompt`);

  return {
    manifest: {
      name, description, version,
      permissions: parsePermissions(data.permissions, name),
      scripts: parseScripts(data.scripts, name),
      source, path: resolve(path),
      sha256: createHash("sha256").update(text).digest("hex"),
    },
    prompt,
  };
}

export function loadSkillFile(path: string, source: SkillSource): Skill {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new SkillError(`skill "${absolute}": file not found`);
  const content = readFileSync(absolute, "utf8");
  if (Buffer.byteLength(content) > SKILL_MAX_BYTES) throw new SkillError(`skill "${absolute}": larger than ${SKILL_MAX_BYTES} bytes`);
  return parseSkill(content, source, absolute);
}

/**
 * Loads `<root>/<name>/SKILL.md`. An invalid skill becomes a warning and does not
 * take down the others; a missing `root` is an empty list (optional source).
 */
export function loadSkillsFromRoot(
  root: string,
  source: SkillSource,
  warn: (message: string) => void = () => {},
): Skill[] {
  const absolute = resolve(root);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) return [];

  const skills: Skill[] = [];
  const entries = readdirSync(absolute, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    // Links (symlink/junction) are not followed: a skill outside the root does not enter the context (I-03).
    if (entry.isSymbolicLink()) {
      warn(`skill "${entry.name}" skipped: link not followed`);
      continue;
    }
    if (!entry.isDirectory()) continue;
    const file = join(absolute, entry.name, "SKILL.md");
    if (!existsSync(file)) continue;
    if (lstatSync(file).isSymbolicLink()) {
      warn(`skill "${entry.name}" skipped: SKILL.md is a link`);
      continue;
    }
    const sidecar = join(absolute, entry.name, ".sha256");
    const expected = existsSync(sidecar) ? readFileSync(sidecar, "utf8").trim() : undefined;
    try {
      const skill = loadSkillFile(file, source);
      // an installed skill carries the sidecar: changed content does not enter the context (I-03)
      if (expected !== undefined && expected !== skill.manifest.sha256) {
        warn(`skill "${entry.name}" skipped: sha256 mismatch with the sidecar`);
        continue;
      }
      skills.push(skill);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      warn(`skill "${entry.name}" skipped: ${detail}`);
    }
  }
  return skills;
}
