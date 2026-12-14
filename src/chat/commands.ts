/** REPL slash commands (T1): pure parser, no I/O. */
import { isPermissionMode, PERMISSION_MODES, type PermissionMode } from "../permissions";

export type ProviderAction = "list" | "add" | "edit" | "remove" | "use";

export type ReplCommand =
  | { kind: "prompt"; text: string }
  | { kind: "empty" }
  | { kind: "help" }
  | { kind: "exit" }
  | { kind: "clear" }
  | { kind: "model"; model?: string }
  | { kind: "mode"; mode?: string; confirm?: boolean }
  | { kind: "shell"; shell?: string; confirm?: boolean }
  | { kind: "config"; key?: string; rawValue?: string }
  | { kind: "providers" }
  | { kind: "provider"; action: ProviderAction; target?: string }
  | { kind: "session" }
  | { kind: "details" }
  | { kind: "compact"; force?: boolean }
  | { kind: "save" }
  | { kind: "sessions"; delete?: string }
  | { kind: "resume"; ref?: string }
  | { kind: "export"; path?: string }
  | { kind: "init" }
  | { kind: "usage" }
  | { kind: "log"; arg?: string }
  | { kind: "memory"; pathsOnly?: boolean }
  | { kind: "terms" }
  | { kind: "theme"; theme?: string }
  | { kind: "timeline"; verbosity?: string }
  | { kind: "attach"; path?: string; range?: string }
  | { kind: "paste" }
  | { kind: "detach"; target?: string }
  | { kind: "unknown"; raw: string };

/** #917: one /help entry — the displayed label, every accepted command form, and the description. */
export interface HelpEntry {
  readonly label: string;
  readonly names: readonly string[];
  readonly description: string;
}

/** #917: one /help group; `HELP_TEXT` derives from this table. */
export interface HelpGroup {
  readonly header: string;
  readonly entries: readonly HelpEntry[];
}

/**
 * #917: the /help source of truth — six groups in display order. The composer
 * completion panel resolves a command name to its group through `names`
 * (see `commandGroup` in `src/tui/editor.ts`).
 */
