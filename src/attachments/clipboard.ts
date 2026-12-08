/**
 * Leitura do clipboard de texto (ADR-0026, #392): sem dependência nova, usa o
 * comando nativo de cada plataforma. Imagem do clipboard fica adiada pelo ADR.
 */
import { execFileSync } from "node:child_process";

export interface ClipboardCommand {
  command: string;
  args: string[];
}

/** Comando nativo por plataforma; `undefined` = plataforma sem suporte. */
export function clipboardCommand(platform: NodeJS.Platform = process.platform): ClipboardCommand | undefined {
  if (platform === "win32") {
    return { command: "powershell", args: ["-NoProfile", "-Command", "Get-Clipboard"] };
  }
  if (platform === "darwin") return { command: "pbpaste", args: [] };
  if (platform === "linux") return { command: "wl-paste", args: ["--no-newline"] };
  return undefined;
}

/** Runs the command and returns the text; empty/unavailable becomes a typed error. */
export function readClipboardText(
  platform: NodeJS.Platform = process.platform,
  run: (command: ClipboardCommand) => string | undefined = (command) =>
    execFileSync(command.command, command.args, { encoding: "utf8", timeout: 5_000 }),
): string {
  const command = clipboardCommand(platform);
  if (command === undefined) {
    throw new Error(`clipboard unavailable on this platform (${platform})`);
  }
  let output: string | undefined;
  try {
    output = run(command);
  } catch {
    throw new Error("clipboard unavailable: could not read the text");
  }
  if (output === undefined || output.trim() === "") {
    throw new Error("empty clipboard: copy some text before /paste");
  }
  return output;
}
