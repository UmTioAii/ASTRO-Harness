/** F5 (#808): theme tokens — no raw color outside src/tui/theme.ts, full token set, WCAG contrast. */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getThemeColors, THEMES, type Theme } from "../src/tui/theme";

const TUI_DIR = join(import.meta.dir, "..", "src", "tui");

/** Raw Ink color names and hex literals; only `src/tui/theme.ts` may contain them. */
const RAW_COLOR = /["'`](?:black|red|green|yellow|blue|magenta|cyan|white|gray|grey)(?:Bright)?["'`]|#[0-9a-fA-F]{6}\b/;

const TOKEN_KEYS = [
  "text", "muted", "surface", "border", "accent", "success",
  "warning", "error", "bypass", "userBar", "toolBar", "reasoning", "divider",
] as const;

function tuiFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...tuiFiles(path));
    else if (/\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

test("no raw color outside src/tui/theme.ts (#808)", () => {
  const offenders: string[] = [];
  for (const file of tuiFiles(TUI_DIR)) {
    if (/[\\/]theme\.ts$/.test(file)) continue;
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      if (RAW_COLOR.test(line)) offenders.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  expect(offenders).toEqual([]);
});

test("every theme carries the full token set (#808)", () => {
  for (const theme of THEMES) {
    const colors = getThemeColors(theme) as unknown as Record<string, unknown>;
    for (const key of TOKEN_KEYS) {
      expect(typeof colors[key], `${theme}.${key}`).toBe("string");
    }
  }
});

/* WCAG contrast. ANSI values are the Windows Terminal Campbell palette; hex tokens pass through. */
const ANSI_RGB: Record<string, string> = {
  black: "#0C0C0C", red: "#C50F1F", green: "#13A10E", yellow: "#C19C00",
  blue: "#0037DA", magenta: "#881798", cyan: "#3A96DD", white: "#CCCCCC",
  gray: "#767676", grey: "#767676",
  blackBright: "#767676", redBright: "#E74856", greenBright: "#16C60C",
  yellowBright: "#F9F1A5", blueBright: "#3B78FF", magentaBright: "#B4009E",
  cyanBright: "#61D6D6", whiteBright: "#F2F2F2",
};

/** Assumed terminal background per theme; the TUI never repaints it. */
const BACKGROUND: Record<Theme, string> = { dark: "#0C0C0C", light: "#FFFFFF", contrast: "#000000" };

/** Primary text tokens need 4.5:1; secondary/decorative tokens need 3:1 (WCAG AA large text). */
const PRIMARY = ["text", "accent", "success", "warning", "error", "bypass"] as const;
const SECONDARY = ["muted", "border", "userBar", "toolBar", "reasoning", "divider"] as const;

function luminance(hex: string): number {
  const channel = (i: number): number => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrastRatio(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function rgbOf(token: string): string {
  if (token.startsWith("#")) return token;
  const hex = ANSI_RGB[token];
  if (hex === undefined) throw new Error(`unknown ANSI token: ${token}`);
  return hex;
}

test("token contrast meets the WCAG minimum on every theme (#808)", () => {
  for (const theme of THEMES) {
    const colors = getThemeColors(theme) as unknown as Record<string, string>;
    const background = BACKGROUND[theme];
    for (const key of PRIMARY) {
      expect(contrastRatio(rgbOf(colors[key]!), background), `${theme}.${key}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const key of SECONDARY) {
      expect(contrastRatio(rgbOf(colors[key]!), background), `${theme}.${key}`).toBeGreaterThanOrEqual(3);
    }
  }
});