export const HELP_GROUPS: readonly HelpGroup[] = [
  {
    header: "Session",
    entries: [
      { label: "/help", names: ["/help"], description: "this help" },
      { label: "/session", names: ["/session"], description: "id, start, model, turns, tokens, cost and file" },
      { label: "/details", names: ["/details"], description: "id, provider, model, uptime, turns, tokens, cost and origin" },
      { label: "/compact", names: ["/compact"], description: "summarizes the history (no tools) and replaces it with the summary" },
      { label: "/compact force", names: ["/compact"], description: "ignores the breaker pause and forces compaction" },
      { label: "/summarize", names: ["/summarize"], description: "alias of /compact" },
      { label: "/sessions", names: ["/sessions"], description: "lists saved sessions (most recent first)" },
      { label: "/sessions delete <n|id>", names: ["/sessions"], description: "deletes the session, with confirmation" },
      { label: "/resume <n|id>", names: ["/resume"], description: "resumes a session from the list or by id" },
      { label: "/save", names: ["/save"], description: "saves the sanitized session and shows the path" },
      { label: "/export [file]", names: ["/export"], description: "exports the conversation to Markdown (default .astro/exports/)" },
      { label: "/init", names: ["/init"], description: "creates AGENTS.md in the cwd if it does not exist yet" },
      { label: "/usage", names: ["/usage"], description: "session usage (turns, tokens, cost) and budget, if any" },
      { label: "/log [n]", names: ["/log"], description: "in-memory session log (in the TUI); with n, only the last n lines" },
      { label: "/memory [path]", names: ["/memory"], description: "injected memory (blocks, files and budget); with path, only the paths" },
      { label: "/terms", names: ["/terms"], description: "the terms of use in full and the accepted version (#479)" },
      { label: "/clear | /new", names: ["/clear", "/new"], description: "clears the history (keeps the system prompt)" },
      { label: "/exit | /quit | /q", names: ["/exit", "/quit", "/q"], description: "ends the session" },
    ],
  },
  {
    header: "Providers and models",
    entries: [
      { label: "/model [target]", names: ["/model"], description: "lists (REPL) or opens the picker (TUI); with target, switches" },
      { label: "/providers", names: ["/providers"], description: "lists providers (kind, credential, quota, models)" },
      { label: "/provider", names: ["/provider"], description: "lists profiles (project, global, env) and the active one" },
      { label: "/provider add", names: ["/provider"], description: "creates a profile (catalog or custom)" },
      { label: "/provider edit <name|id>", names: ["/provider"], description: "edits a global profile" },
      { label: "/provider remove <name|id>", names: ["/provider"], description: "removes a global profile" },
      { label: "/provider use <name|id>", names: ["/provider"], description: "activates a global profile" },
    ],
  },
  {
    header: "Config and appearance",
    entries: [
      { label: "/mode [mode]", names: ["/mode"], description: "opens the picker (TUI) or lists (REPL); /mode <mode> switches (bypass requires \"confirm\")" },
      { label: "/shell [shell]", names: ["/shell"], description: "lists the host shells present; /shell <shell> confirm writes shell.default" },
      { label: "/config [key value]", names: ["/config"], description: "config summary; with key and value, edits and persists (e.g. /config run.maxTurns 1000, #558)" },
      { label: "/theme [theme]", names: ["/theme", "/themes"], description: "lists or switches the TUI theme (dark, light, contrast; alias /themes)" },
      { label: "/timeline [level]", names: ["/timeline"], description: "list or switch timeline verbosity (minimal, standard, full)" },
    ],
  },
  {
    header: "Attachments",
    entries: [
      { label: "/attach <path> [start:end]", names: ["/attach"], description: "attaches a file or directory (outside the cwd asks for confirmation)" },
      { label: "/paste", names: ["/paste"], description: "attaches the clipboard text" },
      { label: "/detach [n|all]", names: ["/detach"], description: "lists or removes pending attachments" },
    ],
  },
  {
    header: "Shortcuts",
    entries: [
      { label: "enter", names: [], description: "decides once: sends, or applies the completion and sends; mid-turn, queues" },
      { label: "ctrl+j", names: [], description: "new line on every terminal (legacy linefeed 0x0a; kitty CSI 106;5u)" },
      { label: "shift+enter", names: [], description: "new line when the kitty protocol is negotiated (CSI 13;2u)" },
      { label: "tab", names: [], description: "completes command or @file; ↑/↓ choose the suggestion; backspace deletes" },
      { label: "ctrl+c ctrl+d", names: [], description: "cancels the turn and exits (again: exits without waiting)" },
      { label: "ctrl+o", names: [], description: "expands tool output, live and in printed entries with the mode on" },
      { label: "ctrl+t", names: [], description: "collapses the thinking block and reveals the reasoning, when the provider emits it" },
      { label: "ctrl+x c", names: [], description: "clears the context" },
      { label: "ctrl+x e", names: [], description: "exits" },
      { label: "ctrl+x q", names: [], description: "exits" },
      { label: "ctrl+x m", names: [], description: "lists models" },
      { label: "ctrl+x n", names: [], description: "new conversation (clears the context)" },
      { label: "ctrl+x l", names: [], description: "lists saved sessions" },
      { label: "ctrl+x t", names: [], description: "toggles the theme" },
      { label: "ctrl+x p", names: [], description: "pages the last committed message" },
      { label: "Screens", names: [], description: "esc back; arrows move; enter confirms; ctrl+c/ctrl+d exits" },
    ],
  },
  {
    header: "Approval",
    entries: [
      { label: "enter answers", names: [], description: "s approves once · a always approves · r rejects · n denies" },
      { label: "tab shows diff", names: [], description: "opens the diff when the call carries a patch" },
    ],
  },
];

/**
 * #917: the /help text, derived from `HELP_GROUPS` — one `header:` line per
 * group, entries indented and aligned per group, groups separated by a blank line.
 */
export const HELP_TEXT = HELP_GROUPS.map((group) => {
  const width = Math.max(...group.entries.map((entry) => entry.label.length));
  const lines = group.entries.map((entry) => `  ${entry.label.padEnd(width)}  ${entry.description}`);
  return [`${group.header}:`, ...lines].join("\n");
}).join("\n\n");

