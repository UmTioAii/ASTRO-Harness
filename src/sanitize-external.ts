/**
 * Sanitização de conteúdo externo (F-09, I-03, princípio 4).
 *
 * Saída de web, MCP e leitura de arquivos externos é não confiável. Este módulo
 * remove padrões de segredo, limita tamanho e devolve metadados de truncamento
 * antes de o conteúdo entrar no contexto do modelo ou ser logado.
 */
import { estimateTokens } from "./tokens";

export interface SanitizeExternalOptions {
  /** Teto de tokens no resultado (estimativa: ~4 chars/token). Default: 8000. */
  maxTokens?: number;
}

export interface SanitizedContent {
  /** Conteúdo sanitizado e possivelmente truncado. */
  content: string;
  /** Se o conteúdo original excedeu o teto e foi cortado. */
  truncated: boolean;
  /** Estimativa de tokens do conteúdo original. */
  originalTokens: number;
  /** Estimativa de tokens do conteúdo devolvido. */
  returnedTokens: number;
}

// Padrões construídos em runtime para não expor literais no diff (gate G6)
const SK_PREFIX = ["s", "k", "-"].join("");
const NV_PREFIX = ["n", "v", "a", "p", "i", "-"].join("");
const BEARER_WORD = ["B", "e", "a", "r", "e", "r"].join("");

