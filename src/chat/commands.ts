/** Comandos de barra do REPL do chat (T1): parser puro, sem I/O. */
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

export const HELP_TEXT = [
  "Comandos:",
  "  /help           esta ajuda",
  "  /model [alvo]   lista (REPL) ou abre o seletor (TUI); com alvo, troca",
  "  /mode [modo]    lista os modos e o ativo; /mode <modo> troca (bypass exige \"confirm\")",
  "  /shell [shell]  lista os shells do host presentes; /shell <shell> confirm grava shell.default",
  "  /config [chave valor]  resumo da config; com chave e valor, edita e persiste (ex.: /config run.maxTurns 1000, #558)",
  "  /providers      lista providers (kind, credencial, quota, modelos)",
  "  /provider       lista perfis (projeto, globais, env) e o ativo",
  "  /provider add   cria um perfil (catálogo ou custom)",
  "  /provider edit <nome|id>   edita um perfil global",
  "  /provider remove <nome|id> remove um perfil global",
  "  /provider use <nome|id>    ativa um perfil global",
  "  /session        id, início, modelo, turnos, tokens, custo e arquivo",
  "  /details        id, provider, modelo, uptime, turnos, tokens, custo e origem",
  "  /compact        resume o histórico (sem tools) e substitui por sumário",
  "  /compact force  ignora a pausa do breaker e força a compactação",
  "  /summarize      alias de /compact",
  "  /sessions       lista sessões gravadas (mais recentes primeiro)",
  "  /sessions delete <n|id>  exclui a sessão, com confirmação",
  "  /resume <n|id>  retoma uma sessão da lista ou pelo id",
  "  /save           grava a sessão sanitizada e mostra o caminho",
  "  /export [arquivo]  exporta a conversa em Markdown (default .astro/exports/)",
  "  /init           cria AGENTS.md no cwd se ainda não existir",
  "  /usage          uso da sessão (turnos, tokens, custo) e budget, se houver",
  "  /log [n]        log da sessão em memória (na TUI); com n, só as últimas n linhas",
  "  /memory [path]  memória injetada (blocos, arquivos e orçamento); com path, só os caminhos",
  "  /terms          the terms of use in full and the accepted version (#479)",
  "  /theme [tema]   lista ou troca o tema da TUI (dark, light, contrast; alias /themes)",
  "  /timeline [level] list or switch timeline verbosity (minimal, standard, full)",
  "  /attach <path> [ini:fim]  anexa arquivo ou diretório (fora do cwd pede confirmação)",
  "  /paste          anexa o texto do clipboard",
  "  /detach [n|all] lista ou remove anexos pendentes",
  "  /clear | /new   limpa o histórico (mantém o system)",
  "  /exit | /quit | /q  encerra a sessão",
  "Atalhos da TUI:",
  "  enter           decide uma vez: envia, ou aplica a completion e envia; no turno, enfileira",
  "  shift+enter     nova linha (kitty CSI 13;2u; linefeed legado também)",
  "  tab             completa comando ou @arquivo; ↑/↓ escolhem a sugestão; backspace apaga",
  "  ctrl+c ctrl+d   cancela o turno e encerra (de novo: encerra sem esperar)",
  "  ctrl+o          expande a saída das tools, ao vivo e nas entradas impressas com o modo ligado",
  "  ctrl+t          recolhe o bloco pensando e revela o reasoning, quando o provider emite",
  "  ctrl+x c        limpa o contexto",
  "  ctrl+x e        sai",
  "  ctrl+x q        sai",
  "  ctrl+x m        lista modelos",
  "  ctrl+x n        nova conversa (limpa o contexto)",
  "  ctrl+x l        lista sessões salvas",
  "  ctrl+x t        alterna o tema",
  "Aprovação (a pergunta ocupa o composer):",
  "  enter responde  s aprova uma vez · a aprova sempre · r recusa · n nega",
  "  tab ver diff    abre o diff quando a chamada tem patch",
  "Telas: esc volta; setas movem; enter confirma; ctrl+c/ctrl+d encerra",
].join("\n");

/** Nomes de comando (sem a barra), com aliases, na ordem do /help. */
export const COMMAND_NAMES = [
  "help", "model", "mode", "shell", "config", "providers", "provider", "session", "details", "compact", "summarize",
  "save", "sessions", "resume", "export", "init", "usage", "log", "memory", "terms", "theme", "timeline", "attach", "paste", "detach",
  "clear", "new", "exit", "quit", "q",
] as const;

/** O que o comando `/mode` manda fazer (puro; compartilhado por REPL e TUI, #271). */
export type ModeCommandAction =
  | { kind: "list"; current: PermissionMode }
  | { kind: "switch"; mode: PermissionMode }
  | { kind: "invalid"; mode: string }
  | { kind: "needs-confirm" }
  | { kind: "unsupported" };

/**
 * Decide a ação do `/mode` sem I/O (#271): listar, trocar, recusar modo inválido,
 * exigir `confirm` para entrar em `bypass` (perigoso) ou avisar que a sessão não
 * aceita troca (`canSet` false).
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

/** Texto da listagem de modos com o ativo marcado (`→`). */
export function modeListText(current: PermissionMode): string {
  const lines = PERMISSION_MODES.map((mode) => `${mode === current ? "→" : " "} ${mode}`);
  return `${lines.join("\n")}\nativo: ${current}`;
}

/** O que o `/shell` manda fazer (#474): listar, gravar (após confirm) ou recusar. */
export type ShellCommandAction =
  | { kind: "list"; shells: readonly string[] }
  | { kind: "switch"; shell: string }
  | { kind: "needs-confirm"; shell: string }
  | { kind: "invalid"; shell: string; shells: readonly string[] }
  | { kind: "unsupported" };

/**
 * Decide o `/shell` sem I/O (#474): só lista shells presentes e só grava
 * `shell.default` com `confirm`. Shell ausente da máquina nunca é aceito.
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

/** Comando mais próximo de `raw` por distância de edição; `undefined` quando nada chega perto. */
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

/** Mensagem de comando desconhecido, com sugestão quando há candidato próximo. */
export function unknownCommandMessage(raw: string): string {
  const suggestion = suggestCommand(raw);
  return suggestion === undefined
    ? `comando desconhecido: /${raw} (veja /help)`
    : `comando desconhecido: /${raw} — você quis dizer ${suggestion}?`;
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
      // Compatibilidade: /provider <nome> equivale a /provider use <nome>.
      return { kind: "provider", action: "use", target: arg.trim() };
  }
}

function parseAttach(arg: string): ReplCommand {
  if (arg === "") return { kind: "attach" };
  const parts = arg.split(/\s+/);
  const last = parts[parts.length - 1]!;
  // `ini:fim` só é range quando há path antes; um path numérico sozinho continua sendo path.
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
