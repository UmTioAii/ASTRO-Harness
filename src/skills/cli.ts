import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Auditor } from "../audit";
import { projectSkillsRoot, skillsUserRoot } from "../home-layout";
import { installSkill, removeSkill, verifySkill } from "./installer";
import { loadSkillsFromRoot } from "./loader";
import { SkillRegistry } from "./registry";
import type { SkillSource } from "./types";

const USAGE_SKILLS = `usage: skills <subcommand> [--user] [--force]
  list                  list project skills ($ASTRO_HOME/projects/<key>/skills) and user skills ($ASTRO_HOME/skills)
  show <name>           show manifest and prompt; accepts source/name (project/commit)
  validate <name>       validate the skill manifest; accepts source/name
  install <url|path>    install into the project root; --user installs into $ASTRO_HOME/skills
  remove <name>         remove from the project root; --user removes from the user root
  verify <name>         check the installation sha256 sidecar`;

/** Injectable roots, environment and output for tests; defaults follow the `$ASTRO_HOME` layout. */
export interface SkillsCliOptions {
  cwd?: string;
  projectRoot?: string;
  userRoot?: string;
  env?: NodeJS.ProcessEnv;
  auditPath?: string;
  fetchFn?: (url: string) => Promise<Response>;
  out?: (line: string) => void;
}

/** Skills CLI (C1b): list | show | validate | install | remove | verify. */
export async function runSkillsCommand(argv: string[], opts: SkillsCliOptions = {}): Promise<number> {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const projectRoot = opts.projectRoot ?? projectSkillsRoot(cwd, env);
  const userRoot = opts.userRoot ?? skillsUserRoot(env);
  const out = opts.out ?? ((line: string) => console.log(line));
  const [sub, ...rest] = argv;

  if (argv.length === 0 || sub === "help" || sub === "--help") {
    out(USAGE_SKILLS);
    return argv.length === 0 ? 1 : 0;
  }

  const user = rest.includes("--user");
  const force = rest.includes("--force");
  const args = rest.filter((arg) => arg !== "--user" && arg !== "--force");
  const root = user ? userRoot : projectRoot;
  const sourceKind: SkillSource = user ? "user" : "project";

  const loadRegistry = (): SkillRegistry => {
    const registry = new SkillRegistry();
    const warn = (message: string) => out(`warning: ${message}`);
    for (const skill of loadSkillsFromRoot(projectRoot, "project", warn)) registry.register(skill);
    for (const skill of loadSkillsFromRoot(userRoot, "user", warn)) registry.register(skill);
    return registry;
  };

  try {
    switch (sub) {
      case "list": {
        for (const skill of loadRegistry().list()) {
          out(`${skill.manifest.source}/${skill.manifest.name}  ${skill.manifest.version}  ${skill.manifest.description}`);
        }
        return 0;
      }
      case "show":
      case "validate": {
        const name = args[0];
        if (name === undefined) { out(USAGE_SKILLS); return 1; }
        const skill = loadRegistry().require(name);
        if (sub === "validate") { out(`ok: ${skill.manifest.source}/${skill.manifest.name} ${skill.manifest.version}`); return 0; }
        const { manifest } = skill;
        out(`${manifest.source}/${manifest.name} ${manifest.version} — ${manifest.description}`);
        out(`permissions: tools [${manifest.permissions.tools.join(", ")}], network ${manifest.permissions.network}, filesystem ${manifest.permissions.filesystem}`);
        if (manifest.scripts.length > 0) out(`scripts: ${manifest.scripts.map((s) => s.name).join(", ")}`);
        out("---");
        out(skill.prompt);
        return 0;
      }
      case "install": {
        const source = args[0];
        if (source === undefined) { out(USAGE_SKILLS); return 1; }
        const audit = new Auditor(opts.auditPath ?? join(cwd, ".astro", "audit.jsonl"));
        const skill = await installSkill({
          source, root, sourceKind, audit, force, run: `skills-${randomUUID()}`,
          ...(opts.fetchFn === undefined ? {} : { fetchFn: opts.fetchFn }),
        });
        out(`installed: ${skill.manifest.source}/${skill.manifest.name} ${skill.manifest.version} (sha256 ${skill.manifest.sha256.slice(0, 12)})`);
        return 0;
      }
      case "remove": {
        const name = args[0];
        if (name === undefined) { out(USAGE_SKILLS); return 1; }
        if (!removeSkill(root, name)) { out(`error: skill "${name}" not found in ${root}`); return 1; }
        out(`removed: ${name} (from ${root})`);
        return 0;
      }
      case "verify": {
        const name = args[0];
        if (name === undefined) { out(USAGE_SKILLS); return 1; }
        const result = verifySkill(root, name);
        if (!result.ok) { out(`error: ${result.reason}`); return 1; }
        out(`ok: ${name} sha256 ${result.sha256}`);
        return 0;
      }
      default:
        out(`unknown subcommand: "${sub}"`);
        out(USAGE_SKILLS);
        return 1;
    }
  } catch (error) {
    out(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
