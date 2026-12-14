import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";

import { join } from "node:path";
import { redactSecrets, sanitizeBlockText, sanitizeDetailLine, sanitizeOneLine, sanitizePromptBlockText, sanitizePromptText } from "../src/sanitize-external";
import { readFileTool } from "../src/tools/read-file";
import { makeTmpDir } from "./tmp";

// Montados em runtime para não expor literais no diff (gate G6)
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJlLWRlLXRlc3Rl"].join(".");
const PEM_HEADER = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
const PEM_FOOTER = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
const PEM_BODY = "MIIEowIBAAKCAQEA7teste";
const PEM = [PEM_HEADER, PEM_BODY, PEM_FOOTER].join("\n");
const HEX64 = "a1b2c3d4".repeat(8); // 64 hex chars
// Keyword and tokens are assembled at runtime, never a literal fixture (G6).
const BEARER_WORD = ["B", "e", "a", "r", "e", "r"].join("");
const bearer = (token: string): string => `${BEARER_WORD} ${token}`;
const MASKED_BEARER = `${BEARER_WORD} [REDACTED]`;

test("redactSecrets cobre JWT e bloco PEM de chave privada", () => {
  const redacted = redactSecrets(`token=${JWT}\n${PEM}\n`);
  expect(redacted).not.toContain(JWT);
  expect(redacted).not.toContain(PEM_BODY);
  expect(redacted).toContain("[REDACTED]");
});

test("Bearer split by a control is redacted in one-line and block text (#852)", () => {
  const token = ["MTIzNDU2Nzg5", "MDEyMzQ1Njc4OTA"].join("");
  for (const text of [`${BEARER_WORD} ${token.slice(0, 12)}\n${token.slice(12)}`, `${BEARER_WORD}\n${token}`]) {
    expect(sanitizePromptText(text), text).not.toContain(token.slice(12));
    expect(sanitizeBlockText(text), text).not.toContain(token.slice(12));
  }
});

test("a Bearer token at the end of a line does not consume the next lines (#852)", () => {
  const token = "ABCDEFGHIJKLMNOP";
  const body = `line1\n${BEARER_WORD} ${token}\ntail\nline4`;
  const out = sanitizeBlockText(body);
  expect(out).not.toContain(token);
  expect(out).toContain("line1");
  expect(out).toContain("tail");
  expect(out).toContain("line4");
  expect(out).toContain("[REDACTED]");
  expect(out.split("\n")).toHaveLength(4);
});

test("a Bearer line does not mask an ordinary following line (#852)", () => {
  const token = ["ABCDEFGHIJ", "KLMNOPQRST"].join("");
  const body = `${BEARER_WORD} ${token}\nbun test ./tests/vitest\n\nalpha.ts`;
  const out = sanitizeBlockText(body);
  expect(out).not.toContain(token);
  expect(out).toContain("bun test ./tests/vitest");
  expect(out).toContain("alpha.ts");
});

test("the Bearer mask keeps trailing punctuation and removes non-layout controls (#852)", () => {
  expect(sanitizeOneLine(`curl -H 'Authorization: ${bearer("abcdefghijklmnopqrst")}'`))
    .toBe(`curl -H 'Authorization: ${MASKED_BEARER}'`);
  expect(sanitizeOneLine(bearer("abcdefghijkl~mnopqrst"))).toBe(MASKED_BEARER);
  expect(sanitizeOneLine(`curl -H "Authorization: ${bearer("abcdefghijklmnopqrst")}", -v`))
    .toBe(`curl -H "Authorization: ${MASKED_BEARER}", -v`);
  expect(sanitizeOneLine("cat\u001benv")).toBe("catenv");
});

