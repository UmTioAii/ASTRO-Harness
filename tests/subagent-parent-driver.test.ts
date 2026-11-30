/** Isolated serial parent turns and qualified automatic wakes (#709, Task 5 of #680). */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { OutcomeRecord, ParentDriverDeps, ParentInbox, ParentWakeAuditEvent } from "../src/subagents/delivery";
import type { SubagentResult } from "../src/subagents/types";

type TurnOptions = { marker?: string };
type DriverDeps = Omit<ParentDriverDeps<TurnOptions>, "inbox">;
type Gate<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };

function gate<T = void>(): Gate<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

async function makeDriver(deps: DriverDeps) {
  const { createParentDriver, createParentInbox } = await import("../src/subagents/delivery");
  const inbox = createParentInbox("parent");
  const driver = createParentDriver({ ...deps, inbox });
  return { driver, inbox };
}

function outcome(sessionID: string, generation: number, output = sessionID): SubagentResult {
  return { isError: false, sessionID, generation, status: "completed", truncated: false, output };
}

function record(inbox: ParentInbox, sessionID: string, generation = 1): { record: OutcomeRecord; deliver: boolean } {
  const record = inbox.register(sessionID, generation);
  const publication = inbox.settle(sessionID, generation, outcome(sessionID, generation));
  return { record, deliver: publication.deliver };
}

function wakeIDs(prompt: string): { sessionID: string; generation: number }[] {
  if (prompt === "") return [];
  return prompt.split("\n").map((line) => {
    const parsed = JSON.parse(line.slice("<background-result>".length, -"</background-result>".length)) as { sessionID: string; generation: number };
    return { sessionID: parsed.sessionID, generation: parsed.generation };
  });
}

