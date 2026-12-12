/** Completions do editor da TUI: `/` comandos e `@` arquivos (puro). */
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

/** Itens que o painel deve mostrar para a linha atual (sem corte fixo). */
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

/** Descrição de um comando para o painel de sugestões. */
export function commandDescription(name: string, commands: readonly CommandInfo[] = COMMANDS): string | undefined {
  return commands.find((command) => command.name === name)?.description;
}

export const MAX_VISIBLE_SUGGESTIONS = 8;

/** Janela de rolagem [start, end) que mantém `selected` visível. */
export function suggestionWindow(length: number, selected: number, max = MAX_VISIBLE_SUGGESTIONS): { start: number; end: number } {
  return listWindow(length, selected, max);
}

/** Aplica a escolha à linha: comando substitui tudo; arquivo mantém o texto anterior. */
export function applyCompletion(line: string, choice: string): string {
  if (line.startsWith("/")) return choice;
  const at = line.lastIndexOf("@");
  if (at < 0) return line;
  return `${line.slice(0, at)}${choice} `;
}

export type EnterAction = "apply-completion" | "run";

/**
 * Semântica do Enter com o menu de sugestões aberto (#741): uma pressão decide.
 * Sem sugestão ativa, linha já igual ao comando destacado ou linha com argumento
 * → "run"; prefixo de comando de barra → "apply-completion", que `keys.ts`
 * aplica **e** envia na mesma pressão. Completions de `@arquivo` ficam em
 * "run" (fora de escopo).
 *
 * Uma linha que é um comando exato sempre roda (#969): o painel filtra por
 * prefixo, então `/mode` também casa com `/model` e destaca `/model`. Sem
 * esta regra, o Enter executa `/model` em vez do `/mode` digitado.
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