test("a token glued to the redaction marker is still masked (#852)", () => {
  const token = ["q8Zr4T2m", "N9pL1vXc", "7BkH3sJd"].join("");
  const glued = `${BEARER_WORD} [REDACTED]${token}`;
  for (const sanitize of [sanitizeOneLine, sanitizeDetailLine, sanitizeBlockText, redactSecrets]) {
    const out = sanitize(glued);
    expect(out, sanitize.name).not.toContain(token);
    expect(out, sanitize.name).toContain("[REDACTED]");
  }
  // Trailing punctuation after the marker stays; only a glued token is dropped.
  expect(sanitizeOneLine(`${BEARER_WORD} [REDACTED]", -v`)).toBe(`${MASKED_BEARER}", -v`);
});

test("a token glued to a marker on the next line is still masked (#852)", () => {
  const token = ["q8Zr4T2mN9p", "L1vXc7BkH3sJd"].join("");
  const text = `${BEARER_WORD} [REDACTED]\n[REDACTED]${token}`;
  for (const sanitize of [sanitizeOneLine, sanitizePromptText, sanitizeBlockText, sanitizeDetailLine]) {
    expect(sanitize(text), sanitize.name).not.toContain(token);
  }
});

test("a Bearer token split over more than one line break is masked (#852)", () => {
  const token = "ABCDEFGHIJKLMNOP";
  const body = `head\n${BEARER_WORD} ${token}\n${token}\n${token}\ntail`;
  const out = sanitizeBlockText(body);
  expect(out).not.toContain(token);
  expect(out).toContain("head");
  // The one-word `tail` line is masked too; the line itself is kept.
  expect(out.split("\n")).toHaveLength(5);
});

test("a prefixed token split by a line break is masked whole in prompt blocks (#1002, I-03)", () => {
  // Built at runtime: GitGuardian scans literals (G6).
  const sk = ["s", "k", "-"].join("");
  const body = `antes\n${sk}abc\ndefghijklmnop\ndepois`;
  const out = sanitizePromptBlockText(body);
  expect(out).not.toContain(`${sk}abc`);
  expect(out).not.toContain("defghijklmnop");
  expect(out).toContain("[REDACTED]");
  // The surrounding lines and the line breaks survive; like the Bearer split (#852),
  // a run-only continuation line is masked too — over-redaction is the safe direction.
  expect(out).toContain("antes");
  expect(out.split("\n")).toHaveLength(4);
  // The plain block pass alone misses this split (regression guard for the prompt path).
  expect(sanitizeBlockText(body)).toContain(`${sk}abc`);
});

test("a long first fragment (>=8) split by a line break is masked whole in prompt blocks (#1002, I-03)", () => {
  // RED: REDACT_VALUE masks a >=8-char first fragment alone, destroying the prefix
  // before the split pattern can see it — the continuation line leaks on the wrap path.
  const sk = ["s", "k", "-"].join(""); // runtime-built (G6)
  const body = `antes\n${sk}abcdefgh\nijklmnopqrst\ndepois`;
  const out = sanitizePromptBlockText(body);
  expect(out).not.toContain(`${sk}abcdefgh`);
  expect(out).not.toContain("ijklmnopqrst");
  expect(out).toContain("[REDACTED]");
  expect(out).toContain("antes");
});

test("a JWT split by a line break is masked whole in prompt blocks (#1002, I-03)", () => {
  // RED: REDACT_JWT requires both dots on one line; a header/payload/signature split
  // across lines leaks on the wrap path (main's one-line path redacted it whole).
  const [h, p, s] = JWT.split(".");
  const body = `antes\n${h}\n.${p}.${s}\ndepois`;
  const out = sanitizePromptBlockText(body);
  expect(out).not.toContain(h);
  expect(out).not.toContain(p);
  expect(out).toContain("[REDACTED]");
  expect(out).toContain("antes");
});

