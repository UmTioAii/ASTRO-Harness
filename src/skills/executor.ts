import type { Auditor } from "../audit";
import { projectSkillsRoot, skillsUserRoot } from "../home-layout";
import { loadSkillsFromRoot } from "./loader";
import { SkillRegistry } from "./registry";
import { SkillError, type Skill, type SkillSource } from "./types";

/** Skill command: `/<name>` or `/<source>/<name>` (full-key disambiguation). */
const SLASH_COMMAND = /^\/((?:project|user)\/[a-z0-9][a-z0-9_-]*|[a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/;

export function isSkillCommand(task: string): boolean {
  return SLASH_COMMAND.test(task);
}

export interface BuildRegistryOptions {
  projectRoot: string;
  userRoot: string;
  warn?: (message: string) => void;
}

/** Registry of both roots (project before user); a conflict becomes a warning and does not take down the load. */
export function buildSkillRegistry(opts: BuildRegistryOptions): SkillRegistry {
  const registry = new SkillRegistry();
  const warn = opts.warn ?? ((message: string) => console.warn(`skills: ${message}`));
  for (const [root, source] of [[opts.projectRoot, "project"], [opts.userRoot, "user"]] as [string, SkillSource][]) {
    for (const skill of loadSkillsFromRoot(root, source, warn)) {
      try { registry.register(skill); } catch (error) { warn(error instanceof Error ? error.message : String(error)); }
    }
  }
  return registry;
}

export interface ResolveSkillOptions {
  registry: SkillRegistry;
  /** Agent tool allowlist (I-01). */
  allow: readonly string[];
}

export interface SkillInvocation {
  skill: Skill;
  /** Skill prompt with `$ARGUMENTS` substituted and declared scripts appended. */
  prompt: string;
}

/** Resolves `/name args`: tools outside the allowlist fail closed (I-01); without a slash, undefined. */
export function resolveSkillCommand(task: string, opts: ResolveSkillOptions): SkillInvocation | undefined {
  const match = SLASH_COMMAND.exec(task);
  if (match === null) return undefined;
  const name = match[1]!;
  const skill = opts.registry.get(name);
  if (skill === undefined) throw new SkillError(`skill "${name}" not found`);
  const missing = skill.manifest.permissions.tools.filter((tool) => !opts.allow.includes(tool));
  if (missing.length > 0) {
    throw new SkillError(`skill "${name}" requests tools outside the agent allowlist: ${missing.join(", ")}`);
  }
  let prompt = skill.prompt.replaceAll("$ARGUMENTS", (match[2] ?? "").trim());
  if (skill.manifest.scripts.length > 0) {
    const scripts = skill.manifest.scripts.map((script) => `- ${script.name}: ${script.command}`).join("\n");
    prompt += `\n\nDeclared scripts (via run_command, subject to sandbox and timeout):\n${scripts}`;
  }
  return { skill, prompt };
}

export interface SkillTaskOptions {
  cwd: string;
  /** Project skills root; default `$ASTRO_HOME/projects/<key>/skills` (injectable for test/eval). */
  projectRoot?: string;
  /** User skills root; default `$ASTRO_HOME/skills` (injectable for tests). */
  userRoot?: string;
  /** Effective `$ASTRO_HOME`; default `process.env` (injectable for tests). */
  env?: NodeJS.ProcessEnv;
  allow: readonly string[];
  audit: Auditor;
  run: string;
  agent: string;
}

/** Task seen by the model: `/name` becomes the skill prompt; audits `skill.loaded`; nothing persisted (I-04). */
export function resolveTaskSkill(task: string, opts: SkillTaskOptions): string {
  if (!isSkillCommand(task)) return task;
  const env = opts.env ?? process.env;
  const registry = buildSkillRegistry({
    projectRoot: opts.projectRoot ?? projectSkillsRoot(opts.cwd, env),
    userRoot: opts.userRoot ?? skillsUserRoot(env),
  });
  const invocation = resolveSkillCommand(task, { registry, allow: opts.allow });
  if (invocation === undefined) return task;
  const { manifest } = invocation.skill;
  opts.audit.append({
    run: opts.run,
    agent: opts.agent,
    tipo: "skill.loaded",
    payload: { name: manifest.name, version: manifest.version, sha256: manifest.sha256, source: manifest.source },
  });
  return invocation.prompt;
}
