/** Model discovery refresh for the TUI picker (#921 slice 2d). */
import { useState } from "react";
import type { ChatSession } from "../chat/repl";
import type { Entry } from "./commands";
import { messageOf } from "./entries";
import { errorLine } from "./error-hint";

export interface UseModelRefreshOptions {
  session: ChatSession;
  /** Inline line for a failure; never receives a secret or provider body (I-03). */
  push: (entries: Entry[]) => void;
}

export interface UseModelRefresh {
  /** True while discovery is in flight; the picker keeps the config/catalog list meanwhile. */
  refreshing: boolean;
  refresh: () => void;
}

/**
 * Calls `refreshModels()` when the picker opens and re-renders when it settles.
 * A session without the optional method keeps the static list. Discovery failures
 * are typed codes, so the notice counts providers instead of echoing the error.
 */
export function useModelRefresh({ session, push }: UseModelRefreshOptions): UseModelRefresh {
  const [refreshing, setRefreshing] = useState(false);
  const [, bump] = useState(0);
  const refresh = (): void => {
    const call = session.refreshModels;
    if (call === undefined) return;
    setRefreshing(true);
    void call.call(session).then((result) => {
      setRefreshing(false);
      bump((value) => value + 1);
      if (result.errors.length > 0) {
        push([{ kind: "info", text: `models: ${result.errors.length} provider(s) unavailable; showing config and catalog` }]);
      }
    }).catch((error: unknown) => {
      // The session contract never throws; a broken implementation must not take the TUI down.
      setRefreshing(false);
      push([{ kind: "error", text: errorLine(error, messageOf(error)) }]);
    });
  };
  return { refreshing, refresh };
}
