/** Minimal chat REPL (T1): injectable I/O and commands; the UI only talks to the session. */
import { HELP_TEXT, modeListText, parseCommand, resolveModeCommand, resolveShellCommand, unknownCommandMessage } from "./commands";
import { runProviderWizard } from "./provider-wizard";
import { configLines, type ConfigSummary } from "./config-summary";
import { DEFAULT_PERMISSION_MODE, PERMISSION_MODES, resolveAstroHome, type PermissionMode } from "../permissions";
import { loadAttachment, loadPastedText } from "../attachments/load";
import { attachmentSizeLabel, materializePrompt } from "../attachments/render";
import { readClipboardText } from "../attachments/clipboard";
import { isYes } from "./approvers";
import { dedupeKey, type AttachmentMeta, type LoadedAttachment } from "../attachments/model";
import { formatApprovalPrompt, type AttachmentApprover } from "../attachments/turn";
import { loadTrustedStore, trustStatePath } from "../trust";
import {
  CONTROL_ENTRY_WARNING,
  EDITABLE_CONFIG_KEYS,
  isEditableConfigKey,
  parseConfigEditValue,
  type EditableConfigKey,
} from "../core/config-edit";
import type { ProfileManager, ProfileView } from "../providers/profile-manager";
import { commitRemoval, denyRemoval, preflightRemoval, type RemovalSupport } from "../providers/removal";
import type { ModelInfo, ProviderInfo, SendTurnOptions, SessionSnapshot, TurnResult, RefreshModelsResult } from "./agent-session";
import { safeServedRef } from "../core/session";
import type { HealthCheck, HealthReport } from "../health";
import type { CodexLoginStart } from "../providers/codex-login";
import type { SessionApi, SessionSummary } from "./session-api";
import { activeSessionRefusal, sessionSummaryLine, toSessionRecord } from "./store";
import { exportSession } from "./export";
import { initAgents } from "./init";
import { isFatalSessionError } from "./session-errors";
import { redactSecrets } from "../sanitize-external";
import { usageLines, type ProviderUsage } from "./usage";
import { DEFAULT_MEMORY_MAX_CHARS, loadMemory, memoryReport } from "../memory";
import { termsReport } from "../terms";
import { detectHostShells } from "../tools/host-shell";
import type { BudgetStatus } from "../budget";
import type { QuotaStatus } from "../quota";

export interface ReplIO {
  read(prompt: string, opts?: { secret?: boolean; initialValue?: string }): Promise<string | null>;
  /** Reads only a fresh line (ignores the REPL queue); for deciders mid-turn. */
  readFresh?(prompt: string): Promise<string | null>;
  /**
   * Cancelable fresh line (#526): an aborted `signal` removes the pending waiter
   * and resolves `null` (deny), so the next typed line is not swallowed.
   */
  readCancelable?(prompt: string, signal?: AbortSignal): Promise<string | null>;
  write(text: string): void;
}

