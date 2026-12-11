/** Tela cheia de configuração do harness (TUI, #273): resumo, troca de `permissions.mode` e revogação de trust (#267). */
import { Box, Text, useInput, useWindowSize } from "ink";
import { useState, type ReactElement } from "react";
import { PERMISSION_MODES, type PermissionMode } from "../permissions";
import { configLines, type ConfigSummary } from "../chat/config-summary";
import { CONTROL_ENTRY_WARNING, type EditableConfigKey } from "../core/config-edit";
import { redactSecrets } from "../sanitize-external";
import type { ThemeColors } from "./theme";
import { listRows, listWindow, clipLine, estimateRows, clipTextRows } from "./viewport";

/** Border, title, view label, message and up to two markers. */
const CONFIG_CHROME = 7;

export interface ConfigScreenProps {
  colors: ThemeColors;
  summary: ConfigSummary;
  trustedFolders: readonly string[];
  onClose: () => void;
  /** Persiste e aplica o modo; pode jogar (ex.: falha de escrita) — a tela mostra o erro. */
  onSaveMode: (mode: PermissionMode) => void;
  /** Revoga uma pasta confiável (#267); `false` = não estava na lista; pode jogar. */
  onRevokeTrust?: (dir: string) => boolean;
  /** Grava um knob editável e persiste (#558); pode jogar — a tela mostra o erro. */
  onSaveKnob?: (key: EditableConfigKey, rawValue: string) => void;
}

type View = "main" | "pick" | "confirm" | "revoke" | "revoke-confirm" | "edit" | "edit-value";

