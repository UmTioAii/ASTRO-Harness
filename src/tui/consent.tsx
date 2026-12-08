/** F9 (#875): standalone Ink conscience runner used before the session mounts. */
import type { ConsentRecord } from "../home-state";
import type { ShellConsentAsk } from "../shell-consent";
import type { TermsAsk, TermsAcceptance } from "../terms";
import { TUI_RENDER_OPTIONS } from "./render-options";
import type { ConsentKind } from "./consent-screen";
import { loadTuiConfig } from "./theme";

export interface ConsentRequest {
  kind: ConsentKind;
  cwd?: string;
  previous?: TermsAcceptance | ConsentRecord;
  report?: string;
  /** Trust folder. */
  folder?: string;
}

export async function askConsent(request: ConsentRequest): Promise<boolean> {
  const [{ render }, { ConsentScreen }] = await Promise.all([import("ink"), import("./consent-screen")]);
  const theme = loadTuiConfig(request.cwd ?? process.cwd()).theme;
  return await new Promise<boolean>((resolve) => {
    let instance: ReturnType<typeof render> | undefined;
    let settled = false;
    const finish = (accept: boolean): void => {
      if (settled) return;
      settled = true;
      instance?.unmount();
      resolve(accept);
    };
    instance = render(
      <ConsentScreen
        kind={request.kind}
        theme={theme}
        {...(request.cwd === undefined ? {} : { cwd: request.folder ?? request.cwd })}
        {...(request.previous === undefined ? {} : { previous: request.previous })}
        {...(request.report === undefined ? {} : { report: request.report })}
        onDecision={finish}
      />,
      TUI_RENDER_OPTIONS,
    );
  });
}

export function inkTermsAsk(cwd?: string): TermsAsk {
  return async (previous) => askConsent({ kind: "terms", ...(cwd === undefined ? {} : { cwd }), previous });
}

export function inkShellConsentAsk(cwd?: string): ShellConsentAsk {
  return async (previous) => askConsent({ kind: "shell", ...(cwd === undefined ? {} : { cwd }), previous });
}

export function inkTrustAsk(cwd?: string): (folder: string) => Promise<boolean> {
  return async (folder) => askConsent({ kind: "trust", ...(cwd === undefined ? {} : { cwd }), folder });
}
