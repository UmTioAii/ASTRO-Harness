import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "src", "cli.ts");

function run(args: string[]) {
  const proc = Bun.spawn(["bun", cli, ...args], {
    cwd: root,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.end();
  return proc;
}

test("--version, -v e version imprimem a versão do package.json", async () => {
  const pkg = JSON.parse(await Bun.file(join(root, "package.json")).text()) as { version: string };
  for (const args of [["--version"], ["-v"], ["version"]]) {
    const proc = run(args);
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out.trim()).toBe(`astro ${pkg.version}`);
  }
});

test("help imprime o help e sai 0, como --help", async () => {
  const proc = run(["help"]);
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  expect(out).toContain("Usage:");
  expect(out).toContain("astro run");
});

test("flags sem comando abrem a TUI em vez de 'comando desconhecido'", async () => {
  const proc = run(["--config", "nao-existe.json"]);
  const err = await new Response(proc.stderr).text();
  expect(await proc.exited).toBe(1);
  expect(err).not.toContain("unknown command");
  expect(err).toContain("interactive terminal");
});

test("sem package.json legível a linha de versão diz 'unknown version' em inglês", async () => {
  // O módulo lê `../package.json` relativo a si mesmo: copiar só o módulo para
  // um diretório vazio reproduz o pacote cujo manifest não existe (ADR-0017).
  const tmp = mkdtempSync(join(tmpdir(), "astro-version-"));
  try {
    mkdirSync(join(tmp, "src"), { recursive: true });
    copyFileSync(join(root, "src", "version.ts"), join(tmp, "src", "version.ts"));

    const mod = (await import(pathToFileURL(join(tmp, "src", "version.ts")).href)) as {
      packageVersion: () => string | undefined;
      versionLine: () => string;
    };

    expect(mod.packageVersion()).toBeUndefined();
    expect(mod.versionLine()).toBe("astro (unknown version)");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
