/** Pager state for the last committed entry (#928), kept out of app.tsx's budget. */
import { useState } from "react";
import type { Entry } from "./commands";
import { entryTextOf } from "./entries";
import type { TimelineView } from "./timeline";
import { clipLines } from "./viewport";

export interface PagerContent {
  title: string;
  lines: string[];
}

export interface UsePagerOptions {
  entries: readonly Entry[];
  verbosity: TimelineView["verbosity"];
  width: number;
  push(entries: Entry[]): void;
}

export interface UsePager {
  /** `{ pager }` for the screen state; empty when closed. */
  state: { pager?: PagerContent };
  open: () => void;
  close: () => void;
}

/** The transcript's user bar is the prompt; the pager never reprints it (#928, I-03). */
export function withoutPromptBar(entry: Pick<Entry, "kind">, text: string): string {
  // Only a timeline carries the transcript's user bar; an answer may quote the glyph.
  if (entry.kind !== "timeline") return text;
  const lines = text.split("\n");
  // #915: a turn opens with the dim divider row, then the user bar.
  let bar = lines[0] !== undefined && /^\s*─+\s*$/.test(lines[0]) ? 1 : 0;
  // #1002: a wrapped prompt is several bar rows — drop all of them, never reprint the prompt.
  const hadBar = lines[bar] !== undefined && lines[bar].trimStart().startsWith("▌");
  while (lines[bar] !== undefined && lines[bar].trimStart().startsWith("▌")) bar++;
  return hadBar ? lines.slice(bar).join("\n").replace(/^\n+/, "") : text;
}

/** Opens the full text of the last committed non-prompt entry; nothing to show gets a hint. */
export function usePager({ entries, verbosity, width, push }: UsePagerOptions): UsePager {
  const [pager, setPager] = useState<PagerContent | undefined>(undefined);
  const open = (): void => {
    // The user prompt is never reprinted (#928, I-03): only harness/assistant output.
    const entry = [...entries].reverse().find((item) => item.kind !== "user");
    if (entry === undefined) {
      push([{ kind: "info", text: "nothing to print yet" }]);
      return;
    }
    // A committed entry may be collapsed; the pager is the place to read it expanded.
    // A committed tool body is the bounded preview (#1036): whole bodies exist only during the live turn.
    const text = withoutPromptBar(entry, entryTextOf(entry, { tools: true, reasoning: true }, verbosity, width));
    setPager({ title: `print: ${entry.kind}`, lines: clipLines(text.split("\n"), Math.max(10, width - 4)) });
  };
  return {
    state: pager === undefined ? {} : { pager },
    open,
    close: () => setPager(undefined),
  };
}
