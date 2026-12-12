/**
 * #961 follow-up: a fallback destination used to be built from the raw config
 * entry, so it never received the call profile its own card declares, while the
 * same model as primary did.
 */
import { expect, test } from "bun:test";

import { fallbackModelFor } from "../src/core/app";
import type { AstroConfig } from "../src/core/config";
import type { ModelEntry } from "../src/core/registry";
import { CODEX_EFFORT_MAP } from "../src/providers/codex/codex_models";

const config = {
  version: "2.2.0",
  providers: {
    p: { kind: "openai-compat", baseUrl: "https://p.example/v1" },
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

const primary = {
  provider: "p",
  id: "gpt-6-luna",
  status: "active",
  call: { effort: { param: "primary.path", map: CODEX_EFFORT_MAP } },
} as unknown as ModelEntry;

test("a declared destination resolves the call its own card declares", () => {
  const destination = fallbackModelFor(config, "codex", primary);
  expect(destination.provider).toBe("codex");
  expect(destination.call?.effort?.param).toBe("reasoning.effort");
  expect(destination.call?.effort?.levels).toEqual(["0", "1", "2", "3", "4"]);
});

test("a destination with its own configured call keeps the user map", () => {
  const destination = fallbackModelFor(config, "codex", { ...primary, id: "gpt-6.1-sol" } as ModelEntry);
  expect(destination.call?.effort?.map["4"]).toBe("custom");
  // A raw config entry carries the map but not the levels, so these two also
  // prove the destination went through the resolver.
  expect(destination.call?.effort?.param).toBe("reasoning.effort");
  expect(destination.call?.effort?.levels).toEqual(["0", "1", "2", "3", "4"]);
});

test("an undeclared destination never inherits the primary protocol path", () => {
  const destination = fallbackModelFor(config, "other", primary);
  expect(destination.provider).toBe("other");
  expect(destination.call).toBeUndefined();
  expect(destination.id).toBe("gpt-6-luna");
});
