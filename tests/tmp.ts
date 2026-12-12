/**
 * Registry for temporary directories created by tests.
 *
 * Replaces bare `mkdtempSync(join(tmpdir(), prefix))` calls so every fixture
 * is tracked and removed when the importing test file finishes (afterAll) or,
 * as a fallback, when the process exits. Directories created through
 * `makeTmpDir` never accumulate in %TEMP%.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "bun:test";
import { forceRemove } from "./fs-utils";

const globalRegistry = globalThis as unknown as { __astroTmpDirs?: string[] };
const tracked: string[] = (globalRegistry.__astroTmpDirs ??= []);

function cleanupTrackedTmpDirs(): void {
  for (const dir of tracked.splice(0, tracked.length)) {
    forceRemove(dir);
  }
}

/**
 * Registers the per-file cleanup when the test runner is active.
 *
 * `bun:test` rejects `afterAll()` outside the runner, so a plain script that
 * imports this module (for example `scripts/subagent-smoke.ts` through
 * `tests/integration/helpers.ts`) would abort at import time. The process exit
 * hook below already covers that case, so the registration is best-effort.
 *
 * Only the runner rejection is swallowed; any other error is a real failure
 * and must not be hidden.
 */
function registerRunnerCleanup(): void {
  try {
    afterAll(() => cleanupTrackedTmpDirs());
  } catch (error) {
    const rejectedOutsideRunner = error instanceof Error
      && error.message.includes("outside of the test runner");
    if (!rejectedOutsideRunner) throw error;
  }
}

// Registered per importing test file; idempotent thanks to splice above.
registerRunnerCleanup();
process.on("exit", cleanupTrackedTmpDirs);

/**
 * Creates a mkdtemp directory under the OS temp dir, registered for
 * automatic cleanup. Drop-in replacement for
 * `mkdtempSync(join(tmpdir(), prefix))`.
 */
export function makeTmpDir(prefix = "astro-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tracked.push(dir);
  return dir;
}