describe("ParentDriver serial user and synthetic turns (#709)", () => {
  test("user FIFO and options win over notifications arriving during a user turn", async () => {
    const first = gate();
    const calls: string[] = [];
    const options: (TurnOptions | undefined)[] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: (prompt, opts) => {
        calls.push(`user:${prompt}`);
        options.push(opts);
        return prompt === "u1" ? first.promise : undefined;
      },
      submitSynthetic: (prompt) => { calls.push(`wake:${wakeIDs(prompt).map((row) => row.sessionID).join(",")}`); },
    });
    const firstOptions = { marker: "forward-me" };
    const p1 = driver.submitUser("u1", firstOptions);
    await flush();
    const p2 = driver.submitUser("u2");
    const p3 = driver.submitUser("u3");
    const notification = record(inbox, "child", 1);
    driver.enqueue(notification.record);
    await flush();
    expect(calls).toEqual(["user:u1"]);
    first.resolve();
    await Promise.all([p1, p2, p3]);
    await driver.pump();
    expect(calls).toEqual(["user:u1", "user:u2", "user:u3", "wake:child"]);
    expect(options).toEqual([firstOptions, undefined, undefined]);
    expect(notification.record.state).toBe("delivered");
  });

  test("a wake snapshot never changes in flight and users precede the next coalesced generation", async () => {
    const wake = gate();
    const calls: string[] = [];
    const prompts: string[] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: (prompt) => { calls.push(`user:${prompt}`); },
      submitSynthetic: (prompt) => {
        prompts.push(prompt);
        calls.push(`wake:${wakeIDs(prompt).map((row) => `${row.sessionID}#${row.generation}`).join(",")}`);
        return prompts.length === 1 ? wake.promise : undefined;
      },
    });
    const first = record(inbox, "child", 1);
    driver.enqueue(first.record);
    await flush();
    const inFlight = prompts[0]!;
    const p1 = driver.submitUser("u1");
    const p2 = driver.submitUser("u2");
    const second = record(inbox, "child", 2);
    driver.enqueue(second.record);
    expect(prompts).toEqual([inFlight]);
    expect(inFlight).not.toContain('"generation":2');
    expect(first.record.state).toBe("inbox-claimed");
    wake.resolve();
    await Promise.all([p1, p2]);
    await driver.pump();
    expect(calls).toEqual(["wake:child#1", "user:u1", "user:u2", "wake:child#2"]);
    expect(prompts[0]).toBe(inFlight);
    expect(first.record.state).toBe("delivered");
    expect(second.record.state).toBe("delivered");
  });

  test("a reentrant pump shares the active drain and never starts a concurrent parent turn", async () => {
    let active = 0;
    let maximum = 0;
    let attempts = 0;
    let nested: Promise<void> | undefined;
    let second!: OutcomeRecord;
    const { driver, inbox } = await makeDriver({
      submitUser: () => {},
      submitSynthetic: () => {
        attempts += 1;
        active += 1;
        maximum = Math.max(maximum, active);
        if (attempts === 1) {
          second = record(inbox, "second", 1).record;
          driver.enqueue(second);
          nested = driver.pump();
        }
        active -= 1;
      },
    });
    const first = record(inbox, "first", 1);
    driver.enqueue(first.record);
    const outer = driver.pump();
    await outer;
    expect(nested).toBe(outer);
    expect(maximum).toBe(1);
    expect(attempts).toBe(2);
    expect(first.record.state).toBe("delivered");
    expect(second.state).toBe("delivered");
  });

  test("synchronous throws, rejections and aborts resolve their callers and never stop later work", async () => {
    const calls: string[] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: (prompt) => {
        calls.push(`user:${prompt}`);
        if (prompt === "throw") throw new Error("sync failure");
        if (prompt === "reject") return Promise.reject(new Error("async failure"));
        if (prompt === "abort") return Promise.reject(new DOMException("cancelled", "AbortError"));
        return undefined;
      },
      submitSynthetic: () => { calls.push("wake"); },
    });
    const results = [driver.submitUser("throw"), driver.submitUser("reject"), driver.submitUser("abort"), driver.submitUser("alive")];
    const notification = record(inbox, "child", 1);
    driver.enqueue(notification.record);
    const settled = await Promise.allSettled(results);
    await driver.pump();
    expect(settled.map((row) => row.status)).toEqual(["rejected", "rejected", "rejected", "fulfilled"]);
    expect(calls).toEqual(["user:throw", "user:reject", "user:abort", "user:alive", "wake"]);
    expect(notification.record.state).toBe("delivered");
  });

  test("failed wakes block passive activity until one explicit call qualifies an at-least-once retry", async () => {
    const retry = gate();
    const prompts: string[] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: () => {},
      submitSynthetic: (prompt) => {
        prompts.push(prompt);
        if (prompts.length === 1) throw Object.assign(new Error("max turns canary"), { code: "max_turns" });
        return retry.promise;
      },
    });
    const failed = record(inbox, "failed-child", 1);
    driver.enqueue(failed.record);
    await driver.pump();
    await flush();
    expect(prompts).toHaveLength(1);
    expect(failed.record.state).toBe("deferred");
    expect(failed.record.deferredReason).toBe("wake-failed");

    const passive = record(inbox, "passive-child", 1);
    driver.enqueue(passive.record);
    await driver.pump();
    expect(prompts).toHaveLength(1);
    expect(passive.record.state).toBe("inbox-claimed");

    driver.noteSubagentCall();
    const pumping = driver.pump();
    await flush();
    expect(prompts).toHaveLength(2);
    expect(failed.record.state).toBe("inbox-claimed");
    expect(passive.record.state).toBe("inbox-claimed");
    retry.resolve();
    await pumping;
    expect(wakeIDs(prompts[0]!)).toEqual([{ sessionID: "failed-child", generation: 1 }]);
    expect(wakeIDs(prompts[1]!)).toEqual([
      { sessionID: "failed-child", generation: 1 },
      { sessionID: "passive-child", generation: 1 },
    ]);
    expect(failed.record.state).toBe("delivered");
    expect(passive.record.state).toBe("delivered");
    await driver.pump();
    expect(prompts).toHaveLength(2);
  });

  test("events during a failed wake do not qualify it; a later user prompt runs before its retry", async () => {
    const failure = gate();
    const calls: string[] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: (prompt) => { calls.push(`user:${prompt}`); },
      submitSynthetic: () => {
        calls.push("wake");
        return calls.filter((call) => call === "wake").length === 1 ? failure.promise : undefined;
      },
    });
    const notification = record(inbox, "child", 1);
    driver.enqueue(notification.record);
    await flush();
    driver.noteSubagentCall();
    const during = driver.submitUser("during-wake");
    failure.reject(Object.assign(new Error("budget canary"), { code: "budget_exceeded" }));
    await during;
    await driver.pump();
    expect(calls).toEqual(["wake", "user:during-wake"]);
    expect(notification.record.state).toBe("deferred");

    await driver.submitUser("after-failure");
    await driver.pump();
    expect(calls).toEqual(["wake", "user:during-wake", "user:after-failure", "wake"]);
    expect(notification.record.state).toBe("delivered");
  });

  test("a full ready inbox cannot strand the failed record behind newly arrived work", async () => {
    const batches: string[][] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: () => {},
      submitSynthetic: (prompt) => {
        const ids = wakeIDs(prompt).map((row) => row.sessionID);
        batches.push(ids);
        if (batches.length === 1) throw Object.assign(new Error("first wake failed"), { code: "failed" });
      },
    });
    const failed = record(inbox, "failed-first", 1);
    driver.enqueue(failed.record);
    await driver.pump();
    expect(failed.record.state).toBe("deferred");
    const passive = Array.from({ length: 32 }, (_, index) => record(inbox, `passive-${index}`, 1));
    for (const item of passive) driver.enqueue(item.record);
    driver.noteSubagentCall();
    await driver.pump();
    expect(batches).toHaveLength(3);
    expect(batches[2]).toEqual(["failed-first"]);
    expect(failed.record.state).toBe("delivered");
    expect(passive.every((item) => item.record.state === "delivered")).toBe(true);
  });

  test("overflow rearms without a prompt as soon as a successful batch releases capacity", async () => {
    const batches: number[] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: () => { throw new Error("no user turn expected"); },
      submitSynthetic: (prompt) => { batches.push(wakeIDs(prompt).length); },
    });
    const records = Array.from({ length: 33 }, (_, index) => record(inbox, `child-${index}`, 1));
    for (const item of records) if (item.deliver) driver.enqueue(item.record);
    await driver.pump();
    expect(batches).toEqual([32, 1]);
    expect(records.every((item) => item.record.state === "delivered")).toBe(true);
  });
});

