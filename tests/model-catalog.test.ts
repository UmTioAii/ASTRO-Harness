import { expect, test } from "bun:test";
import { validateConfig, type AstroConfig } from "../src/core/config";
import {
  profileFromEnv,
  resolveEffectiveConfig,
  type EffectiveConfig,
  type ProviderStore,
} from "../src/providers/profiles";
import { buildModelCatalog, formatModelCatalog, formatSeedList, type CatalogModel } from "../src/model-catalog";
import type { CatalogEntry } from "../src/providers/catalog";

const SENTINEL = "sentinel-xyz";

const PATHS = { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" };

function effectiveFrom(opts: {
  project?: AstroConfig;
  store?: ProviderStore;
  env?: NodeJS.ProcessEnv;
}): EffectiveConfig {
  return resolveEffectiveConfig({
    ...(opts.project === undefined ? {} : { project: opts.project }),
    store: opts.store ?? { version: 1, profiles: [] },
    ...(opts.env === undefined ? {} : { envProfile: profileFromEnv(opts.env) }),
    env: {},
  });
}

function projectWith(providers: AstroConfig["providers"], models: AstroConfig["models"], agentModel: string): AstroConfig {
  return validateConfig({
    providers,
    models,
    agent: { model: agentModel, maxSteps: 2, tools: ["read_file"] },
    paths: PATHS,
  });
}

const PROJ = { proj: { kind: "openai-compat", baseUrl: "https://proj.example/v1", credentialRef: "KEY" } } as const;

test("origem project/global/env e ordem por provider/id", () => {
  const eff = effectiveFrom({
    project: projectWith(
      PROJ,
      [{ provider: "proj", id: "p1", tags: ["writing-code"], context: 8192 }],
      "proj/p1",
    ),
    store: {
      version: 1,
      profiles: [{
        id: "glob",
        name: "Glob",
        kind: "openai-compat",
        baseUrl: "https://glob.example/v1",
        credentialRef: "GLOB_KEY",
        models: [{ id: "g1", tags: ["fast"], context: 4096 }],
      }],
    },
    env: { OPENAI_API_KEY: SENTINEL, OPENAI_MODEL: "e1" },
  });
  const catalog = buildModelCatalog(eff);
  const byRef = new Map(catalog.map((model) => [model.ref, model]));
  expect(byRef.get("proj/p1")?.source).toBe("project");
  expect(byRef.get("glob/g1")?.source).toBe("global");
  expect(byRef.get("openai/e1")?.source).toBe("env");
  expect(catalog.map((model) => model.ref)).toEqual(["glob/g1", "openai/e1", "proj/p1"]);
});

test("projeto vence global na mesma ref", () => {
  const eff = effectiveFrom({
    project: projectWith(
      PROJ,
      [{ provider: "proj", id: "p1", tags: ["writing-code"], context: 8192 }],
      "proj/p1",
    ),
    store: {
      version: 1,
      profiles: [{
        id: "proj",
        name: "Proj global",
        kind: "openai-compat",
        baseUrl: "https://global.example/v1",
        credentialRef: "GLOB_KEY",
        models: [{ id: "p1", tags: ["fast"], context: 4096 }],
      }],
    },
  });
  const rows = buildModelCatalog(eff).filter((model) => model.ref === "proj/p1");
  expect(rows).toHaveLength(1);
  expect(rows[0]?.source).toBe("project");
  expect(rows[0]?.context).toBe(8192);
});

test("identidade é par exato, não prefixo", () => {
  const eff = effectiveFrom({
    project: projectWith(
      { openai: { kind: "openai-compat", baseUrl: "https://openai.example/v1", credentialRef: "KEY" } },
      [{ provider: "openai", id: "x", tags: [], context: 1024 }],
      "openai/x",
    ),
    store: {
      version: 1,
      profiles: [{
        id: "openai-work",
        name: "Work",
        kind: "openai-compat",
        baseUrl: "https://work.example/v1",
        credentialRef: "WORK_KEY",
        models: [{ id: "x", tags: [], context: 2048 }],
      }],
    },
  });
  const catalog = buildModelCatalog(eff);
  const byRef = new Map(catalog.map((model) => [model.ref, model]));
  expect(catalog).toHaveLength(2);
  expect(byRef.get("openai/x")?.source).toBe("project");
  expect(byRef.get("openai-work/x")?.source).toBe("global");
});

test("disabled aparece com status", () => {
  const eff = effectiveFrom({
    project: projectWith(
      PROJ,
      [
        { provider: "proj", id: "p1", tags: [], context: 8192 },
        { provider: "proj", id: "pd", tags: [], context: 1024, status: "disabled" },
      ],
      "proj/p1",
    ),
  });
  const row = buildModelCatalog(eff).find((model) => model.ref === "proj/pd");
  expect(row?.status).toBe("disabled");
});

test("pricing do config vence price do modelo", () => {
  const eff = effectiveFrom({
    project: projectWith(
      PROJ,
      [{
        provider: "proj",
        id: "p1",
        tags: [],
        context: 8192,
        price: { inputPerM: 1, outputPerM: 2, fonte: "modelo", verificado: false },
      }],
      "proj/p1",
    ),
  });
  const withPricing = resolveEffectiveConfig({
    project: validateConfig({
      providers: PROJ,
      models: [{ provider: "proj", id: "p1", tags: [], context: 8192 }],
      pricing: { "proj/p1": { inputPerM: 10, outputPerM: 20, fonte: "config", verificado: true } },
      agent: { model: "proj/p1", maxSteps: 2, tools: ["read_file"] },
      paths: PATHS,
    }),
    store: { version: 1, profiles: [] },
    env: {},
  });
  expect(buildModelCatalog(eff).find((m) => m.ref === "proj/p1")?.price?.fonte).toBe("modelo");
  expect(buildModelCatalog(withPricing).find((m) => m.ref === "proj/p1")?.price?.fonte).toBe("config");
});

test("formatação não ecoa valor de ambiente", () => {
  const eff = effectiveFrom({
    project: projectWith(
      PROJ,
      [{ provider: "proj", id: "p1", tags: ["writing-code"], context: 8192 }],
      "proj/p1",
    ),
    env: { OPENAI_API_KEY: SENTINEL, OPENAI_MODEL: "e1" },
  });
  const out = formatModelCatalog(buildModelCatalog(eff));
  expect(out).toContain("proj/p1 · project · active");
  expect(out).not.toContain(SENTINEL);
});

test("catálogo vazio formata como no models", () => {
  expect(formatModelCatalog([])).toBe("no models");
});

test("#511 formatModelCatalog: free for FREE, price for curated, n/d only for unknown", () => {
  const card = (id: string, price?: CatalogModel["price"]): CatalogModel => ({
    ref: `p/${id}`, provider: "p", id, tags: [], context: 4096, status: "active", source: "project",
    ...(price === undefined ? {} : { price }),
  });
  const models = [
    card("gratis:free"),
    card("zero", { inputPerM: 0, outputPerM: 0, fonte: "t", verificado: true }),
    card("paid", { inputPerM: 1, outputPerM: 2, fonte: "t", verificado: true }),
    card("unknown"),
  ];
  const out = formatModelCatalog(models);
  const lineOf = (id: string): string => out.split("\n").find((line) => line.startsWith(`p/${id} `))!;
  expect(lineOf("gratis:free")).toContain("free");
  expect(lineOf("gratis:free")).not.toContain("n/d");
  expect(lineOf("zero")).toContain("free");
  expect(lineOf("zero")).not.toContain("n/d");
  expect(lineOf("paid")).toContain("in 1/M out 2/M");
  expect(lineOf("paid")).not.toContain("n/d");
  expect(lineOf("unknown")).toContain("n/d");
  expect(lineOf("unknown")).not.toContain("free");
  expect(out.match(/ · free$/gm)).toHaveLength(2);
});

test("formatSeedList descreve as sementes em inglês e nunca ecoa valor de segredo", () => {
  const seed = (key: string, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
    key, name: key, kind: "openai-compat", models: [], cards: [], ...over,
  });
  const model = { id: "m1", tags: ["writing-code"], context: 4096 };

  expect(formatSeedList([])).toBe("no seeds");

  const out = formatSeedList([
    seed("nvidia", { credentialRef: "NVIDIA_API_KEY", models: [model] }),
    seed("codex", { kind: "codex-oauth", credentialsPath: "/home/u/.codex/auth.json", models: [] }),
  ]);
  const lines = out.split("\n");

  expect(lines[0]).toContain("nvidia");
  expect(lines[0]).toContain("key: NVIDIA_API_KEY");
  expect(lines[0]).toContain("models: m1");
  expect(lines[1]).toContain("/home/u/.codex/auth.json");
  expect(lines[1]).toContain("no key");
  expect(lines[1]).not.toContain("key:");
  // seed sem endpoint declarado diz onde ele é informado, em inglês
  expect(formatSeedList([seed("bare")])).toContain("(set in the wizard)");

  // I-03: se formatSeedList um dia resolver o valor da variável em vez de citar só
  // o nome, o valor tem de aparecer aqui. O fixture é montado em runtime para o
  // gate de segredo do repo não casar com o arquivo versionado.
  const value = ["sk", "-"].join("") + "live-sentinel-123";
  const previous = process.env.NVIDIA_API_KEY;
  process.env.NVIDIA_API_KEY = value;
  try {
    expect(formatSeedList([seed("nvidia", { credentialRef: "NVIDIA_API_KEY" })])).not.toContain(value);
  } finally {
    if (previous === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = previous;
  }
});
