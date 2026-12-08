/** F9 (#875): one Ink screen for terms, shell consent, folder trust and `/terms`. */
import { Box, Text, useInput } from "ink";
import type { ReactElement } from "react";
import type { ConsentRecord } from "../home-state";
import { shellConsentPrompt } from "../shell-consent";
import { termsPrompt, type TermsAcceptance } from "../terms";
import { trustChoice, trustPrompt } from "../trust";
import { Logo } from "./logo";
import { getThemeColors, type Theme } from "./theme";

export type ConsentKind = "terms" | "shell" | "trust" | "terms-report";

export interface ConsentScreenProps {
  kind: ConsentKind;
  theme: Theme;
  /** Trust prompt folder. */
  cwd?: string;
  /** Accepted terms/shell record, for the version line. */
  previous?: TermsAcceptance | ConsentRecord;
  /** `/terms`: the formatted report. */
  report?: string;
  onDecision: (accept: boolean) => void;
}

/** The body and the prompt line; the terms/shell text comes from their single source. */
function content(props: ConsentScreenProps): { lines: string[]; prompt: string } {
  if (props.kind === "terms") {
    const lines = termsPrompt(props.previous as TermsAcceptance | undefined).split("\n");
    const prompt = lines.pop() ?? "";
    return { lines, prompt };
  }
  if (props.kind === "shell") {
    const lines = shellConsentPrompt(props.previous as ConsentRecord | undefined).split("\n");
    const prompt = lines.pop() ?? "";
    return { lines, prompt };
  }
  if (props.kind === "trust") {
    return { lines: [trustPrompt(props.cwd ?? "")], prompt: "" };
  }
  return { lines: (props.report ?? "").split("\n"), prompt: "[enter] close" };
}

export function ConsentScreen(props: ConsentScreenProps): ReactElement {
  const colors = getThemeColors(props.theme);
  const { lines, prompt } = content(props);
  useInput((input, key) => {
    const enter = key.return || input === "\n";
    const decline = key.escape || (key.ctrl && input === "d");
    if (enter || decline) {
      if (props.kind === "trust") props.onDecision(false);
      else if (props.kind === "terms" || props.kind === "shell") props.onDecision(enter && !decline);
      else props.onDecision(true);
      return;
    }
    // A modified key is never an unlisted accept (Ctrl-S/Ctrl-Y arrive as `s`/`y`).
    if (key.ctrl || key.meta) {
      props.onDecision(false);
      return;
    }
    if (input === "") return;
    if (props.kind === "trust") {
      props.onDecision(trustChoice(input));
      return;
    }
    // Terms/shell: space and any other key decline; the report closes on any key.
    props.onDecision(false);
  });
  return (
    <Box flexDirection="column">
      <Logo theme={props.theme} />
      <Text> </Text>
      {lines.map((line, index) => (
        <Text key={index}>{line}</Text>
      ))}
      {prompt === "" ? null : <Text color={colors.accent}>{prompt}</Text>}
    </Box>
  );
}
