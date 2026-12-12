import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveCallProfile, applyCallToBody, type EffortLevel } from "../src/call-profile";
import { ConfigError } from "../src/core/config";
import { Registry } from "../src/core/registry";
import type { AstroConfig } from "../src/core/config";
import { ModelOverrideError } from "../src/models/overrides";
import { CodexOAuthProvider } from "../src/providers/codex-oauth";
import { composeEntry, catalogEntry } from "../src/providers/catalog";
import { codexAdapter } from "../src/providers/codex/adapter";
import { CODEX_EFFORT_MAP } from "../src/providers/codex/codex_models";
import { nvidiaAdapter } from "../src/providers/nvidia/adapter";
import { effectiveCard, type ProviderModel } from "../src/providers/seed";
import { makeTmpDir } from "./tmp";

const jwt = (payload: object) =>
  ["e30", Buffer.from(JSON.stringify(payload)).toString("base64url"), "sig"].join(".");

const codex = composeEntry(codexAdapter);
const card = (id: string) => codex.cards.find((entry) => entry.id === id)!;

const offer = (call: ProviderModel["call"]): ProviderModel => ({
  ref: "gpt-6-luna",
  price: null,
  free: false,
  call,
});

describe("#961 registry-level call resolution", () => {
  test("the card carries the wire effort map and the model's own levels", () => {
    const luna = card("gpt-6-luna");
    expect(luna.call?.effort?.param).toBe("reasoning.effort");
    expect(luna.call?.effort?.map).toEqual(CODEX_EFFORT_MAP);
    expect(luna.call?.effort?.levels).toEqual(["0", "1", "2", "3", "4"]);
  });

  test("gpt-5.5 keeps its supported range and clamps a higher selection", () => {
    const legacy = card("gpt-5.5");
    expect(legacy.efforts).toEqual(["0", "1", "2", "3"]);
    expect(legacy.call?.effort?.levels).toEqual(["0", "1", "2", "3"]);
    const applied = resolveCallProfile(legacy.call, { lvl: 4 });
    expect(applied.lvl).toBe(3);
    expect(applied.effort).toBe("xhigh");
  });

  test("a level without a mapping fails closed at composition", () => {
    const partial = { "0": "low", "1": "medium" } as unknown as Record<EffortLevel, string>;
    expect(() => effectiveCard(offer({ effort: { param: "reasoning.effort", map: partial } }))).toThrow(
      ModelOverrideError,
    );
  });

  test("a provider without a call profile keeps none (NVIDIA NIM stays untouched)", () => {
    const nvidia = composeEntry(nvidiaAdapter);
    expect(nvidia.cards.length).toBeGreaterThan(0);
    expect(nvidia.cards.every((entry) => entry.call === undefined)).toBe(true);
  });

  test("the registry defaults call from the card and lets user config win", () => {
    const config = {
      version: "2.2.0",
      providers: {
        codex: { kind: "codex-oauth", credentialsPath: "~/.codex/auth.json" },
      },
      models: [
        { provider: "codex", id: "gpt-6-luna" },
        {
          provider: "codex",
          id: "gpt-6.1-sol",
          call: { effort: { param: "reasoning.effort", map: { ...CODEX_EFFORT_MAP, "4": "custom" } } },
        },
      ],
    } as unknown as AstroConfig;

    const registry = new Registry(config);
    const fromCard = registry.get("codex/gpt-6-luna");
    expect(fromCard?.call?.effort?.param).toBe("reasoning.effort");
    expect(fromCard?.call?.effort?.levels).toEqual(["0", "1", "2", "3", "4"]);

    const fromUser = registry.get("codex/gpt-6.1-sol");
    expect(fromUser?.call?.effort?.map["4"]).toBe("custom");
  });

  test("the resolved call is what the request body serializes", () => {
    const applied = resolveCallProfile(card("gpt-6-luna").call, { lvl: 3 });
    expect(applied.effort).toBe("xhigh");
  });

  test("a user call inherits the model levels, so a rejected level is clamped", () => {
    const config = {
      version: "2.2.0",
      providers: { codex: { kind: "codex-oauth", credentialsPath: "~/.codex/auth.json" } },
      models: [
        {
          provider: "codex",
          id: "gpt-5.5",
          call: { effort: { param: "reasoning.effort", map: { ...CODEX_EFFORT_MAP } } },
        },
      ],
    } as unknown as AstroConfig;

    const entry = new Registry(config).get("codex/gpt-5.5");
    expect(entry?.call?.effort?.levels).toEqual(["0", "1", "2", "3"]);
    expect(resolveCallProfile(entry!.call, { lvl: 4 }).effort).toBe("xhigh");
  });

  test("a partial user map only allows the levels it actually maps", () => {
    const config = {
      version: "2.2.0",
      providers: { codex: { kind: "codex-oauth", credentialsPath: "~/.codex/auth.json" } },
      models: [
        {
          provider: "codex",
          id: "gpt-5.5",
          call: { effort: { param: "reasoning.effort", map: { "0": "low", "4": "max" } as never } },
        },
      ],
    } as unknown as AstroConfig;

    const entry = new Registry(config).get("codex/gpt-5.5");
    expect(entry?.call?.effort?.levels).toEqual(["0"]);
    const applied = resolveCallProfile(entry!.call, { lvl: 4 });
    expect(applied.lvl).toBe(0);
    expect(applied.effort).toBe("low");
  });

  test("catalogEntry hands out an independent call profile", () => {
    const first = catalogEntry("codex")!.cards.find((entry) => entry.id === "gpt-6-luna")!;
    (first.call!.effort!.map as Record<string, string>)["4"] = "mutated";

    const second = catalogEntry("codex")!.cards.find((entry) => entry.id === "gpt-6-luna")!;
    expect(second.call!.effort!.map["4"]).toBe("max");
  });

  test("a model without configurable levels keeps the user call and does not throw", () => {
    const config = {
      version: "2.2.0",
      providers: { nvidia: { kind: "openai-compat", baseUrl: "https://nvidia.example/v1" } },
      models: [
        {
          provider: "nvidia",
          id: "nvidia/nemotron-3.5-lightning-30b-a3b",
          call: { effort: { param: "reasoning.effort", map: { ...CODEX_EFFORT_MAP } } },
        },
      ],
    } as unknown as AstroConfig;

    const entry = new Registry(config).get("nvidia/nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(entry?.call?.effort?.levels).toBeUndefined();
  });

  test("a map covering no supported level fails closed", () => {
    const config = {
      version: "2.2.0",
      providers: { codex: { kind: "codex-oauth", credentialsPath: "~/.codex/auth.json" } },
      models: [
        {
          provider: "codex",
          id: "gpt-6-luna",
          call: { effort: { param: "reasoning.effort", map: {} as never } },
        },
      ],
    } as unknown as AstroConfig;

    expect(() => new Registry(config)).toThrow(ConfigError);
  });

  test("a session-only model added later still resolves the card default", () => {
    const config = {
      version: "2.2.0",
      providers: { codex: { kind: "codex-oauth", credentialsPath: "~/.codex/auth.json" } },
      models: [{ provider: "codex", id: "gpt-6.1-sol" }],
    } as unknown as AstroConfig;

    const registry = new Registry(config);
    expect(registry.addModel({ provider: "codex", id: "gpt-6-luna", status: "active" } as never)).toBe(true);
    expect(registry.get("codex/gpt-6-luna")?.call?.effort?.param).toBe("reasoning.effort");
  });

  test("the resolved call is serialized into the request body", () => {
    const body: Record<string, unknown> = {};
    applyCallToBody(body, card("gpt-6-luna").call, { lvl: 3 });
    expect(body).toEqual({ reasoning: { effort: "xhigh" } });
  });

  test("the registry profile reaches the serialized request body", async () => {
    const path = join(makeTmpDir("astro-codex-reasoning-"), "auth.json");
    writeFileSync(
      path,
      JSON.stringify({
        tokens: {
          access_token: jwt({ exp: 4102444800 }),
          refresh_token: "r1",
          account_id: "acct_1",
        },
      }),
    );
    let body: Record<string, unknown> = {};
    const fetchFn = async (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        `data: ${JSON.stringify({ type: "response.completed", response: { usage: {} } })}\n\ndata: [DONE]\n\n`,
        { status: 200 },
      );
    };
    const config = {
      version: "2.2.0",
      providers: { codex: { kind: "codex-oauth", credentialsPath: "~/.codex/auth.json" } },
      models: [{ provider: "codex", id: "gpt-6-luna" }],
    } as unknown as AstroConfig;

    const entry = new Registry(config).get("codex/gpt-6-luna");
    const provider = new CodexOAuthProvider({ credentialsPath: path, fetchFn, call: entry?.call });
    await provider.complete({ model: "gpt-6-luna", messages: [{ role: "user", content: "oi" }] });

    expect(body.reasoning).toEqual({ effort: "high" });
  });
});