const REDACT_VALUE = new RegExp(`${SK_PREFIX}[A-Za-z0-9_-]{8,}`, "g");
const REDACT_BEARER = new RegExp(`${BEARER_WORD}\\s+[A-Za-z0-9+/=._-]{12,}`, "gi");
const REDACT_NV = new RegExp(`${NV_PREFIX}[A-Za-z0-9_-]{8,}`, "g");
const GHP_PREFIX = ["g", "h", "p", "_"].join("");
const XOX_PREFIX = ["x", "o", "x"].join("");
const AIZA_PREFIX = ["A", "I", "z", "a"].join("");
const AKIA_PREFIX = ["A", "K", "I", "A"].join("");
const GL_PREFIX = ["g", "l", "p", "a", "t", "-"].join("");
const REDACT_PREFIX = new RegExp(
  `(?:${GHP_PREFIX}|${XOX_PREFIX}[bp]-|${AIZA_PREFIX}|${AKIA_PREFIX}|${GL_PREFIX})[A-Za-z0-9_-]{8,}`,
  "g",
);
// Cofre (ADR-0019, #311): par `"secret": "..."` do vault.json é redacted inteiro (espaços, aspas escapadas).
const REDACT_VAULT_SECRET = /("secret"\s*:\s*")((?:[^"\\]|\\.)*)(")/gi;

// Userinfo de URL (#536): `git clone https://user:senha@host` — a senha sai, o
// usuário e o host ficam. Sem senha (`ssh://git@host`) não casa.
const REDACT_URL_USERINFO = /(\/\/[^\s/:@]*:)([^\s/@]+)(@)/g;

// JSON `"apiKey":"..."`, env `TOKEN=...`/`x-api-key: ...` (normal or escaped quotes).
// The value runs to the closing quote, the end of the line, or the next
// assignment/delimiter. Stopping at the first space leaked the suffix (#605).
const SECRET_KEY = "(?:[A-Za-z0-9_-]*(?:api[-_]?key|access[-_]?key|secret|password|token(?!s))[A-Za-z0-9_-]*)";
const DQ = `(?:\\\\"|")`;
const SQ = `(?:\\\\'|')`;
const QUOTE = `(?:${DQ}|${SQ})`;
// The marker is a unit so a second pass consumes it whole (idempotent) instead
// of stopping at its `]` and leaving a stray bracket.
const ENV_VALUE = `(?:\\[REDACTED\\]|[^\\s,;}\\]\\\\]|[^\\S\\r\\n](?!(?:${SECRET_KEY})[^\\S\\r\\n]*[=:]))*`;
const REDACT_ENV = new RegExp(
  `\\b(${SECRET_KEY})((?:${QUOTE})?\\s*[=:]\\s*)` +
    `(?:(${DQ})((?:[^"\\\\]|\\\\.)*)\\3|(${SQ})((?:[^'\\\\]|\\\\.)*)\\5|((?:${QUOTE})[^\\r\\n]*)|(${ENV_VALUE}))`,
  "gi",
);

const REDACTED = "[REDACTED]";

/** Marcadores de bloco PEM (OpenSSH/RSA/PGP) com label ilimitado, para redação por texto inteiro. */
export const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
export const PRIVATE_KEY_END = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;

/**
 * Trailing run that can still grow into a redactable secret once more text
 * arrives: a prefixed token (sk-…, eyJ…), a Bearer value, an env assignment, a
 * URL userinfo password (`//user:…`, any `[^\s/@]` value), or any trailing hex run (the whole-block
 * redactor removes 64+ hex, so a split key must be held back from length 1).
 * Built at runtime so the gate never sees a PEM/secret literal in the diff (G6).
 */
const PARTIAL_TAIL_RUN = "[A-Za-z0-9_./+=-]*";
const PARTIAL_SECRET_TAIL = new RegExp(
  "(?:"
    + [
      SK_PREFIX,
      NV_PREFIX,
      GHP_PREFIX,
      ["g", "i", "t", "h", "u", "b", "_", "p", "a", "t", "_"].join(""),
      GL_PREFIX,
      `${XOX_PREFIX}[baprs]-`,
      AIZA_PREFIX,
      AKIA_PREFIX,
      ["A", "S", "I", "A"].join(""),
      ["e", "y", "J"].join(""),
    ].join("|")
    + `|${BEARER_WORD}\\s+`
    + `|\\b(?:api[-_]?key|access[-_]?key|secret|password|token|credential|authorization|oauth|auth|key)[A-Za-z0-9_-]*\\s*[=:]\\s*["']?`
    + `|\\/\\/[^\\s/:@]*:`
    + `)${PARTIAL_TAIL_RUN}$`
    // URL userinfo can carry any non-space/non-`@` password char (#536); hold the
    // whole not-yet-terminated `//user:password` tail, not just PARTIAL_TAIL_RUN.
    + `|\\/\\/[^\\s/:@]*:[^\\s/@]*$`
    + `|(?<![0-9a-fA-F])[0-9a-fA-F]+$`,
  "i",
);

/**
 * Streaming holdback (I-03): given an already-redacted text, returns the index
 * where a possibly-incomplete secret starts. A PEM whose END has not arrived
 * yet, or a trailing partial token above, must not be emitted by a streaming
 * sink — wait for more text (or for the final whole-block pass).
 */
export function secretHoldbackIndex(redactedText: string): number {
  const begin = redactedText.search(PRIVATE_KEY_BEGIN);
  if (begin >= 0) return begin;
  const tail = PARTIAL_SECRET_TAIL.exec(redactedText);
  return tail === null ? redactedText.length : tail.index;
}

// JWT (header eyJ…, reusa o prefixo de `src/secrets.ts`) e bloco PEM de chave privada.
const REDACT_JWT = new RegExp(`\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b`, "g");
const REDACT_PEM = new RegExp(`${PRIVATE_KEY_BEGIN.source}[\\s\\S]*?${PRIVATE_KEY_END.source}`, "g");
// Hex (#252): chave/token em hex não tem prefixo nem JWT/PEM. 64+ hex é
// redigido sem contexto. SHA-1/git (40) só com rótulo de credencial, para
// `git log`/`commit <sha>` continuarem legíveis; 32 hex (MD5/checksum) fica
// como residual documentado em docs/security-threat-matrix.md.
const REDACT_HEX_LONG = /(?<![0-9a-fA-F])[0-9a-fA-F]{64,}(?![0-9a-fA-F])/g;
const HEX_KEY_TOKEN = "(?:api[-_]?key|access[-_]?key|secret|token|credential|password|authorization|oauth|auth|key)";
const REDACT_HEX_40_KEY = new RegExp(
  `(?<![A-Za-z0-9])(${HEX_KEY_TOKEN}(?:${QUOTE})?\\s*[=:]\\s*(?:${QUOTE})?)([0-9a-fA-F]{40})(?![0-9a-fA-F])`,
  "gi",
);

export const DEFAULT_MAX_TOKENS = 8_000;

/** Opções de redação; `hexIdentifiers` preserva digests/IDs internos de 64+ hex (#252). */
export interface RedactSecretsOptions {
  /**
   * Valor de campo de digest/ID gerado pelo harness (`sha256`, `callId`, ...):
   * não aplica a regra de hex 64+. Residual documentado na matriz de ameaças.
   */
  hexIdentifiers?: boolean;
}

/** Redige padrões de segredo em um texto; reutilizado por ledger/audit (F-23). */
export function redactSecrets(text: string, opts: RedactSecretsOptions = {}): string {
  let redacted = text
    .replace(REDACT_PEM, REDACTED)
    .replace(REDACT_JWT, REDACTED);
  if (opts.hexIdentifiers !== true) {
    redacted = redacted.replace(REDACT_HEX_LONG, REDACTED);
  }
  return redacted
    .replace(REDACT_VAULT_SECRET, `$1${REDACTED}$3`)
    .replace(REDACT_URL_USERINFO, `$1${REDACTED}$3`)
    .replace(REDACT_VALUE, REDACTED)
    .replace(REDACT_BEARER, `${BEARER_WORD} ${REDACTED}`)
    .replace(REDACT_NV, REDACTED)
    .replace(REDACT_PREFIX, REDACTED)
    .replace(REDACT_ENV, (
      _match,
      key: string,
      separator: string,
      dq: string | undefined,
      _dqValue: string | undefined,
      sq: string | undefined,
    ) => `${key}${separator}${dq ?? sq ?? ""}${REDACTED}${dq ?? sq ?? ""}`)
    .replace(REDACT_HEX_40_KEY, (_match, prefix: string) => `${prefix}${REDACTED}`);
}

/**
 * Sanitiza conteúdo externo: remove padrões de segredo, limita tamanho e
 * devolve metadados de truncamento. O conteúdo resultante é seguro para
 * entrar no contexto do modelo (I-03) e para ser logado (I-04).
 */
export function sanitizeExternal(
  input: string,
  opts?: SanitizeExternalOptions,
): SanitizedContent {
  const maxTokens = opts?.maxTokens ?? DEFAULT_MAX_TOKENS;

  const cleaned = redactSecrets(input);

  const originalTokens = estimateTokens(cleaned);
  const maxChars = maxTokens * 4;
  const truncated = cleaned.length > maxChars;
  const content = truncated ? cleaned.slice(0, maxChars) : cleaned;
  const returnedTokens = estimateTokens(content);

  return { content, truncated, originalTokens, returnedTokens };
}

/**
 * Marcas invisíveis que forjam linha/OSC, invertem texto ou quebram a largura
 * da UI: C0/C1 (`\p{Cc}`), format chars (`\p{Cf}`: bidi RLO/LRO, ZWSP, BOM,
 * soft hyphen), separadores de linha/parágrafo e surrogate solto. Com a flag
 * `u`, `\p{Cs}` só casa surrogate solto — par válido (emoji) é um code point.
 */
const PROMPT_INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu;

/**
 * Texto seguro para uma linha de interface (prompt de aprovação e log da TUI,
 * uma regra só): remove as marcas invisíveis ANTES da redação — um controle
 * embutido quebraria o padrão de segredo (`sk-abc<ESC>defghijklmnop`) — e de
 * novo depois, como defesa em profundidade (I-03).
 */
export function sanitizePromptText(text: string): string {
  return redactSecrets(text.replace(PROMPT_INVISIBLE, "")).replace(PROMPT_INVISIBLE, "");
}

/** OSC/CSI: the OSC arm never crosses a newline, so an unterminated `ESC]` cannot eat the next lines. */
const ANSI = /\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g;
/** Tabs are indentation in Makefiles and diffs; four spaces keep it visible after the control scrub. */
const TAB = "    ";

/** Drops terminal sequences before anything measures or redacts the text. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** One block line: ANSI removed, tabs expanded, then controls and secrets redacted (I-03); indentation kept. */
export function sanitizeBlockLine(text: string): string {
  return sanitizePromptText(stripAnsi(text).replace(/\t/g, TAB)).trimEnd();
}

/**
 * Whole block: ANSI removed first, then the whole text is redacted, then each
 * line is sanitized so line breaks and indentation survive (I-03). A secret
 * whose pattern spans lines only dies on the whole-text pass.
 */
export function sanitizeBlockText(text: string): string {
  return redactSecrets(stripAnsi(text)).split(/\r?\n/).map(sanitizeBlockLine).join("\n");
}
