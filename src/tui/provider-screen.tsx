/** Full provider screen (TUI): list + shared wizard + models per provider (#555), never touching a secret. */
import { Box, Text, useInput, useWindowSize } from "ink";
import { useEffect, useRef, useState, type ReactElement } from "react";
import type { ProfileManager, ProfileView } from "../providers/profile-manager";
import { commitRemoval, denyRemoval, preflightRemoval, type RemovalPreflight, type RemovalSupport } from "../providers/removal";
import type { HealthCheck } from "../health";
import type { CodexLoginStart } from "../providers/codex-login";
import { priceLabel } from "../pricing";
import { redactSecrets } from "../sanitize-external";
import { isEnvName, isVaultCredentialRef, looksLikeSecret } from "../secrets";
import { formatProviderCheck } from "./health";
import type { ModelOption } from "./models";
import { listRows, listWindow, clipLine, estimateRows, clipTextRows } from "./viewport";
import type { ThemeColors } from "./theme";
import { ProviderWizardForm } from "./provider-wizard-form";

export interface ProviderScreenProps {
  manager: ProfileManager;
  colors: ThemeColors;
  /** F11 (#892): identity color for a provider id; selected rows keep `accent`. */
  tint?: (key: string) => string;
  /** `provider/id` model in use by the session, to tell it apart from the saved active one. */
  currentModel?: string;
  /** `credential` (#616): recovery starts at the credential step, keeping the rest of the profile. */
  initial?: { mode: "list" | "add" | "edit" | "remove" | "credential"; target?: string };
  onClose: () => void;
  onActivate: (id: string) => void;
  /** Recovery (#616): writes the new ref in the layer that owns the provider. */
  onCredentialRef?: (id: string, ref: string) => void;
  onChanged?: () => void;
  /** Models with metadata (cards) for the inline model switch per provider (#555). */
  modelInfo?: readonly ModelOption[];
  /** Switches the session model from `ref` (`provider/id`) inside the provider (#555). */
  onSelectModel?: (ref: string) => void;
  /** Minimal real provider test (C6); absent disables `t`. */
  onTest?: (id: string) => Promise<HealthCheck>;
  /** Codex device login flow; absent disables `l`. */
  onLogin?: (id: string, signal?: AbortSignal) => Promise<CodexLoginStart>;
  /** Saves a typed key in the vault and returns `vault:<id>`; absent = vault unavailable. */
  onSaveSecret?: (providerId: string, secret: string) => string;
  /** Rolls back a freshly created credential when the profile could not be saved. */
  onDiscardSecret?: (ref: string) => void;
}

