/** Markdown mínimo para o painel: títulos, listas e blocos de código, sem dependências. */
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import type { ThemeColors } from "./theme";
import { markdownBlocks } from "./markdown-model";

// The pure model owns the parser and the rendered row count (F4); re-exported for existing callers.
export { markdownLines, markdownRows, type MarkdownLine } from "./markdown-model";

/** Divide uma linha em texto, **negrito** e `código` (inclusive aninhados). */
export function inlineSegments(text: string): Array<{ text: string; bold?: boolean; code?: boolean }> {
  return parseInline(text, false);
}

function parseInline(text: string, bold: boolean): Array<{ text: string; bold?: boolean; code?: boolean }> {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  const out: Array<{ text: string; bold?: boolean; code?: boolean }> = [];
  for (const part of parts) {
    if (part === "") continue;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      out.push(...parseInline(part.slice(2, -2), true));
      continue;
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      out.push({ text: part.slice(1, -1), code: true, ...(bold ? { bold: true } : {}) });
      continue;
    }
    out.push({ text: part, ...(bold ? { bold: true } : {}) });
  }
  return out;
}

function Inline({ text, colors }: { text: string; colors: ThemeColors }): ReactElement {
  const segments = inlineSegments(text);
  return (
    <Text>
      {segments.map((segment, index) => (
        <Text key={index} {...(segment.bold === true ? { bold: true } : {})} {...(segment.code === true ? { color: colors.accent } : {})}>
          {segment.text}
        </Text>
      ))}
    </Text>
  );
}

/** Renderiza o Markdown no painel; blocos de código ganham uma caixa. Cores sempre via tokens (F5). */
export function Markdown({ text, colors }: { text: string; colors: ThemeColors }): ReactElement {
  const blocks = markdownBlocks(text);
  return (
    <Box flexDirection="column">
      {blocks.map((block, index) => {
        if (block.kind === "code") {
          return (
            <Box key={index} flexDirection="column" borderStyle="single" borderColor={colors.border} paddingX={1}>
              {block.lines.map((line, lineIndex) => <Text key={lineIndex}>{line}</Text>)}
            </Box>
          );
        }
        if (block.kind === "heading") {
          return <Text key={index} bold color={colors.accent}><Inline text={block.text} colors={colors} /></Text>;
        }
        if (block.kind === "bullet") {
          return <Text key={index}>{"• "}<Inline text={block.text} colors={colors} /></Text>;
        }
        if (block.kind === "blank") return <Text key={index}> </Text>;
        return <Inline key={index} text={block.text} colors={colors} />;
      })}
    </Box>
  );
}
