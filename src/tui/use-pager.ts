/** Pager state for the last committed entry (#928), kept out of app.tsx's budget. */
import { useState } from "react";
import type { Entry } from "./commands";
import { entryTextOf } from "./entries";
import type { TimelineView } from "./timeline";

export interface PagerContent {
  title: string;
  lines: string[];
}

export interface UsePagerOptions {
  entries: readonly Entry[];
  expanded: TimelineView["expanded"];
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

/** Opens the full text of the last committed entry; nothing committed shows an inline hint. */
export function usePager({ entries, expanded, verbosity, width, push }: UsePagerOptions): UsePager {
  const [pager, setPager] = useState<PagerContent | undefined>(undefined);
  const open = (): void => {
    const entry = entries.at(-1);
    if (entry === undefined) {
      push([{ kind: "info", text: "nothing to print yet" }]);
      return;
    }
    setPager({ title: `print: ${entry.kind}`, lines: entryTextOf(entry, expanded, verbosity, width).split("\n") });
  };
  return {
    state: pager === undefined ? {} : { pager },
    open,
    close: () => setPager(undefined),
  };
}
