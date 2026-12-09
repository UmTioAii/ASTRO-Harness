/** F12 (#895, #512): two-sided footer values and the background highlight of the selected suggestion. */
import { expect, test } from "bun:test";
import { footerColumns } from "../src/tui/footer";
import { suggestionStyle } from "../src/tui/composer";
import { displayWidth } from "../src/tui/viewport";
import { getThemeColors } from "../src/tui/theme";

const colors = getThemeColors("dark");

test("the footer splits into model+folder and cost/budget/mode, without labels", () => {
  const columns = footerColumns(
    { model: "openai/gpt-5", place: "~/proj", costUsd: 0.001234, budget: "12k/20k", mode: "standard" },
    120,
  );
  expect(columns.model).toBe("openai/gpt-5");
  expect(columns.place).toBe("~/proj");
  expect(columns.cost).toBe("US$ 0.001234");
  expect(columns.budget).toBe("12k/20k");
  expect(columns.mode).toBe("standard");
  expect(JSON.stringify(columns)).not.toContain("mode:");
  expect(JSON.stringify(columns)).not.toContain("budget:");
});

test("omits cost when unknown and keeps the mode", () => {
  const columns = footerColumns({ model: "p/m1", place: "~", costUsd: null, mode: "ask" }, 80);
  expect(columns.cost).toBeUndefined();
  expect(columns.budget).toBeUndefined();
  expect(columns.mode).toBe("ask");
});

test("at 60 columns the footer is one line and the folder is truncated", () => {
  const columns = footerColumns(
    {
      model: "openrouter/anthropic/claude-sonnet-4-5",
      place: "C:\\Users\\someone\\a\\very\\long\\project\\folder (feature/a-very-long-branch-name)",
      costUsd: 0.123456,
      budget: "120000/200000",
      mode: "standard",
    },
    60,
  );
  const right = [columns.cost, columns.budget, columns.mode].filter((part) => part !== undefined).join(" · ");
  const line = `${columns.model} · ${columns.place} ${right}`;
  expect(line.length).toBeLessThanOrEqual(60);
  expect(line).not.toContain("\n");
  expect(columns.place.endsWith("…")).toBe(true);
  expect(columns.mode).toBe("standard");
});

test("drops cost and then budget before losing the mode at a narrow width", () => {
  const columns = footerColumns(
    { model: "p/m1", place: "~/proj", costUsd: 0.5, budget: "900/1000", mode: "bypass" },
    40,
  );
  expect(columns.mode).toBe("bypass");
  expect(columns.cost).toBeUndefined();
  const line = `${columns.model} · ${columns.place} ${[columns.budget, columns.mode].filter(Boolean).join(" · ")}`;
  expect(line.length).toBeLessThanOrEqual(40);
});

test("measures wide glyphs in terminal columns at 60", () => {
  const columns = footerColumns(
    {
      model: "p/m1",
      place: "C:\\Users\\日本語\\プロジェクト\\長いフォルダ",
      costUsd: 0.001234,
      budget: "12k/20k",
      mode: "standard",
    },
    60,
  );
  const right = [columns.cost, columns.budget, columns.mode].filter((part) => part !== undefined).join(" · ");
  const line = `${columns.model} · ${columns.place} ${right}`;
  expect(displayWidth(line), line).toBeLessThanOrEqual(60);
  expect(columns.place.endsWith("…")).toBe(true);
});

test("clips a mode wider than the terminal", () => {
  const columns = footerColumns({ model: "p/m1", place: "~", costUsd: null, mode: "allow-edits" }, 10);
  const line = `${columns.model}${columns.model === "" ? "" : " · "}${columns.place}${columns.place === "" ? "" : " "}${columns.mode}`;
  expect(displayWidth(line), line).toBeLessThanOrEqual(10);
  expect(columns.mode.endsWith("…")).toBe(true);
});

test("the selected suggestion carries the surface background, unselected stays dim", () => {
  expect(suggestionStyle(true, colors)).toEqual({ color: colors.accent, backgroundColor: colors.surface });
  expect(suggestionStyle(false, colors)).toEqual({ dimColor: true });
  expect(suggestionStyle(true, getThemeColors("light")).backgroundColor).toBe(getThemeColors("light").surface);
});