test("invisible marks at the split point do not defeat the cross-line mask (#1002, I-03)", () => {
  // RED: PROMPT_INVISIBLE-class chars (NUL, VT, RLO, U+2028, lone \r) at the split
  // are not line breaks for PREFIX_LINE_SPLIT, so the continuation used to leak.
  const sk = ["s", "k", "-"].join(""); // runtime-built (G6)
  const nul = String.fromCharCode(0);
  const vt = String.fromCharCode(0x0b);
  const rlo = String.fromCharCode(0x202e);
  const ls = String.fromCharCode(0x2028);
  const cr = String.fromCharCode(0x0d);
  const tail = "ijklmnopqrst";
  const bodies = [
    `antes\n${sk}${nul}abcdefgh\n${tail}\ndepois`, // NUL inside the first fragment
    `antes\n${sk}${vt}abcdefgh\n${tail}\ndepois`, // VT inside the first fragment
    `antes\n${sk}${rlo}abcdefgh\n${tail}\ndepois`, // bidi RLO inside the first fragment
    `antes\n${sk}abcdefgh\n${nul}${tail}\ndepois`, // NUL at the start of the continuation
    `antes${cr}${sk}abcdefgh${cr}${tail}${cr}depois`, // lone \r separators
    `antes${ls}${sk}abcdefgh${ls}${tail}${ls}depois`, // U+2028 separators
  ];
  for (const body of bodies) {
    const out = sanitizePromptBlockText(body);
    expect(out).not.toContain(`${sk}${nul}abcdefgh`);
    expect(out).not.toContain(`${sk}${vt}abcdefgh`);
    expect(out).not.toContain(`${sk}${rlo}abcdefgh`);
    expect(out).not.toContain(tail);
    expect(out).toContain("[REDACTED]");
    expect(out).toContain("antes");
  }
});

test("a dense prefixed-token single line stays linear in the split-mask (#1002)", () => {
  // RED: the whole-text split regex backtracked once per prefix occurrence (quadratic —
  // ~200KB of glued tokens took >2s, 1.7MB minutes, and the prompt is uncapped input
  // re-sanitized on every timeline render). The line-based pass must stay under 1s.
  const ghp = ["g", "h", "p", "_"].join(""); // runtime-built (G6)
  const blob = (ghp + "x".repeat(30)).repeat(6000); // ~222KB, one line, no whitespace
  const start = performance.now();
  const out = sanitizePromptBlockText(blob);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(out).toContain("[REDACTED]");
}, 15_000);

test("an indented continuation keeps the remainder (documented residual)", () => {
  const token = ["q8Zr4T2mN", "9pL1vXc7Bk", "H3sJd5Wf6Y", "g8H"].join("");
  const out = sanitizeBlockText(`Authorization: Bearer ${token.slice(0, 16)}\n   ${token.slice(16)}`);
  // The arm requires the continuation to start at column 0; an indented wrap is
  // the documented residual, so the first fragment dies and the remainder stays.
  expect(out).not.toContain(token.slice(0, 16));
  expect(out).toContain(token.slice(16));
});

test("a value wrapped after Bearer does not mask the next ordinary line (#862)", () => {
  const token = ["MTIzNDU2Nzg5", "MDEyMzQ1Njc4OTA"].join("");
  const out = sanitizeBlockText(`> Authorization: Bearer \n${token}\nbun test ./tests/vitest\nalpha.ts`);
  expect(out).not.toContain(token);
  expect(out).toContain("bun test ./tests/vitest");
  expect(out).toContain("alpha.ts");
});

test("a short first fragment before a line break is masked too (#852)", () => {
  const token = ["q8Zr4T2mN9p", "L1vXc7BkH3s", "Jd"].join("");
  for (const first of ["a", "abcdefghi"]) {
    for (const sanitize of [sanitizeOneLine, sanitizeDetailLine, sanitizeBlockText, redactSecrets]) {
      const out = sanitize(`${BEARER_WORD} ${first}\n${token}`);
      expect(out, `${sanitize.name} ${first}`).not.toContain(token);
    }
  }
});

test("a space before the line break does not stop the mask (#852)", () => {
  const token = ["A1b2C3d4E5", "f6"].join("");
  const out = sanitizeBlockText(`${BEARER_WORD} ${token} \n${token}`);
  expect(out).not.toContain(token);
});

