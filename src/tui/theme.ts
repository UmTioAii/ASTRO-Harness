/** Estado da TUI (T2): tema global em `$ASTRO_HOME/tui.json`, override por projeto (#468). */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { astroHomePath } from "../astro-home";
import { assertInsideHome, ensureAstroHome, ensureDirInside, globalTuiConfigPath, projectTuiConfigPath } from "../home-layout";
import { mkdirSync as ensurePrivateDirForMutation } from "node:fs";

export type Theme = "dark" | "light" | "contrast";

/** Temas na ordem em que `/theme` lista e o keybind alterna (#64). */
export const THEMES: readonly Theme[] = ["dark", "light", "contrast"];

/** Guarda de tema para o argumento de `/theme` (puro). */
export function isTheme(value: string): value is Theme {
  return THEMES.some((theme) => theme === value);
}

export interface TuiConfig {
  theme: Theme;
  lastModel?: string;
  favoriteModels?: string[];
  recentModels?: string[];
  /** Verbosity level for timeline rendering (#679). */
  verbosity?: "minimal" | "standard" | "full";
  /** Stream throttle in milliseconds (#679). */
  streamThrottleMs?: number;
}

export type TimelineVerbosity = NonNullable<TuiConfig["verbosity"]>;

/** Levels in the order `/timeline` lists them (#679). */
export const TIMELINE_VERBOSITIES: readonly TimelineVerbosity[] = ["minimal", "standard", "full"];

/** Level guard for the `/timeline` argument (pure). */
export function isTimelineVerbosity(value: string): value is TimelineVerbosity {
  return (TIMELINE_VERBOSITIES as readonly string[]).includes(value);
}

/**
 * F5 (#808): every TUI color is a theme token; only this file may name a raw color.
 * `bypass` is reserved for bypass mode — no provider tint may take it (F11).
 * Contrast is pinned by `tests/tui-theme-tokens.test.ts` (WCAG: primary tokens >= 4.5:1,
 * secondary tokens >= 3:1 against the assumed terminal background).
 */
export type ThemeColors = {
  text: string;
  muted: string;
  surface: string;
  border: string;
  accent: string;
  success: string;
  warning: string;
  error: string;
  bypass: string;
  userBar: string;
  toolBar: string;
  reasoning: string;
};

const DEFAULT_CONFIG: TuiConfig = { theme: "dark", verbosity: "standard", streamThrottleMs: 40 };

function normalizeList(value: unknown, max = Number.POSITIVE_INFINITY): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "" || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

/** Só os campos válidos do arquivo; inválido é ausente, nunca erro (leitura tolerante). */
function parseLayer(parsed: unknown): Partial<TuiConfig> {
  if (parsed === null || typeof parsed !== "object") return {};
  const record = parsed as Record<string, unknown>;
  const theme = typeof record.theme === "string" && isTheme(record.theme) ? record.theme : undefined;
  const lastModel = typeof record.lastModel === "string" && record.lastModel !== "" ? record.lastModel : undefined;
  // lista presente (inclusive vazia) é decisão explícita: vence a camada de baixo
  const favoriteModels = Array.isArray(record.favoriteModels) ? normalizeList(record.favoriteModels) : undefined;
  const recentModels = Array.isArray(record.recentModels) ? normalizeList(record.recentModels, 10) : undefined;
  const verbosityRaw = record.verbosity;
  const verbosity = typeof verbosityRaw === "string" && ["minimal", "standard", "full"].includes(verbosityRaw)
    ? verbosityRaw as TuiConfig["verbosity"]
    : undefined;
  const streamThrottleMsRaw = record.streamThrottleMs;
  const streamThrottleMs = typeof streamThrottleMsRaw === "number" && Number.isInteger(streamThrottleMsRaw) && streamThrottleMsRaw >= 0
    ? streamThrottleMsRaw
    : undefined;
  return {
    ...(theme === undefined ? {} : { theme }),
    ...(lastModel === undefined ? {} : { lastModel }),
    ...(favoriteModels === undefined ? {} : { favoriteModels }),
    ...(recentModels === undefined ? {} : { recentModels }),
    ...(verbosity === undefined ? {} : { verbosity }),
    ...(streamThrottleMs === undefined ? {} : { streamThrottleMs }),
  };
}

