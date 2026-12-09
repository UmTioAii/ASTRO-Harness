/** F13 (#897): session status, health refresh and the in-memory `/log` buffer. */
import { useRef, useState, type MutableRefObject } from "react";
import type { ChatSession } from "../chat/repl";
import type { ProfileManager } from "../providers/profile-manager";
import { statusOf, type Status } from "./entries";
import { packageVersion } from "./footer";
import { providerHealth } from "./health";
import { appendLog, laneLine, sessionHeaderLine } from "./log";

export interface StatusLog {
  status: Status;
  syncStatus(): void;
  refreshHealth(): Promise<void>;
  logLine(line: string): void;
  logSessionHeader(): void;
  /** `/log` header for the current status model. */
  logHeader(): string;
  /** Drops an in-flight health check (a screen opened/closed). */
  invalidateHealth(): void;
  /** Ring buffer behind `/log`; never persisted (audit/ledger are the durable source). */
  logRef: MutableRefObject<string[]>;
}

export function useStatusLog(session: ChatSession, manager?: ProfileManager): StatusLog {
  const [status, setStatus] = useState<Status>(() => statusOf(session.snapshot()));
  const syncStatus = (): void => setStatus(statusOf(session.snapshot()));
  const healthToken = useRef(0);
  const logRef = useRef<string[]>([]);
  const lastLogHeaderRef = useRef<string | undefined>(undefined);
  const lastHealthLogRef = useRef<string | undefined>(undefined);
  const logLine = (line: string): void => {
    logRef.current = appendLog(logRef.current, line);
  };
  const activeProvider = (): string => session.providerName?.() ?? session.snapshot().model.split("/")[0]!;
  const endpointOf = (): string =>
    manager?.list().find((item) => item.id === activeProvider())?.baseUrl ?? "-";
  /** Session header goes to /log (version, provider/model, endpoint); only writes when it changes. */
  const logSessionHeader = (): void => {
    const header = sessionHeaderLine({ version: packageVersion(), model: session.snapshot().model, endpoint: endpointOf() });
    if (lastLogHeaderRef.current === header) return;
    lastLogHeaderRef.current = header;
    logLine(laneLine("session", header));
  };
  const refreshHealth = async (): Promise<void> => {
    if (session.health === undefined) return;
    const token = ++healthToken.current;
    const provider = activeProvider();
    try {
      const report = await session.health();
      if (token !== healthToken.current) return;
      const state = providerHealth(report, provider);
      // Only health transitions go to /log (#514, docs/tui-layout.md §/log)
      if (state !== undefined) {
        const line = laneLine("health", `health: ${provider} ${state}`); // separate lane (#560)
        if (lastHealthLogRef.current !== line) {
          lastHealthLogRef.current = line;
          logLine(line);
        }
      }
    } catch {
      // check failed: nothing to log, and no stale health survives (the banner that showed it is gone, #595)
    }
  };
  return {
    status,
    syncStatus,
    refreshHealth,
    logLine,
    logSessionHeader,
    logHeader: () => sessionHeaderLine({ version: packageVersion(), model: status.model, endpoint: endpointOf() }),
    invalidateHealth: () => { healthToken.current++; },
    logRef,
  };
}
