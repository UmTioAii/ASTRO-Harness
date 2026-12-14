import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";

import { dirname, join } from "node:path";
import { globalTuiConfigPath, projectDataDir, projectTuiConfigPath } from "../src/home-layout";
import { THEMES, getThemeColors, isTheme, loadTuiConfig, nextTheme, providerOfModelRef, saveTuiConfig } from "../src/tui/theme";
import { makeTmpDir } from "./tmp";

/** Cada caso tem home e cwd próprios: o estado da TUI mora em `$ASTRO_HOME`. */
function writeProject(cwd: string, env: Record<string, string>, text: string): void {
  const file = projectTuiConfigPath(cwd, env);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
}

function envs(): { cwd: string; env: Record<string, string> } {
  return {
    cwd: makeTmpDir("astro-tui-theme-"),
    env: { ASTRO_HOME: makeTmpDir("astro-tui-theme-home-") },
  };
}

describe("configuração da TUI (T2, #197)", () => {
  test("sem arquivo ou JSON inválido cai no tema dark", () => {
    const first = envs();
    expect(loadTuiConfig(first.cwd, first.env)).toEqual({ theme: "dark" });
    const broken = envs();
    writeProject(broken.cwd, broken.env, "{");
    expect(loadTuiConfig(broken.cwd, broken.env)).toEqual({ theme: "dark" });
  });

  test("salva tema e último modelo preservando um ao outro", () => {
    const { cwd, env } = envs();
    saveTuiConfig(cwd, { theme: "light" }, env);
    saveTuiConfig(cwd, { lastModel: "p/m2" }, env);
    expect(loadTuiConfig(cwd, env)).toEqual({ theme: "light", lastModel: "p/m2" });
    expect(nextTheme("light")).toBe("contrast"); // ciclo dark -> light -> contrast (#64)
    expect(getThemeColors("dark").accent).toBe("cyan");
  });

  test("favoritos e recentes persistem e ignoram entradas inválidas", () => {
    const { cwd, env } = envs();
    saveTuiConfig(cwd, { favoriteModels: ["p/a", "p/a", ""], recentModels: ["p/c", "p/c"] }, env);
    expect(loadTuiConfig(cwd, env)).toEqual({ theme: "dark", favoriteModels: ["p/a"], recentModels: ["p/c"] });
    const broken = envs();
    writeProject(broken.cwd, broken.env, JSON.stringify({ theme: "light", favoriteModels: ["p/a", 1, ""] }));
    expect(loadTuiConfig(broken.cwd, broken.env)).toEqual({ theme: "light", favoriteModels: ["p/a"] });
  });

  test("providerTint overrides persist and invalid values are ignored (F11)", () => {
    const { cwd, env } = envs();
    saveTuiConfig(cwd, { providerTint: { openai: "#123456" } }, env);
    saveTuiConfig(cwd, { providerTint: { nvidia: "greenBright", codex: "#GGGGGG" } }, env);
    expect(loadTuiConfig(cwd, env).providerTint).toEqual({ openai: "#123456", nvidia: "greenbright" });
    const broken = envs();
    writeProject(broken.cwd, broken.env, JSON.stringify({ theme: "dark", providerTint: { openai: 1, nvidia: "#ABCDEF" } }));
    expect(loadTuiConfig(broken.cwd, broken.env).providerTint).toEqual({ nvidia: "#ABCDEF" });
  });

  test("recusa estado do projeto que escapa do $ASTRO_HOME (I-11)", () => {
    const { cwd, env } = envs();
    const outside = makeTmpDir("astro-tui-theme-outside-");
    mkdirSync(join(env.ASTRO_HOME!, "projects"), { recursive: true });
    symlinkSync(outside, projectDataDir(cwd, env), process.platform === "win32" ? "junction" : "dir");
    expect(() => saveTuiConfig(cwd, { theme: "light" }, env)).toThrow();
    expect(loadTuiConfig(cwd, env)).toEqual({ theme: "dark" });
  });
});