/** Command names (without the slash), with aliases, in /help order. */
export const COMMAND_NAMES = [
  "help", "model", "mode", "shell", "config", "providers", "provider", "session", "details", "compact", "summarize",
  "save", "sessions", "resume", "export", "init", "usage", "log", "memory", "terms", "theme", "timeline", "attach", "paste", "detach",
  "clear", "new", "exit", "quit", "q",
] as const;

/** What the `/mode` command asks for (pure; shared by REPL and TUI, #271). */
export type ModeCommandAction =
  | { kind: "list"; current: PermissionMode }
  | { kind: "switch"; mode: PermissionMode }
  | { kind: "invalid"; mode: string }
  | { kind: "needs-confirm" }
  | { kind: "unsupported" };

/**
 * Decides the `/mode` action without I/O (#271): list, switch, refuse an invalid
 * mode, require `confirm` to enter `bypass` (dangerous), or warn that the session
 * does not accept switching (`canSet` false).
 */
export function resolveModeCommand(
  command: { mode?: string; confirm?: boolean },
  current: PermissionMode,
  canSet: boolean,
): ModeCommandAction {
  if (command.mode === undefined) return { kind: "list", current };
  if (!isPermissionMode(command.mode)) return { kind: "invalid", mode: command.mode };
  if (command.mode === "bypass" && command.confirm !== true) return { kind: "needs-confirm" };
  if (!canSet) return { kind: "unsupported" };
  return { kind: "switch", mode: command.mode };
}

/** Mode listing text with the active one marked (`→`) and the usage hint (#1003). */
export function modeListText(current: PermissionMode): string {
  const lines = PERMISSION_MODES.map((mode) => `${mode === current ? "→" : " "} ${mode}`);
  return `${lines.join("\n")}\nactive: ${current}\nusage: /mode <mode> [confirm]`;
}

/** What the `/shell` command asks for (#474): list, write (after confirm), or refuse. */
export type ShellCommandAction =
  | { kind: "list"; shells: readonly string[] }
  | { kind: "switch"; shell: string }
  | { kind: "needs-confirm"; shell: string }
  | { kind: "invalid"; shell: string; shells: readonly string[] }
  | { kind: "unsupported" };

/**
 * Decides `/shell` without I/O (#474): only lists shells present and only writes
 * `shell.default` with `confirm`. A shell absent from the machine is never accepted.
 */
export function resolveShellCommand(
  command: { shell?: string; confirm?: boolean },
  available: readonly string[],
  canSet: boolean,
): ShellCommandAction {
  if (command.shell === undefined) return { kind: "list", shells: available };
  if (!available.includes(command.shell)) return { kind: "invalid", shell: command.shell, shells: available };
  if (command.confirm !== true) return { kind: "needs-confirm", shell: command.shell };
  if (!canSet) return { kind: "unsupported" };
  return { kind: "switch", shell: command.shell };
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = curr;
  }
  return prev[b.length]!;
}

/** Command closest to `raw` by edit distance; `undefined` when nothing comes close. */
export function suggestCommand(raw: string): string | undefined {
  const needle = raw.toLowerCase();
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const name of COMMAND_NAMES) {
    const distance = editDistance(needle, name);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = name;
    }
  }
  if (best === undefined) return undefined;
  const threshold = Math.max(2, Math.floor(best.length / 2));
  return bestDistance <= threshold ? `/${best}` : undefined;
}

/** Unknown-command message, with a suggestion when there is a close candidate. */
export function unknownCommandMessage(raw: string): string {
  const suggestion = suggestCommand(raw);
  return suggestion === undefined
    ? `unknown command: /${raw} (see /help)`
    : `unknown command: /${raw} — did you mean ${suggestion}?`;
}

