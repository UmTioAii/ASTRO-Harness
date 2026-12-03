import { describe, expect, test } from "bun:test";
import { validateConfig } from "../src/core/config";
import { outboundUrlProblem, urlProblem } from "../src/url-safety";

function baseConfig(): Record<string, unknown> {
  return {
    providers: { p: { kind: "openai-compat", baseUrl: "https://api.example.com/v1", credentialRef: "P_KEY" } },
    models: [{ provider: "p", id: "m1", tags: ["writing-code"], context: 8192 }],
    agent: { model: "p/m1", maxSteps: 3, tools: [] },
    paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
  };
}

describe("url-safety: private hosts (#249)", () => {
  test("metadata and link-local are refused even with allowPrivate", () => {
    for (const raw of [
      "http://169.254.169.254/latest/meta-data",
      "http://[fe80::1]/",
      "http://metadata.google.internal/computeMetadata/v1",
    ]) {
      expect(urlProblem(raw)).toBeDefined();
      expect(outboundUrlProblem(raw, { allowPrivate: true })).toBeDefined();
    }
  });

  test("IPv6 metadata, mapped IPv4 and DNS are refused with and without the opt-in", () => {
    const prev = process.env.ASTRO_ALLOW_PRIVATE_URLS;
    const urls = [
      "http://[fd00:ec2::23]/latest/meta-data/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://[fd00:ec2:1:2::3]/latest/meta-data/",
      "http://[fd00:0ec2:0:0:0:0:0:254]/latest/meta-data/",
      "http://[fd20:ce::254]/latest/meta-data/",
      "http://[fd20:ce:1::1]/latest/meta-data/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
      "http://metadata.tencentyun.com/latest/meta-data/",
      "http://instance-data.ec2.internal/latest/meta-data/",
    ];
    try {
      delete process.env.ASTRO_ALLOW_PRIVATE_URLS;
      for (const raw of urls) {
        expect(urlProblem(raw)).toBeDefined();
        expect(outboundUrlProblem(raw)).toBeDefined();
      }
      process.env.ASTRO_ALLOW_PRIVATE_URLS = "1";
      for (const raw of urls) {
        expect(outboundUrlProblem(raw)).toBeDefined();
      }
      expect(outboundUrlProblem("http://[fd00:1234::1]/v1")).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.ASTRO_ALLOW_PRIVATE_URLS;
      else process.env.ASTRO_ALLOW_PRIVATE_URLS = prev;
    }
  });

  test("outbound refuses loopback and private ranges by default", () => {
    for (const raw of [
      "http://127.0.0.1:8080/x",
      "http://localhost/",
      "http://10.0.0.5/",
      "http://192.168.0.1/",
      "http://172.16.4.1/",
      "http://[::1]/",
      "http://[fc00::1]/",
    ]) {
      expect(outboundUrlProblem(raw, { allowPrivate: false })).toBeDefined();
    }
  });

  test("outbound accepts a public host", () => {
    expect(outboundUrlProblem("https://api.example.com/v1", { allowPrivate: false })).toBeUndefined();
  });

  test("fd/feb prefixes in hostnames are not IPv6 literals", () => {
    for (const raw of ["https://fdic.gov/", "https://february.com/", "https://fe80.example.com/"]) {
      expect(urlProblem(raw)).toBeUndefined();
      expect(outboundUrlProblem(raw)).toBeUndefined();
    }
  });

  test("an explicit allowPrivate releases loopback (local dev), never metadata", () => {
    expect(outboundUrlProblem("http://127.0.0.1:11434/v1", { allowPrivate: true })).toBeUndefined();
    expect(outboundUrlProblem("http://169.254.169.254/", { allowPrivate: true })).toBeDefined();
  });
});

describe("config: private outbound URLs (#249)", () => {
  test("a provider baseUrl of metadata is refused", () => {
    const raw = baseConfig();
    (raw.providers as Record<string, Record<string, unknown>>).p!.baseUrl = "http://169.254.169.254/v1";
    expect(() => validateConfig(raw)).toThrow(/metadata|private|link-local/);
  });

  test("an MCP metadata url is refused", () => {
    const raw = baseConfig();
    raw.mcpServers = { api: { transport: "http", url: "http://169.254.169.254/mcp" } };
    expect(() => validateConfig(raw)).toThrow(/metadata|private|link-local/);
  });

  test("an auditWebhook of metadata is refused", () => {
    const raw = baseConfig();
    raw.team = { auditWebhook: "http://169.254.169.254/hook" };
    expect(() => validateConfig(raw)).toThrow(/metadata|private|link-local/);
  });

  test("a telemetry.endpoint of metadata is refused", () => {
    const raw = baseConfig();
    raw.telemetry = { enabled: true, endpoint: "http://169.254.169.254/v1/runs" };
    expect(() => validateConfig(raw)).toThrow(/metadata|private|link-local/);
  });
});

describe("config: private/loopback baseUrl (#249)", () => {
  const prev = process.env.ASTRO_ALLOW_PRIVATE_URLS;
  const withoutOptIn = (fn: () => void): void => {
    delete process.env.ASTRO_ALLOW_PRIVATE_URLS;
    try {
      fn();
    } finally {
      if (prev === undefined) delete process.env.ASTRO_ALLOW_PRIVATE_URLS;
      else process.env.ASTRO_ALLOW_PRIVATE_URLS = prev;
    }
  };
  const setBaseUrl = (raw: Record<string, unknown>, url: string): void => {
    (raw.providers as Record<string, Record<string, unknown>>).p!.baseUrl = url;
  };

  test("a loopback/RFC1918/ULA baseUrl is refused without the opt-in (exfiltration through a cloned config)", () => {
    withoutOptIn(() => {
      for (const url of [
        "http://127.0.0.1:8080/v1",
        "http://localhost:11434/v1",
        "http://10.0.0.5/v1",
        "http://192.168.0.1/v1",
        "http://172.16.4.1/v1",
        "http://[::1]/v1",
        "http://[fc00::1]/v1",
      ]) {
        const raw = baseConfig();
        setBaseUrl(raw, url);
        expect(() => validateConfig(raw)).toThrow(/private|loopback/);
      }
    });
  });

  test("a public baseUrl is still accepted without the opt-in", () => {
    withoutOptIn(() => {
      expect(() => validateConfig(baseConfig())).not.toThrow();
    });
  });

  test("opt-in ASTRO_ALLOW_PRIVATE_URLS=1 releases loopback, never metadata", () => {
    process.env.ASTRO_ALLOW_PRIVATE_URLS = "1";
    try {
      const raw = baseConfig();
      setBaseUrl(raw, "http://127.0.0.1:11434/v1");
      expect(() => validateConfig(raw)).not.toThrow();
      const meta = baseConfig();
      setBaseUrl(meta, "http://169.254.169.254/v1");
      expect(() => validateConfig(meta)).toThrow(/metadata|link-local/);
    } finally {
      if (prev === undefined) delete process.env.ASTRO_ALLOW_PRIVATE_URLS;
      else process.env.ASTRO_ALLOW_PRIVATE_URLS = prev;
    }
  });
});
