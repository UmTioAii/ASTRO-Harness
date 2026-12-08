/** F10 (#888): Ink setup screen and the `WizardIO` bridge the S1b flow drives. */
import { Box, Text, useInput } from "ink";
import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import type { WizardIO } from "../chat/provider-wizard";
import type { ThemeColors } from "./theme";

export interface SetupRequest {
  kind: "read" | "select";
  prompt: string;
  secret: boolean;
  initial: string;
  options: readonly string[];
  initialIndex: number;
  resolve: (value: string | number | null) => void;
}

export interface SetupBridge extends WizardIO {
  current(): SetupRequest | undefined;
  history(): readonly string[];
  subscribe(listener: () => void): () => void;
  submit(value: string | number | null): void;
}

export function createSetupBridge(): SetupBridge {
  const lines: string[] = [];
  let request: SetupRequest | undefined;
  let listener: (() => void) | undefined;
  const notify = (): void => listener?.();
  const ask = (
    kind: SetupRequest["kind"],
    prompt: string,
    extra: Pick<SetupRequest, "secret" | "initial" | "options" | "initialIndex">,
  ): Promise<string | number | null> =>
    new Promise((resolve) => {
      request = { kind, prompt, ...extra, resolve };
      notify();
    });
  return {
    read: (prompt, opts) => ask("read", prompt, {
      secret: opts?.secret === true,
      initial: opts?.initialValue ?? "",
      options: [],
      initialIndex: 0,
    }) as Promise<string | null>,
    write: (text) => {
      lines.push(text);
      notify();
    },
    select: (label, options, initial = 0) => ask("select", label, {
      secret: false,
      initial: "",
      options: options,
      initialIndex: initial,
    }) as Promise<number | null>,
    current: () => request,
    history: () => [...lines],
    subscribe(next) {
      listener = next;
      next();
      return () => {
        if (listener === next) listener = undefined;
      };
    },
    submit(value) {
      const pending = request;
      request = undefined;
      notify();
      pending?.resolve(value);
    },
  };
}

export interface SetupScreenProps {
  bridge: SetupBridge;
  colors: ThemeColors;
}

export function SetupScreen({ bridge, colors }: SetupScreenProps): ReactElement {
  const [tick, setTick] = useState(0);
  const [input, setInput] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef("");
  const cursorRef = useRef(0);
  const lastRequestRef = useRef<SetupRequest | undefined>(undefined);
  useEffect(() => bridge.subscribe(() => setTick((value) => value + 1)), [bridge]);
  const request = bridge.current();
  // Reset the buffer in the same render that sees a new request. An effect would run
  // after the first keystroke and wipe it (a slow CI hit exactly that race).
  if (request !== lastRequestRef.current) {
    lastRequestRef.current = request;
    inputRef.current = request?.initial ?? "";
    cursorRef.current = request?.initialIndex ?? 0;
    setInput(inputRef.current);
    setCursor(cursorRef.current);
  }
  void tick;

  useInput((value, key) => {
    if (request === undefined) return;
    if (key.escape) {
      bridge.submit(null);
      return;
    }
    if (request.kind === "select") {
      if (key.upArrow) {
        cursorRef.current = Math.max(0, cursorRef.current - 1);
        setCursor(cursorRef.current);
      } else if (key.downArrow) {
        cursorRef.current = Math.min(request.options.length - 1, cursorRef.current + 1);
        setCursor(cursorRef.current);
      } else if (key.return) bridge.submit(cursorRef.current);
      return;
    }
    if (key.return) {
      bridge.submit(inputRef.current);
      return;
    }
    if (key.backspace || key.delete) {
      inputRef.current = inputRef.current.slice(0, -1);
      setInput(inputRef.current);
      return;
    }
    if (key.ctrl || key.meta || value === "") return;
    inputRef.current += value;
    setInput(inputRef.current);
  });

  return (
    <Box flexDirection="column">
      {bridge.history().map((line, index) => (
        <Text key={index}>{line}</Text>
      ))}
      {request === undefined ? null : request.kind === "select" ? (
        <Box flexDirection="column">
          <Text>{request.prompt}</Text>
          {request.options.map((option, index) => (
            <Text key={option} color={index === cursor ? colors.accent : undefined}>
              {index === cursor ? "> " : "  "}{option}
            </Text>
          ))}
        </Box>
      ) : (
        <Text>
          {request.prompt}
          {request.secret ? "*".repeat(input.length) : input}
          <Text color={colors.accent}>█</Text>
        </Text>
      )}
    </Box>
  );
}
