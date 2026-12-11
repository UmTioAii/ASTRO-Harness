/** Ink render options shared by the standalone screens; the app owns the exit keys. */
export const TUI_RENDER_OPTIONS = { exitOnCtrlC: false } as const;

/**
 * #913: kitty keyboard protocol negotiation, opt-in behind a capability probe.
 * Raw escape sequences over Ink's own stdin/stdout — no new runtime dependency (D-02).
 */
export const KITTY_KEYBOARD_QUERY = "\u001b[?u";
/** Push flags: disambiguate escape codes (shift+enter arrives as `CSI 13;2u`). */
export const KITTY_KEYBOARD_PUSH = "\u001b[>1u";
/** Pop the pushed flags; written on every exit path. */
export const KITTY_KEYBOARD_POP = "\u001b[<u";

/** Terminal answer to `ESC[?u`, e.g. `ESC[?1u` when the kitty protocol is supported. */
const KITTY_KEYBOARD_REPLY = /\u001b\[\?\d+u/;

/** Minimal structural view of the input stream; `process.stdin` satisfies it, tests inject fakes. */
export interface KittyProbeInput {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  on?(event: "data", listener: (chunk: string | Buffer) => void): unknown;
  removeListener?(event: "data", listener: (chunk: string | Buffer) => void): unknown;
}

/** Minimal structural view of the output stream; `process.stdout` satisfies it. */
export interface KittyProbeOutput {
  isTTY?: boolean;
  write(chunk: string): unknown;
}

export interface KittyNegotiation {
  /** The terminal answered the kitty query: shift+enter arrives as `CSI 13;2u`. */
  announced: boolean;
  /** Writes `ESC[<u` once when flags were pushed; idempotent, safe on every exit path. */
  restore(): void;
}

/**
 * Asks the terminal whether it speaks the kitty keyboard protocol and, only on a reply,
 * pushes the disambiguate flag. Without TTYs there is no terminal to ask and nothing is
 * written. `timeoutMs` bounds the wait for the reply (default 200ms).
 */
export async function negotiateKittyKeyboard(
  streams: { stdin: KittyProbeInput; stdout: KittyProbeOutput },
  opts: { timeoutMs?: number } = {},
): Promise<KittyNegotiation> {
  const timeoutMs = opts.timeoutMs ?? 200;
  const { stdin, stdout } = streams;
  if (stdin.isTTY !== true || stdout.isTTY !== true) {
    return { announced: false, restore: () => {} };
  }
  const rawMode = stdin.setRawMode !== undefined;
  if (rawMode) stdin.setRawMode?.(true);
  const announced = await new Promise<boolean>((resolve) => {
    function finish(value: boolean): void {
      clearTimeout(timer);
      stdin.removeListener?.("data", listener);
      resolve(value);
    }
    const listener = (chunk: string | Buffer): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (KITTY_KEYBOARD_REPLY.test(text)) finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    stdin.on?.("data", listener);
    stdout.write(KITTY_KEYBOARD_QUERY);
  });
  if (rawMode) stdin.setRawMode?.(false);
  let pushed = false;
  if (announced) {
    stdout.write(KITTY_KEYBOARD_PUSH);
    pushed = true;
  }
  return {
    announced,
    restore: () => {
      if (!pushed) return;
      pushed = false;
      stdout.write(KITTY_KEYBOARD_POP);
    },
  };
}

/** #913: set once by the app entry after the probe; the composer hint reads it. */
let kittyAnnounced = false;

export function setKittyAnnounced(value: boolean): void {
  kittyAnnounced = value;
}

export function isKittyAnnounced(): boolean {
  return kittyAnnounced;
}