test("a short first fragment masks the continuation (#852)", () => {
  const token = ["q8Zr4T2mN9", "pL1vXc7Bk"].join("");
  const short = ["A1b2C3d4E5", "f6"].join("");
  for (const [split, tail] of [[token, token.slice(10)], [short, "f6"]] as Array<[string, string]>) {
    for (const sanitize of [sanitizeOneLine, sanitizeDetailLine, sanitizeBlockText]) {
      const out = sanitize(`${BEARER_WORD} ${split.slice(0, 10)}\n${split.slice(10)}`);
      expect(out, sanitize.name).not.toContain(tail);
      expect(out, sanitize.name).not.toContain(split.slice(0, 10));
    }
  }
});

test("a short continuation is the documented residual (#852)", () => {
  // A continuation shorter than 12 characters cannot complete a Bearer token on
  // its own. The first fragment still dies in every sanitizer; the short tail is
  // visible in the block/one-line paths and dropped by the prompt holdback.
  const first = "A1b2C3d4E5f6";
  for (const sanitize of [sanitizeOneLine, sanitizeDetailLine, sanitizePromptText, sanitizeBlockText]) {
    expect(sanitize(`${BEARER_WORD} ${first}\nf6`), sanitize.name).not.toContain(first);
  }
  expect(sanitizeBlockText(`${BEARER_WORD} ${first}\nf6`)).toContain("f6");
});

test("the Bearer mask is idempotent and keeps the marker (#852)", () => {
  const header = `curl -H "Authorization: ${bearer("abcdefghijklmnop")}", -v`;
  const masked = `curl -H "Authorization: ${MASKED_BEARER}", -v`;
  const once = sanitizeOneLine(header);
  expect(once).toBe(masked);
  expect(sanitizeOneLine(once)).toBe(once);
  const detail = sanitizeDetailLine(header);
  expect(detail).toBe(masked);
  expect(sanitizeDetailLine(detail)).toBe(detail);
  expect(sanitizeDetailLine("C:/data/report  final.txt")).toBe("C:/data/report  final.txt");
  expect(sanitizeOneLine(bearer(";;;;;;;;;;;;"))).toBe(MASKED_BEARER);
});

test("a non-layout control after Bearer is masked (#852)", () => {
  for (const separator of ["\u200b", "\u001b"]) {
    expect(sanitizeOneLine(`${BEARER_WORD}${separator}abcdefghijklmnopqrst`)).toBe(MASKED_BEARER);
  }
});

test("redactSecrets cobre bloco PGP de chave privada", () => {
  const header = ["-----BEGIN", "PGP PRIVATE KEY BLOCK-----"].join(" ");
  const footer = ["-----END", "PGP PRIVATE KEY BLOCK-----"].join(" ");
  const body = "segredo-pgp-nao-pode-vazar";
  const redacted = redactSecrets([header, body, footer].join("\n"));
  expect(redacted).not.toContain(body);
  expect(redacted).toContain("[REDACTED]");
});

test("redactSecrets redige hex longo só com contexto de credencial", () => {
  const hex = "0123456789abcdef0123456789abcdef01234567";
  expect(redactSecrets(`api_key: ${hex}`)).not.toContain(hex);
  // sha de commit em texto corrido não é segredo e continua legível
  expect(redactSecrets(`commit ${hex}`)).toContain(hex);
});

test("redactSecrets redige hex de 64+ sem contexto e preserva SHA-1/MD5 comuns", () => {
  const hex64 = HEX64;
  const hex40 = "0123456789abcdef0123456789abcdef01234567"; // git SHA-1
  const hex32 = "0123456789abcdef0123456789abcdef"; // MD5/checksum: residual
  expect(redactSecrets(`chave ${hex64}`)).not.toContain(hex64);
  expect(redactSecrets(`chave ${hex64}`)).toContain("[REDACTED]");
  // rótulo de digest em texto externo não vira passe livre: 64+ hex redige sempre
  expect(redactSecrets(`sha256: ${hex64}`)).not.toContain(hex64);
  // 40 hex só com rótulo de credencial; saída normal de git continua legível
  expect(redactSecrets(`KEY=${hex40}`)).not.toContain(hex40);
  expect(redactSecrets(`token: ${hex40}`)).not.toContain(hex40);
  expect(redactSecrets(`MY_API_KEY=${hex40}`)).not.toContain(hex40);
  expect(redactSecrets(`x-api-key: ${hex40}`)).not.toContain(hex40);
  expect(redactSecrets(`commit ${hex40}`)).toContain(hex40);
  expect(redactSecrets(`checksum ${hex32}`)).toContain(hex32);
});

