/** F10 (#888): runs the S1b setup with the Ink `WizardIO`, before the session mounts. */
import { runSetup, type SetupOptions, type SetupOutcome } from "../chat/setup";
import { redactSecrets } from "../sanitize-external";
import { TUI_RENDER_OPTIONS } from "./render-options";
import { getThemeColors, loadTuiConfig } from "./theme";

export interface SetupInkOptions extends SetupOptions {
  /** Project cwd, for the theme. */
  cwd?: string;
}

export async function runSetupInk(configPath: string, opts: SetupInkOptions = {}): Promise<SetupOutcome> {
  const [{ render }, { createElement }, { SetupScreen, createSetupBridge }] = await Promise.all([
    import("ink"),
    import("react"),
    import("./setup-screen"),
  ]);
  const bridge = createSetupBridge();
  const theme = loadTuiConfig(opts.cwd ?? process.cwd()).theme;
  const colors = getThemeColors(theme);
  const { cwd: _cwd, ...setup } = opts;
  return await new Promise<SetupOutcome>((resolve) => {
    let instance: ReturnType<typeof render> | undefined;
    let settled = false;
    const finish = (outcome: SetupOutcome): void => {
      if (settled) return;
      settled = true;
      instance?.unmount();
      resolve(outcome);
    };
    instance = render(createElement(SetupScreen, { bridge, colors }), TUI_RENDER_OPTIONS);
    void runSetup(configPath, { ...setup, io: bridge }).then(finish).catch((error: unknown) => {
      finish({ flow: "cancelled", globalCreated: false, projectCreated: false, notice: redactSecrets(error instanceof Error ? error.message : String(error)) });
    });
  });
}