describe("ParentDriver wake audit and parent-turn failures (#709)", () => {
  test("maxTurns, budget, permission and abort failures require qualification and audit hashes only", async () => {
    const attempts: string[] = [];
    const audits: ParentWakeAuditEvent[] = [];
    const failures = ["max_turns", "budget_exceeded", "permission_denied", "aborted"] as const;
    const { driver, inbox } = await makeDriver({
      submitUser: () => {},
      submitSynthetic: (prompt) => {
        attempts.push(prompt);
        const failure = failures[attempts.length - 1];
        if (failure !== undefined) {
          const error = Object.assign(new Error(`SECRET_WAKE_ERROR_CANARY ${failure}`), {
            code: failure,
            name: failure === "aborted" ? "AbortError" : "TurnError",
          });
          throw error;
        }
      },
      audit: (event) => { audits.push(event); },
    });
    const notification = record(inbox, "child", 7);
    driver.enqueue(notification.record);
    for (const code of failures) {
      await driver.pump();
      expect(attempts).toHaveLength(audits.filter((event) => event.status === "started").length);
      expect(notification.record.state).toBe("deferred");
      expect(audits.at(-1)).toMatchObject({ status: "deferred", code });
      await driver.pump();
      expect(attempts).toHaveLength(audits.filter((event) => event.status === "started").length);
      driver.noteSubagentCall();
    }
    await driver.pump();
    expect(attempts).toHaveLength(5);
    expect(notification.record.state).toBe("delivered");
    expect(audits).toHaveLength(10);
    expect(audits.filter((event) => event.status === "started").map((event) => event.attempt)).toEqual([1, 2, 3, 4, 5]);
    expect(audits.at(-1)).toMatchObject({ status: "delivered", attempt: 5, parentSessionID: "parent" });
    for (const [index, event] of audits.filter((event) => event.status === "started").entries()) {
      expect(event.hash).toBe(sha256(attempts[index]!));
      expect(event.outcomes).toEqual([{ sessionID: "child", generation: 7 }]);
    }
    const auditText = JSON.stringify(audits);
    expect(auditText).not.toContain("SECRET_WAKE_ERROR_CANARY");
    expect(auditText).not.toContain("<background-result>");
    expect(auditText).not.toContain(attempts[0]!);
  });
});