function parseProvider(arg: string): ReplCommand {
  const [sub, ...rest] = arg.split(/\s+/).filter((part) => part !== "");
  if (sub === undefined) return { kind: "provider", action: "list" };
  const target = rest.join(" ").trim();
  switch (sub.toLowerCase()) {
    case "list":
      return { kind: "provider", action: "list" };
    case "add":
      return { kind: "provider", action: "add", ...(target === "" ? {} : { target }) };
    case "edit":
    case "remove":
    case "use":
      if (target === "") return { kind: "provider", action: sub.toLowerCase() as ProviderAction };
      return { kind: "provider", action: sub.toLowerCase() as ProviderAction, target };
    default:
      // Compatibility: /provider <name> is equivalent to /provider use <name>.
      return { kind: "provider", action: "use", target: arg.trim() };
  }
}

function parseAttach(arg: string): ReplCommand {
  if (arg === "") return { kind: "attach" };
  const parts = arg.split(/\s+/);
  const last = parts[parts.length - 1]!;
  // `start:end` is only a range when there is a path before it; a lone numeric path stays a path.
  if (parts.length > 1 && /^\d+(?::\d+)?$/.test(last)) {
    return { kind: "attach", path: parts.slice(0, -1).join(" "), range: last };
  }
  return { kind: "attach", path: arg };
}

export function parseCommand(line: string): ReplCommand {
  const text = line.trim();
  if (text === "") return { kind: "empty" };
  if (!text.startsWith("/")) return { kind: "prompt", text };
  const [name, ...rest] = text.slice(1).split(/\s+/);
  const arg = rest.join(" ").trim();
  switch ((name ?? "").toLowerCase()) {
    case "help":
      return { kind: "help" };
    case "exit":
    case "quit":
    case "q":
      return { kind: "exit" };
    case "clear":
    case "new":
      return { kind: "clear" };
    case "model":
      return { kind: "model", ...(arg === "" ? {} : { model: arg }) };
    case "mode": {
      const [first, second] = arg.split(/\s+/).filter((part) => part !== "");
      return {
        kind: "mode",
        ...(first === undefined ? {} : { mode: first.toLowerCase() }),
        ...(second !== undefined && second.toLowerCase() === "confirm" ? { confirm: true } : {}),
      };
    }
    case "config": {
      const [key, ...rest] = arg.split(/\s+/).filter((part) => part !== "");
      return { kind: "config", ...(key === undefined ? {} : { key, rawValue: rest.join(" ") }) };
    }
    case "shell": {
      const [first, second] = arg.split(/\s+/).filter((part) => part !== "");
      return {
        kind: "shell",
        ...(first === undefined ? {} : { shell: first.toLowerCase() }),
        ...(second !== undefined && second.toLowerCase() === "confirm" ? { confirm: true } : {}),
      };
    }
    case "providers":
      return { kind: "providers" };
    case "provider":
      return parseProvider(arg);
    case "session":
      return { kind: "session" };
    case "details":
      return { kind: "details" };
    case "compact":
    case "summarize":
      return arg.trim().toLowerCase() === "force"
        ? { kind: "compact", force: true }
        : { kind: "compact" };
    case "save":
      return { kind: "save" };
    case "sessions": {
      const [sub, ...rest] = arg.split(/\s+/).filter((part) => part !== "");
      if (sub?.toLowerCase() !== "delete") return { kind: "sessions" };
      return { kind: "sessions", delete: rest.join(" ").trim() };
    }
    case "resume":
      return { kind: "resume", ...(arg === "" ? {} : { ref: arg }) };
    case "export":
      return { kind: "export", ...(arg === "" ? {} : { path: arg }) };
    case "init":
      return { kind: "init" };
    case "usage":
      return { kind: "usage" };
    case "log":
      return { kind: "log", ...(arg === "" ? {} : { arg }) };
    case "memory":
      return arg.toLowerCase() === "path" ? { kind: "memory", pathsOnly: true } : { kind: "memory" };
    case "terms":
      return { kind: "terms" };
    case "theme":
    case "themes":
      return { kind: "theme", ...(arg === "" ? {} : { theme: arg.toLowerCase() }) };
    case "timeline":
      return { kind: "timeline", ...(arg === "" ? {} : { verbosity: arg.toLowerCase() }) };
    case "attach":
      return parseAttach(arg);
    case "paste":
      return { kind: "paste" };
    case "detach":
      return { kind: "detach", ...(arg === "" ? {} : { target: arg.toLowerCase() }) };
    default:
      return { kind: "unknown", raw: name ?? "" };
  }
}