export function ConfigScreen({ colors, summary, trustedFolders, onClose, onSaveMode, onRevokeTrust, onSaveKnob }: ConfigScreenProps): ReactElement {
  const [view, setView] = useState<View>("main");
  const [mode, setMode] = useState<PermissionMode>(summary.permissionMode);
  const [cursor, setCursor] = useState(() => Math.max(0, PERMISSION_MODES.indexOf(summary.permissionMode)));
  const [folders, setFolders] = useState<readonly string[]>(trustedFolders);
  const [revokeCursor, setRevokeCursor] = useState(0);
  const [knobCursor, setKnobCursor] = useState(0);
  const [knobDraft, setKnobDraft] = useState("");
  const [message, setMessage] = useState<{ text: string; ok: boolean } | undefined>(undefined);

  const save = (next: PermissionMode): void => {
    try {
      onSaveMode(next);
      setMode(next);
      setMessage({ text: `mode saved: ${next} (written to config)`, ok: true });
    } catch (error) {
      setMessage({ text: `error: ${redactSecrets(error instanceof Error ? error.message : String(error))}`, ok: false });
    }
    setView("main");
  };

  const saveKnob = (key: EditableConfigKey, rawValue: string): void => {
    try {
      if (onSaveKnob === undefined) throw new Error("this screen does not allow editing knobs");
      onSaveKnob(key, rawValue);
      setMessage({ text: `saved: ${key} = ${rawValue} (written to config)${key === "preset" && rawValue.trim() === "control" ? `\n${CONTROL_ENTRY_WARNING}` : ""}`, ok: true });
    } catch (error) {
      setMessage({ text: `error: ${redactSecrets(error instanceof Error ? error.message : String(error))}`, ok: false });
    }
    setView("main");
  };

  const revoke = (folder: string): void => {
    try {
      if (onRevokeTrust === undefined) throw new Error("this screen does not allow revoking trust");
      if (onRevokeTrust(folder)) {
        setFolders((current) => current.filter((entry) => entry !== folder));
        setMessage({ text: `trust revoked: ${folder}`, ok: true });
      } else {
        setMessage({ text: `folder was not in the list: ${folder}`, ok: false });
      }
    } catch (error) {
      setMessage({ text: `error: ${redactSecrets(error instanceof Error ? error.message : String(error))}`, ok: false });
    }
    setView("main");
  };

  useInput((value, key) => {
    if (key.ctrl && (value === "c" || value === "d")) {
      onClose();
      return;
    }
    if (key.escape) {
      if (view === "main") onClose();
      else setView("main");
      return;
    }
    if (view === "main") {
      if (key.return || value === "m") {
        setMessage(undefined);
        setCursor(Math.max(0, PERMISSION_MODES.indexOf(mode)));
        setView("pick");
      } else if (value === "r") {
        setMessage(undefined);
        if (folders.length === 0) setMessage({ text: "no trusted folder to revoke", ok: false });
        else {
          setRevokeCursor(0);
          setView("revoke");
        }
      } else if (value === "e") {
        setMessage(undefined);
        if (onSaveKnob === undefined || summary.knobs.length === 0) setMessage({ text: "no editable knob in this session", ok: false });
        else {
          setKnobCursor(0);
          setView("edit");
        }
      }
      return;
    }
    if (view === "edit") {
      if (key.upArrow) setKnobCursor((current) => Math.max(0, current - 1));
      else if (key.downArrow) setKnobCursor((current) => Math.min(summary.knobs.length - 1, current + 1));
      else if (key.return) {
        setKnobDraft(summary.knobs[knobCursor]?.value ?? "");
        setView("edit-value");
      }
      return;
    }
    if (view === "edit-value") {
      const knob = summary.knobs[knobCursor];
      if (key.backspace) setKnobDraft((current) => current.slice(0, -1));
      else if (key.return) {
        if (knob !== undefined) saveKnob(knob.key, knobDraft);
      } else if (!key.ctrl && !key.meta && value !== "") setKnobDraft((current) => current + value);
      return;
    }
    if (view === "pick") {
      if (key.upArrow) setCursor((current) => Math.max(0, current - 1));
      else if (key.downArrow) setCursor((current) => Math.min(PERMISSION_MODES.length - 1, current + 1));
      else if (key.return) {
        const next = PERMISSION_MODES[cursor]!;
        if (next === "bypass") setView("confirm"); // bypass is dangerous: it requires explicit confirmation
        else save(next);
      }
      return;
    }
    if (view === "revoke") {
      if (key.upArrow) setRevokeCursor((current) => Math.max(0, current - 1));
      else if (key.downArrow) setRevokeCursor((current) => Math.min(folders.length - 1, current + 1));
      else if (key.return) {
        if (folders[revokeCursor] !== undefined) setView("revoke-confirm");
      }
      return;
    }
    if (view === "revoke-confirm") {
      if (value === "c") revoke(folders[revokeCursor]!);
      else if (value === "x") {
        setMessage(undefined);
        setView("main");
      }
      return;
    }
    // view === "confirm" (bypass)
    if (value === "c") save("bypass");
    else if (value === "x") {
      setMessage(undefined);
      setView("main");
    }
  });

  const shown: ConfigSummary = { ...summary, permissionMode: mode };
  const { columns, rows } = useWindowSize();
  const content = Math.max(10, (columns ?? 80) - 4);
  const messageRows = message === undefined ? 0 : estimateRows(message.text, content);
  const shownText = message === undefined
    ? undefined
    : clipTextRows(message.text, Math.max(1, (rows ?? 24) - CONFIG_CHROME - 3), content);
  const configRows = listRows(rows, CONFIG_CHROME + (shownText === undefined ? 0 : estimateRows(shownText, content)));
  const all = configLines(shown, folders);
  const main = listWindow(all.length, 0, configRows);
  const revokeWindow = listWindow(folders.length, revokeCursor, configRows);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={colors.accent} paddingX={1}>
      <Text bold color={colors.accent}>Configuration</Text>
      {view === "main" ? (
        <>
          {all.slice(main.start, main.end).map((line) => <Text key={line}>{clipLine(line, content)}</Text>)}
          {main.end < all.length ? <Text dimColor>… {all.length - main.end} more</Text> : null}
          {message === undefined ? null : (
            <Text color={message.ok ? colors.accent : colors.error}>{shownText}</Text>
          )}
          <Text dimColor>{clipLine("enter/m: mode · e: knob · r: revoke · esc", content)}</Text>
        </>
      ) : null}
      {view === "pick" ? (
        <>
          <Text>permissions.mode:</Text>
          {PERMISSION_MODES.map((option, index) => (
            <Text key={option} color={index === cursor ? colors.accent : undefined}>
              {index === cursor ? "→" : " "} {option}{option === mode ? " (active)" : ""}
            </Text>
          ))}
          <Text dimColor>{clipLine("↑/↓: choose · enter: apply · esc", content)}</Text>
        </>
      ) : null}
      {view === "confirm" ? (
        <>
          <Text color={colors.error}>bypass: every command runs on the host with your authority, no per-command review. Confirm?</Text>
          <Text dimColor>c: confirm and save · x/esc: cancel</Text>
        </>
      ) : null}
      {view === "revoke" ? (
        <>
          <Text>trusted folder to revoke:</Text>
          {revokeWindow.start > 0 ? <Text dimColor>… {revokeWindow.start} above</Text> : null}
          {folders.slice(revokeWindow.start, revokeWindow.end).map((folder, offset) => {
            const index = revokeWindow.start + offset;
            return (
              <Text key={folder} color={index === revokeCursor ? colors.accent : undefined}>
                {clipLine(`${index === revokeCursor ? "→" : " "} ${folder}`, content)}
              </Text>
            );
          })}
          {revokeWindow.end < folders.length ? <Text dimColor>… {folders.length - revokeWindow.end} below</Text> : null}
          <Text dimColor>↑/↓: choose · enter: ask for confirmation · esc: back</Text>
        </>
      ) : null}
      {view === "edit" ? (
        <>
          <Text>editable knob (current value):</Text>
          {summary.knobs.map((knob, index) => (
            <Text key={knob.key} color={index === knobCursor ? colors.accent : undefined}>
              {clipLine(`${index === knobCursor ? "→" : " "} ${knob.key}: ${knob.value}`, content)}
            </Text>
          ))}
          <Text dimColor>↑/↓: choose · enter: edit value · esc: back</Text>
        </>
      ) : null}
      {view === "edit-value" ? (
        <>
          <Text>{summary.knobs[knobCursor]?.key} (current: {summary.knobs[knobCursor]?.value}):</Text>
          <Text color={colors.accent}>{knobDraft}</Text>
          <Text dimColor>type the value · enter: save and write · esc: back</Text>
        </>
      ) : null}
      {view === "revoke-confirm" ? (
        <>
          <Text color={colors.error}>revoke trust for "{folders[revokeCursor]}"? the next open/run in this folder asks again if no ancestor stays trusted.</Text>
          <Text dimColor>c: confirm · x/esc: cancel</Text>
        </>
      ) : null}
    </Box>
  );
}
