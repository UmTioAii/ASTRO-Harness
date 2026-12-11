/** Keybindings da TUI (T2): leader `ctrl+x`; puro, sem React e sem I/O. */
import type { ChatSession } from "../chat/repl";
import { sessionSummaryLine } from "../chat/store";
import type { SessionApi } from "../chat/session-api";
import { redactSecrets } from "../sanitize-external";
import type { Entry } from "./commands";
import { nextTheme, type Theme } from "./theme";

export const LEADER = "ctrl+x";

export interface KeybindContext {
  session: Pick<ChatSession, "clear" | "listModels">;
  sessionApi?: Pick<SessionApi, "list">;
  theme: Theme;
  addEntries(entries: Entry[]): void;
  setTheme(theme: Theme): void;
  finish(): void;
  /** #928: opens the last committed entry in the pager. */
  openPager?(): void;
}

function clearContext(context: KeybindContext): void {
  context.addEntries([{ kind: "info", text: "context cleared" }]);
  // #773: clear is async (parent subagent epoch close/restart); the keybind
  // stays synchronous and reports a failure as an entry instead of throwing.
  void Promise.resolve(context.session.clear()).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    context.addEntries([{ kind: "error", text: `error: ${redactSecrets(message)}` }]);
  });
}

function listSessions(context: KeybindContext): void {
  const sessions = context.sessionApi?.list();
  if (sessions === undefined) {
    context.addEntries([{ kind: "info", text: "no persistence configured" }]);
    return;
  }
  const text = sessions.length === 0 ? "no saved sessions" : sessions.map((item, index) => sessionSummaryLine(item, index)).join("\n");
  context.addEntries([{ kind: "info", text }]);
}

function toggleTheme(context: KeybindContext): void {
  const theme = nextTheme(context.theme);
  context.setTheme(theme);
  context.addEntries([{ kind: "info", text: `theme: ${theme}` }]);
}

export const KEYBINDS: Record<string, { description: string; run(context: KeybindContext): void }> = {
  [`${LEADER} c`]: { description: "clear the context", run: clearContext },
  [`${LEADER} e`]: { description: "exit", run: (context) => context.finish() },
  [`${LEADER} q`]: { description: "exit", run: (context) => context.finish() },
  [`${LEADER} m`]: {
    description: "list models",
    run: (context) => context.addEntries([{ kind: "info", text: context.session.listModels().join("\n") }]),
  },
  [`${LEADER} n`]: { description: "new conversation", run: clearContext },
  [`${LEADER} l`]: { description: "list sessions", run: listSessions },
  [`${LEADER} t`]: { description: "cycle theme", run: toggleTheme },
  [`${LEADER} p`]: { description: "page the last message", run: (context) => context.openPager?.() },
};

/** Executa a combinação; devolve `false` quando ela não existe. */
export function runKeybind(key: string, context: KeybindContext): boolean {
  const action = KEYBINDS[key.toLowerCase()];
  if (action === undefined) return false;
  try {
    action.run(context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.addEntries([{ kind: "error", text: `error: ${redactSecrets(message)}` }]);
  }
  return true;
}
