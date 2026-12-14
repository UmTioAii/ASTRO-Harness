import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { activateProvider } from "../src/tui/screens";
import { globalTuiConfigPath, projectKey } from "../src/home-layout";
import type { SessionSnapshot } from "../src/chat/agent-session";
import { makeTmpDir } from "./tmp";

test("falha ao persistir o último modelo não desfaz a ativação", () => {
  const dir = makeTmpDir("astro-last-model-");
  // a chave do projeto é um arquivo: o estado da TUI não pode ser criado
  mkdirSync(join(process.env.ASTRO_HOME!, "projects"), { recursive: true });
  writeFileSync(join(process.env.ASTRO_HOME!, "projects", projectKey(dir)), "x");
  const calls: string[] = [];
  const warnings: string[] = [];
  const session = {
    reload: () => calls.push("reload"),
    setProvider: (id: string) => {
      calls.push(`use:${id}`);
      return `${id}/m1`;
    },
    snapshot: () => ({ model: "p/m1" } as SessionSnapshot),
  };

  expect(() => activateProvider(session, dir, "p", (text) => warnings.push(text))).not.toThrow();
  expect(calls).toEqual(["reload", "use:p"]);
  expect(warnings[0]).toContain("warning");
  expect(warnings[0]).toContain("last model");
});

test("activateProvider persists lastModel and lastProvider to the global tui.json (#1027)", () => {
  const dir = makeTmpDir("astro-last-provider-");
  const session = {
    reload: () => undefined,
    setProvider: (id: string) => `${id}/m1`,
    snapshot: () => ({ model: "q/m7" } as SessionSnapshot),
  };

  activateProvider(session, dir, "q");
  const file = globalTuiConfigPath();
  expect(existsSync(file)).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ lastModel: "q/m7", lastProvider: "q" });
});
