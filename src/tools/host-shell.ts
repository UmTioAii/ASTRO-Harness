/**
 * Host shell (#474, #599): closed vocabulary, detection of the shells present
 * and argv to run the model's command. It is the default path of `run_command`
 * since #599; the Docker path of ADR-0027 does not use this module.
 */

/** Shells that `/shell` lists; outside these the config does not accept an entry (#474). */
export const HOST_SHELLS = ["pwsh", "powershell", "cmd", "bash", "zsh", "sh"] as const;

export type HostShell = (typeof HOST_SHELLS)[number];

export function isHostShell(value: unknown): value is HostShell {
  return typeof value === "string" && (HOST_SHELLS as readonly string[]).includes(value);
}

/** Preference order per platform when `shell.default` is not set. */
const WINDOWS_ORDER: readonly HostShell[] = ["pwsh", "powershell", "cmd"];
const POSIX_ORDER: readonly HostShell[] = ["bash", "zsh", "sh"];

/**
 * Shells present on the machine, in the canonical order of `HOST_SHELLS`. `which` is
 * injectable for testing; the default is `Bun.which` (no new dependency).
 */
export function detectHostShells(
  which: (name: string) => string | null = (name) => Bun.which(name),
): HostShell[] {
  return HOST_SHELLS.filter((shell) => {
    try {
      return which(shell) !== null;
    } catch {
      return false; // fail-closed: failing to look it up = absent
    }
  });
}

export type HostShellSelection =
  | { kind: "shell"; shell: HostShell }
  | { kind: "error"; code: "shell_not_available" | "shell_none_available"; message: string };

/**
 * Chooses the host shell: `preferred` (config) only counts if present;
 * absent on the machine = an error (it never swaps shells silently). Without a preference,
 * it uses the platform's order among the present ones.
 */
export function selectHostShell(
  available: readonly HostShell[],
  preferred: string | undefined,
  platform: string = process.platform,
): HostShellSelection {
  const present = new Set(available);
  if (preferred !== undefined && preferred !== "") {
    if (isHostShell(preferred) && present.has(preferred)) return { kind: "shell", shell: preferred };
    return {
      kind: "error",
      code: "shell_not_available",
      message: `shell_not_available: shell.default "${preferred}" is not available on this machine`,
    };
  }
  const order = platform === "win32" ? WINDOWS_ORDER : POSIX_ORDER;
  const found = order.find((shell) => present.has(shell));
  return found === undefined
    ? { kind: "error", code: "shell_none_available", message: "shell_none_available: no supported shell found on the PATH" }
    : { kind: "shell", shell: found };
}

/** Host shell argv: the model's command is ONE argument, never interpolated by the harness. */
export function hostShellArgv(shell: HostShell, command: string): string[] {
  switch (shell) {
    case "pwsh":
    case "powershell":
      return [shell, "-NoProfile", "-NonInteractive", "-Command", command];
    case "cmd":
      return ["cmd.exe", "/d", "/s", "/c", command];
    case "bash":
    case "zsh":
    case "sh":
      return [shell, "-c", command];
  }
}
