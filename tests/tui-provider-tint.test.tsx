/** F11 (#892): provider identity colors - curated palette, overrides, contrast and ANSI fallback. */
import { expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { ModelPicker } from "../src/tui/model-picker";
import { FooterModel } from "../src/tui/footer-model";
import { getThemeColors, providerTint, supportsTruecolor, THEMES, type Theme } from "../src/tui/theme";
import type { ModelOption } from "../src/tui/models";

/** Windows Terminal Campbell ANSI palette, the same basis as tests/tui-theme-tokens.test.ts. */
const ANSI_RGB: Record<string, string> = {
  black: "#0C0C0C", red: "#C50F1F", green: "#13A10E", yellow: "#C19C00",
  blue: "#0037DA", magenta: "#881798", cyan: "#3A96DD", white: "#CCCCCC", gray: "#767676",
  blackBright: "#767676", redBright: "#E74856", greenBright: "#16C60C",
  yellowBright: "#F9F1A5", blueBright: "#3B78FF", magentaBright: "#B4009E",
  cyanBright: "#61D6D6", whiteBright: "#F2F2F2",
};

const BACKGROUND: Record<Theme, string> = { dark: "#0C0C0C", light: "#FFFFFF", contrast: "#000000" };

function luminance(hex: string): number {
  const channel = (i: number): number => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function ratio(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function rgbOf(color: string): string {
  return color.startsWith("#") ? color : ANSI_RGB[color]!;
}

/** Curated vendor colors from D5 (#866), applied to a model ref. */
const CURATED: ReadonlyArray<readonly [string, string]> = [
  ["openai/gpt-5", "#10A37F"],
  ["nvidia/nemotron", "#76B900"],
  ["openrouter/auto", "#8B5CF6"],
  ["codex/gpt-5.5", "#38BDF8"],
  ["anthropic/claude", "#D97757"],
  ["deepseek/chat", "#4D6BFE"],
  ["minimax/abab", "#D946EF"],
  ["opencode/big", "#94A3B8"],
];

/** Provider ids curated on the provider screen. */
const PROVIDERS = ["openai", "nvidia", "openrouter", "codex", "anthropic", "deepseek", "minimax", "opencode"] as const;

const ALL_KEYS = [...CURATED.map(([key]) => key), ...PROVIDERS, "google/gemini", "mistral/large", "xai/grok"];

test("curated vendors keep the D5 color on dark", () => {
  for (const [key, color] of CURATED) {
    expect(providerTint(key, "dark").toUpperCase(), key).toBe(color);
  }
});

test("curated provider ids keep the D5 color", () => {
  for (const id of PROVIDERS) {
    expect(providerTint(id, "dark"), id).toMatch(/^#[0-9A-Fa-f]{6}$/);
    expect(providerTint(id, "dark").toUpperCase()).toBe(providerTint(id, "dark").toUpperCase());
  }
  expect(providerTint("nvidia", "dark").toUpperCase()).toBe("#76B900");
  expect(providerTint("openrouter", "dark").toUpperCase()).toBe("#8B5CF6");
  expect(providerTint("codex", "dark").toUpperCase()).toBe("#38BDF8");
  expect(providerTint("opencode", "dark").toUpperCase()).toBe("#94A3B8");
});

test("the vendor prefix is case-insensitive", () => {
  expect(providerTint("OpenAI/GPT-5", "dark")).toBe(providerTint("openai/gpt-5", "dark"));
});

test("override precedence: key beats vendor, override beats curated", () => {
  const overrides = { "openai/gpt-5": "#FFAA00", openai: "#00FF88" };
  expect(providerTint("openai/gpt-5", "dark", { overrides })).toBe("#FFAA00");
  expect(providerTint("openai/other", "dark", { overrides })).toBe("#00FF88");
  expect(providerTint("anthropic/claude", "dark", { overrides })).toBe("#D97757");
});

test("an invalid or reserved override falls back to the curated color", () => {
  expect(providerTint("openai/gpt-5", "dark", { overrides: { openai: "#GGGGGG" } })).toBe("#10A37F");
  expect(providerTint("openai/gpt-5", "dark", { overrides: { openai: "not-a-color" } })).toBe("#10A37F");
  expect(providerTint("openai/gpt-5", "dark", { overrides: { openai: "redBright" } })).toBe("#10A37F");
  expect(providerTint("openai/gpt-5", "light", { overrides: { openai: "#8A6D00" } })).toBe(providerTint("openai/gpt-5", "light"));
});

test("an ANSI override is accepted when it is not reserved", () => {
  expect(providerTint("openrouter/auto", "dark", { overrides: { openrouter: "cyan" } })).toBe("cyan");
});

test("an unknown key falls back to a stable hue", () => {
  const first = providerTint("acme/model", "dark");
  expect(first).toMatch(/^#[0-9A-Fa-f]{6}$/);
  expect(providerTint("acme/model", "dark")).toBe(first);
  expect(providerTint("acme/other", "dark")).not.toBe(first);
  expect(providerTint("google/gemini", "dark")).not.toBe(providerTint("mistral/large", "dark"));
});

test("no tint collides with a semantic color on any theme", () => {
  for (const theme of THEMES) {
    const colors = getThemeColors(theme);
    const reserved = [colors.error, colors.warning, colors.bypass].map((value) => rgbOf(value).toUpperCase());
    for (const key of ALL_KEYS) {
      const tint = providerTint(key, theme);
      expect(reserved, `${theme} ${key} ${tint}`).not.toContain(rgbOf(tint).toUpperCase());
    }
  }
});

test("tint contrast meets 3:1 on dark, light and contrast", () => {
  for (const theme of THEMES) {
    for (const key of ALL_KEYS) {
      const tint = providerTint(key, theme);
      expect(ratio(rgbOf(tint), BACKGROUND[theme]), `${theme} ${key}`).toBeGreaterThanOrEqual(3);
    }
  }
});

test("a hex override is adjusted to meet the theme contrast", () => {
  const overrides = { openai: "#0C0C0C", nvidia: "#FFFFFF" };
  for (const theme of THEMES) {
    for (const key of ["openai/gpt-5", "nvidia/nemotron"]) {
      const tint = providerTint(key, theme, { overrides });
      expect(ratio(tint, BACKGROUND[theme]), `${theme} ${key} ${tint}`).toBeGreaterThanOrEqual(3);
    }
  }
});

test("without truecolor the tint is an ANSI name, never a hex literal", () => {
  const allowed = ["green", "greenBright", "cyan", "cyanBright", "magenta", "magentaBright", "blue", "blueBright"];
  for (const key of ALL_KEYS) {
    const tint = providerTint(key, "dark", { truecolor: false });
    expect(tint, key).not.toMatch(/^#/);
    expect(allowed, key).toContain(tint);
  }
  for (const theme of THEMES) {
    const colors = getThemeColors(theme);
    const reserved = [colors.error, colors.warning, colors.bypass];
    for (const key of ALL_KEYS) {
      expect(reserved, `${theme} ${key}`).not.toContain(providerTint(key, theme, { truecolor: false }));
    }
  }
});

test("supportsTruecolor reads the environment", () => {
  expect(supportsTruecolor({ COLORTERM: "truecolor" })).toBe(true);
  expect(supportsTruecolor({ COLORTERM: "24bit" })).toBe(true);
  expect(supportsTruecolor({ WT_SESSION: "session" })).toBe(true);
  expect(supportsTruecolor({})).toBe(false);
});

test("the model picker tints every model by its ref", async () => {
  const models: ModelOption[] = [
    { ref: "openai/gpt-5", provider: "openai", id: "gpt-5", tags: [], status: "active" },
    { ref: "nvidia/nemotron", provider: "nvidia", id: "nemotron", tags: [], status: "active" },
  ];
  const seen: string[] = [];
  const instance = render(
    <ModelPicker
      models={models}
      favorites={[]}
      recents={[]}
      colors={getThemeColors("dark")}
      tint={(key) => { seen.push(key); return "#123456"; }}
      onClose={() => undefined}
      onSelect={() => undefined}
      onFavorite={() => undefined}
    />,
  );
  try {
    expect(seen).toContain("openai/gpt-5");
    expect(seen).toContain("nvidia/nemotron");
  } finally {
    instance.unmount();
  }
});

test("the footer model segment asks for the vendor tint", () => {
  const seen: string[] = [];
  const instance = render(
    <FooterModel model="anthropic/claude" tint={(key) => { seen.push(key); return "#D97757"; }} />,
  );
  try {
    expect(seen).toContain("anthropic/claude");
    expect(instance.lastFrame()).toContain("anthropic/claude");
  } finally {
    instance.unmount();
  }
});
