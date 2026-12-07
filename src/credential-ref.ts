/**
 * `credentialRef` resolution (ADR-0019, #311): named env or `vault:<id>`.
 * The value exists only in memory; errors name the ref, never the secret (I-03).
 */
import { ConfigError } from "./core/config";
import { isVaultId, isVaultRef, looksLikeSecret, VAULT_REF_PREFIX } from "./secrets";

/** Minimal vault reader; `Vault` satisfies it without exposing the rest of the API. */
export interface VaultReader {
  read(id: string): { value: string; revision?: string } | undefined;
}

/** Resolved credential with its opaque revision (vault sources); the value exists only in memory (I-03). */
export interface ResolvedCredential {
  value: string;
  revision?: string;
}

/** Next step shown when the credential is missing (#510); never repeats a value (I-03). */
const NEXT_STEP_ENV = "export the variable in the shell or save the credential in the vault (astro providers vault-import; /provider in the TUI)";
const NEXT_STEP_VAULT = "save the credential in the vault (/provider in the TUI; astro providers vault-import on the CLI)";

/**
 * Single user-facing message for a missing/empty credential (#510), used by
 * `createProvider`, `health` and `doctor`: it names only the ref and the
 * provider, with the next step. A ref that looks like a secret has its name
 * suppressed (I-03).
 */
export function credentialMissingMessage(ref: string, provider?: string): string {
  if (looksLikeSecret(ref)) {
    return `set the provider environment variable (name suppressed: it looks like a secret) · ${NEXT_STEP_ENV}`;
  }
  if (isVaultRef(ref)) {
    return `vault credential "${ref}" is missing or empty · ${NEXT_STEP_VAULT}`;
  }
  const who = provider === undefined ? "" : ` (provider "${provider}")`;
  return `set ${ref} in the environment${who} · ${NEXT_STEP_ENV}`;
}

/** Erro tipado de credencial ausente/vazia (#510): `code` + mensagem com próximo passo; nunca ecoa o valor (I-03). */
export class CredentialMissingError extends Error {
  readonly code = "credential_missing";
  readonly credentialRef: string;
  constructor(ref: string, provider?: string) {
    super(credentialMissingMessage(ref, provider));
    this.name = "CredentialMissingError";
    this.credentialRef = ref;
  }
}

export function resolveCredentialSource(
  ref: string,
  env: Record<string, string | undefined>,
  vault: VaultReader,
): ResolvedCredential | undefined {
  if (!isVaultRef(ref)) {
    const value = env[ref];
    return value === undefined ? undefined : { value };
  }
  const id = ref.slice(VAULT_REF_PREFIX.length);
  // Never echo the malformed ref: the user may have pasted a secret into it.
  if (!isVaultId(id)) {
    throw new ConfigError(`invalid vault reference: use vault:<credentialId>`);
  }
  const entry = vault.read(id);
  if (entry === undefined) {
    // id absent from the vault is a missing credential (#510), not invalid config
    throw new CredentialMissingError(ref);
  }
  return { value: entry.value, ...(entry.revision === undefined ? {} : { revision: entry.revision }) };
}

export function resolveCredentialValue(
  ref: string,
  env: Record<string, string | undefined>,
  vault: VaultReader,
): string | undefined {
  return resolveCredentialSource(ref, env, vault)?.value;
}
