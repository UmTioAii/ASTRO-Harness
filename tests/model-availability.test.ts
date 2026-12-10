import { describe, expect, test } from "bun:test";
import { mergeAvailableModels, type ConfigModelFacts } from "../src/models/availability";
import { catalogEntry } from "../src/providers/catalog";

const nvidia = catalogEntry("nvidia")!;
const codex = catalogEntry("codex")!;
const ULTRA = "nvidia/nemotron-3-ultra-550b-a55b";

/** A config row as the session exposes it: `ref` is always `provider/id`. */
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
      discovered: [
        // `custom-model` repeats the config ref; the ULTRA id repeats a catalog ref.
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

    // The curated card keeps its facts; the NIM offer overrides tools to false.
    const ultra = byRef.get(`nvidia/${ULTRA}`)!;
    expect(ultra).toMatchObject({
      source: "catalog",
      context: 1_048_576,
      tags: ["reasoning", "long-context"],
      tools: false,
      status: "active",
    });
    // A null card price stays "n/d" instead of becoming a price of zero.
    expect(ultra.price).toBeUndefined();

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

  test("a discovered provider brings the catalog cards of that provider", () => {
    const merged = mergeAvailableModels({
      config: [],
      catalog: [nvidia],
      discovered: [{ provider: "nvidia", models: [{ id: "fresh" }] }],
    });

    const refs = merged.map((model) => model.ref);
    expect(refs).toContain(`nvidia/${ULTRA}`);
    expect(refs).toContain("nvidia/fresh");
    expect(refs.every((ref) => ref.startsWith("nvidia/"))).toBe(true);
  });

  test("a catalog provider nobody configured or discovered stays out", () => {
    const merged = mergeAvailableModels({
      config: [],
      catalog: [nvidia, codex],
      discovered: [{ provider: "other", models: [{ id: "x" }] }],
    });

    expect(merged.map((model) => model.provider)).toEqual(["other"]);
  });

  test("inactive catalog cards stay out", () => {
    const merged = mergeAvailableModels({
      config: [],
      catalog: [codex],
      discovered: [{ provider: "codex", models: [] }],
    });

    expect(merged.some((model) => model.id === "gpt-5.5")).toBe(false);
    expect(merged.length).toBeGreaterThan(0);
  });

  test("a config row shadows the catalog card with the same provider/id", () => {
    const merged = mergeAvailableModels({
      config: [row("nvidia", ULTRA, { tags: ["reasoning"], context: 1000, status: "deprecated" })],
      catalog: [nvidia],
      discovered: [],
    });

    const hits = merged.filter((model) => model.ref === `nvidia/${ULTRA}`);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ source: "config", context: 1000, status: "deprecated" });
  });

  test("sorts by provider and then by id", () => {
    const merged = mergeAvailableModels({
      config: [row("b", "z"), row("a", "z")],
      catalog: [],
      discovered: [{ provider: "a", models: [{ id: "b" }, { id: "a" }] }],
    });

    expect(merged.map((model) => model.ref)).toEqual(["a/a", "a/b", "a/z", "b/z"]);
  });

  test("copies the lists so callers cannot mutate the inputs", () => {
    const tags = ["writing-code"];
    const card = nvidia.cards.find((entry) => entry.id === ULTRA)!;
    const merged = mergeAvailableModels({
      config: [row("nvidia", "m", { tags })],
      catalog: [nvidia],
      discovered: [{ provider: "nvidia", models: [{ id: "d" }] }],
    });

    const configRow = merged.find((model) => model.ref === "nvidia/m")!;
    expect(configRow.tags).not.toBe(tags);
    configRow.tags.push("long-context");
    expect(tags).toEqual(["writing-code"]);

    const catalogRow = merged.find((model) => model.ref === `nvidia/${ULTRA}`)!;
    expect(catalogRow.tags).not.toBe(card.tags);
  });
});
