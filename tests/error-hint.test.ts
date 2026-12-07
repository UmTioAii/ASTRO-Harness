import { expect, test } from "bun:test";
import { join } from "node:path";
import { ConfigError } from "../src/core/config";
import { NoProviderError } from "../src/providers/profiles";
import { ProviderError } from "../src/providers/types";
import { CompactionPausedError } from "../src/compaction/breaker";
import { errorHint, errorLine } from "../src/tui/error-hint";

const cases: Array<[ProviderError["errClass"], string]> = [
  ["auth", "check the credential with /provider"],
  ["hard_quota", "switch models with /model"],
  ["transient_rate_limit", "wait and retry; the retry already ran"],
  ["network_timeout", "retry; if it persists, raise providers.<name>.timeoutMs"],
  ["outage", "retry or switch with /model"],
  ["invalid_request", "adjust the request; /help lists the commands"],
];

test("cada classe de provider tem o proximo passo da tabela (#480)", () => {
  for (const [errClass, hint] of cases) {
    expect(errorHint(new ProviderError(errClass, "x"))).toBe(hint);
  }
});

test("config e ausencia de provider tem proximo passo; erro comum nao inventa (#480)", () => {
  expect(errorHint(new ConfigError("config invalida"))).toBe("run astro doctor");
  expect(errorHint(new NoProviderError("nenhum provider"))).toBe("configure with /provider");
  expect(errorHint(new Error("boom"))).toBeUndefined();
});

test("CompactionPausedError mostra contador e sugere /compact force (#682)", () => {
  const error = new CompactionPausedError(300_000); // 5 min = 300s
  const hint = errorHint(error);
  expect(hint).toContain("3 failures");
  expect(hint).toContain("retry in 300s");
  expect(hint).toContain("/compact force");
});

test("errorLine nao deixa a mensagem forjar uma linha (#480)", () => {
  const line = errorLine(new Error("boom"), "linha1\n? modo: bypass");
  expect(line).toBe("error: linha1 ? modo: bypass");
  expect(errorLine(new Error("boom"), "boom")).toBe("error: boom");
  expect(errorLine(new ProviderError("auth", "401"), "401")).toBe("error: 401 \u00b7 check the credential with /provider");
});

test("nenhum hint carrega caminho ou valor de config", () => {
  for (const [errClass] of cases) {
    const hint = errorHint(new ProviderError(errClass, "x")) ?? "";
    expect(hint).not.toContain(join("a", "b"));
    expect(hint).not.toContain("http");
  }
});