export interface ChatSession {
  readonly model: string;
  send(prompt: string, signal?: AbortSignal, onToken?: (text: string) => void, attachments?: AttachmentMeta[], turn?: SendTurnOptions): Promise<TurnResult>;
  compact(force?: boolean): Promise<string>;
  /** Async/idempotent since #773: closes/restarts the parent subagent epoch. */
  clear(): Promise<void>;
  resume(snapshot: SessionSnapshot): Promise<void>;
  setModel(ref: string): string;
  listModels(): string[];
  /** Metadata for the TUI picker; absent falls back to the plain list. */
  listModelInfo?(): ModelInfo[];
  /** Rebuilds the list with provider discovery (#921); absent = static list. */
  refreshModels?(): Promise<RefreshModelsResult>;
  listProviders(): ProviderInfo[];
  setProvider(name: string): string;
  /** Active provider name (status bar); absent derives from the model. */
  providerName?(): string;
  /** Active session permission mode (TUI footer/banner, #270); absent the TUI falls back to the default. */
  permissionMode?(): PermissionMode;
  /** Switches the permission mode at runtime via `/mode` (#271); returns the active mode. */
  setPermissionMode?(mode: PermissionMode): PermissionMode;
  /** Config summary for `/config` (#273); absent the REPL/TUI warn. */
  configSummary?(): ConfigSummary;
  /** `attachments.directory.showHidden` from the effective config for `/attach <dir>` (#392); absent = false. */
  attachmentsShowHidden?(): boolean;
  /** State paths (ledger/audit) for the `/attach` hard-block (#392); absent = none. */
  attachmentProtectedPaths?(): readonly string[];
  /** Persists `permissions.mode` to the config file and applies it to the session (#273). */
  savePermissionMode?(mode: PermissionMode): PermissionMode;
  /** Applies `/config <key> <value>` edits and persists to the file (#558); returns the new config. */
  applyConfigEdits?(edits: Partial<Record<EditableConfigKey, string>>): unknown;
  /** Revokes a trusted folder from the global store (#267); `false` if it was not listed. */
  revokeTrustedFolder?(dir: string): boolean;
  /** Trusted folders from the same store used by revocation (#267); absent uses the UI fallback. */
  trustedFolders?(): string[];
  /** Budget status derived from the ledger (`/usage`, #63); absent when no budget in config. */
  budgetStatus?(): BudgetStatus | undefined;
  /** Cap on injected memory (`memory.maxChars`, #532); absent uses the default. */
  memoryMaxChars?(): number;
  /** Quota status of the active domain (#64, F6-3); absent when no limit declared. */
  quotaStatus?(): QuotaStatus | undefined;
  /**
   * Provider-scoped usage for `/usage` (#1001): `undefined` when the active
   * provider is not codex-oauth; otherwise the codex windows, with
   * `usage: undefined` when the fetch failed (rendered `n/a`).
   */
  usageLimits?(): Promise<ProviderUsage | undefined>;
  /** Aggregated health, on demand (TUI status bar). */
  health?(): Promise<HealthReport>;
  /** Minimal real test of a provider, on demand. */
  probeProvider?(name: string): Promise<HealthCheck>;
  /** Codex device-flow login, on demand. */
  loginCodex?(name: string, signal?: AbortSignal): Promise<CodexLoginStart>;
  /** Reloads config/profiles from disk (after /provider add|edit|remove). */
  reload?(): void;
  /**
   * PL-5 (#668): preflight input + guarded commit context for `/provider remove`;
   * absent = removal unavailable. The session and the manager share the project
   * layer's presence, so a layer that vanishes is unreadable for both (#974).
   */
  removalSupport?(target: string, mutate: () => void): RemovalSupport;
  snapshot(): SessionSnapshot;
  /**
   * Task 10 (#805): async idempotent close; the parent epoch closes before the
   * process runtime. #859: a turn in flight is aborted and drained, so the
   * caller never has to time Ctrl+C by hand. A drained run audits
   * `run.completed` once; a turn that outlives the bound ends the run with
   * `run.cancelled {reason: "close_timeout"}` instead (issue option B).
   */
  close(): Promise<void>;
  /** Task 10 (#805, spec §5): driver-serialized user turn; absent = direct `send`. */
  submit?(prompt: string, signal?: AbortSignal, turn?: SendTurnOptions): Promise<TurnResult>;
  /** Task 10 (#805, spec §7): automatic wake turns, rendered outside a dispatched turn. */
  onWake?(listener: (result: TurnResult) => void): () => void;
}

export interface ReplOptions {
  sessionApi?: SessionApi;
  signal?: AbortSignal;
  /** ANSI colors only when the I/O is a terminal. */
  style?: boolean;
  /** Directory for `/export` and `/init` (I-11); default is the process. */
  cwd?: string;
  /** Global profile manager; absent keeps only the config list. */
  manager?: ProfileManager;
  /** Clipboard reader for `/paste` (test/injection); absent uses the native command. */
  clipboard?: () => string;
  /** Real TTY; without it, image approval and outside-cwd confirmation deny (fail closed). */
  interactive?: boolean;
}

