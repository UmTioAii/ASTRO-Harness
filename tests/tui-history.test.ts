import { describe, expect, test } from "bun:test";
import { HISTORY_LIMIT } from "../src/tui/history";

describe("history limit (#64)", () => {
  test("the default limit is reasonable for 80x24", () => {
    expect(HISTORY_LIMIT).toBeGreaterThanOrEqual(50);
    expect(HISTORY_LIMIT).toBeLessThanOrEqual(1000);
  });
});
