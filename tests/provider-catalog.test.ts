import { expect, test } from "bun:test";
import { PROVIDER_CATALOG, catalogEntry } from "../src/providers/catalog";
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

test("catálogo tem as quatro entradas esperadas", () => {
  expect(PROVIDER_CATALOG.map((entry) => entry.key)).toEqual([
    "nvidia", "codex", "openrouter", "openai-compatible",
  ]);
});

test("template openai-compatible não fixa endpoint nem chave", () => {
  const entry = catalogEntry("openai-compatible");
  expect(entry?.baseUrl).toBeUndefined();
  expect(entry?.credentialRef).toBeUndefined();
  expect(entry?.models).toEqual([]);
});

test("cada entrada é um perfil válido", () => {
  for (const entry of PROVIDER_CATALOG) {
    if (entry.models.length === 0) continue;
    const store = validateProfileStore({ version: 1, profiles: [asProfile(entry)] });
    expect(store.profiles[0]!.models.length).toBeGreaterThan(0);
  }
});

test("entradas têm modelos com contexto positivo", () => {
  for (const entry of PROVIDER_CATALOG) {
    for (const model of entry.models) {
      expect(model.context).toBeGreaterThan(0);
    }
  }
});

test("codex usa credentialsPath e nenhuma chave", () => {
  const codex = catalogEntry("codex");
  expect(codex?.credentialsPath).toBe("~/.codex/auth.json");
  expect(codex?.credentialRef).toBeUndefined();
});

test("cada entrada declara o próprio quotaDomain", () => {
  for (const entry of PROVIDER_CATALOG) {
    expect(entry.quotaDomain).toBe(entry.key);
  }
});

test("buscas por chave inexistente retornam undefined", () => {
  expect(catalogEntry("nao-existe")).toBeUndefined();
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