describe("ParentDriver review regressions (#709)", () => {
  test("user failures reject with closed static errors without retaining provider or prompt canaries", async () => {
    const secret = ["s", "k", "-"].join("") + "live-user-review-0123456789abcdef";
    const canaries = ["PROMPT_FRAGMENT_CANARY", "PROVIDER_TEXT_CANARY", secret];
    const original = Object.assign(new Error(canaries.join(" ")), {
      code: "budget_exceeded",
      prompt: canaries[0],
      provider: canaries[1],
    });
    const { driver } = await makeDriver({
      submitUser: (prompt) => {
        if (prompt === "raw") throw original;
        if (prompt === "abort") throw Object.assign(new Error(canaries.join(" ")), { name: "AbortError" });
        throw { get code(): never { throw new Error(canaries.join(" ")); } };
      },
      submitSynthetic: () => {},
    });
    const settled = await Promise.allSettled([
      driver.submitUser("raw"),
      driver.submitUser("abort"),
      driver.submitUser("hostile"),
    ]);
    const reasons = settled.map((row) => row.status === "rejected" ? row.reason : undefined);
    expect(reasons.map((reason) => ({
      name: (reason as { name?: unknown })?.name,
      code: (reason as { code?: unknown })?.code,
      message: (reason as { message?: unknown })?.message,
    }))).toEqual([
      { name: "ParentDriverError", code: "budget_exceeded", message: "parent turn failed: budget_exceeded" },
      { name: "ParentDriverError", code: "aborted", message: "parent turn aborted" },
      { name: "ParentDriverError", code: "failed", message: "parent turn failed" },
    ]);
    expect(reasons[0]).not.toBe(original);
    expect(reasons[0]).not.toHaveProperty("cause");
    expect(reasons[0]).not.toHaveProperty("prompt");
    expect(reasons[0]).not.toHaveProperty("provider");
    for (const reason of reasons) {
      const properties = Object.getOwnPropertyNames(reason as object)
        .map((name) => String((reason as Record<string, unknown>)[name])).join("\n");
      const exposed = `${String(reason)}\n${JSON.stringify(reason)}\n${properties}`;
      for (const canary of canaries) expect(exposed).not.toContain(canary);
    }
  });

  test("a throwing wake-error accessor still produces a closed audit pair and no rejection", async () => {
    const canary = "THROWING_WAKE_CODE_ACCESSOR_CANARY";
    const audits: ParentWakeAuditEvent[] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: () => {},
      submitSynthetic: () => {
        throw { get code(): never { throw new Error(canary); } };
      },
      audit: (event) => { audits.push(event); },
    });
    const notification = record(inbox, "child", 1);
    driver.enqueue(notification.record);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    let caught: unknown;
    try {
      try { await driver.pump(); } catch (error) { caught = error; }
      await flush();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect({
      caught: caught === undefined ? undefined : String(caught),
      unhandled: unhandled.map((reason) => String(reason)),
      auditStatuses: audits.map((event) => event.status),
      auditCode: audits.at(-1)?.code,
      state: notification.record.state,
    }).toEqual({
      caught: undefined,
      unhandled: [],
      auditStatuses: ["started", "deferred"],
      auditCode: "failed",
      state: "deferred",
    });
  });

  test("qualified wake-failed records precede continuously replenished overflow", async () => {
    const batches: { sessionID: string; generation: number }[][] = [];
    let emitOverflow = (): void => {};
    const { driver, inbox } = await makeDriver({
      submitUser: () => {},
      submitSynthetic: (prompt) => {
        batches.push(wakeIDs(prompt));
        if (batches.length === 1) throw Object.assign(new Error("first wake failed"), { code: "failed" });
        if (batches.length <= 4) emitOverflow();
      },
    });
    const failed = record(inbox, "failed-first", 1);
    driver.enqueue(failed.record);
    await driver.pump();
    for (let index = 0; index < 64; index += 1) {
      const item = record(inbox, `passive-${index}`, 1);
      if (item.deliver) driver.enqueue(item.record);
    }
    let next = 64;
    emitOverflow = () => {
      for (let index = 0; index < 32; index += 1) {
        const item = record(inbox, `passive-${next}`, 1);
        next += 1;
        if (item.deliver) driver.enqueue(item.record);
      }
    };
    driver.noteSubagentCall();
    await driver.pump();
    expect(batches.length).toBeGreaterThanOrEqual(3);
    expect(batches[2]?.some((row) => row.sessionID === "failed-first")).toBe(true);
    expect(failed.record.state).toBe("delivered");
  });

  test("foreign, stale, forged and delivered records cannot wake or duplicate delivery", async () => {
    const prompts: string[] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: () => {},
      submitSynthetic: (prompt) => { prompts.push(prompt); },
    });
    const { createParentInbox } = await import("../src/subagents/delivery");
    const foreign = record(await createParentInbox("foreign"), "foreign", 1).record;
    const stale = record(await createParentInbox("parent"), "stale", 1).record;
    const forgedSource = record(inbox, "forged", 1).record;
    const forged = { ...forgedSource } as OutcomeRecord;
    const delivered = record(inbox, "already-delivered", 1).record;
    inbox.delivered(delivered);
    const valid = record(inbox, "valid", 1).record;
    for (const item of [foreign, stale, forged, delivered, valid, valid]) driver.enqueue(item);
    await driver.pump();
    expect(prompts).toHaveLength(1);
    expect(wakeIDs(prompts[0]!)).toEqual([{ sessionID: "valid", generation: 1 }]);
    expect(valid.state).toBe("delivered");
    expect(foreign.state).toBe("inbox-claimed");
    expect(stale.state).toBe("inbox-claimed");
    expect(forgedSource.state).toBe("inbox-claimed");
  });

  test("a throwing audit callback preserves delivery and the sanitized audit content", async () => {
    const canary = "AUDIT_CALLBACK_CANARY";
    const audits: ParentWakeAuditEvent[] = [];
    const { driver, inbox } = await makeDriver({
      submitUser: () => {},
      submitSynthetic: () => {},
      audit: (event) => {
        audits.push(event);
        throw new Error(canary);
      },
    });
    const notification = record(inbox, "child", 3);
    driver.enqueue(notification.record);
    await driver.pump();
    expect(notification.record.state).toBe("delivered");
    expect(audits.map((event) => event.status)).toEqual(["started", "delivered"]);
    expect(audits[1]).toMatchObject({ outcomes: [{ sessionID: "child", generation: 3 }] });
    expect(JSON.stringify(audits)).not.toContain(canary);
  });
});
