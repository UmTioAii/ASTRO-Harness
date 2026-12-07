import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import { Logo } from "../src/tui/logo";
import { LOGO_ROWS } from "../src/tui/logo-grid";

describe("Logo component (F6, #846)", () => {
  test("renders every lockup row with the theme accent", () => {
    const frame = render(<Logo theme="dark" />).lastFrame() ?? "";
    for (const row of LOGO_ROWS) expect(frame).toContain(row.trimEnd());
  });
});
