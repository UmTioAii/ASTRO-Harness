/**
 * Migração de `credentialRef` para o cofre (ADR-0019, #311 B.3): lê o valor
 * da env nomeada, cria a credencial no cofre e troca só a referência no
 * profile/config. Dry-run por default; o segredo nunca é impresso (I-03).
 */
import { ConfigError, updateConfigProviderCredentialRef } from "../core/config";
import { isEnvName, isVaultCredentialRef, isVaultRef } from "../secrets";
import { defaultScheme, Vault, vaultPath } from "../vault";
import { loadEffectiveConfig, loadProfileStore, providerIdentityFor, saveProfileStore, updateGlobalProviderCredentialRef } from "./profiles";

export interface VaultImportInput {
  provider: string;
  env: NodeJS.ProcessEnv;
  configPath: string;
  /** Store global; default `profilesPath(env)`. */
  storePath?: string;
  /** Injetável em testes; default lê o cofre do `ASTRO_HOME` do env. */
  vault?: Vault;
  /** Grava de fato; default false (dry-run). */
  apply?: boolean;
  /** Aceita o modo "plain" fora do Windows; default false. */
  allowPlain?: boolean;
  /** Injetável em testes; default `process.platform`. */
  platform?: NodeJS.Platform;
}

export interface VaultImportResult {
  provider: string;
  envName: string;
  source: "project" | "global";
  status: "planned" | "imported";
  vaultRef?: string;
  warning?: string;
}

const PLAIN_WARNING = 'warning: vault in "plain" mode (no OS cipher); the secret stays in a 0600 file';

/** Troca a ref de um perfil global: `config.json` (#491) ou store injetado (testes). */
function rewriteProfileRef(path: string | undefined, id: string, ref: string, env: NodeJS.ProcessEnv): void {
  if (path === undefined) {
    // Pós-#459/#491: a camada global é `config.json`; o legado não é lido nem escrito.
    updateGlobalProviderCredentialRef(env, id, ref);
    return;
  }
  // `storePath` injetado: writer atômico do store legado (testes e uso explícito).
  const store = loadProfileStore(path);
  const index = store.profiles.findIndex((item) => item.id === id);
  if (index < 0) throw new ConfigError(`provider "${id}" is not in the global store`);
  const profiles = [...store.profiles];
  profiles[index] = { ...profiles[index]!, credentialRef: ref };
  saveProfileStore({ ...store, profiles }, path);
}

/**
 * Planeja/executa a migração de um provider. Erros citam só nomes de env/ref,
 * nunca o valor; `apply` criar a credencial e trocar a referência.
 */
export function importVaultCredential(input: VaultImportInput): VaultImportResult {
  const effective = loadEffectiveConfig(input.configPath, {
    env: input.env,
    allowMissing: true,
    ...(input.storePath === undefined ? {} : { storePath: input.storePath }),
  });
  const providerConfig = effective.config.providers[input.provider];
  if (providerConfig === undefined) {
    throw new ConfigError(`provider "${input.provider}" is not configured`);
  }
  // Só openai-compat resolve `vault:` hoje; plugin/codex não leem o cofre.
  const compat = providerConfig as { kind: string; credentialRef?: unknown };
  if (compat.kind !== "openai-compat") {
    throw new ConfigError(`provider "${input.provider}" uses kind "${compat.kind}" and does not read the vault`);
  }
  const ref = typeof compat.credentialRef === "string" ? compat.credentialRef : undefined;
  if (ref === undefined || ref === "") {
    throw new ConfigError(`provider "${input.provider}" has no credentialRef to migrate`);
  }
  if (isVaultRef(ref)) {
    // Só ecoa o ref quando ele é um id de cofre bem formado; ref malformada
    // pode ser um segredo colado e nunca vai para a mensagem (I-03).
    if (isVaultCredentialRef(ref)) {
      throw new ConfigError(`provider "${input.provider}" already uses the vault (${ref})`);
    }
    throw new ConfigError(`provider "${input.provider}" has an invalid vault reference`);
  }
  if (!isEnvName(ref)) {
    throw new ConfigError(`the credentialRef of provider "${input.provider}" is not an environment variable name`);
  }
  const secret = input.env[ref];
  if (secret === undefined || secret === "") {
    throw new ConfigError(`set ${ref} in the environment to migrate`);
  }
  const { providerSource } = providerIdentityFor(effective, input.provider);
  if (providerSource === "env") {
    throw new ConfigError(
      "an environment profile is ephemeral and cannot be migrated; create a profile with /provider add",
    );
  }
  const source = providerSource === "project" ? "project" : "global";
  const scheme = defaultScheme(input.platform ?? process.platform);
  const warning = scheme === "plain" ? PLAIN_WARNING : undefined;
  // Dry-run não grava: planeja também em plain e avisa que o apply vai exigir
  // a confirmação explícita (--allow-plain).
  if (input.apply !== true) {
    return {
      provider: input.provider, envName: ref, source, status: "planned",
      ...(warning === undefined ? {} : { warning }),
    };
  }
  if (scheme === "plain" && input.allowPlain !== true) {
    throw new ConfigError('cofre em modo "plain" fora do Windows; use --allow-plain para aceitar o aviso (arquivo 0600)');
  }

  const vault = input.vault ?? new Vault(vaultPath(input.env));
  const previousActive = vault.list().find((item) => item.providerId === input.provider && item.active)?.id;
  const created = vault.create({ providerId: input.provider, label: ref, secret });
  const vaultRef = `vault:${created.id}`;
  try {
    if (source === "project") {
      updateConfigProviderCredentialRef(input.configPath, input.provider, vaultRef);
    } else {
      rewriteProfileRef(input.storePath, input.provider, vaultRef, input.env);
    }
  } catch (error) {
    try {
      vault.remove(created.id);
      // create desativou as demais do provider; restaura a ativa anterior.
      if (previousActive !== undefined) vault.activate(previousActive);
    } catch {
      // preserva o erro original da escrita
    }
    throw error;
  }
  return {
    provider: input.provider, envName: ref, source, status: "imported", vaultRef,
    ...(warning === undefined ? {} : { warning }),
  };
}

/** Linha de saída do comando, sem o segredo. */
export function formatVaultImport(result: VaultImportResult): string {
  const line = result.status === "planned"
    ? `plan: import ${result.envName} of provider "${result.provider}" into the vault and replace credentialRef with vault:<new-id> (use --apply to write)`
    : `importado: provider "${result.provider}" agora usa ${result.vaultRef}`;
  return result.warning === undefined ? line : `${result.warning}\n${line}`;
}
