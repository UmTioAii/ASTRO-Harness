import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileTool } from "../src/tools/read-file";
import type { ToolContext } from "../src/tools/types";

function workspace(content: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "astro-read-page-"));
  writeFileSync(join(cwd, "file.txt"), content);
  return cwd;
}

const numbered = (count: number, text = (index: number) => `linha ${index}`): string =>
  Array.from({ length: count }, (_, index) => text(index + 1)).join("\n") + "\n";

const ctx = (cwd: string, outputLimitTokens?: number) => ({
  cwd, run: "r1", agent: "coder", ...(outputLimitTokens === undefined ? {} : { outputLimitTokens }),
});

const body = (output: string): string[] => output.split("\n").slice(1);

describe("read_file paginado (S-16, CMP-11)", () => {
  test("first page: 350 lines, no offset, with the next offset (overlap 10)", async () => {
    const cwd = workspace(numbered(1000));
    const result = await readFileTool.execute({ path: "file.txt" }, ctx(cwd, 8000));
    const lines = result.output.split("\n");

    expect(result.isError).toBeFalsy();
    expect(lines[0]).toBe("lines 1-350 of 1000; to continue, offset 341");
    expect(lines[1]).toBe("linha 1");
    expect(lines[350]).toBe("linha 350");
    expect(lines).toHaveLength(351);
  });

  test("the intermediate page uses the requested offset and repeats 10 lines in the overlap", async () => {
    const cwd = workspace(numbered(1000));
    const result = await readFileTool.execute({ path: "file.txt", offset: 341 }, ctx(cwd, 8000));
    const lines = result.output.split("\n");

    expect(lines[0]).toBe("lines 341-690 of 1000; to continue, offset 681");
    expect(lines[1]).toBe("linha 341");
    expect(lines[350]).toBe("linha 690");
    expect(lines[11]).toBe("linha 351");
  });

  test("the last page does not announce a continuation", async () => {
    const cwd = workspace(numbered(1000));
    const result = await readFileTool.execute({ path: "file.txt", offset: 691 }, ctx(cwd, 8000));
    const lines = result.output.split("\n");

    expect(lines[0]).toBe("lines 691-1000 of 1000");
    expect(lines).not.toContain("to continue");
    expect(lines[1]).toBe("linha 691");
    expect(lines.at(-1)).toBe("linha 1000");
  });

  test("a file smaller than a page returns everything, without a continuation header", async () => {
    const cwd = workspace(numbered(10));
    const result = await readFileTool.execute({ path: "file.txt" }, ctx(cwd, 8000));
    expect(result.output).toBe(`lines 1-10 of 10\n${numbered(10)}`.trimEnd());
  });

  test("an empty file returns an empty page; CRLF and no final newline count lines correctly", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "astro-read-edge-"));
    writeFileSync(join(cwd, "empty.txt"), "");
    const empty = await readFileTool.execute({ path: "empty.txt" }, ctx(cwd, 8000));
    expect(empty.output).toBe("lines 0-0 of 0");

    writeFileSync(join(cwd, "crlf.txt"), "a\r\nb\r\n");
    expect((await readFileTool.execute({ path: "crlf.txt" }, ctx(cwd, 8000))).output)
      .toBe("lines 1-2 of 2\na\nb");

    writeFileSync(join(cwd, "no-final.txt"), "a\nb");
    expect((await readFileTool.execute({ path: "no-final.txt" }, ctx(cwd, 8000))).output)
      .toBe("lines 1-2 of 2\na\nb");
  });

  test("an offset beyond the total returns the end of the file without an error", async () => {
    const cwd = workspace(numbered(10));
    const result = await readFileTool.execute({ path: "file.txt", offset: 11 }, ctx(cwd, 8000));
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("end of file");
    expect(result.output).toContain("10 lines");
  });

  test("an invalid offset fails", async () => {
    const cwd = workspace(numbered(10));
    for (const offset of [0, -1, 1.5]) {
      const result = await readFileTool.execute({ path: "file.txt", offset }, ctx(cwd));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("offset");
    }
  });

  test("a page above the cap shrinks in steps of 50 lines", async () => {
    const cwd = workspace(numbered(400, (index) => `linha ${index} ${"x".repeat(5000)}`));
    // cap 200 tokens = 800 chars: nem 50 linhas cabem, mas o passo mínimo é 50.
    const result = await readFileTool.execute({ path: "file.txt" }, ctx(cwd, 200));
    const lines = result.output.split("\n");
    const header = lines[0]!;

    expect(header).toMatch(/^lines 1-(\d+) of 400/);
    const end = Number(/^lines 1-(\d+)/.exec(header)![1]);
    expect(end).toBeLessThanOrEqual(50);
    expect(body(result.output).filter((line) => line.startsWith("linha ")).length).toBe(end);
  });

  // Segredo sintético construído em runtime (gate G6: sem literal de segredo no diff).
  const READ_SECRET = ["s", "k", "-"].join("") + "slice3a-read-synthetic-5d6e7f" + "q".repeat(160);

  test("it redacts before paginating: the cap counts the redacted text, not the raw one (ADR-0027, I-03)", async () => {
    // 400 linhas longas por causa do segredo: cruas, 350 linhas estouram o cap;
    // redigidas, a página cheia cabe inteira.
    const content = Array.from({ length: 400 }, (_, i) => `linha ${i + 1} token=${READ_SECRET}`).join("\n") + "\n";
    const cwd = workspace(content);
    const result = await readFileTool.execute({ path: "file.txt" }, ctx(cwd, 3000));
    expect(result.isError).toBeFalsy();
    expect(result.output).not.toContain(READ_SECRET);
    expect(result.output).toContain("[REDACTED]");
    expect(result.output.split("\n")[0]).toBe("lines 1-350 of 400; to continue, offset 341");
  });

  test("it redacts the entire file before paginating: a block at the page border does not leak (ADR-0027)", async () => {
    // PEM montado em runtime para não expor literal no diff (gate G6).
    const pemBegin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    const pemEnd = ["-----END", "PRIVATE KEY-----"].join(" ");
    const pemBody = "MII" + "B".repeat(60);
    const lines = [
      ...Array.from({ length: 348 }, (_, i) => `linha ${i + 1}`),
      pemBegin,
      pemBody,
      pemEnd,
      ...Array.from({ length: 50 }, (_, i) => `depois ${i + 1}`),
    ];
    const cwd = workspace(lines.join("\n") + "\n");
    const result = await readFileTool.execute({ path: "file.txt" }, ctx(cwd, 8000));
    expect(result.isError).toBeFalsy();
    // A página 1 termina no meio do bloco: sem redação prévia, o corpo vazaria.
    expect(result.output).not.toContain(pemBody);
    expect(result.output).toContain("[REDACTED]");
  });
});

