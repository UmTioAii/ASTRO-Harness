/** F12/F13 (#895, #897): the two-sided status footer as its own component. */
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { footerColumns, modeColor } from "./footer";
import { FooterModel } from "./footer-model";
import type { ThemeColors } from "./theme";

export interface FooterViewProps {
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
  model, place, costUsd, budgetText, budgetTone, mode, colors, tint, width,
}: FooterViewProps): ReactElement {
  const footer = footerColumns({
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
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Text dimColor>
        <FooterModel model={footer.model} tint={tint} />
        {footer.place === "" ? null : ` · ${footer.place}`}
      </Text>
      <Text>
        {right.map((part, index) => (
          <Text key={part.key} {...part.style}>{index === 0 ? part.text : ` · ${part.text}`}</Text>
        ))}
      </Text>
    </Box>
  );
}
