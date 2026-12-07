/** `/init` + TUI first run: creates the initial files without overwriting (`wx`). */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { globalConfigPath } from "../astro-home";
import { isPlainObject, loadConfigRaw } from "../core/config";

export const AGENTS_TEMPLATE = `# AGENTS

## Project

Describe the objective and what this repository delivers.

## Commands

- install:
- test:
- typecheck:

## Rules

- No secret in a log, error, commit or prompt.
- A behavior change requires a test that fails first and passes after.
- Paths stay inside the working directory.

## Do not

- Do not create a project state file.
`;

export function initAgents(cwd: string): string {
  const path = join(cwd, "AGENTS.md");
  try {
    writeFileSync(path, AGENTS_TEMPLATE, { encoding: "utf8", flag: "wx", mode: 0o644 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error("AGENTS.md already exists; nothing was changed");
    }
    throw error;
  }
  return path;
}

/** Template do `config.json` global criado no first-run (#559): vazio; providers entram depois via store. */
export const GLOBAL_CONFIG_TEMPLATE = "{}\n";

/** Creates `path` with `contents` only if it does not exist (`wx`, 0600); EEXIST returns false. */
export function createFileExclusive(path: string, contents: string): boolean {
  try {
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(fd, contents, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(`could not create "${path}"${code === undefined ? "" : ` (${code})`} — nothing was changed`);
  }
}

/** Active model of the raw global layer (`activeProfileId` or first provider) as `provider/id`; `undefined` when it cannot be derived. */
export function activeModelRefFromGlobal(raw: Record<string, unknown>): string | undefined {
  const providers = isPlainObject(raw.providers) ? raw.providers : undefined;
  if (providers === undefined) return undefined;
  const active = typeof raw.activeProfileId === "string" && isPlainObject(providers[raw.activeProfileId])
    ? raw.activeProfileId
    : Object.keys(providers)[0];
  if (active === undefined) return undefined;
  const models = Array.isArray(raw.models) ? raw.models : [];
  const model = models.find((entry): entry is Record<string, unknown> => (
    isPlainObject(entry) && entry.provider === active && typeof entry.id === "string"
  ));
  return model === undefined ? undefined : `${active}/${model.id as string}`;
}

export interface FirstRunConfigResult {
  projectCreated: boolean;
  globalCreated: boolean;
}

/**
 * @deprecated #611: replaced by the setup wizard (`src/chat/setup.ts`), which is
 * the only writer at the TUI terms gate; removal is a follow-up.
 *
 * First-run da TUI (#559): com config implícita (`allowMissing`), garante o
 * `config.json` global (template vazio, `wx` 0600) e cria o
 * `astro.config.json` se ausente **e** houver um modelo derivável na camada
 * global — o template grava só `agent.model` (nada de `preset`/`mode`, para
 * nunca alargar o global, ADR-0029; sem segredo, I-03). Sem provider ainda,
 * o projeto não é criado aqui: o setup de provider cria os dois juntos.
 * Nunca sobrescreve (`wx`); `ASTRO_NO_GLOBAL_CONFIG=1` desliga o global e,
 * sem camada global, também o projeto. Com `--config` explícito
 * (`allowMissing=false`) não cria nada. O chamador trata falha como aviso: o
 * boot segue em zero-config.
 */
export function ensureFirstRunConfig(
  configPath: string,
  opts: { env?: NodeJS.ProcessEnv; allowMissing?: boolean } = {},
): FirstRunConfigResult {
  if (opts.allowMissing !== true) return { projectCreated: false, globalCreated: false };
  const env = opts.env ?? process.env;
  let globalCreated = false;
  if (env.ASTRO_NO_GLOBAL_CONFIG !== "1") {
    const globalPath = globalConfigPath(env);
    if (!existsSync(globalPath)) {
      mkdirSync(dirname(globalPath), { recursive: true, mode: 0o700 });
      globalCreated = createFileExclusive(globalPath, GLOBAL_CONFIG_TEMPLATE);
    }
  }
  let projectCreated = false;
  if (!existsSync(configPath) && env.ASTRO_NO_GLOBAL_CONFIG !== "1") {
    let modelRef: string | undefined;
    try {
      const globalPath = globalConfigPath(env);
      if (existsSync(globalPath)) modelRef = activeModelRefFromGlobal(loadConfigRaw(globalPath));
    } catch {
      modelRef = undefined; // unreadable global: does not risk writing an invalid project
    }
    if (modelRef !== undefined) {
      projectCreated = createFileExclusive(configPath, `${JSON.stringify({ agent: { model: modelRef } }, null, 2)}\n`);
    }
  }
  return { projectCreated, globalCreated };
}
