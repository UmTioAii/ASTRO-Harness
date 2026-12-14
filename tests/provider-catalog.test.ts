import { expect, test } from "bun:test";
import { PROVIDER_CATALOG, catalogEntry, composeEntry } from "../src/providers/catalog";
import type { ProviderAdapterSeed } from "../src/providers/seed";
import { validateProfileStore } from "../src/providers/profiles";

const asProfile = (entry: (typeof PROVIDER_CATALOG)[number]) => ({
  id: entry.key,
  name: entry.name,
  kind: entry.kind,
  ...(entry.baseUrl === undefined ? {} : { baseUrl: entry.baseUrl }),
  ...(entry.credentialRef === undefined ? {} : { credentialRef: entry.credentialRef }),
  ...(entry.credentialsPath === undefined ? {} : { credentialsPath: entry.credentialsPath }),
  models: entry.models,
});

test("catalog has the four expected entries", () => {
  expect(PROVIDER_CATALOG.map((entry) => entry.key)).toEqual([
    "nvidia", "codex", "openrouter", "openai-compatible",
  ]);
});

test("openai-compatible template fixes neither endpoint nor key", () => {
  const entry = catalogEntry("openai-compatible");
  expect(entry?.baseUrl).toBeUndefined();
  expect(entry?.credentialRef).toBeUndefined();
  expect(entry?.models).toEqual([]);
});

test("every entry is a valid profile", () => {
  for (const entry of PROVIDER_CATALOG) {
    if (entry.models.length === 0) continue;
    const store = validateProfileStore({ version: 1, profiles: [asProfile(entry)] });
    expect(store.profiles[0]!.models.length).toBeGreaterThan(0);
  }
});

test("entries have models with positive context", () => {
  for (const entry of PROVIDER_CATALOG) {
    for (const model of entry.models) {
      expect(model.context).toBeGreaterThan(0);
    }
  }
});

test("codex uses credentialsPath and no key", () => {
  const codex = catalogEntry("codex");
  expect(codex?.credentialsPath).toBe("~/.codex/auth.json");
  expect(codex?.credentialRef).toBeUndefined();
});

test("every entry declares its own quotaDomain", () => {
  for (const entry of PROVIDER_CATALOG) {
    expect(entry.quotaDomain).toBe(entry.key);
  }
});

test("lookups by unknown key return undefined", () => {
  expect(catalogEntry("does-not-exist")).toBeUndefined();
});

test("catalogEntry returns an isolated copy, so a caller cannot corrupt the seed (#949)", () => {
  const first = catalogEntry("nvidia")!;
  const card = first.cards[0]!;
  (card.tags as string[]).push("leak");
  first.models[0]!.tags.push("leak");
  const priced = first.cards.find((entry) => entry.price !== null);
  const originalPrice = priced?.price?.inputPerM;
  if (priced?.price !== null && priced?.price !== undefined) priced.price.inputPerM = (originalPrice ?? 0) + 99;

  const second = catalogEntry("nvidia")!;
  expect(second.cards[0]!.tags).not.toContain("leak");
  expect(second.models[0]!.tags).not.toContain("leak");
  const pricedAgain = second.cards.find((entry) => entry.price !== null);
  expect(pricedAgain?.price?.inputPerM).toBe(originalPrice);
  expect(second.cards[0]).not.toBe(card);
});

test("catalogEntry copies efforts and modalities too (#949)", () => {
  const first = catalogEntry("codex")!;
  const card = first.cards.find((entry) => entry.efforts.length > 0)!;
  const originalEfforts = [...card.efforts];
  const originalInput = [...card.modalities.input];
  (card.efforts as unknown as string[]).push("5");
  (card.modalities.input as unknown as string[]).push("video");

  const second = catalogEntry("codex")!;
  const again = second.cards.find((entry) => entry.id === card.id)!;
  expect(again.efforts).toEqual(originalEfforts);
  expect(again.modalities.input).toEqual(originalInput);
});

test("composeEntry freezes override error instances so a caller cannot corrupt the seed (#955)", () => {
  const seed: ProviderAdapterSeed = {
    key: "test",
    name: "Test",
    kind: "openai-compat",
    models: [
      // context 0 is a malformed override: composeEntry records it as an
      // overrideErrors entry instead of a card (#625).
      { ref: "nvidia/nemotron-3-ultra-550b-a55b", price: null, free: false, overrides: { context: 0 } },
    ],
  };
  const entry = composeEntry(seed);
  expect(entry.overrideErrors?.length).toBe(1);
  const err = entry.overrideErrors![0]!;
  const messageBefore = err.message;

  expect(Object.isFrozen(err)).toBe(true);
  expect(Object.isFrozen(entry.overrideErrors)).toBe(true);
  // Modules are strict mode: writing a frozen property throws instead of
  // silently corrupting what `astro doctor` would report.
  expect(() => {
    (err as { message: string }).message = "tampered";
  }).toThrow(TypeError);
  expect(err.message).toBe(messageBefore);

  // The copy returned by catalogEntry shares the frozen instances safely.
  const again = composeEntry(seed).overrideErrors![0]!;
  expect(Object.isFrozen(again)).toBe(true);
});
