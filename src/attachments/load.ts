/**
 * Carregamento de anexo a partir de path ou clipboard (ADR-0026, #392).
 * Faz I/O: canonicaliza, classifica (ADR-0027) e aplica hard-block sem override,
 * confirmação fora do cwd e limites. Consome `model.ts` (puro).
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { classifyPath, createPathClassifier, type PathClassifierContext } from "../path-class";
import { redactSecrets } from "../sanitize-external";
import { canonicalize, realpathPreservingDots } from "../tools/paths";
import {
  assertAttachmentSize,
  assertImageLimits,
  detectKind,
  MAX_ATTACHMENT_BYTES,
  MAX_DIRECTORY_ENTRIES,
  parseRange,
  AttachmentError,
  type AttachmentRange,
  type DetectedKind,
  type LoadedAttachment,
} from "./model";

export { AttachmentError };

/** Chunk de leitura do range em arquivo acima do teto (ADR-0026). */
const READ_CHUNK_BYTES = 64 * 1024;

/** Prefixos fixos de bloco PEM: a detecção por faixa não depende do label. */
const PEM_BEGIN_PREFIX = "-----BEGIN ";
const PEM_END_PREFIX = "-----END ";

/**
 * Overlap por onde um prefixo pode atravessar dois pedaços da mesma linha. O maior
 * prefixo fixo tem 11 bytes; 16 cobre com margem e independe do label do bloco.
 */
const PEM_SCAN_OVERLAP = 16;

/** Prefixos que abrem/fecham um bloco PEM; `-----BEGIN `/`-----END ` são literais. */
const PEM_PREFIX_MARKERS = new RegExp(`${PEM_BEGIN_PREFIX}|${PEM_END_PREFIX}`, "g");

/** Substituto de cada linha de um bloco PEM selecionado por faixa (preserva numeração). */
const REDACTED = "[REDACTED]";

/**
 * Varre todos os bytes do texto em ordem: `begins` diz se algum BEGIN apareceu e
 * `inside` é o estado do span depois do último prefixo (END fecha, BEGIN abre).
 * Só os prefixos fixos contam: qualquer label `[A-Z ]*` abre/fecha o span.
 */
function pemMarkerScan(text: string, inside: boolean): { begins: boolean; inside: boolean } {
  let begins = false;
  let current = inside;
  for (const match of text.matchAll(PEM_PREFIX_MARKERS)) {
    if (match[0] === PEM_BEGIN_PREFIX) {
      begins = true;
      current = true;
    } else {
      current = false;
    }
  }
  return { begins, inside: current };
}

/**
 * Estado de span PEM por linha (I-03): um `range` que começa no interior de um
 * bloco não vê o BEGIN, então `redactSecrets` não o cobre. Toda linha do span,
 * ou que contenha um BEGIN, vira `[REDACTED]`, mantendo a contagem de linhas.
 */
function pemLineState(line: string, inside: boolean): { secret: boolean; inside: boolean } {
  const scan = pemMarkerScan(line, inside);
  return { secret: inside || scan.begins, inside: scan.inside };
}

/** Entrada de `loadAttachment`; `confirmOutsideCwd` é injetado pela superfície. */
export interface LoadAttachmentInput {
  path: string;
  /** Faixa 1-based opcional, só para texto (`início:fim` ou `linha`). */
  range?: string;
  cwd: string;
  astroHome: string;
  protectedPaths?: readonly string[];
  /** `attachments.directory.showHidden`. */
  showHidden?: boolean;
  /** Fora do cwd pede confirmação; ausente ou `false` falha fechado (I-19). */
  confirmOutsideCwd?: (absolutePath: string) => Promise<boolean> | boolean;
  /** Teto de leitura em bytes; default 20 MiB. */
  maxBytes?: number;
}

/** Case-fold em win32/darwin (ADR-0026); demais plataformas preservam case. */
function fold(path: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
}

