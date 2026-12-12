/** F12/F13 (#895, #914): the status footer as its own component; one row at 100+ columns, two below. */
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { FOOTER_ONE_ROW_MIN_WIDTH, footerColumns, footerProvider, modeColor } from "./footer";
import { FooterModel } from "./footer-model";
import type { ThemeColors } from "./theme";

export interface FooterViewProps {
  /** #914: provider identity, the first left segment, tinted through the provider token. */
  provider?: string;
  model: string;
  place: string;
  costUsd: number | null;
  /** Formatted budget segment, absent when no budget is active. */
  budgetText?: string;
  /** Budget tone from `budgetColor`; undefined keeps the segment dim. */
  budgetTone?: string;
  mode: string;
  colors: ThemeColors;
  tint?: (key: string) => string;
  width: number;
}

export function FooterView({
  provider, model, place, costUsd, budgetText, budgetTone, mode, colors, tint, width,
}: FooterViewProps): ReactElement {
  const footer = footerColumns({
    ...(provider === undefined ? {} : { provider }),
    model,
    place,
    costUsd,
    ...(budgetText === undefined ? {} : { budget: budgetText }),
    mode,
  }, width);
  const right: Array<{ key: string; text: string; style: { color?: string; dimColor?: boolean } }> = [];
  if (footer.cost !== undefined) right.push({ key: "cost", text: footer.cost, style: { dimColor: true } });
  if (footer.budget !== undefined) {
    right.push({ key: "budget", text: footer.budget, style: budgetTone === undefined ? { dimColor: true } : { color: budgetTone } });
  }
  const modeTone = modeColor(mode, colors);
  right.push({ key: "mode", text: footer.mode, style: modeTone === undefined ? {} : { color: modeTone } });
  const left = (
    <Text dimColor>
      {footer.provider === undefined ? null : (
        <Text color={tint?.(footer.provider)}>{footerProvider(footer.provider)}</Text>
      )}
      {footer.provider === undefined ? null : " · "}
      <FooterModel model={footer.model} tint={tint} />
      {footer.place === "" ? null : ` · ${footer.place}`}
    </Text>
  );
  const rightView = (
    <Text>
      {right.map((part, index) => (
        <Text key={part.key} {...part.style}>{index === 0 ? part.text : ` · ${part.text}`}</Text>
      ))}
    </Text>
  );
  // #914: at 100+ columns the hint sits between the two sides, so the row still ends with
  // the mode (the hint is dropped first when the width cannot hold it); below 100 it gets
  // its own second row.
  if (width >= FOOTER_ONE_ROW_MIN_WIDTH) {
    return (
      <Box flexDirection="row" justifyContent="space-between">
        {left}
        {footer.hint === undefined ? null : <Text dimColor>{footer.hint}</Text>}
        {rightView}
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" justifyContent="space-between">
        {left}
        {rightView}
      </Box>
      <Text dimColor>{footer.hint}</Text>
    </Box>
  );
}
