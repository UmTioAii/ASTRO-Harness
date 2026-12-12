/**
 * PL-3 (#668): atomic attempt capture and the per-turn credential guard.
 *
 * One logical provider call captures provider/model/endpoint/credential
 * atomically; every same-provider retry (adapter-internal or outer C6)
 * reuses that capture. A later logical call in the same turn compares its
 * fresh capture with the stored one and fails before the request with
 * `CredentialChangedError` (`auth`, `code: "credential_changed"`) when the
 * env/vault/Codex credential changed; the new pair is accepted only at the
 * next turn boundary.
 *
 * Captured values live only in private turn memory: they are non-enumerable
 * and redacted in JSON (I-03). No secret, secret hash or credential revision
 * ever reaches audit, ledger, errors, telemetry or diagnostics.
 */
import { ProviderError } from "./types";

/**
 * Typed rejection when a frozen credential changes inside a turn (PL-3).
 * Always `auth`: it never retries and never selects another ref, provider or
 * endpoint — C6/profile catches must rethrow it instead of falling back.
 */
export class CredentialChangedError extends ProviderError {
  readonly code = "credential_changed";
  constructor(ref: string) {
    super("auth", `credential "${ref}" changed during this turn; the new value is only accepted from the next turn`);
    this.name = "CredentialChangedError";
  }
}

/** Private credential material of one capture; never serialized (I-03). */
export interface CredentialSource {
  /** Secret value; exists only in private turn memory. */
  value: string;
  /** Opaque vault revision, when the source is the vault. */
  revision?: string;
  /** Codex account claim, when the source is the auth file. */
  accountId?: string;
  /**
   * Where the value came from when one frozen ref can serve two sources (Codex:
   * the ASTRO vault or the CLI file). The comparison covers it, so a source
   * switch inside a turn is rejected instead of resetting the guard.
   */
  origin?: "vault" | "file";
}

export interface CredentialCaptureInput {
  /**
   * Frozen `credentialRef` (env name, `vault:<id>` or Codex credentials path).
   * Always the capture key: a source switch can never start a new capture.
   */
  ref: string;
  /**
   * Name shown in `CredentialChangedError` when the source in use is not the
   * frozen ref (Codex vault grant: `vault:<id>`). Never a secret.
   */
  displayRef?: string;
  /** Quota domain of the destination; captures are keyed by ref + domain. */
  quotaDomain?: string;
  /** Reads the current credential source; called once per capture. */
  read: () => CredentialSource;
}

/**
 * Immutable attempt identity: `ref` and `quotaDomain` are public, the
 * credential material is private and redacted in JSON.
 */
export interface CapturedCredential {
  readonly ref: string;
  readonly quotaDomain: string;
  toJSON(): Record<string, string>;
}

class Capture implements CapturedCredential {
  readonly #source: CredentialSource;
  constructor(
    readonly ref: string,
    readonly quotaDomain: string,
    source: CredentialSource,
  ) {
    this.#source = { ...source };
  }
  /** Comparison runs only inside the guard's private memory; no hashing/serialization. */
  sameAs(source: CredentialSource): boolean {
    return this.#source.value === source.value
      && this.#source.revision === source.revision
      && this.#source.accountId === source.accountId
      && this.#source.origin === source.origin;
  }
  toJSON(): Record<string, string> {
    return { ref: this.ref, quotaDomain: this.quotaDomain, credential: "[REDACTED]" };
  }
}

/**
 * Turn-scoped guard: remembers the first accepted capture per frozen
 * `credentialRef` + quota domain and rejects later logical calls whose fresh
 * capture differs. One guard per turn (`RunRuntime.credentialGuard`); the
 * state dies with the turn.
 */
export class TurnCredentialGuard {
  readonly #captures = new Map<string, Capture>();

  capture(input: CredentialCaptureInput): CapturedCredential {
    const quotaDomain = input.quotaDomain ?? "default";
    const key = `${quotaDomain}\0${input.ref}`;
    const current = input.read();
    const existing = this.#captures.get(key);
    if (existing === undefined) {
      const capture = new Capture(input.ref, quotaDomain, current);
      this.#captures.set(key, capture);
      return capture;
    }
    if (!existing.sameAs(current)) throw new CredentialChangedError(input.displayRef ?? input.ref);
    return existing;
  }
}

const identities = new WeakMap<object, CredentialSource>();

/**
 * Internal: a leaf adapter exposes the credential it was constructed with so
 * the attempt wrapper can run it through the turn guard before the request.
 * WeakMap-keyed: nothing becomes enumerable or serializable (I-03).
 */
export function attachCredentialIdentity(target: object, source: CredentialSource): void {
  identities.set(target, source);
}

/** Internal: reads the identity attached by a leaf adapter, if any. */
export function credentialIdentityOf(target: object): CredentialSource | undefined {
  return identities.get(target);
}