function messageOf(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

function fmtCost(value: number | null): string {
  return value === null ? "n/a" : `US$ ${value.toFixed(6)}`;
}

const DIM = "\u001b[2m";
const RED = "\u001b[31m";
const RESET = "\u001b[0m";

function paint(text: string, code: string, style: boolean): string {
  return style ? `${code}${text}${RESET}` : text;
}

/** Elapsed since `startedAt`; invalid dates become "unknown". */
export function formatUptime(startedAt: string, now = Date.now()): string {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return "unknown";
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

function providerOf(model: string): string {
  const slash = model.indexOf("/");
  return slash === -1 ? "unknown" : model.slice(0, slash);
}

/** Session metadata for `/session` and `/details` (same formatter on both surfaces). */
export function detailsLines(snapshot: SessionSnapshot, lastFile: string | undefined, now = Date.now()): string[] {
  return [
    `session ${snapshot.id} · started ${snapshot.startedAt} · uptime ${formatUptime(snapshot.startedAt, now)}`,
    `provider: ${providerOf(snapshot.model)} · model ${snapshot.model} · turns ${snapshot.turns}`
      + ` · tokens ${snapshot.tokensIn}/${snapshot.tokensOut} · cost ${fmtCost(snapshot.costUsd)}`,
    ...(snapshot.resumedFrom === undefined
      ? []
      : [`resumed from ${snapshot.resumedFrom.id} (started ${snapshot.resumedFrom.startedAt})`]),
    `file: ${lastFile ?? (snapshot.resumedFrom === undefined
      ? "not saved yet"
      : `SessionApi (${snapshot.resumedFrom.id})`)}`,
  ];
}

export function profileListLine(view: ProfileView): string {
  const mark = view.source === "env" ? "◐" : view.active ? "●" : "○";
  const endpoint = view.baseUrl ?? view.credentialsPath ?? "-";
  const models = view.models.map((model) => model.id).join(",") || "-";
  const cred = view.credentialRef ?? "no key";
  return `${mark} ${view.name} (${view.id})  ${view.kind}  ${endpoint}  ${models}  cred=${cred}  [${view.source}]`;
}

function findProfile(manager: ProfileManager, target: string): ProfileView | undefined {
  const list = manager.list();
  return list.find((view) => view.id === target)
    ?? list.find((view) => view.name.toLowerCase() === target.toLowerCase());
}

export function providerLine(provider: ProviderInfo): string {
  const credential = provider.credentialRef === undefined ? "" : ` cred=${provider.credentialRef}`;
  return `${provider.name} (${provider.kind})${credential} quota=${provider.quotaDomain} models=${provider.models.join(",") || "-"}`;
}

export function statusLine(result: TurnResult): string {
  const note = [result.warning ? "⚠ context ≥80%" : "", result.trimmed ? "old turn discarded" : ""]
    .filter((item) => item !== "").join(" · ");
  const totals = `total ${result.totalTokensIn}/${result.totalTokensOut} · ${fmtCost(result.totalCostUsd)}`;
  // PL-7 (#668): requested model first, then the served identities, revalidated
  // here against the safe display rules (unsafe refs are suppressed, never
  // copied). One identity renders in short form; several render as a compact
  // ordered summary. The frozen catalog was applied at collection time, so a
  // reload that drops a provider never erases a finished turn's served refs.
  const served = (result.servedModels ?? [])
    .map((ref) => safeServedRef(ref))
    .filter((ref): ref is string => ref !== undefined);
  const servedSegment = served.length === 0
    ? ""
    : served.length === 1
      ? `served ${served[0]}`
      : `served ${served.length}× ${served.join(" → ")}`;
  // #594: tokens and cost in the conversation; no round counter.
  return `[${result.model}]${servedSegment === "" ? "" : ` ${servedSegment}`} ${result.tokensIn}/${result.tokensOut} tokens · ${totals}${note === "" ? "" : ` · ${note}`}`;
}

/** Runs the REPL until `/exit`, EOF or fatal error; always closes the session. */
export async function runRepl(session: ChatSession, io: ReplIO, opts: ReplOptions = {}): Promise<void> {
  const style = opts.style === true;
  const cwd = opts.cwd ?? process.cwd();
  let lastFile: string | undefined;
  let lastPersistError: string | undefined;
  let storeList: SessionSummary[] = [];
  const persist = (report = false): string | undefined => {
    if (opts.sessionApi === undefined) return undefined;
    try {
      opts.sessionApi.save(toSessionRecord(session.snapshot()));
      lastFile = opts.sessionApi.databasePath;
      lastPersistError = undefined;
      return lastFile;
    } catch (error) {
      const message = messageOf(error);
      if (report || message !== lastPersistError) io.write(paint(`error: ${message}`, RED, style));
      lastPersistError = message;
      lastFile = undefined;
      return undefined;
    }
  };
  io.write(paint("astro chat - /help for commands, /exit to exit", DIM, style));
  const astroHome = resolveAstroHome();
  const pending: LoadedAttachment[] = [];
  // Task 10 (#805, spec §7): automatic subagent wakes render like a normal answer.
  const offWake = session.onWake?.((result) => {
    io.write(result.final);
    io.write(paint(statusLine(result), DIM, style));
  });
  const listPending = (): string =>
    pending.length === 0
      ? "no pending attachments"
      : pending.map((attachment, index) => `${index + 1}. ${attachment.name} (${attachmentSizeLabel(attachment)})`).join("\n");
  // same numbers the user saw in /sessions: the delete index resolves against this list (#366)
  const storeListText = (): string =>
    storeList.length === 0
      ? "no saved sessions"
      : storeList.map((item, index) => sessionSummaryLine(item, index)).join("\n");
  const readFresh = (prompt: string): Promise<string | null> => (io.readFresh === undefined ? io.read(prompt) : io.readFresh(prompt));
  const confirmOutside = async (absolute: string): Promise<boolean> => {
    if (opts.interactive !== true) return false;
    const answer = await readFresh(`attachment outside cwd: ${absolute} — approve? [s/N] `);
    return isYes(answer);
  };
  const approveAttachment: AttachmentApprover = async (items) => {
    if (opts.interactive !== true) return false;
    io.write(formatApprovalPrompt(items));
    return isYes(await readFresh("approve send? [s/N] "));
  };
  try {
    for (;;) {
      const line = await io.read("astro> ");
      if (line === null) break;
      const command = parseCommand(line);
      if (command.kind === "empty") continue;
      if (command.kind === "exit") break;
      if (command.kind === "help") {
        io.write(HELP_TEXT);
        continue;
      }
      if (command.kind === "unknown") {
        io.write(unknownCommandMessage(command.raw));
        continue;
      }
      if (command.kind === "providers") {
        io.write(session.listProviders().map(providerLine).join("\n"));
        continue;
      }
      if (command.kind === "provider") {
        const manager = opts.manager;
        if (manager === undefined) {
          if (command.action === "use" && command.target !== undefined) {
            try {
              io.write(`provider: ${session.setProvider(command.target)}`);
            } catch (error) {
              io.write(`error: ${messageOf(error)}`);
            }
          } else {
            io.write(session.listProviders().map(providerLine).join("\n"));
          }
          continue;
        }
        const listText = (): string => manager.list().map(profileListLine).join("\n");
        const reloadSession = (): void => {
          try {
            session.reload?.();
          } catch (error) {
            io.write(`error reloading config: ${messageOf(error)}`);
          }
        };
        if (command.action === "list") {
          io.write(listText());
          continue;
        }
        if (command.action === "add") {
          const saved = await runProviderWizard(io, manager, {
            mode: "add",
            ...(command.target === undefined ? {} : { initialName: command.target }),
            onUse: (id) => {
              reloadSession();
              session.setProvider(id);
            },
          });
          if (saved !== undefined) {
            reloadSession();
            io.write(listText());
          }
          continue;
        }
        if (command.target === undefined) {
          io.write(`usage: /provider ${command.action} <name|id>`);
          continue;
        }
        const target = findProfile(manager, command.target);
        if (target === undefined) {
          io.write(`provider "${command.target}" not found`);
          continue;
        }
        if (command.action === "use") {
          try {
            if (target.source === "project") {
              io.write(`provider: ${session.setProvider(target.id)} (set in project; not persisted)`);
            } else if (target.source === "env") {
              io.write(`provider: ${session.setProvider(target.id)} (env; this session only)`);
            } else {
              manager.use(target.id);
              reloadSession();
              session.setProvider(target.id);
              io.write(`provider: ${session.model}`);
            }
          } catch (error) {
            io.write(`error: ${messageOf(error)}`);
          }
          continue;
        }
        if (command.action === "remove") {
          // PL-5 (#668): guarded removal — preflight, confirmation, guarded commit.
          if (target.source !== "global") {
            io.write(target.source === "project"
              ? `provider "${target.id}" is defined in astro.config.json; edit the file`
              : `provider "${target.id}" is ephemeral (env) and cannot be removed`);
            continue;
          }
          const support = session.removalSupport?.(target.id, () => manager.remove(target.id));
          if (support === undefined) {
            io.write("removal unavailable in this session");
            continue;
          }
          try {
            const preflight = preflightRemoval(support.input);
            if (!preflight.allowed) {
              const reasons = preflight.blockers.map((blocker) => blocker.reason).join("; ");
              io.write(`removal of "${target.id}" refused: ${reasons}`);
              denyRemoval(preflight, "blocked", support.context);
              continue;
            }
            // Confirmation sits between preflight and commit; only an explicit no
            // (or EOF) cancels — in pipe mode the next queued line answers here.
            const answer = await io.read(`remove "${target.id}"? [s/N] `);
            if (answer === null || /^(n|não|no)$/i.test(answer.trim())) {
              io.write(`removal cancelled: ${target.id}`);
              denyRemoval(preflight, "cancelled", support.context);
              continue;
            }
            const outcome = commitRemoval(preflight, support.context);
            if (outcome === "removed" || outcome === "committed_audit_incomplete") {
              io.write(`removed: ${target.id}`);
              reloadSession();
            } else if (outcome === "denied") {
              io.write(`removal refused: ${target.id}`);
            } else {
              io.write(`error: removal of "${target.id}" failed`);
            }
          } catch (error) {
            // A failed audit append (or any removal-service error) must not kill the chat.
            io.write(`error: ${messageOf(error)}`);
          }
          continue;
        }
        const saved = await runProviderWizard(io, manager, { mode: "edit", profile: target });
        if (saved !== undefined) {
          reloadSession();
          io.write(listText());
        }
        continue;
      }
      if (command.kind === "session" || command.kind === "details") {
        const lines = detailsLines(session.snapshot(), lastFile);
        if (opts.sessionApi === undefined) lines[lines.length - 1] = "file: no persistence";
        io.write(lines.join("\n"));
        continue;
      }
      if (command.kind === "save") {
        if (opts.sessionApi === undefined) {
          io.write("no persistence configured");
          continue;
        }
        const saved = persist(true);
        if (saved !== undefined) io.write(`session saved to ${saved}`);
        continue;
      }
      if (command.kind === "sessions") {
        if (opts.sessionApi === undefined) {
          io.write("no persistence configured");
          continue;
        }
        if (command.delete !== undefined) {
          try {
            if (command.delete === "") {
              io.write("usage: /sessions delete <number|id>");
              continue;
            }
            // the number is from the shown list; the fresh list may have changed with auto-save (#366)
            if (storeList.length === 0) storeList = opts.sessionApi.list();
            let chosen: SessionSummary | undefined;
            if (/^\d+$/.test(command.delete)) {
              chosen = storeList[Number(command.delete) - 1] ?? storeList.find((item) => item.id === command.delete);
              if (chosen === undefined) {
                io.write("index out of range; use /sessions");
                continue;
              }
            } else {
              // id is identity, not position: accept the fresh list if the shown one lagged behind
              chosen = storeList.find((item) => item.id === command.delete)
                ?? opts.sessionApi.list().find((item) => item.id === command.delete);
              if (chosen === undefined) {
                io.write("session not found; use /sessions");
                continue;
              }
            }
            const refusal = activeSessionRefusal(session.snapshot(), chosen.id);
            if (refusal !== undefined) {
              io.write(refusal);
              continue;
            }
            if (opts.interactive !== true) {
              io.write("deletion requires interactive confirmation; use the TUI (/sessions, d)");
              continue;
            }
            const answer = await readFresh(`delete session ${chosen.id}? [s/N] `);
            if (!isYes(answer)) {
              io.write(`deletion cancelled: ${chosen.id}`);
              continue;
            }
            const deleted = opts.sessionApi.delete(chosen.id);
            storeList = opts.sessionApi.list();
            io.write(deleted ? `session deleted: ${chosen.id}` : `session not found: ${chosen.id}`);
            io.write(storeListText());
          } catch (error) {
            io.write(`error: ${messageOf(error)}`);
          }
          continue;
        }
        try {
          storeList = opts.sessionApi.list();
          io.write(storeListText());
        } catch (error) {
          io.write(`error: ${messageOf(error)}`);
        }
        continue;
      }
      if (command.kind === "resume") {
        if (opts.sessionApi === undefined) {
          io.write("no persistence configured");
          continue;
        }
        if (command.ref === undefined) {
          io.write("usage: /resume <number|id> (see /sessions)");
          continue;
        }
        try {
          let chosen: (typeof storeList)[number] | undefined;
          if (/^\d+$/.test(command.ref)) {
            if (storeList.length === 0) storeList = opts.sessionApi.list();
            chosen = storeList[Number(command.ref) - 1];
            if (chosen === undefined) {
              io.write("index out of range; use /sessions");
              continue;
            }
          } else {
            chosen = storeList.find((item) => item.id === command.ref);
          }
          const loaded = opts.sessionApi.load(chosen?.id ?? command.ref);
          await session.resume(loaded);
          lastFile = undefined;
          io.write(`session resumed: ${loaded.id} (${loaded.turns} turns)`);
        } catch (error) {
          io.write(`error: ${messageOf(error)}`);
        }
        continue;
      }
      if (command.kind === "export") {
        try {
          const path = exportSession(session.snapshot(), cwd, command.path);
          io.write(`session exported to ${path}`);
        } catch (error) {
          io.write(`error: ${messageOf(error)}`);
        }
        continue;
      }
      if (command.kind === "init") {
        try {
          io.write(`AGENTS.md created at ${initAgents(cwd)}`);
        } catch (error) {
          io.write(`error: ${messageOf(error)}`);
        }
        continue;
      }
      if (command.kind === "clear") {
        await session.clear();
        io.write("context cleared");
        continue;
      }
      if (command.kind === "compact") {
        try {
          const summary = await session.compact(command.force === true);
          io.write(summary);
        } catch (error) {
          io.write(`error: ${messageOf(error)}`);
        }
        continue;
      }
      if (command.kind === "model") {
        if (command.model === undefined) {
          io.write(session.listModels().join("\n"));
          continue;
        }
        try {
          io.write(`model: ${session.setModel(command.model)}`);
        } catch (error) {
          io.write(`error: ${messageOf(error)}`);
        }
        continue;
      }
      if (command.kind === "mode") {
        const current = session.permissionMode?.() ?? DEFAULT_PERMISSION_MODE;
        const action = resolveModeCommand(command, current, session.setPermissionMode !== undefined);
        if (action.kind === "list") {
          io.write(modeListText(action.current));
        } else if (action.kind === "invalid") {
          io.write(`invalid mode: ${action.mode} (use ${PERMISSION_MODES.join(", ")})`);
        } else if (action.kind === "needs-confirm") {
          io.write("bypass not enabled: every command would run on the host with your authority and no per-command review — confirm with /mode bypass confirm");
        } else if (action.kind === "unsupported") {
          io.write("this session does not accept changing the permission mode");
        } else {
          try {
            io.write(`mode: ${session.setPermissionMode!(action.mode)}`);
          } catch (error) {
            io.write(`error: ${messageOf(error)}`);
          }
        }
        continue;
      }
      if (command.kind === "shell") {
        const available = detectHostShells();
        const action = resolveShellCommand(command, available, session.applyConfigEdits !== undefined);
        if (action.kind === "list") {
          io.write(available.length === 0
            ? "no supported shell found in PATH (pwsh, powershell, cmd, bash, zsh, sh)"
            : `host shells: ${available.join(", ")}\nusage: /shell <shell> confirm (writes shell.default)`);
        } else if (action.kind === "invalid") {
          io.write(`shell unavailable: ${action.shell} (present: ${action.shells.join(", ") || "none"})`);
        } else if (action.kind === "needs-confirm") {
          io.write(`shell.default unchanged: confirm with /shell ${action.shell} confirm`);
        } else if (action.kind === "unsupported") {
          io.write("this session does not accept editing the config");
        } else {
          try {
            session.applyConfigEdits!({ "shell.default": action.shell });
            io.write(`shell.default: ${action.shell} (written to config)`);
          } catch (error) {
            io.write(`error: ${messageOf(error)}`);
          }
        }
        continue;
      }
      if (command.kind === "config") {
        if (command.key !== undefined) {
          // /config <key> <value>: edits and persists to the file (#558)
          if (session.applyConfigEdits === undefined) {
            io.write("this session does not accept editing the config");
            continue;
          }
          if (!isEditableConfigKey(command.key)) {
            io.write(`key not editable via /config — editable: ${EDITABLE_CONFIG_KEYS.join(", ")}`);
            continue;
          }
          if ((command.rawValue ?? "").trim() === "") {
            io.write(`usage: /config ${command.key} <value> — editable: ${EDITABLE_CONFIG_KEYS.join(", ")}`);
            continue;
          }
          try {
            const key = command.key;
            const value = parseConfigEditValue(key, command.rawValue ?? "");
            session.applyConfigEdits({ [key]: command.rawValue ?? "" });
            io.write(`saved: ${key} = ${value === null ? "null" : String(value)} (written to config)`);
            if (key === "preset" && value === "control") io.write(CONTROL_ENTRY_WARNING);
          } catch (error) {
            io.write(`error: ${messageOf(error)}`); // invalid value does not change the file
          }
          continue;
        }
        const summary = session.configSummary?.();
        if (summary === undefined) {
          io.write("config unavailable in this session");
        } else {
          let trusted: readonly string[] = [];
          try {
            trusted = session.trustedFolders?.() ?? loadTrustedStore(trustStatePath()).folders;
          } catch (error) {
            io.write(`error: ${messageOf(error)}`); // invalid trust store does not take down /config
          }
          io.write(configLines(summary, trusted).join("\n"));
        }
        continue;
      }
      if (command.kind === "usage") {
        try {
          // #1001: codex-oauth swaps the token line for the limit windows (fail-soft n/a)
          const providerUsage = await session.usageLimits?.();
          io.write(usageLines(session.snapshot(), session.budgetStatus?.(), undefined, providerUsage).join("\n"));
        } catch (error) {
          // corrupted ledger does not take down the REPL: prints the redacted error and continues
          io.write(paint(`error: ${messageOf(error)}`, RED, style));
        }
        continue;
      }
      if (command.kind === "memory") {
        try {
          const snapshot = loadMemory({
            cwd,
            maxChars: session.memoryMaxChars?.() ?? DEFAULT_MEMORY_MAX_CHARS,
          });
          io.write(memoryReport(snapshot, command.pathsOnly === true ? { pathsOnly: true } : {}));
        } catch (error) {
          io.write(paint(`error: ${messageOf(error)}`, RED, style));
        }
        continue;
      }
      if (command.kind === "terms") {
        // unreadable state.json state becomes a warning; never takes down the REPL (#591)
        io.write(termsReport());
        continue;
      }
      if (command.kind === "log") {
        // the log buffer is TUI-only (#514); the REPL has no screen to open
        io.write("session log: TUI only (astro · /log)");
        continue;
      }
      if (command.kind === "theme") {
        io.write("theme: TUI only (astro · /theme)");
        continue;
      }
      if (command.kind === "timeline") {
        // timeline verbosity lives in the TUI project config; the REPL has no timeline (#679)
        io.write("timeline verbosity: TUI only (astro · /timeline)");
        continue;
      }
      if (command.kind === "attach") {
        if (command.path === undefined) {
          io.write(listPending());
          continue;
        }
        try {
          const attachment = await loadAttachment({
            path: command.path,
            ...(command.range === undefined ? {} : { range: command.range }),
            cwd,
            astroHome,
            showHidden: session.attachmentsShowHidden?.() === true,
            ...(session.attachmentProtectedPaths === undefined ? {} : { protectedPaths: session.attachmentProtectedPaths() }),
            confirmOutsideCwd: confirmOutside,
          });
          const existing = pending.find((item) => dedupeKey(item) === dedupeKey(attachment));
          if (existing !== undefined) { io.write(paint(`error: attachment already added: ${existing.name} (the same attachment is already pending)`, RED, style)); continue; }
          pending.push(attachment);
          io.write(`attachment added: ${command.path}\n${listPending()}`);
        } catch (error) {
          io.write(paint(`error: ${messageOf(error)}`, RED, style));
        }
        continue;
      }
      if (command.kind === "paste") {
        try {
          const text = opts.clipboard === undefined ? readClipboardText() : opts.clipboard();
          const pasted = loadPastedText(text);
          const existing = pending.find((item) => dedupeKey(item) === dedupeKey(pasted));
          if (existing !== undefined) { io.write(paint(`error: attachment already added: ${existing.name} (the same attachment is already pending)`, RED, style)); continue; }
          pending.push(pasted);
          io.write(`attachment added: clipboard\n${listPending()}`);
        } catch (error) {
          io.write(paint(`error: ${messageOf(error)}`, RED, style));
        }
        continue;
      }
      if (command.kind === "detach") {
        if (command.target === undefined) {
          io.write(listPending());
          continue;
        }
        if (command.target === "all") {
          pending.length = 0;
          io.write("attachments removed");
          continue;
        }
        const index = Number(command.target);
        if (!Number.isInteger(index) || index < 1 || index > pending.length) {
          io.write(`invalid attachment: ${command.target}`);
          continue;
        }
        pending.splice(index - 1, 1);
        io.write(listPending());
        continue;
      }
      try {
        const prompt = materializePrompt(command.text, pending);
        const turnOptions = pending.length === 0 ? undefined : { attachments: pending, approveAttachment };
        // Task 10 (#805, spec §5): user turns go through the parent driver when present.
        const result = await (session.submit !== undefined
          ? session.submit(prompt, opts.signal, turnOptions)
          : session.send(prompt, opts.signal, undefined, undefined, turnOptions));
        pending.length = 0;
        io.write(result.final);
        io.write(paint(statusLine(result), DIM, style));
      } catch (error) {
        io.write(paint(`error: ${messageOf(error)}`, RED, style));
        if (isFatalSessionError(error)) break;
      } finally {
        persist();
      }
    }
  } finally {
    offWake?.();
    await session.close();
    persist();
  }
}
