/** TUI editor completions: `/` commands and `@` files (pure). */
import { searchFiles } from "./files";
import { listWindow } from "./viewport";

export interface CommandInfo {
  readonly name: string;
  readonly description: string;
}

export const COMMANDS: readonly CommandInfo[] = [
  { name: "/help", description: "show this help" },
  { name: "/model", description: "list or switch the model" },
  { name: "/mode", description: "list or switch the permission mode (bypass asks for confirm)" },
  { name: "/shell", description: "list the host shells; write shell.default with confirm" },
  { name: "/config", description: "open the harness configuration screen" },
  { name: "/providers", description: "list the configured providers" },
  { name: "/provider", description: "manage profiles (add/edit/remove/use); on the screen, → lists models and enter switches the model" },
  { name: "/session", description: "summary of the current session" },
  { name: "/details", description: "details: provider, uptime, tokens, cost" },
  { name: "/sessions", description: "list, rename and delete saved sessions" },
  { name: "/resume", description: "resume a saved session" },
  { name: "/save", description: "save the session to disk" },
  { name: "/export", description: "export the conversation as Markdown" },
  { name: "/init", description: "create AGENTS.md in the current directory" },
  { name: "/usage", description: "session usage (turns, tokens, cost) and budget" },
  { name: "/log", description: "show the session log (with /log <n>, only the last n lines)" },
  { name: "/terms", description: "the terms of use in full and the accepted version" },
  { name: "/theme", description: "list or switch the theme (dark, light, contrast)" },
  { name: "/timeline", description: "list or switch timeline verbosity (minimal, standard, full)" },
  { name: "/compact", description: "summarize the history" },
  { name: "/summarize", description: "alias of /compact" },
  { name: "/attach", description: "attach a file or directory (path completion)" },
  { name: "/paste", description: "attach the clipboard text" },
  { name: "/detach", description: "list or remove pending attachments" },
  { name: "/new", description: "clear the history (alias of /clear)" },
  { name: "/clear", description: "clear the history" },
  { name: "/exit", description: "end the session" },
];

/** Items the panel shows for the current line (no fixed cap). */
export function completionItems(
  line: string,
  commands: readonly CommandInfo[] = COMMANDS,
  files: readonly string[] = [],
): string[] {
  if (line.startsWith("/") && !line.includes(" ")) {
    return commands.filter((command) => command.name.startsWith(line)).map((command) => command.name);
  }
  const at = line.lastIndexOf("@");
  if (at >= 0 && (at === 0 || /\s/.test(line[at - 1]!))) {
    const query = line.slice(at + 1);
    if (!/\s/.test(query)) return searchFiles(files, query).map((file) => `@${file}`);
  }
  return [];
}

/** Description of a command for the suggestion panel. */
export function commandDescription(name: string, commands: readonly CommandInfo[] = COMMANDS): string | undefined {
  return commands.find((command) => command.name === name)?.description;
}

export const MAX_VISIBLE_SUGGESTIONS = 8;

/** Scroll window [start, end) that keeps `selected` visible. */
export function suggestionWindow(length: number, selected: number, max = MAX_VISIBLE_SUGGESTIONS): { start: number; end: number } {
  return listWindow(length, selected, max);
}

/** Applies the choice to the line: a command replaces everything; a file keeps the previous text. */
export function applyCompletion(line: string, choice: string): string {
  if (line.startsWith("/")) return choice;
  const at = line.lastIndexOf("@");
  if (at < 0) return line;
  return `${line.slice(0, at)}${choice} `;
}

export type EnterAction = "apply-completion" | "run";

/**
 * Enter semantics with the suggestion menu open (#741): one press decides.
 * With no active suggestion, a line already equal to the highlighted command,
 * or a line with an argument, returns "run"; a slash-command prefix returns
 * "apply-completion", which `keys.ts` applies **and** sends in the same press.
 * `@file` completions return "run" (out of scope).
 *
 * A line that is an exact command name always runs (#969): the panel filters
 * by prefix, so `/mode` also matches `/model` and highlights `/model`. Without
 * this rule, Enter runs `/model` instead of the typed `/mode`.
 */
export function enterAction(
  line: string,
  suggestion: string | undefined,
  commands: readonly CommandInfo[] = COMMANDS,
): EnterAction {
  if (suggestion === undefined) return "run";
  if (!line.startsWith("/") || line.includes(" ")) return "run";
  if (commands.some((command) => command.name === line)) return "run";
  return line === suggestion ? "run" : "apply-completion";
}
