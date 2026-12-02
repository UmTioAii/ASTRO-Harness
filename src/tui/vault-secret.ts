/**
 * Handlers for the secret typed on the providers screen (#350/#352): each ref
 * returned by `saveSecret` is privately associated with the transaction-created
 * credential (ID + opaque revision) and the previous active one, so the PL-5
 * (#668) rollback is compare-and-delete under the vault lock instead of a blind
 * delete that could remove a preexisting credential.
 */
import { isVaultCredentialRef, VAULT_REF_PREFIX } from "../secrets";
import { Vault, VaultRollbackConflictError, VAULT_LEGACY_REVISION, type VaultRollbackState } from "../vault";

export interface SecretHandlers {
  saveSecret(providerId: string, secret: string): string;
  discardSecret(ref: string): void;
}

export function createSecretHandlers(vault: Vault): SecretHandlers {
  // PL-5 (#668): ref -> exact state captured at create time. Unknown, foreign or
  // preexisting refs are not in this map and are ignored by discardSecret.
  const transactions = new Map<string, VaultRollbackState>();
  return {
    saveSecret(providerId, secret) {
      const active = vault.list().find((item) => item.providerId === providerId && item.active);
      const previous = active === undefined ? undefined : { id: active.id, revision: vault.read(active.id)?.revision ?? VAULT_LEGACY_REVISION };
      const created = vault.create({ providerId, label: "tui", secret });
      const ref = `${VAULT_REF_PREFIX}${created.id}`;
      transactions.set(ref, {
        providerId,
        created: { id: created.id, revision: vault.read(created.id)?.revision ?? VAULT_LEGACY_REVISION },
        previous,
      });
      return ref;
    },
    discardSecret(ref) {
      if (!isVaultCredentialRef(ref)) return;
      const state = transactions.get(ref);
      if (state === undefined) return; // arbitrary/preexisting ref: ignored (PL-5)
      try {
        vault.rollbackCreated(state);
      } catch (error) {
        if (error instanceof VaultRollbackConflictError) throw error; // typed conflict surfaces
        // Vault I/O or lock failure: pinned #352 behavior — rollback never throws on I/O errors.
        return;
      }
      // First completed discard forgets the transaction: repeated discard is a no-op.
      transactions.delete(ref);
    },
  };
}
