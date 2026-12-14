import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";

import { join } from "node:path";
import { activateProvider } from "../src/tui/screens";
import { globalTuiConfigPath } from "../src/home-layout";
import type { SessionSnapshot } from "../src/chat/agent-session";
import { makeTmpDir } from "./tmp";

/** Runs the test against a private ASTRO_HOME (the suite shares one process-wide home). */
function withPrivateHome<T>(fn: () => T): T {
  const savedHome = process.env.ASTRO_HOME;
  process.env.ASTRO_HOME = makeTmpDir("astro-last-model-home-");
  try {
    return fn();
  } finally {
    process.env.ASTRO_HOME = savedHome;
  }
}

test("falha ao persistir o último modelo não desfaz a ativação", () => {
  withPrivateHome(() => {
    const dir = makeTmpDir("astro-last-model-");
    // o tui.json global vira um diretório: gravar o estado falha sem derrubar a ativação (#1027)
    mkdirSync(globalTuiConfigPath());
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
});

test("activateProvider persists lastModel and lastProvider to the global tui.json (#1027)", () => {
  withPrivateHome(() => {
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
});
