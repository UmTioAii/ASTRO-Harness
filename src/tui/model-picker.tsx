/** TUI model picker (#227): search, favourites, recents and detail. */
import { Box, Text, useInput, useWindowSize } from "ink";
import { useState, type ReactElement } from "react";
import { priceLabel } from "../pricing";
import { sanitizeOneLine } from "../sanitize-external";
import {
  filterModels, groupModels, modelDetail, modelLines, modelLinesWindow, orderModels, toggleFavorite, type ModelOption,
} from "./models";
import type { ThemeColors } from "./theme";
import { listRows, clipLine } from "./viewport";

/** Border, title, search, detail, hint and up to two hidden-row markers. */
const PICKER_CHROME = 8;

export interface ModelPickerProps {
  models: readonly ModelOption[];
  favorites: readonly string[];
  recents: readonly string[];
  colors: ThemeColors;
  /** F11 (#892): identity color for a model ref; selected rows keep `accent`. */
  tint?: (key: string) => string;
  /** A discovery refresh is running (#921); the list shows config/catalog meanwhile. */
  refreshing?: boolean;
  onClose: () => void;
  onExit?: () => void;
  onSelect: (ref: string) => void;
  onFavorite: (favorites: string[]) => void;
}

export function ModelPicker({
  models, favorites, recents, colors, tint, refreshing, onClose, onExit, onSelect, onFavorite,
}: ModelPickerProps): ReactElement {
  const [query, setQuery] = useState("");
  const [selectedRef, setSelectedRef] = useState<string | undefined>(undefined);
  const { columns, rows } = useWindowSize();
  const content = Math.max(10, (columns ?? 80) - 4);
  const windowRows = listRows(rows, PICKER_CHROME);
  const ordered = orderModels(filterModels(models, query), favorites, recents);
  const found = ordered.findIndex((model) => model.ref === selectedRef);
  const selected = found < 0 ? 0 : found;
  const current = ordered[Math.min(selected, Math.max(ordered.length - 1, 0))];
  const indexOfRef = new Map(ordered.map((model, index) => [model.ref, index]));
  const lines = modelLines(groupModels(ordered));
  const visible = modelLinesWindow(lines, current?.ref, windowRows);

  const move = (delta: number): void => {
    if (ordered.length === 0) return;
    const next = (Math.max(selected, 0) + delta + ordered.length) % ordered.length;
    setSelectedRef(ordered[next]?.ref);
  };

  useInput((input, key) => {
    if (key.ctrl && (input === "c" || input === "d")) {
      (onExit ?? onClose)();
      return;
    }
    if (key.escape) {
      onClose();
      return;
    }
    if (key.upArrow) {
      move(-1);
      return;
    }
    if (key.downArrow || key.tab || input === "\t") {
      move(1);
      return;
    }
    if (key.return) {
      if (current !== undefined) onSelect(current.ref);
      return;
    }
    if (((key.ctrl && input === "f") || input === "\u0006") && current !== undefined) {
      setSelectedRef(current.ref);
      onFavorite(toggleFavorite(current.ref, favorites));
      return;
    }
    if (key.backspace || key.delete) {
      setQuery((value) => value.slice(0, -1));
      setSelectedRef(undefined);
      return;
    }
    if (!key.ctrl && !key.meta && input !== "") {
      setQuery((value) => value + input.replace(/[\r\n\t]/g, ""));
      setSelectedRef(undefined);
    }
  });

  return (
    <Box flexDirection="column" borderStyle="round" paddingX={1}>
      <Text bold>Models</Text>
      <Text>{query === "" ? "search: _" : `search: ${query}`}{refreshing === true ? " · refreshing models…" : ""}</Text>
      {ordered.length === 0 ? <Text dimColor>no models</Text> : null}
      {visible.start > 0 ? <Text dimColor>… {visible.start} above</Text> : null}
      {visible.lines.map((line) => {
        if (line.kind === "provider") {
          return <Text key={`p:${line.provider}`} bold>{clipLine(`${line.provider} · ${line.count}`, content)}</Text>;
        }
        const model = line.model;
        const index = indexOfRef.get(model.ref) ?? -1;
        const identity = tint?.(model.ref);
        const text = `${index === selected ? "> " : "  "}${favorites.includes(model.ref) ? "* " : "  "}`
          + `${sanitizeOneLine(model.ref)} ${model.status} context ${model.context ?? "n/d"} · ${priceLabel(model.ref, model.price)}`;
        return (
          <Text key={model.ref} color={index === selected ? colors.accent : identity}>
            {clipLine(text, content)}
          </Text>
        );
      })}
      {visible.end < lines.length ? <Text dimColor>… {lines.length - visible.end} below</Text> : null}
      {current === undefined ? null : <Text dimColor>{clipLine(modelDetail(current), content)}</Text>}
      <Text dimColor>↑↓/tab move · enter switch · ctrl+f favourite · esc back</Text>
    </Box>
  );
}
