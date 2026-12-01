import { expect, test } from "bun:test";
import { waitFor } from "./wait";
import { runningAsRoot } from "./posix";

test("waitFor failure names the condition and the detail on the deadline", async () => {
  let message = "";
  try {
    await waitFor(() => false, "the footer segment", 20, () => "last frame: p/m1 · ask");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("the footer segment");
  expect(message).toContain("last frame: p/m1 · ask");
});

test("runningAsRoot reads the process uid", () => {
  const original = process.getuid;
  const withUid = (uid: number): void => {
    Object.defineProperty(process, "getuid", { value: () => uid, configurable: true });
  };
  try {
    withUid(1000);
    expect(runningAsRoot()).toBe(false);
    withUid(0);
    expect(runningAsRoot()).toBe(true);
  } finally {
    if (original === undefined) delete (process as { getuid?: unknown }).getuid;
    else process.getuid = original;
  }
});