test("redactSecrets redige 40 hex em Authorization/AUTHORIZATION/oauth", () => {
  const hex40 = "0123456789abcdef0123456789abcdef01234567";
  expect(redactSecrets(`Authorization: ${hex40}`)).not.toContain(hex40);
  expect(redactSecrets(`AUTHORIZATION=${hex40}`)).not.toContain(hex40);
  expect(redactSecrets(`oauth: ${hex40}`)).not.toContain(hex40);
  // author/monkey não são credencial (boundary, não substring)
  expect(redactSecrets(`author: ${hex40}`)).toContain(hex40);
  expect(redactSecrets(`monkey: ${hex40}`)).toContain(hex40);
});

test("redactSecrets redige hex 64+ colado a prefixo word-char (0x, api_key_)", () => {
  // `0x` e `_` são word chars: \b não separa do hex e deixava o valor passar
  expect(redactSecrets(`PRIVATE_KEY=0x${HEX64}`)).not.toContain(HEX64);
  expect(redactSecrets(`api_key_${HEX64}`)).not.toContain(HEX64);
  expect(redactSecrets(`api_key_${HEX64}`)).toContain("[REDACTED]");
});

test("redactSecrets não trata author/monkey como rótulo de credencial", () => {
  const hex40 = "0123456789abcdef0123456789abcdef01234567";
  expect(redactSecrets(`author: ${hex40}`)).toContain(hex40);
  expect(redactSecrets(`monkey: ${hex40}`)).toContain(hex40);
});

test("read_file sanitiza conteúdo externo antes de devolver à sessão", async () => {
  const dir = makeTmpDir("astro-sanitize-");
  writeFileSync(join(dir, "env.txt"), `TOKEN ${JWT}\n${PEM}\n`, "utf8");
  const result = await readFileTool.execute({ path: "env.txt" }, { cwd: dir, run: "r1", agent: "a" });

  expect(result.isError).toBeUndefined();
  expect(result.output).not.toContain(JWT);
  expect(result.output).not.toContain(PEM_BODY);
});

test("read_file redige hex 64+ colado a prefixo (0x, api_key_)", async () => {
  const dir = makeTmpDir("astro-sanitize-hex-");
  writeFileSync(join(dir, "hex.txt"), `PRIVATE_KEY=0x${HEX64}\napi_key_${HEX64}\n`, "utf8");
  const result = await readFileTool.execute({ path: "hex.txt" }, { cwd: dir, run: "r1", agent: "a" });

  expect(result.isError).toBeUndefined();
  expect(result.output).not.toContain(HEX64);
  expect(result.output).toContain("[REDACTED]");
});

test("read_file redige 40 hex em Authorization/AUTHORIZATION", async () => {
  const dir = makeTmpDir("astro-sanitize-auth-");
  const hex40 = "0123456789abcdef0123456789abcdef01234567";
  writeFileSync(join(dir, "auth.txt"), `Authorization: ${hex40}\nAUTHORIZATION=${hex40}\n`, "utf8");
  const result = await readFileTool.execute({ path: "auth.txt" }, { cwd: dir, run: "r1", agent: "a" });

  expect(result.isError).toBeUndefined();
  expect(result.output).not.toContain(hex40);
  expect(result.output).toContain("[REDACTED]");
});