describe("lastModel/lastProvider as global user state (#1027)", () => {
  test("saveTuiConfig writes lastModel/lastProvider to the global tui.json, not the project one", () => {
    const { cwd, env } = envs();
    saveTuiConfig(cwd, { theme: "light", lastModel: "p/m2", lastProvider: "p" }, env);
    const globalFile = globalTuiConfigPath(env);
    expect(existsSync(globalFile)).toBe(true);
    expect(JSON.parse(readFileSync(globalFile, "utf8"))).toMatchObject({ lastModel: "p/m2", lastProvider: "p" });
    const projectFile = projectTuiConfigPath(cwd, env);
    expect(existsSync(projectFile)).toBe(true);
    const project = JSON.parse(readFileSync(projectFile, "utf8")) as Record<string, unknown>;
    expect(project).toMatchObject({ theme: "light" });
    expect(project.lastModel).toBeUndefined();
    expect(project.lastProvider).toBeUndefined();
    expect(loadTuiConfig(cwd, env)).toMatchObject({ theme: "light", lastModel: "p/m2", lastProvider: "p" });
  });

  test("global layer wins over a legacy project layer for lastModel/lastProvider; legacy project still applies without global", () => {
    const { cwd, env } = envs();
    writeProject(cwd, env, JSON.stringify({ lastModel: "old/m1", lastProvider: "old" }));
    expect(loadTuiConfig(cwd, env)).toMatchObject({ lastModel: "old/m1", lastProvider: "old" });
    saveTuiConfig(cwd, { lastModel: "p/m2", lastProvider: "p" }, env);
    expect(loadTuiConfig(cwd, env)).toMatchObject({ lastModel: "p/m2", lastProvider: "p" });
  });

  test("empty or wrongly typed lastProvider/lastModel are ignored on read", () => {
    const { cwd, env } = envs();
    writeProject(cwd, env, JSON.stringify({ lastProvider: "", lastModel: 42 }));
    expect(loadTuiConfig(cwd, env).lastProvider).toBeUndefined();
    expect(loadTuiConfig(cwd, env).lastModel).toBeUndefined();
  });

  test("providerOfModelRef extracts the provider prefix of a model ref", () => {
    expect(providerOfModelRef("p/m2")).toBe("p");
    expect(providerOfModelRef("solo")).toBe("solo");
  });
});

describe("/theme e alto contraste (#64)", () => {
  test("THEMES, isTheme e nextTheme cobrem os três temas em ciclo", () => {
    expect(THEMES).toEqual(["dark", "light", "contrast"]);
    expect(isTheme("contrast")).toBe(true);
    expect(isTheme("light")).toBe(true);
    expect(isTheme("neon")).toBe(false);
    expect(nextTheme("dark")).toBe("light");
    expect(nextTheme("light")).toBe("contrast");
    expect(nextTheme("contrast")).toBe("dark");
  });

  test("contrast persiste no estado do projeto; tema inválido no arquivo cai em dark", () => {
    const { cwd, env } = envs();
    saveTuiConfig(cwd, { theme: "contrast" }, env);
    expect(loadTuiConfig(cwd, env)).toEqual({ theme: "contrast" });
    const bad = envs();
    writeProject(bad.cwd, bad.env, JSON.stringify({ theme: "neon" }));
    expect(loadTuiConfig(bad.cwd, bad.env)).toEqual({ theme: "dark" });
  });

  test("o tema de alto contraste usa cores brilhantes", () => {
    expect(getThemeColors("contrast")).toEqual({
      text: "whiteBright", muted: "white", surface: "black", border: "white",
      accent: "whiteBright", success: "greenBright", warning: "yellowBright", error: "redBright",
      bypass: "redBright", userBar: "whiteBright", toolBar: "cyanBright", reasoning: "white", divider: "white",
    });
    expect(getThemeColors("dark").accent).toBe("cyan");
  });
});
