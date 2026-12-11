import { describe, expect, test } from "bun:test";
import { mergeAvailableModels, type ConfigModelFacts } from "../src/models/availability";
import { catalogEntry } from "../src/providers/catalog";

const nvidia = catalogEntry("nvidia");
const codex = catalogEntry("codex");
if (nvidia === undefined || codex === undefined) throw new Error("catalog seed missing");

const ULTRA = "nvidia/nemotron-3-ultra-550b-a55b";

/** A config row as the session exposes it: the merge derives `provider/id`. */
function row(provider: string, id: string, extra: Partial<ConfigModelFacts> = {}): ConfigModelFacts {
  return { ref: `${provider}/${id}`, provider, id, tags: [], context: 8192, status: "active", ...extra };
}

describe("available model merge (#921)", () => {
  test("one row per provider/id, with config > catalog > discovered", () => {
    const merged = mergeAvailableModels({
      config: [
        row("nvidia", "custom-model", {
          tags: ["writing-code"],
          context: 32_768,
          price: { inputPerM: 1, outputPerM: 2, fonte: "manual", verificado: true },
        }),
      ],
      catalog: [nvidia],
      catalogProviders: ["nvidia"],
      discovered: [
        {
          provider: "nvidia",
          models: [{ id: "extra-model", context: 4096 }, { id: "custom-model" }, { id: ULTRA }],
        },
        { provider: "zeta", models: [{ id: "z1" }] },
      ],
    });

    expect(new Set(merged.map((model) => model.ref)).size).toBe(merged.length);
    const byRef = new Map(merged.map((model) => [model.ref, model]));

    expect(byRef.get("nvidia/custom-model")).toMatchObject({
      source: "config",
      context: 32_768,
      tags: ["writing-code"],
      status: "active",
      price: { inputPerM: 1, outputPerM: 2, fonte: "manual", verificado: true },
    });

    const ultra = byRef.get(`nvidia/${ULTRA}`)!;
    expect(ultra).toMatchObject({
      source: "catalog",
      context: 1_048_576,
      tags: ["reasoning", "long-context"],
      tools: false,
      status: "active",
    });
    expect(ultra.price).toBeUndefined(); // n/d, never zero

    expect(byRef.get("nvidia/extra-model")).toMatchObject({
      source: "discovered",
      context: 4096,
      tags: [],
      tools: false,
      status: "active",
    });
    expect(byRef.get("zeta/z1")).toMatchObject({ source: "discovered", context: 8192, tags: [] });
  });

  test("a discovered id falls back to a conservative context", () => {
    const merged = mergeAvailableModels({
      config: [],
      catalog: [],
      catalogProviders: [],
      discovered: [{ provider: "p", models: [{ id: "unknown" }] }],
    });

    expect(merged).toEqual([
      {
        ref: "p/unknown",
        provider: "p",
        id: "unknown",
        tags: [],
        context: 8192,
        status: "active",
        source: "discovered",
        tools: false,
      },
    ]);
  });

  test("a discovered provider brings its eligible catalog cards", () => {
    const merged = mergeAvailableModels({
      config: [],
      catalog: [nvidia],
      catalogProviders: ["nvidia"],
      discovered: [{ provider: "nvidia", models: [{ id: "fresh" }] }],
    });

    const refs = merged.map((model) => model.ref);
    expect(refs).toContain(`nvidia/${ULTRA}`);
    expect(refs).toContain("nvidia/fresh");
    expect(refs.every((ref) => ref.startsWith("nvidia/"))).toBe(true);
  });

  test("a catalog provider outside the eligible set stays out", () => {
    const merged = mergeAvailableModels({
      config: [],
      catalog: [nvidia, codex],
      catalogProviders: [],
      discovered: [{ provider: "other", models: [{ id: "x" }] }],
    });

    expect(merged.map((model) => model.provider)).toEqual(["other"]);
  });

  test("inactive catalog cards stay out", () => {
    const merged = mergeAvailableModels({
      config: [],
      catalog: [codex],
      catalogProviders: ["codex"],
      discovered: [{ provider: "codex", models: [] }],
    });

    expect(merged.some((model) => model.id === "gpt-5.5")).toBe(false);
    expect(merged.length).toBeGreaterThan(0);
  });

  test("a discovered id for a card the catalog retired stays out", () => {
    const merged = mergeAvailableModels({
      config: [],
      catalog: [codex],
      catalogProviders: ["codex"],
      discovered: [{ provider: "codex", models: [{ id: "gpt-5.5" }, { id: "gpt-6.2-astra" }] }],
    });

    const refs = merged.map((model) => model.ref);
    expect(refs).not.toContain("codex/gpt-5.5");
    expect(refs).toContain("codex/gpt-6.2-astra");
  });

  test("a config row shadows the catalog card with the same provider/id", () => {
    const merged = mergeAvailableModels({
      config: [row("nvidia", ULTRA, { tags: ["reasoning"], context: 1000 })],
      catalog: [nvidia],
      catalogProviders: ["nvidia"],
      discovered: [],
    });

    const hits = merged.filter((model) => model.ref === `nvidia/${ULTRA}`);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ source: "config", context: 1000, status: "active" });
  });

  test("inactive config rows are excluded", () => {
    const merged = mergeAvailableModels({
      config: [row("nvidia", ULTRA, { status: "deprecated" })],
      catalog: [],
      catalogProviders: [],
      discovered: [],
    });

    expect(merged).toEqual([]);
  });

  test("the catalog gate is the caller's eligible set, not the provider name alone", () => {
    const merged = mergeAvailableModels({
      config: [row("nvidia", "gateway-model")],
      catalog: [nvidia],
      catalogProviders: [],
      discovered: [],
    });

    expect(merged.map((model) => model.ref)).toEqual(["nvidia/gateway-model"]);
  });

  test("config.pricing wins over the card and config price", () => {
    const price = { inputPerM: 7, outputPerM: 8, fonte: "override", verificado: true };
    const merged = mergeAvailableModels({
      config: [row("nvidia", "m", { price: { inputPerM: 1, outputPerM: 2, fonte: "config", verificado: true } })],
      catalog: [nvidia],
      catalogProviders: ["nvidia"],
      pricing: { [`nvidia/${ULTRA}`]: price, "nvidia/m": price },
      discovered: [{ provider: "nvidia", models: [{ id: "d" }] }],
    });

    expect(merged.find((model) => model.ref === `nvidia/${ULTRA}`)?.price).toMatchObject(price);
    expect(merged.find((model) => model.ref === "nvidia/m")?.price).toMatchObject(price);
    expect(merged.find((model) => model.ref === "nvidia/d")?.price).toBeUndefined();
  });

  test("context zero and a mismatched ref are normalised", () => {
    const merged = mergeAvailableModels({
      config: [row("nvidia", "x", { ref: "wrong/ref" })],
      catalog: [],
      catalogProviders: [],
      discovered: [{ provider: "p", models: [{ id: "zero", context: 0 }] }],
    });

    expect(merged.find((model) => model.ref === "nvidia/x")).toBeDefined();
    expect(merged.find((model) => model.ref === "p/zero")?.context).toBe(8192);
  });

  test("sorts by provider and then by id", () => {
    const merged = mergeAvailableModels({
      config: [row("b", "z"), row("a", "z")],
      catalog: [],
      catalogProviders: [],
      discovered: [{ provider: "a", models: [{ id: "b" }, { id: "a" }] }],
    });

    expect(merged.map((model) => model.ref)).toEqual(["a/a", "a/b", "a/z", "b/z"]);
  });

  test("copies tags and prices so callers cannot mutate the inputs", () => {
    const tags = ["writing-code"];
    const price = { inputPerM: 1, outputPerM: 2, fonte: "manual", verificado: true };
    const card = nvidia.cards.find((entry) => entry.id === ULTRA)!;
    const merged = mergeAvailableModels({
      config: [row("nvidia", "m", { tags, price })],
      catalog: [nvidia],
      catalogProviders: ["nvidia"],
      pricing: { [`nvidia/${ULTRA}`]: { inputPerM: 3, outputPerM: 4, fonte: "override", verificado: true } },
      discovered: [{ provider: "nvidia", models: [{ id: "d" }] }],
    });

    const configRow = merged.find((model) => model.ref === "nvidia/m")!;
    expect(configRow.tags).not.toBe(tags);
    configRow.tags.push("long-context");
    expect(tags).toEqual(["writing-code"]);
    expect(configRow.price).not.toBe(price);
    configRow.price!.inputPerM = 99;
    expect(price.inputPerM).toBe(1);

    const catalogRow = merged.find((model) => model.ref === `nvidia/${ULTRA}`)!;
    expect(catalogRow.tags).not.toBe(card.tags);
    catalogRow.price!.outputPerM = 99;
    expect(nvidia.cards.find((entry) => entry.id === ULTRA)?.price).toBeNull();
  });
});
