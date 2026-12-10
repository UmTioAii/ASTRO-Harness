/**
 * Shared filesystem helpers for the test suite.
 */
import { chmodSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Recursively clears read-only bits (git object files ship as 0o444). */
function clearReadOnlyRecursive(root: string): void {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) clearReadOnlyRecursive(full);
    try {
      chmodSync(full, entry.isDirectory() ? 0o777 : 0o666);
    } catch {
      // best-effort
    }
  }
}

/**
 * rm -rf that tolerates read-only files (git objects) by clearing attributes
 * and retrying once. Never throws.
 */
export function forceRemove(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true });
    return;
  } catch {
    // fall through: clear read-only bits and retry
  }
  try {
    chmodSync(target, 0o777);
  } catch {
    // ignore
  }
  clearReadOnlyRecursive(target);
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    // give up quietly; sweeper/P3 will retry later
  }
}