// ADR-0027 slice 3b (#391): gate de entropia só no tier `sensitive`.
const dir3b = () => mkdtempSync(join(tmpdir(), "astro-read3b-"));
const ctxEnv = (cwd: string, env: Record<string, string> = {}): ToolContext => ({
  cwd, run: "r1", agent: "default", env,
});

/** synthetic base64 generated at runtime (gate G6: no secret literal in the diff). */
const randomBase64 = (chars: number): string =>
  randomBytes(Math.ceil((chars * 3) / 4)).toString("base64").slice(0, chars);

/** Synthetic secret built at runtime (gate G6: no literal in the diff). */
const SYNTH_3B = ["s", "k", "-"].join("") + "sintetico-teste-3b-0000000000aabbccddeeff";

const readEnv = (cwd: string, path: string, env?: Record<string, string>) =>
  readFileTool.execute({ path }, ctxEnv(cwd, env));

describe("read_file — gate de entropia no tier sensitive (ADR-0027, #391 slice 3b)", () => {
  test("normal does not apply entropy: random content is read", async () => {
    const cwd = dir3b();
    const blob = randomBase64(4096);
    writeFileSync(join(cwd, "notes.txt"), blob);
    const r = await readEnv(cwd, "notes.txt");
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain(blob.slice(0, 64));
  });

  test("sensitive with high entropy is denied, citing the path and the class, without content", async () => {
    const cwd = dir3b();
    const blob = randomBase64(4096);
    writeFileSync(join(cwd, ".env.example"), blob);
    const r = await readEnv(cwd, ".env.example");
    expect(r.isError).toBe(true);
    expect(r.output).toContain(".env.example");
    expect(r.output).toContain("sensitive");
    expect(r.output).not.toContain(blob.slice(0, 64));
  });

  test("sensitive with low entropy is allowed and stays redacted before paginating", async () => {
    const cwd = dir3b();
    const low = `API_TOKEN=${SYNTH_3B}\n` + "FOO=bar\nBAZ=qux\n".repeat(200);
    writeFileSync(join(cwd, "config.sample"), low);
    const r = await readEnv(cwd, "config.sample");
    expect(r.isError).toBeFalsy();
    expect(r.output).toContain("[REDACTED]");
    expect(r.output).not.toContain(SYNTH_3B);
  });

  test("unreadable sensitive (a directory) is inconclusive: it denies fail-closed", async () => {
    const cwd = dir3b();
    mkdirSync(join(cwd, "pasta.example"));
    const r = await readEnv(cwd, "pasta.example");
    expect(r.isError).toBe(true);
    expect(r.output).toContain("sensitive");
    expect(r.output).toContain("pasta.example");
  });

  test("a high threshold via the ASTRO_ENTROPY_THRESHOLD env allows ~6 bits/char content", async () => {
    const cwd = dir3b();
    writeFileSync(join(cwd, ".env.example"), randomBase64(4096));
    const r = await readEnv(cwd, ".env.example", { ASTRO_ENTROPY_THRESHOLD: "7.5" });
    expect(r.isError).toBeFalsy();
  });

  test("a low threshold via env denies medium-entropy content (1 bit/char)", async () => {
    const cwd = dir3b();
    writeFileSync(join(cwd, "dados.template"), "ab".repeat(500));
    const r = await readEnv(cwd, "dados.template", { ASTRO_ENTROPY_THRESHOLD: "0.5" });
    expect(r.isError).toBe(true);
    expect(r.output).toContain("sensitive");
  });

  test("an invalid threshold via env fails closed (it denies even low-entropy content)", async () => {
    const cwd = dir3b();
    writeFileSync(join(cwd, ".env.example"), "FOO=bar\n".repeat(100));
    for (const bad of ["banana", "0", "-1", "99"]) {
      const r = await readEnv(cwd, ".env.example", { ASTRO_ENTROPY_THRESHOLD: bad });
      expect(r.isError).toBe(true);
      expect(r.output).toContain("sensitive");
    }
  });

  test("pagination still applies in allowed sensitive", async () => {
    const cwd = dir3b();
    const lines = Array.from({ length: 400 }, (_, i) => `linha ${i + 1} FOO=bar`);
    writeFileSync(join(cwd, "grande.dist"), `${lines.join("\n")}\n`);
    const r = await readEnv(cwd, "grande.dist");
    expect(r.isError).toBeFalsy();
    expect(r.output.startsWith("lines 1-350 of 400; to continue, offset 341")).toBe(true);
    expect(r.output).toContain("linha 350 FOO=bar");
    expect(r.output).not.toContain("linha 351 FOO=bar");
    const r2 = await readFileTool.execute({ path: "grande.dist", offset: 351 }, ctxEnv(cwd));
    expect(r2.isError).toBeFalsy();
    expect(r2.output.startsWith("lines 351-400 of 400")).toBe(true);
  });
});
