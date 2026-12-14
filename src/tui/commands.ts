/** Comandos de barra compartilhados pelo REPL e pela TUI: puro, sem React. */
import { HELP_TEXT, resolveModeCommand, resolveShellCommand, unknownCommandMessage, type ReplCommand } from "../chat/commands";
import { detailsLines, providerLine, type ChatSession } from "../chat/repl";
import { DEFAULT_PERMISSION_MODE, PERMISSION_MODES } from "../permissions";
import { toSessionRecord } from "../chat/store";
import type { SessionApi, SessionSummary as ApiSessionSummary } from "../chat/session-api";
import { redactSecrets } from "../sanitize-external";
import { exportSession } from "../chat/export";
import { initAgents } from "../chat/init";
import { usageLines } from "../chat/usage";
import { DEFAULT_MEMORY_MAX_CHARS, loadMemory, memoryReport } from "../memory";
import { termsReport } from "../terms";
import { THEMES, isTheme, TIMELINE_VERBOSITIES, isTimelineVerbosity, type Theme, type TimelineVerbosity } from "./theme";
import { detectHostShells } from "../tools/host-shell";
import {
  CONTROL_ENTRY_WARNING,
  EDITABLE_CONFIG_KEYS,
  isEditableConfigKey,
  parseConfigEditValue,
} from "../core/config-edit";

import type { TimelineTurn } from "./timeline";

export type EntryKind = "user" | "assistant" | "info" | "error" | "shell" | "timeline";

export interface Entry {
  kind: EntryKind;
  text: string;
  /** #908: stable identity used as the `<Static>` key; assigned by `createEntry`. */
  id?: string;
  /** Estado da sessão (#480): cinza e uma vez por sessão; comando comum não deduplica. */
  state?: boolean;
  /** Bloco shell (#560): comando executado e metadados do cabeçalho (cwd/exit). */
  shell?: { command: string; cwd: string; exitLabel: string; isError: boolean };
  /** Turn timeline (#635): rendered by the pure renderer, bodies keyed by `callId`. */
  timeline?: TimelineTurn;
  results?: Readonly<Record<string, string>>;
}

let entrySequence = 0;

/**
 * #908: every history entry is born with a stable id (`entry-1`, `entry-2`, …) from a
 * monotonic module counter, so `<Static>` keys never fall back to the array index.
 */
export function createEntry(entry: Entry): Entry {
  if (entry.id !== undefined) return entry;
  entrySequence += 1;
  return { ...entry, id: `entry-${entrySequence}` };
}

export interface CommandState {
  lastFile?: string;
  /** Tema ativo e aplicador (persiste + troca ao vivo) para `/theme` (#64). */
  theme?: Theme;
  setTheme?(theme: Theme): void;
  /** Active verbosity and applier (persists + switches live) for `/timeline` (#679). */
  verbosity?: TimelineVerbosity;
  setVerbosity?(verbosity: TimelineVerbosity): void;
}

export interface CommandOutcome {
  entries: Entry[];
  exit?: boolean;
  /** Caminho gravado; `null` quando a gravação falhou (limpa o anterior). */
  lastFile?: string | null;
  /** Abre a tela de providers com o modo inicial. */
  openProviders?: { mode: "list" | "add" | "edit" | "remove"; target?: string };
  /** Abre a tela de configuração (`/config`, #273). */
  openConfig?: boolean;
  /** #1003: `/mode` sem arg abre a tela de configuração direto no seletor de modo. */
  openModePicker?: boolean;
  /** Abre o modal de sessões (`/sessions`, #64). */
  openSessions?: boolean;
  /** Abre a tela de log (`/log`, #514): `null` = buffer inteiro, número = últimas n linhas. */
  openLog?: number | null;
  /** F9 (#875): abre a tela de termos com o mesmo consent screen. */
  openTerms?: boolean;
}

type SlashCommand = Exclude<ReplCommand, { kind: "prompt" } | { kind: "empty" }>;