/** `real` dentro de `cwd` (comparação por realpath, case-fold nas plataformas do ADR). */
function withinCwd(cwd: string, real: string): boolean {
  const rel = relative(fold(canonicalize(cwd)), fold(real));
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

/** Expande `~` e `~usuario` (só o usuário atual); `~outro` falha fechado (null). */
function expandHome(input: string): string | null {
  const match = /^~([^\\/]*)([\\/][\s\S]*)?$/.exec(input);
  if (!match) return input;
  if (match[1] === "") return match[2] ? join(homedir(), match[2].slice(1)) : homedir();
  const info = userInfo();
  return match[1] === info.username ? join(info.homedir, match[2]?.slice(1) ?? "") : null;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Non-recursive directory listing, with filters and a 500-entry ceiling. */
function listDirectory(
  real: string,
  context: Pick<PathClassifierContext, "cwd" | "astroHome" | "protectedPaths"> & { showHidden: boolean },
): string {
  const classify = createPathClassifier({
    cwd: context.cwd,
    astroHome: context.astroHome,
    protectedPaths: context.protectedPaths,
    artifactRoot: null,
  });
  const lines: string[] = [];
  for (const entry of readdirSync(real, { withFileTypes: true })) {
    if (entry.name === ".astro" || entry.name === ".git") continue;
    if (!context.showHidden && entry.name.startsWith(".")) continue;
    const childReal = realpathPreservingDots(join(real, entry.name), context.cwd);
    if (classify(childReal) === "hard-block") continue;
    let size = "<dir>";
    try {
      const stats = statSync(childReal);
      size = stats.isDirectory() ? "<dir>" : String(stats.size);
    } catch {
      continue;
    }
    lines.push(`${entry.name}\t${size}`);
  }
  if (lines.length > MAX_DIRECTORY_ENTRIES) {
    throw new AttachmentError(
      "attachment_directory_too_large",
      `directory "${basename(real)}" has ${lines.length} entries after filters (max ${MAX_DIRECTORY_ENTRIES}); use a filter`,
      real,
    );
  }
  lines.sort();
  return lines.join("\n");
}

/** Lê até `length` bytes iniciais do arquivo sem carregar o restante. */
function readHeader(real: string, length: number): Uint8Array {
  const fd = openSync(real, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/** Header de arquivo grande pode terminar no meio de uma sequência UTF-8; corta até 3 bytes. */
function detectHeaderKind(header: Uint8Array): DetectedKind | null {
  if (header.includes(0)) return null;
  for (let cut = 1; cut <= 3 && cut < header.length; cut += 1) {
    const retry = detectKind(header.subarray(0, header.length - cut));
    if (retry !== null) return retry;
  }
  return null;
}

/** Typed error for the per-attachment read ceiling (stat or range). */
function attachmentTooLarge(name: string, limit: number, size: number, real: string): AttachmentError {
  return new AttachmentError("attachment_too_large", `attachment "${name}" exceeds ${limit} bytes (${size})`, real);
}

/** Typed read-ceiling error during a range (ADR-0026): never silently truncates. */
function rangeTooLarge(spec: string, limit: number, real: string): AttachmentError {
  return new AttachmentError("attachment_too_large", `range "${spec}" exceeds the ${limit}-byte read limit`, real);
}

/**
 * Reads only the `spec` lines of a file above the ceiling, in chunks, without
 * loading the rest. `start` past EOF is an error, `end` past EOF is clamped; the
 * `start` line offset and the selected payload are bounded by `limit` (ADR-0026).
 */
function readTextRange(real: string, spec: string, limit: number): { data: string; range: AttachmentRange } {
  const requested = parseRange(spec, Number.MAX_SAFE_INTEGER);
  const fd = openSync(real, "r");
  try {
    const output = Buffer.allocUnsafe(limit);
    let outputBytes = 0;
    let skippedBytes = 0;
    let line = 1;
    let lastLine = 1;
    let pemInside = false;
    let done = false;
    const redactedBytes = Buffer.from(REDACTED, "utf8");
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    // The line is classified only after scanning all its bytes: a marker may
    // start after what already went to the output.
    let lineOpen = false;
    let lineSecret = false;
    let lineRedacted = false;
    let lineOverflow = false;
    let lineStartOutput = 0;
    let overlap = Buffer.alloc(0);

    const write = (bytes: Buffer): void => {
      if (lineOverflow) return;
      const room = limit - outputBytes;
      if (bytes.length > room) {
        if (room > 0) bytes.copy(output, outputBytes, 0, room);
        outputBytes += Math.max(0, room);
        lineOverflow = true; // charged at the end of the line, after the scan
        return;
      }
      bytes.copy(output, outputBytes);
      outputBytes += bytes.length;
    };
    // Marker found in the middle of the line: undoes what already went out and writes a single `[REDACTED]`.
    const redactLine = (): void => {
      outputBytes = lineStartOutput;
      lineOverflow = false;
      if (outputBytes + redactedBytes.length > limit) throw rangeTooLarge(spec, limit, real);
      redactedBytes.copy(output, outputBytes);
      outputBytes += redactedBytes.length;
      lineRedacted = true;
    };

    while (!done) {
      const read = readSync(fd, chunk, 0, READ_CHUNK_BYTES, null);
      if (read === 0) break;
      const view = chunk.subarray(0, read);
      let cursor = 0;
      while (cursor < read) {
        // The `start` line may exist with an offset above the cap: then the error is the ceiling.
        // If the file ends before it, the error is an invalid range (checked after the loop).
        if (line === requested.start && skippedBytes > limit) throw rangeTooLarge(spec, limit, real);
        const newline = view.indexOf(0x0a, cursor);
        const end = newline === -1 ? read : newline;
        const length = end - cursor;
        const selected = line >= requested.start && line <= requested.end;

        if (!lineOpen) {
          lineOpen = true;
          lineStartOutput = outputBytes;
          lineSecret = pemInside;
          lineRedacted = false;
          lineOverflow = false;
          overlap = Buffer.alloc(0);
          if (selected && lineSecret) redactLine();
        }

        // Varre a linha inteira; o overlap cobre um marcador cortado entre pedaços/chunks.
        const window = overlap.length === 0
          ? view.subarray(cursor, end)
          : Buffer.concat([overlap, view.subarray(cursor, end)]);
        const scan = pemMarkerScan(window.includes(0x2d) ? window.toString("latin1") : "", pemInside);
        pemInside = scan.inside;
        if (scan.begins && !lineSecret) {
          lineSecret = true;
          if (selected && !lineRedacted) redactLine();
        }
        overlap = Buffer.from(window.length > PEM_SCAN_OVERLAP
          ? window.subarray(window.length - PEM_SCAN_OVERLAP)
          : window);

        if (selected) {
          if (!lineSecret) write(view.subarray(cursor, end));
        } else {
          skippedBytes += length;
        }

        if (newline === -1) {
          cursor = read;
          continue;
        }
        // Newline present: closes the line and releases the span state.
        if (selected) {
          if (!lineSecret && lineOverflow) throw rangeTooLarge(spec, limit, real);
          // The newline of the last selected line does not enter the payload: it is not charged to the cap.
          if (line < requested.end) {
            if (outputBytes + 1 > limit) throw rangeTooLarge(spec, limit, real);
            output[outputBytes++] = 0x0a;
          }
        } else {
          skippedBytes += 1;
        }
        line += 1;
        lastLine = line;
        cursor = newline + 1;
        lineOpen = false;
        if (line > requested.end) {
          done = true;
          break;
        }
      }
    }
    // Last line without a newline: the same payload limit applies at EOF.
    if (lineOpen && !lineSecret && lineOverflow) throw rangeTooLarge(spec, limit, real);
    if (lastLine < requested.start) {
      throw new AttachmentError(
        "attachment_range_invalid",
        `range outside the file: "${spec}" (the file has ${lastLine} line(s))`,
        real,
      );
    }
    if (skippedBytes > limit) throw rangeTooLarge(spec, limit, real);
    const selected = output.subarray(0, outputBytes);
    let text: string;
    try {
      // The header only covers 64 KiB: validate NUL/UTF-8 on the range that actually enters the prompt.
      if (selected.includes(0)) throw new Error("NUL");
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(selected);
    } catch {
      throw new AttachmentError("attachment_unsupported_binary", `unsupported type: ${basename(real)}`, real);
    }
    return {
      data: redactSecrets(text),
      range: { start: requested.start, end: Math.min(requested.end, lastLine) },
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Loads an attachment from `path`. Order: expand `~` → realpath → classify with
 * `artifactRoot: null` (the artifact root is a destination, never a source) → hard-block
 * without override → outside the cwd asks `confirmOutsideCwd` → read and limits.
 */
export async function loadAttachment(input: LoadAttachmentInput): Promise<LoadedAttachment> {
  const expanded = expandHome(input.path);
  if (expanded === null) {
    throw new AttachmentError("attachment_hard_blocked", `unresolvable path: ${input.path}`);
  }
  const absolute = isAbsolute(expanded) ? expanded : resolve(input.cwd, expanded);
  const real = realpathPreservingDots(absolute, input.cwd);

  const pathClass = classifyPath({
    realPath: real,
    cwd: input.cwd,
    astroHome: input.astroHome,
    protectedPaths: input.protectedPaths,
    artifactRoot: null,
  });
  if (pathClass === "hard-block") {
    throw new AttachmentError("attachment_hard_blocked", `blocked path: ${real}`, real);
  }

  if (!withinCwd(input.cwd, real)) {
    const approved = input.confirmOutsideCwd === undefined ? false : await input.confirmOutsideCwd(real);
    if (!approved) {
      throw new AttachmentError(
        "attachment_outside_denied",
        `attachment outside the working directory not approved: ${real}`,
        real,
      );
    }
  }

  const stats = statSync(real);
  const name = basename(real);

  if (stats.isDirectory()) {
    if (input.range !== undefined) {
      throw new AttachmentError("attachment_range_invalid", "range only applies to text attachments", real);
    }
    const listing = listDirectory(real, {
      cwd: input.cwd,
      astroHome: input.astroHome,
      protectedPaths: input.protectedPaths,
      showHidden: input.showHidden === true,
    });
    const sizeBytes = Buffer.byteLength(listing, "utf8");
    assertAttachmentSize(sizeBytes, name);
    return { kind: "directory", path: real, name, sizeBytes, mediaType: "inode/directory", data: listing };
  }

  const limit = input.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const rangeSpec = input.range;
  const oversized = stats.size > limit;
  if (oversized && rangeSpec === undefined) throw attachmentTooLarge(name, limit, stats.size, real);
  const bytes = oversized ? readHeader(real, READ_CHUNK_BYTES) : new Uint8Array(readFileSync(real));
  const detected = detectKind(bytes) ?? (oversized ? detectHeaderKind(bytes) : null);
  if (detected === null) {
    throw new AttachmentError("attachment_unsupported_binary", `unsupported type: ${name}`, real);
  }

  if (detected.kind === "image") {
    if (rangeSpec !== undefined) {
      throw new AttachmentError("attachment_range_invalid", "range does not apply to images", real);
    }
    const decodedBytes = assertImageLimits(bytes, detected.mediaType);
    assertAttachmentSize(decodedBytes, name);
    return {
      kind: "image",
      path: real,
      name,
      sizeBytes: decodedBytes,
      mediaType: detected.mediaType,
      data: Buffer.from(bytes).toString("base64"),
      hash: sha256(bytes),
    };
  }

  if (oversized) {
    // The guard above already rejected a file above the ceiling without a range; the explicit
    // check keeps the TypeScript narrowing without `!`.
    if (rangeSpec === undefined) throw attachmentTooLarge(name, limit, stats.size, real);
    const ranged = readTextRange(real, rangeSpec, limit);
    const sizeBytes = Buffer.byteLength(ranged.data, "utf8");
    assertAttachmentSize(sizeBytes, name);
    return {
      kind: "text",
      path: real,
      name,
      sizeBytes,
      mediaType: detected.mediaType,
      range: ranged.range,
      data: ranged.data,
    };
  }

  // ADR-0026 order (same as `readTextRange`): mark spans → slice → redact → measure.
  // The PEM span is marked over the whole text before slicing: a range that
  // starts inside the block does not see the BEGIN and would leak the key body (I-03).
  const rawText = Buffer.from(bytes).toString("utf8");
  let text = rawText;
  let range: LoadedAttachment["range"];
  if (rangeSpec !== undefined) {
    const lines = rawText.split("\n");
    const parsed = parseRange(rangeSpec, lines.length);
    range = parsed;
    let pemInside = false;
    const selected: string[] = [];
    lines.forEach((line, index) => {
      const pem = pemLineState(line, pemInside);
      pemInside = pem.inside;
      if (index + 1 >= parsed.start && index + 1 <= parsed.end) selected.push(pem.secret ? REDACTED : line);
    });
    text = selected.join("\n");
  }
  text = redactSecrets(text);
  const sizeBytes = Buffer.byteLength(text, "utf8");
  assertAttachmentSize(sizeBytes, name);
  return {
    kind: "text",
    path: real,
    name,
    sizeBytes,
    mediaType: detected.mediaType,
    ...(range === undefined ? {} : { range }),
    data: text,
  };
}

/** Texto do clipboard: sem path, dedupe por SHA-256 do conteúdo redigido. */
export function loadPastedText(text: string): LoadedAttachment {
  const redacted = redactSecrets(text);
  return {
    kind: "text",
    name: "clipboard",
    sizeBytes: Buffer.byteLength(redacted, "utf8"),
    mediaType: "text/plain",
    data: redacted,
    hash: createHash("sha256").update(redacted, "utf8").digest("hex"),
  };
}
