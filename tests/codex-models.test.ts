import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCallProfile, type EffortLevel } from "../src/call-profile";
import { modelFacts, type ModelId, type ModelModality } from "../src/models/catalog";
import { overrideNotes } from "../src/models/overrides";
import { priceLabel } from "../src/pricing";
import { CodexOAuthProvider } from "../src/providers/codex-oauth";
import { CODEX_EFFORT_MAP, CODEX_MODELS } from "../src/providers/codex/codex_models";
import { effectiveCard, type ProviderModel } from "../src/providers/seed";
import { isKnownTag, type Tag } from "../src/tags";
import { ProviderError, type ProviderAttempt } from "../src/providers/types";

/**
 * Codex OAuth preset cards (#754): the seven models confirmed for the
 * ChatGPT-login path on 2026-12-01, plus gpt-5.5 marked deprecated because the
 * OAuth path retired it on 2026-10-14. Effort labels use the ASTRO scale:
 * low=0, medium=1, high=2, xhigh=3, max=4; `ultra` is Codex's subagent
 * delegation mode, not a wire effort value, and stays out of the card.
 */
const CARDS: readonly {
  ref: ModelId;
  context: number;
  efforts: readonly EffortLevel[];
  price: readonly [number, number];
  reasoningOffAllowed: boolean;
  tags: readonly Tag[];
}[] = [
  { ref: "gpt-6.2-astra", context: 272_000, efforts: ["0", "1", "2", "3", "4"], price: [8, 40], reasoningOffAllowed: false, tags: ["writing-code", "tools", "reasoning", "long-context"] },
  { ref: "gpt-6.2-sol", context: 500_000, efforts: ["0", "1", "2", "3", "4"], price: [2, 10], reasoningOffAllowed: false, tags: ["writing-code", "tools", "reasoning", "long-context"] },
  { ref: "gpt-6-astra", context: 272_000, efforts: ["0", "1", "2", "3", "4"], price: [10, 50], reasoningOffAllowed: false, tags: ["writing-code", "tools", "reasoning", "long-context"] },
  { ref: "gpt-6.1-sol", context: 500_000, efforts: ["0", "1", "2", "3", "4"], price: [2, 10], reasoningOffAllowed: false, tags: ["writing-code", "tools", "reasoning", "long-context"] },
  { ref: "gpt-6.1-terra", context: 500_000, efforts: ["0", "1", "2", "3", "4"], price: [1, 5], reasoningOffAllowed: true, tags: ["writing-code", "tools", "reasoning", "long-context"] },
  { ref: "gpt-6-sol", context: 272_000, efforts: ["0", "1", "2", "3", "4"], price: [2, 10], reasoningOffAllowed: true, tags: ["writing-code", "tools", "reasoning", "long-context"] },
  { ref: "gpt-6-luna", context: 272_000, efforts: ["0", "1", "2", "3", "4"], price: [0.1, 0.5], reasoningOffAllowed: true, tags: ["writing-code", "tools", "reasoning", "long-context", "fast"] },
];

const MODALITIES: readonly ModelModality[] = ["text", "image"];



function offer(ref: string): ProviderModel {
  const found = CODEX_MODELS.find((model) => model.ref === ref);
  if (found === undefined) throw new Error(`offer missing: ${ref}`);
  return found;
}

