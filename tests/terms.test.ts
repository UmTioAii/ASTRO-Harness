import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HomeStateUnwritableError, loadHomeState, saveHomeState } from "../src/home-state";
import {
  TERMS_LINES,
  TERMS_UNATTENDED_NOTICE,
  TERMS_VERSION,
  ensureTermsAccepted,
  formatTerms,
  loadTermsAcceptance,
  saveTermsAcceptance,
  termsChoice,
  termsPrompt,
  termsReport,
  type TermsAcceptance,
} from "../src/terms";
import { ConsentScreen } from "../src/tui/consent-screen";
import { parseCommand } from "../src/chat/commands";
import { runRepl, type ChatSession } from "../src/chat/repl";
import { runCommand } from "../src/tui/commands";

const ISO = "2026-11-20T12:00:00.000Z";

function stateFile(): string {
  return join(mkdtempSync(join(tmpdir(), "astro-terms-")), "home", "state.json");
}

/** Numbered lines of the owning section of the text in `docs/terms.md`, without the number. */
function docTermsLines(): Array<{ number: number; text: string }> {
  const doc = readFileSync(join(import.meta.dir, "..", "docs", "terms.md"), "utf8");
  // Version-derived header: a `TERMS_VERSION` bump points at the doc (missing
  // section) instead of letting a fixed title pass unnoticed.
  const header = `Text (version ${TERMS_VERSION})`;
  const section = doc.split(/^## /m).find((part) => part.startsWith(header));
  if (section === undefined) throw new Error(`docs/terms.md without the section \`${header}\``);
  const found: Array<{ number: number; text: string }> = [];
  // `\r?` because on Windows the doc checkout arrives as CRLF (core.autocrlf).
  for (const line of section.split(/\r?\n/u)) {
    const match = /^(\d+)\. (.+)$/.exec(line);
    if (match !== null) found.push({ number: Number(match[1]), text: match[2]! });
  }
  return found;
}

describe("terms of use (#479)", () => {
  test("text: five English lines, versioned and identical to the owning doc, in the same order", () => {
    expect(TERMS_LINES).toHaveLength(5);
    for (const line of TERMS_LINES) expect(line.trim()).not.toBe("");
    expect(TERMS_VERSION).toMatch(/^\d+$/);
    // No network: the text lives in the repository and cannot diverge from the
    // legal-review doc. Equality (not `toContain`) so editing only the doc breaks
    // the test instead of leaving the embedded text stale with a green suite.
    expect(docTermsLines()).toEqual(TERMS_LINES.map((text, index) => ({ number: index + 1, text })));
  });

  test("first run: asks, Enter accepts and records version + ISO date (0600/0700 on POSIX)", async () => {
    const path = stateFile();
    const asked: Array<TermsAcceptance | undefined> = [];
    const decision = await ensureTermsAccepted({
      path,
      ask: (previous) => { asked.push(previous); return termsChoice(""); }, // Enter
      now: () => new Date(ISO),
    });
    expect(asked).toEqual([undefined]);
    expect(decision).toEqual({ kind: "accepted", record: { version: TERMS_VERSION, acceptedAt: ISO } });
    expect(loadTermsAcceptance(path)).toEqual({ version: TERMS_VERSION, acceptedAt: ISO });
    // The record is version + date only: no credential and no personal data.
    const raw = JSON.parse(readFileSync(path, "utf8")) as { terms: Record<string, unknown> };
    expect(Object.keys(raw.terms).sort()).toEqual(["acceptedAt", "version"]);
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    }
  });

  // `skipIf` (not `if/return`) so the skip shows in the report; on Windows the profile ACL applies.
  test.skipIf(process.platform === "win32")("pre-existing state directory is adjusted to 0700 on POSIX (best effort)", () => {
    const path = stateFile();
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755); // another module may have created $ASTRO_HOME this way
    saveTermsAcceptance({ version: TERMS_VERSION, acceptedAt: ISO }, path);
    // `mode` of mkdirSync is ignored on an existing directory: without chmod the doc's 0700 does not hold.
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("same version does not ask and the record survives a new run", async () => {
    const path = stateFile();
    await ensureTermsAccepted({ path, ask: () => true, now: () => new Date(ISO) });
    // New instance/process: re-reads from disk and never calls the interactive channel.
    const decision = await ensureTermsAccepted({
      path,
      ask: () => { throw new Error("should not ask again"); },
    });
    expect(decision).toEqual({ kind: "current", record: { version: TERMS_VERSION, acceptedAt: ISO } });
  });

  test("a new version asks again, shows the previous one and replaces the record", async () => {
    const path = stateFile();
    saveTermsAcceptance({ version: "0", acceptedAt: "2020-01-01T00:00:00.000Z" }, path);
    let previous: TermsAcceptance | undefined;
    const decision = await ensureTermsAccepted({
      path,
      now: () => new Date(ISO),
      ask: (accepted) => { previous = accepted; return true; },
    });
    expect(previous).toEqual({ version: "0", acceptedAt: "2020-01-01T00:00:00.000Z" });
    expect(decision.kind).toBe("accepted");
    expect(loadTermsAcceptance(path)).toEqual({ version: TERMS_VERSION, acceptedAt: ISO });
  });

  test("declined: nothing is written and the existing state is untouched", async () => {
    const path = stateFile();
    expect(await ensureTermsAccepted({ path, ask: () => false })).toEqual({ kind: "declined" });
    expect(existsSync(path)).toBe(false);
    // With existing state (trust), the file stays byte for byte identical.
    saveHomeState({ version: 1, trust: { folders: ["/project"] }, migrations: { providers: true, trust: true } }, path);
    const before = readFileSync(path, "utf8");
    expect(await ensureTermsAccepted({ path, ask: () => false })).toEqual({ kind: "declined" });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(loadHomeState(path).terms).toBeUndefined();
  });

  test("no interactive channel: continues without asking, without writing and deterministically", async () => {
    const path = stateFile();
    expect(await ensureTermsAccepted({ path })).toEqual({ kind: "unattended" });
    expect(await ensureTermsAccepted({ path })).toEqual({ kind: "unattended" });
    expect(existsSync(path)).toBe(false);
    expect(TERMS_UNATTENDED_NOTICE).toContain(`version ${TERMS_VERSION}`);
  });

  test("prompt and /terms: full text, only Enter accepts, a space does not, EOF declines", async () => {
    const prompt = termsPrompt();
    for (const line of TERMS_LINES) expect(prompt).toContain(line);
    expect(termsPrompt({ version: "0", acceptedAt: ISO })).toContain("version 0");
    expect(termsChoice("")).toBe(true);
    // Enter is the only acceptance: space, tab and any non-empty answer decline.
    for (const answer of [" ", "   ", "\t", "\n", "n", "y", null, undefined]) expect(termsChoice(answer)).toBe(false);

    const pending = formatTerms(undefined);
    for (const line of TERMS_LINES) expect(pending).toContain(line);
    expect(pending).toContain("not yet accepted");
    expect(formatTerms({ version: TERMS_VERSION, acceptedAt: ISO })).toContain(ISO);
  });

  test("state.json: legacy without terms stays valid; an invalid record is an error citing the path", () => {
    const path = stateFile();
    saveHomeState({ version: 1, trust: { folders: [] }, migrations: { providers: false, trust: false } }, path);
    expect(loadTermsAcceptance(path)).toBeUndefined();
    const base = { version: 1, trust: { folders: [] }, migrations: { providers: false, trust: false } };
    const invalids = [
      { ...base, terms: { version: "1" } },
      { ...base, terms: { version: "1", acceptedAt: "yesterday" } },
      { ...base, terms: { version: "", acceptedAt: ISO } },
      { ...base, terms: { version: "1", acceptedAt: ISO, user: "someone" } },
    ];
    for (const invalid of invalids) {
      writeFileSync(path, JSON.stringify(invalid));
      expect(() => loadTermsAcceptance(path)).toThrow(path);
    }
  });

  test("unwritable state: typed error citing only the path, no tmp and no blocker touched", () => {
    const root = mkdtempSync(join(tmpdir(), "astro-terms-"));
    const blocker = join(root, "home"); // a file in the place of $ASTRO_HOME
    writeFileSync(blocker, "not a directory\n");
    const path = join(blocker, "state.json");
    let thrown: unknown;
    try {
      saveHomeState({ version: 1, trust: { folders: [] }, migrations: { providers: false, trust: false } }, path);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HomeStateUnwritableError);
    const error = thrown as HomeStateUnwritableError;
    expect(error.code).toBe("state_unwritable");
    expect(error.message).toContain(blocker);
    // Without the duplicated EEXIST `code` nor mkdir jargon: only the path.
    expect(error.message).not.toMatch(/EEXIST|mkdir|file already exists/);
    // Fail-closed: nothing was created and no `.tmp` was left behind.
    expect(readFileSync(blocker, "utf8")).toBe("not a directory\n");
    expect(readdirSync(root)).toEqual(["home"]);
  });

  test("existing but unwritable state: typed error citing only the directory, no tmp (#591)", () => {
    const root = mkdtempSync(join(tmpdir(), "astro-terms-"));
    const dir = join(root, "home");
    const path = join(dir, "state.json");
    // The destination exists as a directory: the `.tmp` is written and the rename
    // fails — the path that escaped the typed error with a raw EPERM citing the `.tmp`.
    mkdirSync(path, { recursive: true });
    let thrown: unknown;
    try {
      saveHomeState({ version: 1, trust: { folders: [] }, migrations: { providers: false, trust: false } }, path);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HomeStateUnwritableError);
    const error = thrown as HomeStateUnwritableError;
    expect(error.code).toBe("state_unwritable");
    // Only the directory: neither `.tmp` (a file the user never saw) nor errno jargon.
    expect(error.message).toContain(dir);
    expect(error.message).not.toContain(".tmp");
    expect(error.message).not.toMatch(/EPERM|EACCES|EISDIR|ENOTEMPTY|EEXIST|rename|mkdir/);
    // Fail-closed: no `.tmp` left behind and the destination stays intact.
    expect(readdirSync(dir)).toEqual(["state.json"]);
    expect(statSync(path).isDirectory()).toBe(true);
  });

function reportFrame(path: string): string {
  const instance = render(createElement(ConsentScreen, { kind: "terms-report", theme: "dark", report: termsReport(path), onDecision: () => undefined }));
  try {
    return instance.lastFrame() ?? "";
  } finally {
    instance.unmount();
  }
}


  test("/terms: the command opens the report screen and renders the full text", async () => {
    expect(parseCommand("/terms")).toEqual({ kind: "terms" });
    const path = stateFile();
    const pending = await runCommand({ kind: "terms" }, {} as ChatSession, {}, { termsPath: path });
    expect(pending).toEqual({ entries: [], openTerms: true });
    const frame = reportFrame(path);
    for (const line of TERMS_LINES) expect(frame).toContain(line);
    expect(frame).toContain("not yet accepted");
    saveTermsAcceptance({ version: TERMS_VERSION, acceptedAt: ISO }, path);
    expect(reportFrame(path)).toContain(ISO);
  });

  test("/terms reports an unreadable state instead of crashing the TUI and the REPL", async () => {
    const path = stateFile();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '{"terms":');

    // TUI: the report screen shows the warning, not an exception.
    const tui = await runCommand({ kind: "terms" }, {} as ChatSession, {}, { termsPath: path });
    expect(tui.openTerms).toBe(true);
    const frame = reportFrame(path);
    for (const line of TERMS_LINES) expect(frame).toContain(line);
    expect(frame).toContain("unreadable");
    expect(frame).toContain(path);
    // The message cites the path, never the file content (I-03).
    writeFileSync(path, '{"apiKey":"unreadable-value-must-not-leak"');
    expect(reportFrame(path)).not.toContain("unreadable-value-must-not-leak");

    // A path that is not a file (home present, unreadable state) also does not crash.
    const notAFile = join(mkdtempSync(join(tmpdir(), "astro-terms-")), "state.json");
    mkdirSync(notAFile);
    expect(reportFrame(notAFile)).toContain(notAFile);

    // REPL: prints the warning and stays alive for /exit.
    const previous = process.env.ASTRO_HOME;
    process.env.ASTRO_HOME = dirname(path);
    const outputs: string[] = [];
    const lines = ["/terms", "/exit"];
    try {
      await runRepl({ close: () => {} } as unknown as ChatSession, {
        read: async () => lines.shift() ?? null,
        write: (text) => { outputs.push(text); },
      });
    } finally {
      if (previous === undefined) delete process.env.ASTRO_HOME;
      else process.env.ASTRO_HOME = previous;
    }
    expect(outputs.join("\n")).toContain("unreadable");
    expect(outputs.join("\n")).not.toContain("unreadable-value-must-not-leak");
  });
});