function messageOf(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

export interface ProviderAction {
  readonly key: string;
  readonly label: string;
  readonly run: () => void;
}

/** Provider list menu actions: numbered (1-9), dispatched by `run`. */
export function listActions(opts: {
  current: ProfileView | undefined;
  canTest: boolean;
  canLogin: boolean;
  add: () => void;
  activate: () => void;
  edit: () => void;
  remove: () => void;
  test: () => void;
  login: () => void;
  close: () => void;
}): ProviderAction[] {
  const actions: ProviderAction[] = [{ key: "1", label: "Add provider", run: opts.add }];
  if (opts.current !== undefined) {
    actions.push({ key: `${actions.length + 1}`, label: "Set active", run: opts.activate });
    // Edit and Remove only apply to a global profile; the footer uses the same
    // predicate, so the two surfaces cannot disagree (#955).
    if (opts.current.source === "global") {
      actions.push({ key: `${actions.length + 1}`, label: "Edit", run: opts.edit });
      actions.push({ key: `${actions.length + 1}`, label: "Remove", run: opts.remove });
    }
    if (opts.canTest) actions.push({ key: `${actions.length + 1}`, label: "Test connection", run: opts.test });
    if (opts.canLogin) actions.push({ key: `${actions.length + 1}`, label: "Codex login", run: opts.login });
  }
  actions.push({ key: `${actions.length + 1}`, label: "Close", run: opts.close });
  return actions;
}

export function ProviderScreen({
  manager, colors, tint, currentModel, initial, onClose, onActivate, onChanged, modelInfo, onSelectModel, onTest, onLogin, onSaveSecret, onDiscardSecret, onCredentialRef,
}: ProviderScreenProps): ReactElement {
  const { columns, rows } = useWindowSize();
  const content = Math.max(10, (columns ?? 80) - 4);
  const initialList = manager.list();
  const initialTarget = initial?.target === undefined
    ? undefined
    : initialList.find((item) => item.id === initial.target)
      ?? initialList.find((item) => item.name.toLowerCase() === initial.target!.toLowerCase());
  const initialEdit = initial?.mode === "edit" && initialTarget?.source === "global" ? initialTarget : undefined;
  const initialRemove = initial?.mode === "remove" && initialTarget?.source === "global" ? initialTarget : undefined;
  const recovering = initial?.mode === "credential" ? initialTarget : undefined;
  const [view, setView] = useState<"list" | "form" | "remove" | "models">(
    initial?.mode === "add"
      ? "form"
      : initial?.mode === "edit"
        ? initialEdit === undefined ? "list" : "form"
        : initial?.mode === "remove"
          ? initialRemove === undefined ? "list" : "remove"
          : initial?.mode === "credential" ? (recovering === undefined ? "list" : "form") : "list",
  );
  const [initialName, setInitialName] = useState(initial?.mode === "add" ? initial.target : undefined);
  const [selected, setSelected] = useState(() => {
    if (initialTarget === undefined) return 0;
    const index = initialList.findIndex((item) => item.id === initialTarget.id);
    return index < 0 ? 0 : index;
  });
  const [editing, setEditing] = useState<ProfileView | undefined>(initialEdit ?? recovering);
  const [credential, setCredential] = useState(initialEdit?.credentialRef ?? "");
  const [message, setMessage] = useState<string | undefined>(() => {
    if (initial?.target === undefined) return undefined;
    if (initialTarget === undefined) return `provider "${initial.target}" not found`;
    if (initial?.mode === "edit" && initialEdit === undefined) {
      return `provider "${initial.target}" is ${initialTarget.source}; edit it through astro chat`;
    }
    if (initial?.mode === "remove" && initialRemove === undefined) {
      return `provider "${initial.target}" is ${initialTarget.source}; not removable here`;
    }
    return undefined;
  });
  const [testTarget, setTestTarget] = useState<ProfileView | undefined>(undefined);
  const [testing, setTesting] = useState(false);
  const [messageOk, setMessageOk] = useState(false);
  const [login, setLogin] = useState<{ target: ProfileView; url: string; userCode: string } | undefined>(undefined);
  const [loginTarget, setLoginTarget] = useState<ProfileView | undefined>(undefined);
  const [loginStarting, setLoginStarting] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuIndex, setMenuIndex] = useState(0);
  /** Provider whose model view is open (#555) and the selected model index in it. */
  const [modelsProvider, setModelsProvider] = useState<ProfileView | undefined>(undefined);
  const [modelIndex, setModelIndex] = useState(0);
  const removalInitError = useRef<string | undefined>(undefined);
  /**
   * PL-5 (#668): preflight captured before the remove modal opens. The modal
   * commits by this preflight's target id, never by the current row index.
   */
  const [removal, setRemoval] = useState<{ support: RemovalSupport; preflight: RemovalPreflight } | undefined>(() => {
    if (initialRemove === undefined) return undefined;
    try {
      const support = manager.removalSupport(initialRemove.id, () => manager.remove(initialRemove.id));
      const preflight = preflightRemoval(support.input);
      if (!preflight.allowed) denyRemoval(preflight, "blocked", support.context);
      return { support, preflight };
    } catch (error) {
      // Keep the screen alive: surface the removal-service/audit failure once mounted.
      removalInitError.current = `error: ${messageOf(error)}`;
      return undefined;
    }
  });
  const probeToken = useRef(0);
  const loginAbort = useRef<AbortController | undefined>(undefined);
  const loginBusy = useRef(false);

  useEffect(() => () => { loginAbort.current?.abort(); }, []);
  useEffect(() => {
    if (removalInitError.current !== undefined) setMessage(removalInitError.current);
  }, []);


  const list = manager.list();
  const current = list[Math.min(selected, Math.max(list.length - 1, 0))];

  /**
   * Models of a provider for the inline switch (#555): from `modelInfo`
   * (cards with status/price); without `modelInfo`, falls back to the profile's
   * declared models, all as "active".
   */
  const modelsOf = (providerId: string): ModelOption[] => {
    const fromInfo = (modelInfo ?? []).filter((model) => model.provider === providerId);
    if (fromInfo.length > 0) return [...fromInfo];
    const profile = list.find((item) => item.id === providerId);
    return (profile?.models ?? []).map((model) => ({
      ref: `${providerId}/${model.id}`,
      provider: providerId,
      id: model.id,
      tags: model.tags,
      context: model.context,
      status: "active",
    }));
  };

  const startAdd = (): void => {
    setInitialName(undefined);
    setEditing(undefined);
    setMessage(undefined);
    setView("form");
  };

  const startEdit = (profile: ProfileView): void => {
    if (profile.source !== "global") {
      setMessage(profile.source === "project"
        ? `provider "${profile.id}" is defined in astro.config.json`
        : `provider "${profile.id}" is ephemeral (env)`);
      return;
    }
    setEditing(profile);
    setMessage(undefined);
    setView("form");
  };

  const handleSaved = (saved: ProfileView): void => {
    let activationError: string | undefined;
    if (editing === undefined) {
      try {
        manager.use(saved.id);
      } catch (error) {
        activationError = messageOf(error);
      }
    }
    onChanged?.();
    if (editing === undefined && activationError === undefined) {
      try {
        onActivate(saved.id);
      } catch (error) {
        activationError = messageOf(error);
      }
    }
    setView("list");
    setMessage(activationError === undefined ? `saved: ${saved.id}` : `saved: ${saved.id} (not activated: ${activationError})`);
  };

  /** Recovery (#616): the key goes to the vault (or an env name is kept) and only the ref is written. */
  const recoverCredential = (): void => {
    const target = editing;
    if (target === undefined) return;
    if (onCredentialRef === undefined) { setMessage("credential recovery unavailable on this screen"); return; }
    const value = credential.trim();
    if (value === "") { onClose(); return; } // empty = cancel, nothing written
    let created: string | undefined;
    let ref = value;
    if (looksLikeSecret(value)) {
      if (onSaveSecret === undefined) { setMessage("credential vault unavailable on this screen; use an environment variable"); return; }
      try { ref = created = onSaveSecret(target.id, value); } catch (error) { setMessage(messageOf(error)); return; }
    } else if (!isEnvName(value) && !isVaultCredentialRef(value)) {
      setMessage("use the variable name (e.g. OPENAI_API_KEY) or paste the full key");
      return;
    }
    try {
      onCredentialRef(target.id, ref);
    } catch (error) {
      if (created !== undefined) onDiscardSecret?.(created); // no orphan key on a refused write
      setMessage(messageOf(error));
      return;
    }
    onActivate(target.id);
  };

  const startLogin = (profile: ProfileView): void => {
    if (onLogin === undefined || loginBusy.current) return;
    loginBusy.current = true;
    setLoginStarting(true);
    const controller = new AbortController();
    loginAbort.current = controller;
    setMessage(undefined);
    void onLogin(profile.id, controller.signal)
      .then((start) => {
        if (controller.signal.aborted) {
          void start.done.catch(() => undefined);
          return undefined;
        }
        setLoginStarting(false);
        setLogin({ target: profile, url: start.device.verificationUrl, userCode: start.device.userCode });
        return start.done;
      })
      .then(() => {
        if (controller.signal.aborted) return;
        let warning = "";
        try {
          if (profile.source === "global") manager.use(profile.id);
        } catch (error) {
          warning = ` (not persisted: ${messageOf(error)})`;
        }
        setLogin(undefined);
        setMessageOk(true);
        setMessage(`${profile.id}: login complete${warning}`);
        onChanged?.();
        onActivate(profile.id);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setLogin(undefined);
        setMessageOk(false);
        setMessage(`error: ${messageOf(error)}`);
      })
      .finally(() => {
        loginBusy.current = false;
        setLoginStarting(false);
      });
  };

  const activateCurrent = (): void => {
    if (current === undefined) return;
    try {
      if (current.source === "global") manager.use(current.id);
      onActivate(current.id);
      setMessage(`active: ${current.id}`);
      onChanged?.();
    } catch (error) {
      setMessage(messageOf(error));
    }
  };

  const testCurrent = (): void => {
    if (onTest === undefined || current === undefined) return;
    setMessage(undefined);
    setTestTarget(current);
  };

  const loginCurrent = (): void => {
    if (onLogin === undefined || current === undefined || current.kind !== "codex-oauth") return;
    setMessage(undefined);
    setLoginTarget(current);
  };

  const editCurrent = (): void => {
    if (current !== undefined) startEdit(current);
  };

  const removeCurrent = (): void => {
    if (current === undefined) return;
    if (current.source !== "global") {
      setMessage(current.source === "project"
        ? `provider "${current.id}" is defined in astro.config.json`
        : `provider "${current.id}" is ephemeral (env)`);
      return;
    }
    // PL-5 (#668): preflight before the modal; blockers deny (audited) without a prompt.
    try {
      const support = manager.removalSupport(current.id, () => manager.remove(current.id));
      const preflight = preflightRemoval(support.input);
      if (!preflight.allowed) denyRemoval(preflight, "blocked", support.context);
      setRemoval({ support, preflight });
      setView("remove");
    } catch (error) {
      setMessage(`error: ${messageOf(error)}`);
    }
  };

  const actions = listActions({
    current,
    canTest: onTest !== undefined,
    canLogin: onLogin !== undefined && current?.kind === "codex-oauth",
    add: startAdd,
    activate: activateCurrent,
    edit: editCurrent,
    remove: removeCurrent,
    test: testCurrent,
    login: loginCurrent,
    close: onClose,
  });

  useInput((input, key) => {
    if (key.ctrl && (input === "c" || input === "d")) {
      loginAbort.current?.abort();
      onClose();
      return;
    }
    if (loginTarget !== undefined) {
      if (key.escape) {
        setLoginTarget(undefined);
        setMessage(undefined);
        return;
      }
      if (key.return) {
        const target = loginTarget;
        setLoginTarget(undefined);
        startLogin(target);
      }
      return;
    }
    if (loginStarting) {
      if (key.escape) {
        loginAbort.current?.abort();
        setLoginStarting(false);
        setMessageOk(false);
        setMessage("login cancelled");
      }
      return;
    }
    if (login !== undefined) {
      if (key.escape) {
        loginAbort.current?.abort();
        loginAbort.current = undefined;
        setLogin(undefined);
        setMessageOk(false);
        setMessage("login cancelled");
      }
      return;
    }
    if (testTarget !== undefined) {
      if (key.escape) {
        probeToken.current++;
        setTestTarget(undefined);
        setTesting(false);
        setMessage(undefined);
        return;
      }
      if (key.return && !testing) {
        const token = ++probeToken.current;
        const target = testTarget;
        setTesting(true);
        setMessage(undefined);
        void onTest?.(target.id)
          .then((check) => {
            if (token !== probeToken.current) return;
            setMessage(`${target.id}: ${formatProviderCheck(check)}`);
            setMessageOk(check.status === "ok");
          })
          .catch((error) => {
            if (token !== probeToken.current) return;
            setMessage(`error: ${messageOf(error)}`);
            setMessageOk(false);
          })
          .finally(() => {
            if (token !== probeToken.current) return;
            setTesting(false);
            setTestTarget(undefined);
          });
      }
      return;
    }
    if (view === "list") {
      if (menuOpen) {
        if (key.escape || input === "m") { setMenuOpen(false); return; }
        if (key.upArrow) { setMenuIndex((value) => (value - 1 + actions.length) % actions.length); return; }
        if (key.downArrow) { setMenuIndex((value) => (value + 1) % actions.length); return; }
        const run = key.return
          ? actions[menuIndex]?.run
          : input >= "1" && input <= "9"
            ? actions[Number(input) - 1]?.run
            : undefined;
        if (run !== undefined) {
          setMenuOpen(false);
          setMenuIndex(0);
          run();
        }
        return;
      }
      if (key.escape) { onClose(); return; }
      if (key.upArrow) { setSelected((value) => Math.max(0, value - 1)); setMessage(undefined); return; }
      if (key.downArrow) { setSelected((value) => Math.min(list.length - 1, value + 1)); setMessage(undefined); return; }
      if (input === "m") { setMenuOpen(true); setMenuIndex(0); return; }
      if (key.rightArrow && current !== undefined && onSelectModel !== undefined) {
        // model drill-down for the selected provider (#555); enter still activates
        setModelsProvider(current);
        setModelIndex(0);
        setView("models");
        return;
      }
      if (input === "a") { startAdd(); return; }
      if (input === "t") { testCurrent(); return; }
      if (input === "l") { loginCurrent(); return; }
      if (input === "e") { editCurrent(); return; }
      if (input === "d") { removeCurrent(); return; }
      if (key.return) { activateCurrent(); return; }
      return;
    }

    if (view === "models") {
      const models = modelsProvider === undefined ? [] : modelsOf(modelsProvider.id);
      if (key.escape) { setView("list"); setModelsProvider(undefined); return; }
      if (key.upArrow) { setModelIndex((value) => Math.max(0, value - 1)); return; }
      if (key.downArrow) { setModelIndex((value) => Math.min(models.length - 1, value + 1)); return; }
      if (key.return && models.length > 0 && onSelectModel !== undefined) {
        const model = models[Math.min(modelIndex, models.length - 1)]!;
        setView("list");
        setModelsProvider(undefined);
        onSelectModel(model.ref);
      }
      return;
    }

    if (view === "remove" && removal !== undefined) {
      const { support, preflight } = removal;
      try {
        if (input === "s" && preflight.allowed) {
          // PL-5 (#668): guarded commit by preflight target id, under the store lock.
          const outcome = commitRemoval(preflight, support.context);
          if (outcome === "removed" || outcome === "committed_audit_incomplete") {
            onChanged?.();
            setMessage(`removed: ${preflight.target}`);
          } else if (outcome === "denied") {
            setMessage(`removal refused: ${preflight.target}`);
          } else {
            setMessage(`error: removal of ${preflight.target} failed`);
          }
          setRemoval(undefined);
          setView("list");
          return;
        }
        if (input === "n" || key.escape || input === "s") {
          // A blocked modal never offers "s remover": any dismiss just closes it;
          // an allowed modal audits the cancellation as a denial.
          if (preflight.allowed) denyRemoval(preflight, "cancelled", support.context);
          setRemoval(undefined);
          setView("list");
          return;
        }
      } catch (error) {
        // A failed audit append (or any removal-service error) must not escape the Ink handler.
        setRemoval(undefined);
        setView("list");
        setMessage(`error: ${messageOf(error)}`);
      }
      return;
    }

    if (recovering !== undefined) {
      // Recovery is a single step: enter saves the ref, esc cancels (#616).
      if (key.escape) { onClose(); return; }
      if (key.return) { recoverCredential(); return; }
      if (key.backspace || key.delete) { setCredential((value) => value.slice(0, -1)); return; }
      if (input !== "") setCredential((value) => value + input);
      return;
    }

    // Add/edit is rendered and driven by the shared wizard (#629).
    if (view === "form") return;
  });

  if (loginTarget !== undefined) {
    const shownPath = (loginTarget.credentialsPath ?? "~/.codex/auth.json")
      .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?");
    return (
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Text color={colors.warning}>Codex login: {loginTarget.name}</Text>
        <Text>writes to {shownPath}</Text>
        <Text dimColor>enter confirm · esc cancel</Text>
      </Box>
    );
  }

  if (loginStarting) {
    return (
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Text color={colors.warning}>Codex login: starting…</Text>
        <Text dimColor>esc cancels</Text>
      </Box>
    );
  }

  if (login !== undefined) {
    return (
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Text color={colors.warning}>Codex login: {login.target.name}</Text>
        <Text>open {login.url} and enter the code {login.userCode}</Text>
        <Text dimColor>waiting… esc cancels</Text>
        {message === undefined ? null : <Text color={messageOk ? colors.accent : colors.error}>{message}</Text>}
      </Box>
    );
  }

  if (testTarget !== undefined) {
    return (
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Text color={colors.warning}>Test {testTarget.name}?</Text>
        <Text dimColor>{testing ? "testing…" : "enter confirm · esc cancel"}</Text>
        {message === undefined ? null : <Text color={messageOk ? colors.accent : colors.error}>{message}</Text>}
      </Box>
    );
  }

  if (view === "remove" && removal !== undefined) {
    const { preflight } = removal;
    return (
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Text color={colors.warning}>Remove {current?.name ?? preflight.target}?</Text>
        {preflight.allowed ? (
          <Text dimColor>s remove · n cancel</Text>
        ) : (
          <Box flexDirection="column">
            {preflight.blockers.map((blocker, index) => (
              <Text key={index} color={colors.error}>
                blocker{blocker.layer === undefined ? "" : ` (${blocker.layer})`}: {blocker.reason}
              </Text>
            ))}
            <Text dimColor>n close</Text>
          </Box>
        )}
        {message === undefined ? null : <Text color={colors.error}>{message}</Text>}
      </Box>
    );
  }

  if (view === "form") {
    if (recovering !== undefined) {
      return (
        <Box flexDirection="column" borderStyle="round" paddingX={1}>
          <Text bold>{`Edit ${recovering.id}`}</Text>
          <Text>Pasted key (vault) or environment variable · empty = cancel</Text>
          <Text color={colors.accent}>{"*".repeat(credential.length) || " "}</Text>
          <Text dimColor>enter save · esc cancel</Text>
          {message === undefined ? null : <Text color={colors.error}>{message}</Text>}
        </Box>
      );
    }
    return (
      <ProviderWizardForm
        manager={manager}
        colors={colors}
        {...(initialName === undefined ? {} : { initialName })}
        {...(editing === undefined ? {} : { profile: editing })}
        {...(onSaveSecret === undefined ? {} : { saveSecret: onSaveSecret })}
        {...(onDiscardSecret === undefined ? {} : { discardSecret: onDiscardSecret })}
        onSaved={handleSaved}
        onCancel={() => { setMessage(undefined); setView("list"); }}
        onFailed={(text) => { setMessage(text); setView("list"); }}
      />
    );
  }

  if (view === "models" && modelsProvider !== undefined) {
    const models = modelsOf(modelsProvider.id);
    const cursor = Math.min(modelIndex, Math.max(models.length - 1, 0));
    const visible = listWindow(models.length, cursor, listRows(rows, 7));
    return (
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Text bold>{clipLine(`Models for ${modelsProvider.name} (${modelsProvider.id})`, content)}</Text>
        {models.length === 0 ? <Text dimColor>no declared models</Text> : null}
        {visible.start > 0 ? <Text dimColor>… {visible.start} above</Text> : null}
        {models.slice(visible.start, visible.end).map((model, offset) => {
          const index = visible.start + offset;
          return (
            <Text key={model.ref} color={index === cursor ? colors.accent : undefined}>
              {clipLine(`${index === cursor ? "> " : "  "}${model.ref} ${model.status} context ${model.context ?? "?"} · ${priceLabel(model.ref, model.price)}`, content)}
            </Text>
          );
        })}
        {visible.end < models.length ? <Text dimColor>… {models.length - visible.end} below</Text> : null}
        <Text dimColor>{clipLine("↑↓ choose · enter switch · esc back", content)}</Text>
      </Box>
    );
  }

  const chrome = menuOpen ? 18 : 9;
  const shown = message === undefined
    ? undefined
    : clipTextRows(message, Math.max(1, (rows ?? 24) - chrome - 3), content);
  const providers = listWindow(list.length, selected,
    listRows(rows, chrome + (shown === undefined ? 0 : estimateRows(shown, content))));
  return (
    <Box flexDirection="column" borderStyle="round" paddingX={1}>
      <Text bold>Providers</Text>
      {currentModel === undefined ? null : <Text dimColor>{clipLine(`in use: ${currentModel}`, content)}</Text>}
      {list.length === 0 ? <Text dimColor>no providers</Text> : null}
      {providers.start > 0 ? <Text dimColor>… {providers.start} above</Text> : null}
      {list.slice(providers.start, providers.end).map((profile, offset) => {
        const index = providers.start + offset;
        const identity = tint?.(profile.id);
        return (
        <Text key={profile.id} color={index === selected ? colors.accent : identity}>
          {clipLine(`${index === selected ? "> " : "  "}${profile.source === "env" ? "◐" : profile.active ? "●" : "○"} ${profile.name} (${profile.id}) ${profile.kind} ${profile.baseUrl ?? profile.credentialsPath ?? "-"} cred=${profile.credentialRef ?? "no key"} [${profile.source}]`, content)}
        </Text>
        );
      })}
      {providers.end < list.length ? <Text dimColor>… {list.length - providers.end} more</Text> : null}
      {menuOpen ? (
        <Box flexDirection="column">
          <Text bold>Actions</Text>
          {actions.map((action, index) => (
            <Text key={action.key} color={index === menuIndex ? colors.accent : undefined}>
              {index === menuIndex ? "> " : "  "}{action.key} {action.label}
            </Text>
          ))}
          <Text dimColor>{clipLine("↑↓ choose · enter run · m/esc close", content)}</Text>
        </Box>
      ) : null}
      <Text dimColor>
        {clipLine([
          "m menu", "a add",
          // Only announce the actions that apply to the selected provider; the
          // menu above uses the same predicates (#955).
          ...(current?.source === "global" ? ["e edit", "d remove"] : []),
          ...(onTest === undefined || current === undefined ? [] : ["t test"]),
          ...(onLogin === undefined || current?.kind !== "codex-oauth" ? [] : ["l login"]),
          ...(onSelectModel === undefined ? [] : ["→ models"]),
          "enter activate", "esc back",
        ].join(" · "), content)}
      </Text>
      {message === undefined ? null : <Text color={messageOk ? colors.accent : colors.error}>{message}</Text>}
    </Box>
  );
}