describe("Codex OAuth preset cards (#754)", () => {
  test("the preset offers the seven confirmed models plus gpt-5.5 last and deprecated", () => {
    const refs = CODEX_MODELS.map((model) => model.ref);
    for (const card of CARDS) expect(refs).toContain(card.ref);
    expect(refs).toHaveLength(8);
    // The wizard/setup picks the first offer, so it must never be the retired one.
    expect(refs[0]).toBe("gpt-6.2-astra");
    expect(refs.at(-1)).toBe("gpt-5.5");
    expect(effectiveCard(offer("gpt-6.2-astra")).status).toBe("active");
    const retired = effectiveCard(offer("gpt-5.5"));
    expect(retired.status).toBe("deprecated");
    expect(retired.retiredAt).toBe("2026-10-14");
    expect(retired.replacement).toBe("gpt-6.2-astra");
    expect(retired.callMethod).toBe("responses");
  });

  test("each card carries the confirmed window, levels, modalities and tags", () => {
    for (const card of CARDS) {
      const facts = modelFacts(card.ref);
      expect(facts.context).toBe(card.context);
      expect(facts.maxOutput).toBe(128_000);
      expect(facts.reasoning).toBe(true);
      expect(facts.tools).toBe(true);
      expect(facts.efforts).toEqual([...card.efforts]);
      expect(facts.reasoningOffAllowed).toBe(card.reasoningOffAllowed);
      expect(facts.modalities.input).toEqual([...MODALITIES]);
      expect(facts.modalities.output).toEqual(["text"]);
      expect(facts.tags).toEqual([...card.tags]);
      for (const tag of facts.tags) expect(isKnownTag(tag)).toBe(true); // I-21
    }
  });

  test("gpt-5.5 keeps the retired OAuth facts and has no max level", () => {
    const facts = modelFacts("gpt-5.5");
    expect(facts.context).toBe(272_000);
    expect(facts.maxOutput).toBe(128_000);
    expect(facts.efforts).toEqual(["0", "1", "2", "3"]);
    expect(facts.reasoningOffAllowed).toBe(true);
  });

  test("each offer carries a sourced, verified price", () => {
    for (const card of CARDS) {
      const model = offer(card.ref);
      expect(model.free).toBe(false);
      expect(model.price).not.toBeNull();
      expect(model.price!.inputPerM).toBe(card.price[0]);
      expect(model.price!.outputPerM).toBe(card.price[1]);
      expect(model.price!.fonte).toMatch(/^https:\/\/learn\.chatgpt\.com\//);
      expect(model.price!.verificado).toBe(true);
      expect(priceLabel(card.ref, model.price!)).toContain("in");
    }
    const retired = offer("gpt-5.5");
    expect(retired.price!.inputPerM).toBe(5);
    expect(retired.price!.outputPerM).toBe(30);
  });

  test("the preset map round-trips every documented label to the wire value", () => {
    const call = { effort: { param: "reasoning.effort", map: { ...CODEX_EFFORT_MAP } } };
    for (const card of CARDS) {
      for (const level of card.efforts) {
        const applied = resolveCallProfile(call, { lvl: Number(level) });
        expect(applied.lvl).toBe(Number(level));
        expect(applied.effort).toBe(CODEX_EFFORT_MAP[level]);
      }
    }
    // Five slots exactly; ultra is a Codex subagent mode, not a wire effort value.
    expect(Object.keys(CODEX_EFFORT_MAP)).toEqual(["0", "1", "2", "3", "4"]);
    expect(new Set(Object.values(CODEX_EFFORT_MAP))).not.toContain("ultra");
  });

  test("a model that rejects none fails closed before any request when reasoning is disabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "astro-codex-none-"));
    let fetched = false;
    const provider = new CodexOAuthProvider({
      credentialsPath: join(dir, "missing-auth.json"),
      reasoningOffAllowed: false,
      call: { thinking: { mode: "toggle", param: "thinking.type", on: "enabled", off: "disabled" } },
      fetchFn: async () => {
        fetched = true;
        throw new Error("network must not be reached");
      },
    });
    const result = provider.complete({
      model: "gpt-6.2-astra",
      messages: [{ role: "user", content: "hi" }],
      call: { thinking: "off" },
    });
    await expect(result).rejects.toBeInstanceOf(ProviderError);
    await expect(result).rejects.toMatchObject({ errClass: "invalid_request" });
    await expect(result).rejects.toThrow(/gpt-6\.2-astra.*reasoning.*disabled/);
    expect(fetched).toBe(false);
  });

  test("the none rejection also covers the effort map and records the audit attempt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "astro-codex-none-"));
    let fetched = false;
    const attempts: ProviderAttempt[] = [];
    const provider = new CodexOAuthProvider({
      credentialsPath: join(dir, "missing-auth.json"),
      reasoningOffAllowed: false,
      call: {
        effort: {
          param: "reasoning.effort",
          map: { "0": "none", "1": "low", "2": "medium", "3": "high", "4": "xhigh" },
        },
      },
      onAttempt: (attempt) => attempts.push(attempt),
      fetchFn: async () => {
        fetched = true;
        throw new Error("network must not be reached");
      },
    });
    const result = provider.complete({
      model: "gpt-6.2-astra",
      messages: [{ role: "user", content: "hi" }],
      call: { lvl: 0 },
    });
    await expect(result).rejects.toBeInstanceOf(ProviderError);
    await expect(result).rejects.toMatchObject({ errClass: "invalid_request" });
    await expect(result).rejects.toThrow(/gpt-6\.2-astra.*none/);
    expect(fetched).toBe(false);
    expect(attempts).toEqual([
      { attempt: 1, durationMs: expect.any(Number), outcome: "error", errorClass: "invalid_request" },
    ]);
  });

  test("a model that accepts none keeps the toggle path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "astro-codex-none-"));
    const provider = new CodexOAuthProvider({
      credentialsPath: join(dir, "missing-auth.json"),
      reasoningOffAllowed: true,
      call: { thinking: { mode: "toggle", param: "thinking.type", on: "enabled", off: "disabled" } },
    });
    // Past the guard, the missing credential file is the next failure; the
    // point is that it is not the off-path rejection.
    const result = provider.complete({
      model: "gpt-6-sol",
      messages: [{ role: "user", content: "hi" }],
      call: { thinking: "off" },
    });
    await expect(result).rejects.not.toThrow(/reasoning.*disabled/);
  });

  test("a provider override that removes the off path is visible in the override notes", () => {
    const card = effectiveCard({
      ref: "gpt-6-sol",
      price: null,
      free: false,
      overrides: { reasoningOffAllowed: false },
    });
    const note = overrideNotes(card).find((item) => item.field === "reasoningOff");
    expect(note).toEqual({ field: "reasoningOff", effective: "false", catalog: "true" });
  });
});
