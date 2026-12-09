/** F13 (#897): the composition stays under the closed checklist budget of 400 lines. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("src/tui/app.tsx stays under 400 lines (#897)", () => {
  const file = join(import.meta.dir, "..", "src", "tui", "app.tsx");
  const lines = readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n");
  const count = lines.at(-1) === "" ? lines.length - 1 : lines.length;
  expect(count).toBeLessThan(400);
});
