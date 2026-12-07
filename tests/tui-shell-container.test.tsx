import { describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";
import type { Entry } from "../src/tui/commands";
import { EntryLine, entryRows, entryTextOf, shellBodyLines } from "../src/tui/entries";
import { getThemeColors } from "../src/tui/theme";

const output = Array.from({ length: 500 }, (_, index) => `line ${index + 1}`).join("\n");
const shell: Entry = {
  kind: "shell",
  text: output,
  shell: { command: "bun test", cwd: "/tmp/astro", exitLabel: "0", isError: false },
};

function frame(entry: Entry, expanded?: { tools?: boolean; reasoning?: boolean }, verbosity?: "minimal" | "standard" | "full"): string {
  return render(<EntryLine entry={entry} colors={getThemeColors("dark")} expanded={expanded} verbosity={verbosity} />).lastFrame() ?? "";
}

describe("!cmd shell container (F7, #849 part 2)", () => {
  test("the collapsed shell body keeps the last six rows behind one marker", () => {
    const lines = shellBodyLines(output);
    expect(lines).toHaveLength(7);
    expect(lines[0]).toBe("… 494 lines above");
    expect(lines.at(-1)).toBe("line 500");
    expect(lines.filter((line) => line.includes("lines above"))).toHaveLength(1);
  });

  test("ctrl+o and verbosity full open the whole shell body", () => {
    expect(shellBodyLines(output, { tools: true })).toHaveLength(500);
    expect(shellBodyLines(output, undefined, "full")).toHaveLength(500);
  });

  test("a trailing newline does not spend a body row or skew the marker", () => {
    expect(shellBodyLines("a\nb\n")).toEqual(["a", "b"]);
    const lines = shellBodyLines(`${output}\n`);
    expect(lines[0]).toBe("… 494 lines above");
    expect(lines).toHaveLength(7);
  });

  test("entryRows prices the capped rows and drops exactly the hidden ones on expand", () => {
    const withNewline: Entry = { ...shell, text: `${output}\n` };
    const collapsed = entryRows(withNewline, 80);
    const expanded = entryRows(withNewline, 80, { tools: true });
    // 494 hidden lines are replaced by one marker row.
    expect(expanded - collapsed).toBe(493);
  });

  test("EntryLine draws the marker collapsed and the whole body expanded", () => {
    expect(frame(shell)).toContain("… 494 lines above");
    expect(frame(shell)).not.toContain("line 1");
    expect(frame(shell, { tools: true })).toMatch(/\bline 1\b/);
    expect(frame(shell, undefined, "full")).toMatch(/\bline 1\b/);
  });

  test("the header keeps the full command and the cwd/exit metadata", () => {
    const text = frame(shell);
    expect(text).toContain("$ bun test");
    expect(text).toContain("cwd: /tmp/astro");
    expect(text).toContain("exit: 0");
  });

  test("a secret in the shell body is redacted before display (I-03)", () => {
    const header = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
    const footer = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
    const secret = "MIIEowIBAAKCAQEA7teste";
    const leaky: Entry = { ...shell, text: `before\n${header}\n${secret}\n${footer}\nafter` };
    const text = frame(leaky, { tools: true });
    expect(text).not.toContain(secret);
    expect(text).toContain("[REDACTED]");
  });

  test("a PEM longer than the cap is redacted before the body is cut (I-03)", () => {
    const header = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
    const footer = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
    const secret = "MIIEowIBAAKCAQEA7teste";
    const lines = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join("\n");
    const leaky: Entry = { ...shell, text: `${header}\n${lines}\n${secret}\n${footer}\nafter` };
    const collapsed = frame(leaky);
    // The secret sits inside the last six rows the cap keeps: sanitize must run
    // on the whole body first, or the collapsed frame would show the raw tail.
    expect(collapsed).not.toContain(secret);
    expect(collapsed).toContain("[REDACTED]");
  });

  test("the shell header sanitizes an escape and a tab-split secret (I-03)", () => {
    const secret = "ABCdefghijklmnopqrstuvwxyz";
    const bearer = "MTIzNDU2Nzg5MDEyMzQ1Njc4OTA";
    for (const [command, token] of [
      [`curl -H "Authorization: Bearer sk-proj-\t${secret}"`, secret],
      [`curl -H "Authorization: Bearer\t${bearer}"`, bearer],
      [`curl -H "Authorization: Bearer ${bearer.slice(0, 12)}\n${bearer.slice(12)}"`, bearer.slice(12)],
      [`curl -H "Authorization: Bearer\t${bearer}" "https://api.example.com/v1?api_key=abcdef123456"`, bearer],
    ] as Array<[string, string]>) {
      const text = frame({ ...shell, shell: { ...shell.shell!, command } });
      expect(text, command).not.toContain(token);
      expect(text, command).toContain("[REDACTED]");
    }
    const escaped = frame({ ...shell, shell: { ...shell.shell!, command: "echo \u001b[31mred" } });
    expect(escaped).not.toContain("\u001b");
  });

  test("a shell entry without metadata uses a fixed fallback header", () => {
    const bare: Entry = { kind: "shell", text: "body line" };
    expect(entryTextOf(bare).startsWith("\n$ \n")).toBe(true);
    expect(entryTextOf(bare)).not.toContain("$ body line");
  });

  test("entryRows covers the rows EntryLine draws", () => {
    const drawn = (entry: Entry, expanded?: { tools?: boolean }): number => {
      const instance = render(<EntryLine entry={entry} colors={getThemeColors("dark")} expanded={expanded} />);
      try {
        return (instance.lastFrame() ?? "").split("\n").length;
      } finally {
        instance.unmount();
      }
    };
    // ink-testing-library's fake stdout reports 100 columns; price with the same width.
    expect(entryRows(shell, 100)).toBe(drawn(shell));
    expect(entryRows(shell, 100)).toBe(10);
    expect(entryRows(shell, 100, { tools: true })).toBe(drawn(shell, { tools: true }));
    expect(entryRows(shell, 100, { tools: true })).toBe(503);
    const empty: Entry = { ...shell, text: "" };
    expect(entryRows(empty, 100)).toBe(drawn(empty));
    expect(entryRows(empty, 100)).toBe(3);
    const bare: Entry = { kind: "shell", text: "body line" };
    expect(entryRows(bare, 100)).toBe(drawn(bare));
    expect(entryRows(bare, 100)).toBe(4);
    const long: Entry = { ...shell, shell: { ...shell.shell!, command: `echo ${"y".repeat(165)}` } };
    // A wrapped header may reserve one extra row in the model; the direction is safe.
    expect(entryRows(long, 100)).toBeGreaterThanOrEqual(drawn(long));
  });

  test("a long !cmd command keeps every character in the header", () => {
    const command = `echo ${"x".repeat(160)}`;
    const text = frame({ ...shell, shell: { ...shell.shell!, command } });
    expect(text.replace(/[│╭╮╰╯\s]/g, "")).toContain(command.replace(/\s+/g, ""));
    expect(text).toContain("cwd: /tmp/astro");
  });
});