test("redactSecrets redige a senha de userinfo de URL e mantém usuário/host (#536)", () => {
  const password = "hunter2correcthorse";
  const redacted = redactSecrets(`git clone https://daniel:${password}@example.test/repo`);
  expect(redacted).not.toContain(password);
  expect(redacted).toContain(`https://daniel:[REDACTED]@example.test/repo`);
  // userinfo sem senha (ssh/git) continua legível
  expect(redactSecrets("ssh://git@example.test/repo")).toBe("ssh://git@example.test/repo");
  expect(redactSecrets("https://user@example.test/repo")).toBe("https://user@example.test/repo");
  // usuário vazio: forma canônica de Redis/Postgres (`redis://:senha@host`)
  const redis = redactSecrets("redis-cli -u redis://:s3cr3tpw@cache.test:6379");
  expect(redis).not.toContain("s3cr3tpw");
  expect(redis).toContain("redis://:[REDACTED]@cache.test:6379");
});

test("redactSecrets redacts an unquoted value with spaces to the end of the line (#605)", () => {
  const secret = ["alpha", "beta", "gamma"].join(" ");
  const out = redactSecrets(`TOKEN=${secret}\nnext line stays`);
  expect(out).not.toContain("alpha");
  expect(out).not.toContain("beta");
  expect(out).not.toContain("gamma");
  expect(out).toBe("TOKEN=[REDACTED]\nnext line stays");
});

test("redactSecrets redacts a quoted value containing a newline (#605)", () => {
  const secret = ["first-fragment", "second-fragment"].join("\n");
  const out = redactSecrets(`apiKey="${secret}"\nafter`);
  expect(out).not.toContain("first-fragment");
  expect(out).not.toContain("second-fragment");
  expect(out).toBe(`apiKey="[REDACTED]"\nafter`);
});

test("redaction stops at the next assignment so the following secret is still redacted (#605)", () => {
  const out = redactSecrets('x-api-key: value with spaces TOKEN="following-secret"');
  expect(out).toBe('x-api-key: [REDACTED] TOKEN="[REDACTED]"');
});

test("redactSecrets redacts single-quoted values with spaces and newlines (#605)", () => {
  expect(redactSecrets("TOKEN='alpha beta'")).toBe("TOKEN='[REDACTED]'");
  expect(redactSecrets("export API_TOKEN='sk live xyz'")).toBe("export API_TOKEN='[REDACTED]'");
  expect(redactSecrets("apiKey='first-fragment\nsecond-fragment'")).toBe("apiKey='[REDACTED]'");
});

test("redactSecrets redacts unbalanced quoted values to the end of the line (#605)", () => {
  expect(redactSecrets('TOKEN="alpha beta\nnext line')).toBe("TOKEN=[REDACTED]\nnext line");
  expect(redactSecrets("TOKEN='alpha beta\nnext line")).toBe("TOKEN=[REDACTED]\nnext line");
  expect(redactSecrets("TOKEN=abc'def ghi")).toBe("TOKEN=[REDACTED]");
});

test("redaction is idempotent for the [REDACTED] marker (#605)", () => {
  const once = redactSecrets("password=value with spaces");
  expect(once).toBe("password=[REDACTED]");
  expect(redactSecrets(once)).toBe(once);
  expect(redactSecrets(redactSecrets(once))).toBe(once);
});

test("sanitizePromptText remove C1 (CSI), bidi, ZWSP e surrogate solto (#536)", () => {
  const csi = sanitizePromptText("echo ok\u009b2J\u009bHrm -rf build");
  expect(csi).not.toContain("\u009b");
  expect(csi).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}]/u);
  expect(csi).toContain("rm -rf build");

  expect(sanitizePromptText("harmless.txt\u202Egnp.exe")).toBe("harmless.txtgnp.exe");
  expect(sanitizePromptText("a\u200Bb")).toBe("ab");
  expect(sanitizePromptText("x\ud800y")).toBe("xy");
  expect(sanitizePromptText("ok 😀 fim")).toBe("ok 😀 fim"); // par válido preservado
});

test("sanitizePromptText remove controle antes da redação (segredo não escapa) (#536)", () => {
  const clean = sanitizePromptText("chave sk-\u001babcdefghijklmnop fim");
  expect(clean).not.toContain("abcdefghijklmnop");
  expect(clean).toContain("[REDACTED]");
});