/** Uma camada do arquivo; ausente, inválida ou fora do `$ASTRO_HOME` vale como vazia. */
function readLayer(path: string, home: string): Partial<TuiConfig> {
  try {
    if (!existsSync(path)) return {};
    assertInsideHome(home, path);
    return parseLayer(JSON.parse(readFileSync(path, "utf8")) as unknown);
  } catch {
    return {};
  }
}

/** Precedência: override do projeto > global (`$ASTRO_HOME/tui.json`) > default. */
export function loadTuiConfig(cwd: string, env: NodeJS.ProcessEnv = process.env): TuiConfig {
  const home = astroHomePath(env);
  const global = readLayer(globalTuiConfigPath(env), home);
  const project = readLayer(projectTuiConfigPath(cwd, env), home);
  const lastModel = project.lastModel ?? global.lastModel;
  const favoriteModels = project.favoriteModels || global.favoriteModels;
  const recentModels = project.recentModels ?? global.recentModels;
  const verbosity = project.verbosity ?? global.verbosity;
  const streamThrottleMs = project.streamThrottleMs ?? global.streamThrottleMs;
  return {
    theme: project.theme ?? global.theme ?? "dark",
    ...(lastModel === undefined ? {} : { lastModel }),
    ...(favoriteModels === undefined ? {} : { favoriteModels }),
    ...(recentModels === undefined ? {} : { recentModels }),
    ...(verbosity === undefined ? {} : { verbosity }),
    ...(streamThrottleMs === undefined ? {} : { streamThrottleMs }),
  };
}

/**
 * Grava o override do projeto mesclando com o que ele já tem (o tema global
 * nunca é copiado para cá). Estado é privado: diretório 0700, arquivo 0600.
 */
export function saveTuiConfig(cwd: string, config: Partial<TuiConfig>, env: NodeJS.ProcessEnv = process.env): void {
  const home = ensureAstroHome(env);
  const file = projectTuiConfigPath(cwd, env);
  // a guarda vem antes de qualquer criação profunda: recusa não deixa diretório fora do home
  assertInsideHome(home, dirname(file));
  ensureDirInside(home, dirname(file));
  if (existsSync(file)) assertInsideHome(home, file);
  const current = readLayer(file, home);
  const lastModel = config.lastModel ?? current.lastModel;
  const favoriteModels = config.favoriteModels === undefined
    ? current.favoriteModels
    : normalizeList(config.favoriteModels);
  const recentModels = config.recentModels === undefined
    ? current.recentModels
    : normalizeList(config.recentModels, 10);
  const verbosity = config.verbosity ?? current.verbosity;
  const streamThrottleMs = config.streamThrottleMs ?? current.streamThrottleMs;
  const merged: Partial<TuiConfig> = {
    theme: config.theme ?? current.theme,
    ...(lastModel === undefined ? {} : { lastModel }),
    ...(favoriteModels === undefined ? {} : { favoriteModels }),
    ...(recentModels === undefined ? {} : { recentModels }),
    ...(verbosity === undefined ? {} : { verbosity }),
    ...(streamThrottleMs === undefined ? {} : { streamThrottleMs }),
  };
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(merged, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Próximo tema do ciclo (`ctrl+x t`): dark -> light -> contrast -> dark. */
export function nextTheme(theme: Theme): Theme {
  const index = THEMES.indexOf(theme);
  return THEMES[(index + 1) % THEMES.length]!;
}

/** Cores por tema; o fundo do terminal não é alterado. Token table: `docs/tui-identity.md`. */
export function getThemeColors(theme: Theme): ThemeColors {
  if (theme === "light") {
    return {
      text: "black", muted: "gray", surface: "white", border: "gray",
      accent: "blue", success: "#0B6A0A", warning: "#8A6D00", error: "red",
      bypass: "red", userBar: "blue", toolBar: "magenta", reasoning: "gray",
    };
  }
  if (theme === "contrast") {
    return {
      text: "whiteBright", muted: "white", surface: "black", border: "white",
      accent: "whiteBright", success: "greenBright", warning: "yellowBright", error: "redBright",
      bypass: "redBright", userBar: "whiteBright", toolBar: "cyanBright", reasoning: "white",
    };
  }
  return {
    text: "white", muted: "gray", surface: "black", border: "gray",
    accent: "cyan", success: "green", warning: "yellow", error: "redBright",
    bypass: "redBright", userBar: "cyan", toolBar: "magentaBright", reasoning: "gray",
  };
}
