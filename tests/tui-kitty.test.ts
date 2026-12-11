import { describe, expect, test } from "bun:test";
import { composerHint } from "../src/tui/composer";
import {
  KITTY_KEYBOARD_POP,
  KITTY_KEYBOARD_PUSH,
  KITTY_KEYBOARD_QUERY,
  isKittyAnnounced,
  negotiateKittyKeyboard,
  setKittyAnnounced,
  type KittyProbeInput,
  type KittyProbeOutput,
} from "../src/tui/render-options";

/** Fake terminal streams: the query write can emit the kitty reply synchronously. */
function fakeTerminal(opts: { reply?: string; tty?: boolean } = {}): {
  stdin: KittyProbeInput;
  stdout: KittyProbeOutput;
  written: string[];
} {
  const written: string[] = [];
  const listeners = new Set<(chunk: string | Buffer) => void>();
  const stdin: KittyProbeInput = {
    isTTY: opts.tty ?? true,
    setRawMode: () => {},
    on: (_event, listener) => {
      listeners.add(listener);
    },
    removeListener: (_event, listener) => {
      listeners.delete(listener);
    },
  };
  const stdout: KittyProbeOutput = {
    isTTY: opts.tty ?? true,
    write: (chunk) => {
      written.push(chunk);
      if (chunk === KITTY_KEYBOARD_QUERY && opts.reply !== undefined) {
        for (const listener of [...listeners]) listener(opts.reply);
      }
      return true;
    },
  };
  return { stdin, stdout, written };
}

describe("kitty keyboard negotiation (#913)", () => {
  test("probe announced -> query then push once; restore pops once and is idempotent", async () => {
    const term = fakeTerminal({ reply: "\u001b[?1u" });
    const kitty = await negotiateKittyKeyboard({ stdin: term.stdin, stdout: term.stdout }, { timeoutMs: 1000 });
    expect(kitty.announced).toBe(true);
    expect(term.written).toEqual([KITTY_KEYBOARD_QUERY, KITTY_KEYBOARD_PUSH]);
    kitty.restore();
    expect(term.written).toEqual([KITTY_KEYBOARD_QUERY, KITTY_KEYBOARD_PUSH, KITTY_KEYBOARD_POP]);
    kitty.restore();
    expect(term.written).toHaveLength(3);
  });

  test("no reply -> only the query is written; restore writes nothing", async () => {
    const term = fakeTerminal({ reply: undefined });
    const kitty = await negotiateKittyKeyboard({ stdin: term.stdin, stdout: term.stdout }, { timeoutMs: 20 });
    expect(kitty.announced).toBe(false);
    expect(term.written).toEqual([KITTY_KEYBOARD_QUERY]);
    kitty.restore();
    expect(term.written).toHaveLength(1);
  });

  test("not a TTY -> nothing is written at all", async () => {
    const term = fakeTerminal({ tty: false });
    const kitty = await negotiateKittyKeyboard({ stdin: term.stdin, stdout: term.stdout }, { timeoutMs: 20 });
    expect(kitty.announced).toBe(false);
    expect(term.written).toEqual([]);
    kitty.restore();
    expect(term.written).toEqual([]);
  });

  test("the announced flag drives the hint state read by the app entry", () => {
    try {
      expect(isKittyAnnounced()).toBe(false);
      setKittyAnnounced(true);
      expect(isKittyAnnounced()).toBe(true);
    } finally {
      setKittyAnnounced(false);
    }
    expect(isKittyAnnounced()).toBe(false);
  });
});

describe("composerHint reflects what the terminal delivers (#913)", () => {
  test("without kitty announced the hint advertises ctrl+j", () => {
    expect(composerHint(false, false)).toBe("  enter sends · ctrl+j new line");
    expect(composerHint(true, false)).toBe("  enter queues · ctrl+t thinking · ctrl+j new line");
  });

  test("with kitty announced the hint advertises shift+enter only", () => {
    expect(composerHint(false, true)).toBe("  enter sends · shift+enter new line");
    expect(composerHint(true, true)).toBe("  enter queues · ctrl+t thinking · shift+enter new line");
  });
});
