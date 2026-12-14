/** Estado da TUI (T2): tema global em `$ASTRO_HOME/tui.json`, override por projeto (#468). */
import { createHash, randomUUID } from "node:crypto";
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
  /** Last used model ref (`provider/model`) — global user state, written to `$ASTRO_HOME/tui.json` (#1027). */
  lastModel?: string;
  /** Last used provider id — global user state, same layer as `lastModel` (#1027). */
  lastProvider?: string;
  favoriteModels?: string[];
  recentModels?: string[];
  /** Verbosity level for timeline rendering (#679). */
  verbosity?: "minimal" | "standard" | "full";
  /** Stream throttle in milliseconds (#679). */
  streamThrottleMs?: number;
  /** Provider identity overrides (F11, #892): key (provider id or vendor) -> hex or ANSI name. */
  providerTint?: Record<string, string>;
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
  /** #915: the dim `─` divider that opens each turn. */
  divider: string;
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
  const lastProvider = typeof record.lastProvider === "string" && record.lastProvider !== "" ? record.lastProvider : undefined;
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
  const providerTint = parseTintOverrides(record.providerTint);
  return {
    ...(theme === undefined ? {} : { theme }),
    ...(lastModel === undefined ? {} : { lastModel }),
    ...(lastProvider === undefined ? {} : { lastProvider }),
    ...(favoriteModels === undefined ? {} : { favoriteModels }),
    ...(recentModels === undefined ? {} : { recentModels }),
    ...(verbosity === undefined ? {} : { verbosity }),
    ...(streamThrottleMs === undefined ? {} : { streamThrottleMs }),
    ...(providerTint === undefined ? {} : { providerTint }),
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

/** Provider prefix of a `provider/model` ref (#1027). */
export function providerOfModelRef(ref: string): string {
  const slash = ref.indexOf("/");
  return slash < 0 ? ref : ref.slice(0, slash);
}

/** Precedência: override do projeto > global (`$ASTRO_HOME/tui.json`) > default. */
export function loadTuiConfig(cwd: string, env: NodeJS.ProcessEnv = process.env): TuiConfig {
  const home = astroHomePath(env);
  const global = readLayer(globalTuiConfigPath(env), home);
  const project = readLayer(projectTuiConfigPath(cwd, env), home);
  // #1027: lastModel/lastProvider are global user state — the global layer wins;
  // a project-layer value is a legacy fallback from before they moved.
  const lastModel = global.lastModel ?? project.lastModel;
  const lastProvider = global.lastProvider ?? project.lastProvider;
  const favoriteModels = project.favoriteModels || global.favoriteModels;
  const recentModels = project.recentModels ?? global.recentModels;
  const verbosity = project.verbosity ?? global.verbosity;
  const streamThrottleMs = project.streamThrottleMs ?? global.streamThrottleMs;
  const providerTint = mergeTintOverrides(global.providerTint, project.providerTint);
  return {
    theme: project.theme ?? global.theme ?? "dark",
    ...(lastModel === undefined ? {} : { lastModel }),
    ...(lastProvider === undefined ? {} : { lastProvider }),
    ...(favoriteModels === undefined ? {} : { favoriteModels }),
    ...(recentModels === undefined ? {} : { recentModels }),
    ...(verbosity === undefined ? {} : { verbosity }),
    ...(streamThrottleMs === undefined ? {} : { streamThrottleMs }),
    ...(providerTint === undefined ? {} : { providerTint }),
  };
}

/** Fields that live in the global layer: the last-used model/provider are user state, not project state (#1027). */
const GLOBAL_TUI_FIELDS: readonly string[] = ["lastModel", "lastProvider"];

/** Guarded atomic write of one tui.json layer: 0700 dir, 0600 file, temp+rename. */
function writeLayer(file: string, home: string, merged: Partial<TuiConfig>): void {
  // a guarda vem antes de qualquer criação profunda: recusa não deixa diretório fora do home
  assertInsideHome(home, dirname(file));
  ensureDirInside(home, dirname(file));
  if (existsSync(file)) assertInsideHome(home, file);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(merged, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Grava o estado da TUI em camadas (#1027): `lastModel`/`lastProvider` vão para
 * o tui.json global (estado do usuário), o resto segue como override do projeto
 * mesclado com o que ele já tem (o global nunca é copiado para cá). Estado é
 * privado: diretório 0700, arquivo 0600.
 */
export function saveTuiConfig(cwd: string, config: Partial<TuiConfig>, env: NodeJS.ProcessEnv = process.env): void {
  const home = ensureAstroHome(env);
  const session: Partial<TuiConfig> = {};
  const project: Partial<TuiConfig> = {};
  for (const [key, value] of Object.entries(config)) {
    if (GLOBAL_TUI_FIELDS.includes(key)) (session as Record<string, unknown>)[key] = value;
    else (project as Record<string, unknown>)[key] = value;
  }
  if (Object.keys(project).length > 0) {
    const file = projectTuiConfigPath(cwd, env);
    const current = readLayer(file, home);
    // legacy values stay in the project file untouched; new ones are only written globally
    const lastModel = current.lastModel;
    const lastProvider = current.lastProvider;
    const favoriteModels = project.favoriteModels === undefined
      ? current.favoriteModels
      : normalizeList(project.favoriteModels);
    const recentModels = project.recentModels === undefined
      ? current.recentModels
      : normalizeList(project.recentModels, 10);
    const verbosity = project.verbosity ?? current.verbosity;
    const streamThrottleMs = project.streamThrottleMs ?? current.streamThrottleMs;
    const providerTint = parseTintOverrides({ ...(current.providerTint ?? {}), ...(project.providerTint ?? {}) });
    const merged: Partial<TuiConfig> = {
      theme: project.theme ?? current.theme,
      ...(lastModel === undefined ? {} : { lastModel }),
      ...(lastProvider === undefined ? {} : { lastProvider }),
      ...(favoriteModels === undefined ? {} : { favoriteModels }),
      ...(recentModels === undefined ? {} : { recentModels }),
      ...(verbosity === undefined ? {} : { verbosity }),
      ...(streamThrottleMs === undefined ? {} : { streamThrottleMs }),
      ...(providerTint === undefined ? {} : { providerTint }),
    };
    writeLayer(file, home, merged);
  }
  if (Object.keys(session).length > 0) {
    const file = globalTuiConfigPath(env);
    const current = readLayer(file, home);
    const lastModel = session.lastModel ?? current.lastModel;
    const lastProvider = session.lastProvider ?? current.lastProvider;
    // keep the other global fields (e.g. a hand-set theme) — only session state is overridden
    const merged: Partial<TuiConfig> = {
      ...current,
      ...(lastModel === undefined ? {} : { lastModel }),
      ...(lastProvider === undefined ? {} : { lastProvider }),
    };
    writeLayer(file, home, merged);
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
      bypass: "red", userBar: "blue", toolBar: "magenta", reasoning: "gray", divider: "gray",
    };
  }
  if (theme === "contrast") {
    return {
      text: "whiteBright", muted: "white", surface: "black", border: "white",
      accent: "whiteBright", success: "greenBright", warning: "yellowBright", error: "redBright",
      bypass: "redBright", userBar: "whiteBright", toolBar: "cyanBright", reasoning: "white", divider: "white",
    };
  }
  return {
    text: "white", muted: "gray", surface: "black", border: "gray",
    accent: "cyan", success: "green", warning: "yellow", error: "redBright",
    bypass: "redBright", userBar: "cyan", toolBar: "magentaBright", reasoning: "gray", divider: "gray",
  };
}

/* F11 (#892): provider identity palette (tuix-rescue D5, #866). Only this file names a raw color. */

/** Curated D5 colors, keyed by vendor prefix and by provider id. */
const PROVIDER_TINT_HEX: Record<string, string> = {
  openai: "#10A37F",
  nvidia: "#76B900",
  openrouter: "#8B5CF6",
  codex: "#38BDF8",
  anthropic: "#D97757",
  deepseek: "#4D6BFE",
  minimax: "#D946EF",
  opencode: "#94A3B8",
};

/** Old-conhost fallback: same identity, one of the eight ANSI colors no token reserves. */
const PROVIDER_TINT_ANSI: Record<string, string> = {
  openai: "green",
  nvidia: "greenBright",
  openrouter: "magenta",
  codex: "cyan",
  anthropic: "magentaBright",
  deepseek: "blue",
  minimax: "magentaBright",
  opencode: "cyanBright",
};

const TINT_ANSI = ["green", "greenBright", "cyan", "cyanBright", "magenta", "magentaBright", "blue", "blueBright"] as const;

/** Windows Terminal Campbell values, for validating and measuring an ANSI override. */
const ANSI_TINT_RGB: Record<string, string> = {
  black: "#0C0C0C", red: "#C50F1F", green: "#13A10E", yellow: "#C19C00",
  blue: "#0037DA", magenta: "#881798", cyan: "#3A96DD", white: "#CCCCCC", gray: "#767676",
  blackbright: "#767676", redbright: "#E74856", greenbright: "#16C60C",
  yellowbright: "#F9F1A5", bluebright: "#3B78FF", magentabright: "#B4009E",
  cyanbright: "#61D6D6", whitebright: "#F2F2F2",
};

/** Assumed terminal background per theme; the TUI never repaints it. */
const TINT_BACKGROUND: Record<Theme, string> = { dark: "#0C0C0C", light: "#FFFFFF", contrast: "#000000" };

export interface ProviderTintOptions {
  /** `tui.json` overrides, keyed by provider id or vendor prefix. */
  overrides?: Record<string, string>;
  /** Truecolor hex path; false returns an ANSI name for old conhost. Defaults to true. */
  truecolor?: boolean;
}

/** Canonical form of a tint value: uppercase hex or the camelCase ANSI name, else undefined. */
function canonicalTint(value: string): string | undefined {
  const lower = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(lower)) return lower.toUpperCase();
  return TINT_ANSI.find((name) => name.toLowerCase() === lower);
}

/** Keeps only well-formed overrides; the reserved check needs the theme and runs in `providerTint`. */
function parseTintOverrides(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const canonical = typeof raw === "string" ? canonicalTint(raw) : undefined;
    if (canonical === undefined) continue;
    out[key.trim().toLowerCase()] = canonical.startsWith("#") ? canonical : canonical.toLowerCase();
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function mergeTintOverrides(
  base: Record<string, string> | undefined,
  next: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const merged = { ...(base ?? {}), ...(next ?? {}) };
  return Object.keys(merged).length === 0 ? undefined : merged;
}

function hexLuminance(hex: string): number {
  const channel = (index: number): number => {
    const value = parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrastRatio(foreground: string, background: string): number {
  const a = hexLuminance(foreground);
  const b = hexLuminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function rgbOfTint(value: string): string {
  return value.startsWith("#") ? value : (ANSI_TINT_RGB[value.toLowerCase()] ?? value);
}

/** True when the color equals `error`, `warning` or the reserved `bypass` token on this theme. */
function tintCollides(color: string, theme: Theme): boolean {
  const colors = getThemeColors(theme);
  const target = rgbOfTint(color).toUpperCase();
  return [colors.error, colors.warning, colors.bypass].some(
    (reserved) => rgbOfTint(reserved).toUpperCase() === target,
  );
}

function validOverride(value: string | undefined, theme: Theme): string | undefined {
  if (value === undefined) return undefined;
  const canonical = canonicalTint(value);
  if (canonical === undefined || tintCollides(canonical, theme)) return undefined;
  return canonical;
}

function shade(hex: string, factor: number): string {
  const channel = (index: number): string =>
    Math.round(parseInt(hex.slice(index, index + 2), 16) * factor)
      .toString(16)
      .padStart(2, "0");
  return `#${channel(1)}${channel(3)}${channel(5)}`.toUpperCase();
}

function lighten(hex: string, amount: number): string {
  const channel = (index: number): string => {
    const value = parseInt(hex.slice(index, index + 2), 16);
    return Math.round(value + (255 - value) * amount).toString(16).padStart(2, "0");
  };
  return `#${channel(1)}${channel(3)}${channel(5)}`.toUpperCase();
}

/** Keeps the identity hue but raises it to the 3:1 secondary threshold of the theme. */
function readableTint(hex: string, theme: Theme): string {
  const background = TINT_BACKGROUND[theme];
  let color = hex.toUpperCase();
  for (let step = 0; step < 32 && contrastRatio(color, background) < 3; step++) {
    color = theme === "light" ? shade(color, 0.92) : lighten(color, 0.08);
  }
  return color;
}

function hslToHex(hue: number, saturation: number, lightness: number): string {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const sector = (hue % 360) / 60;
  const second = chroma * (1 - Math.abs((sector % 2) - 1));
  const [r, g, b] = sector < 1 ? [chroma, second, 0]
    : sector < 2 ? [second, chroma, 0]
    : sector < 3 ? [0, chroma, second]
    : sector < 4 ? [0, second, chroma]
    : sector < 5 ? [second, 0, chroma]
    : [chroma, 0, second];
  const levels = [r, g, b].map((value) => {
    const channel = value + (lightness - chroma / 2);
    return Math.round(channel * 255).toString(16).padStart(2, "0");
  });
  return `#${levels.join("")}`.toUpperCase();
}

/** Stable hue from the key (SHA-256), used for every provider without a curated color. */
function fallbackTint(key: string, theme: Theme): string {
  const digest = createHash("sha256").update(key).digest();
  const hue = (((digest[0] ?? 0) << 8) | (digest[1] ?? 0)) % 360;
  return readableTint(hslToHex(hue, 0.7, theme === "light" ? 0.36 : 0.66), theme);
}

function fallbackAnsi(key: string): string {
  const digest = createHash("sha256").update(key).digest();
  return TINT_ANSI[(digest[0] ?? 0) % TINT_ANSI.length]!;
}

/** Truecolor detection for the hex path; old conhost falls back to an ANSI name. */
export function supportsTruecolor(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(truecolor|24bit)$/i.test(env.COLORTERM ?? "")
    || env.WT_SESSION !== undefined
    || /^(vscode|iTerm\.app|Apple_Terminal)$/.test(env.TERM_PROGRAM ?? "");
}

/**
 * F11 (#892): identity color for a provider id or a `provider/model` ref.
 * Precedence: valid `tui.json` override, curated vendor, curated provider, SHA-256 fallback.
 * A curated color keeps its hue and is adjusted only as far as the theme contrast requires.
 */
export function providerTint(key: string, theme: Theme, options: ProviderTintOptions = {}): string {
  const normalized = key.trim().toLowerCase();
  const slash = normalized.indexOf("/");
  const vendor = slash > 0 ? normalized.slice(0, slash) : undefined;
  const overrides = options.overrides ?? {};
  const override = validOverride(overrides[normalized] ?? (vendor === undefined ? undefined : overrides[vendor]), theme);
  const truecolor = options.truecolor ?? true;
  if (!truecolor) {
    if (override !== undefined && !override.startsWith("#")) return override;
    const curatedAnsi = vendor === undefined ? PROVIDER_TINT_ANSI[normalized] : PROVIDER_TINT_ANSI[vendor];
    return curatedAnsi ?? fallbackAnsi(normalized);
  }
  if (override !== undefined) return override.startsWith("#") ? readableTint(override, theme) : override;
  const curated = (vendor === undefined ? undefined : PROVIDER_TINT_HEX[vendor]) ?? PROVIDER_TINT_HEX[normalized];
  return curated === undefined ? fallbackTint(normalized, theme) : readableTint(curated, theme);
}
