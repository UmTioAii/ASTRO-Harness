/**
 * Root ignores file modes, so a `chmod 000` denial never happens at uid 0: the
 * read and the tmp+rename succeed and the test asserts the wrong thing (#721).
 * Guard for the posix-only permission tests.
 */
export function runningAsRoot(): boolean {
  return process.getuid?.() === 0;
}