export interface RunCommandOptions {
  sessionApi?: SessionApi;
  cwd?: string;
  resumeId?: string;
  /** Shells presentes na máquina (#474); default = `detectHostShells()` (injetável no teste). */
  availableShells?: readonly string[];
  /** `state.json` lido pelo `/terms` (#479); default = `$ASTRO_HOME/state.json` (injetável no teste). */
  termsPath?: string;
}

function messageOf(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

/** Executa um comando que não é turno; devolve entradas para a UI renderizar. */
async function runCommandInner(
  command: SlashCommand,
  session: ChatSession,
  state: CommandState,
  options: RunCommandOptions = {},
): Promise<CommandOutcome> {
  const { sessionApi, resumeId, cwd = process.cwd() } = options;
  switch (command.kind) {
    case "help":
      return { entries: [{ kind: "info", text: HELP_TEXT }] };
    case "clear":
      // #773: async clear also closes/restarts the parent subagent epoch.
      await session.clear();
      return { entries: [{ kind: "info", text: "context cleared" }] };
    case "exit":
      return { entries: [], exit: true };
    case "unknown":
      return { entries: [{ kind: "info", text: unknownCommandMessage(command.raw) }] };
    case "attach":
    case "paste":
    case "detach":
      return { entries: [{ kind: "info", text: "attachments: use /attach, /paste or /detach" }] };
    case "model": {
      if (command.model === undefined) {
        return { entries: [{ kind: "info", text: session.listModels().join("\n") }] };
      }
      try {
        return { entries: [{ kind: "info", text: `model: ${session.setModel(command.model)}` }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "mode": {
      const current = session.permissionMode?.() ?? DEFAULT_PERMISSION_MODE;
      const action = resolveModeCommand(command, current, session.setPermissionMode !== undefined);
      if (action.kind === "list") {
        // #1003: na TUI o /mode nu abre o picker na tela de configuração (como /config)
        return { entries: [], openModePicker: true };
      }
      if (action.kind === "invalid") {
        return { entries: [{ kind: "error", text: `invalid mode: ${action.mode} (use ${PERMISSION_MODES.join(", ")})` }] };
      }
      if (action.kind === "needs-confirm") {
        return { entries: [{ kind: "error", text: "bypass not enabled: every command would run on the host with your authority and no per-command review — confirm with /mode bypass confirm" }] };
      }
      if (action.kind === "unsupported" || session.setPermissionMode === undefined) {
        return { entries: [{ kind: "error", text: "this session does not allow changing the permission mode" }] };
      }
      try {
        return { entries: [{ kind: "info", text: `mode: ${session.setPermissionMode(action.mode)}` }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "shell": {
      const available = options.availableShells ?? detectHostShells();
      const action = resolveShellCommand(command, available, session.applyConfigEdits !== undefined);
      if (action.kind === "list") {
        const text = available.length === 0
          ? "no supported shell found on PATH (pwsh, powershell, cmd, bash, zsh, sh)"
          : `host shells: ${available.join(", ")}\nusage: /shell <shell> confirm (writes shell.default)`;
        return { entries: [{ kind: "info", text }] };
      }
      if (action.kind === "invalid") {
        return {
          entries: [{
            kind: "error",
            text: `shell unavailable: ${action.shell} (available: ${action.shells.join(", ") || "none"})`,
          }],
        };
      }
      if (action.kind === "needs-confirm") {
        return {
          entries: [{
            kind: "error",
            text: `shell.default unchanged: confirm with /shell ${action.shell} confirm`,
          }],
        };
      }
      if (action.kind === "unsupported") {
        return { entries: [{ kind: "error", text: "this session does not allow editing the config" }] };
      }
      try {
        session.applyConfigEdits!({ "shell.default": action.shell });
        return { entries: [{ kind: "info", text: `shell.default: ${action.shell} (written to config)` }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "config": {
      // /config <chave> <valor> na TUI aplica direto (paridade com o REPL, #558);
      // sem argumentos abre a tela.
      if (command.key !== undefined) {
        if (session.applyConfigEdits === undefined) {
          return { entries: [{ kind: "error", text: "this session does not allow editing the config" }] };
        }
        if (!isEditableConfigKey(command.key)) {
          return { entries: [{ kind: "error", text: `key not editable via /config — editable: ${EDITABLE_CONFIG_KEYS.join(", ")}` }] };
        }
        if ((command.rawValue ?? "").trim() === "") {
          return { entries: [{ kind: "error", text: `usage: /config ${command.key} <value> — editable: ${EDITABLE_CONFIG_KEYS.join(", ")}` }] };
        }
        try {
          const key = command.key;
          const value = parseConfigEditValue(key, command.rawValue ?? "");
          session.applyConfigEdits({ [key]: command.rawValue ?? "" });
          return { entries: [{ kind: "info", text: `saved: ${key} = ${value === null ? "null" : String(value)} (written to config)` }, ...(key === "preset" && value === "control" ? [{ kind: "info" as const, text: CONTROL_ENTRY_WARNING }] : [])] };
        } catch (error) {
          return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
        }
      }
      return { entries: [], openConfig: true };
    }
    case "theme": {
      const current = state.theme ?? "dark";
      if (command.theme === undefined) {
        const lines = THEMES.map((theme) => `${theme === current ? "→" : " "} ${theme}`);
        return { entries: [{ kind: "info", text: `${lines.join("\n")}\nactive: ${current}` }] };
      }
      if (!isTheme(command.theme)) {
        // do not echo the argument: it may be a secret pasted by mistake (I-03)
        return { entries: [{ kind: "error", text: `invalid theme (use ${THEMES.join(", ")})` }] };
      }
      if (state.setTheme === undefined) {
        return { entries: [{ kind: "error", text: "theme unavailable in this session" }] };
      }
      try {
        state.setTheme(command.theme);
        return { entries: [{ kind: "info", text: `theme: ${command.theme}` }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "timeline": {
      const current = state.verbosity ?? "standard";
      if (command.verbosity === undefined) {
        const lines = TIMELINE_VERBOSITIES.map((level) => `${level === current ? "→" : " "} ${level}`);
        return { entries: [{ kind: "info", text: `${lines.join("\n")}\nactive: ${current}` }] };
      }
      if (!isTimelineVerbosity(command.verbosity)) {
        // do not echo the argument: it may be a pasted secret (I-03)
        return { entries: [{ kind: "error", text: `invalid level (use ${TIMELINE_VERBOSITIES.join(", ")})` }] };
      }
      if (state.setVerbosity === undefined) {
        return { entries: [{ kind: "error", text: "timeline verbosity unavailable in this session" }] };
      }
      try {
        state.setVerbosity(command.verbosity);
        return { entries: [{ kind: "info", text: `timeline: ${command.verbosity}` }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "usage": {
      try {
        // #1001: codex-oauth swaps the token line for the limit windows (fail-soft n/a)
        const providerUsage = await session.usageLimits?.();
        return { entries: [{ kind: "info", text: usageLines(session.snapshot(), session.budgetStatus?.(), undefined, providerUsage).join("\n") }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "memory": {
      try {
        const snapshot = loadMemory({ cwd, maxChars: session.memoryMaxChars?.() ?? DEFAULT_MEMORY_MAX_CHARS });
        return { entries: [{ kind: "info", text: memoryReport(snapshot, command.pathsOnly === true ? { pathsOnly: true } : {}) }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "log": {
      // the buffer lives in the app (session memory); here we only open the screen (#514)
      if (command.arg === undefined) return { entries: [], openLog: null };
      const n = Number(command.arg);
      // isSafeInteger rejects a huge arg (becomes Infinity) plus 0/negative/fractional
      if (!/^\d+$/.test(command.arg) || !Number.isSafeInteger(n) || n < 1) {
        return { entries: [{ kind: "error", text: "usage: /log [n] — n integer ≥ 1" }] };
      }
      return { entries: [], openLog: n };
    }
    case "terms":
      // F9 (#875): the same consent screen, not a timeline dump.
      return { entries: [], openTerms: true };
    case "providers":
      return { entries: [], openProviders: { mode: "list" } };
    case "provider": {
      if (command.action === "use") {
        if (command.target === undefined) {
          return { entries: [], openProviders: { mode: "list" } };
        }
        try {
          return { entries: [{ kind: "info", text: `provider: ${session.setProvider(command.target)}` }] };
        } catch (error) {
          return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
        }
      }
      if (command.action === "list") {
        return { entries: [], openProviders: { mode: "list" } };
      }
      if (command.target === undefined) {
        return { entries: [], openProviders: { mode: command.action } };
      }
      return { entries: [], openProviders: { mode: command.action, target: command.target } };
    }
    case "sessions": {
      if (sessionApi === undefined) {
        return { entries: [{ kind: "info", text: "no persistence configured" }] };
      }
      if (command.delete !== undefined) {
        // deletion in the TUI is a modal key, with confirmation (#366)
        return { entries: [{ kind: "info", text: "in the TUI, use /sessions and press d to delete" }] };
      }
      // in the TUI the modal lists/renames/deletes/resumes; the REPL keeps the text listing (#64)
      return { entries: [], openSessions: true };
    }
    case "resume": {
      if (sessionApi === undefined) {
        return { entries: [{ kind: "info", text: "no persistence configured" }] };
      }
      if (command.ref === undefined) {
        return { entries: [{ kind: "info", text: "usage: /resume <number|id> (see /sessions)" }] };
      }
      try {
        let chosen: ApiSessionSummary | undefined;
        if (resumeId === undefined && /^\d+$/.test(command.ref)) {
          chosen = sessionApi.list()[Number(command.ref) - 1]; // sempre relê a lista (#64)
          if (chosen === undefined) {
            return { entries: [{ kind: "info", text: "index out of range; use /sessions" }] };
          }
        }
        const loaded = sessionApi.load(resumeId ?? chosen?.id ?? command.ref);
        await session.resume(loaded);
        state.lastFile = undefined;
        return {
          entries: [{ kind: "info", text: `session resumed: ${loaded.id} (${loaded.turns} turns)` }],
          lastFile: null,
        };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "compact": {
      try {
        const summary = await session.compact(command.force === true);
        return { entries: [{ kind: "info", text: summary }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "export": {
      try {
        const path = exportSession(session.snapshot(), cwd, command.path);
        return { entries: [{ kind: "info", text: `session exported to ${path}` }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "init": {
      try {
        const path = initAgents(cwd);
        return { entries: [{ kind: "info", text: `AGENTS.md created at ${path}` }] };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }] };
      }
    }
    case "session":
    case "details": {
      const lines = detailsLines(session.snapshot(), state.lastFile);
      if (sessionApi === undefined) lines[lines.length - 1] = "file: no persistence";
      return { entries: [{ kind: "info", text: lines.join("\n") }] };
    }
    case "save": {
      if (sessionApi === undefined) {
        return { entries: [{ kind: "info", text: "no persistence configured" }] };
      }
      try {
        sessionApi.save(toSessionRecord(session.snapshot()));
        return {
          entries: [{ kind: "info", text: `session saved to ${sessionApi.databasePath}` }],
          lastFile: sessionApi.databasePath,
        };
      } catch (error) {
        return { entries: [{ kind: "error", text: `error: ${messageOf(error)}` }], lastFile: null };
      }
    }
  }
}

/** Runs a non-turn command; every returned entry is born with a stable id (#908). */
export async function runCommand(
  command: SlashCommand,
  session: ChatSession,
  state: CommandState,
  options: RunCommandOptions = {},
): Promise<CommandOutcome> {
  const outcome = await runCommandInner(command, session, state, options);
  return { ...outcome, entries: outcome.entries.map(createEntry) };
}
