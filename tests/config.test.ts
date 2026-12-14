import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { ConfigError, loadConfig, providerAccountRefFor, providerCredentialRefFor, updateConfigPermissionsMode, validateConfig, writeConfigFileAtomic } from "../src/core/config";
import { inspectWindowsAcl, windowsAclIsPrivate } from "../src/attachments/acl";
import { accountRefOf } from "../src/agent-lock";
import type { ModelConfig, ModelStatus } from "../src/core/config";
import type { PermissionMode } from "../src/permissions";
import { isKnownTag } from "../src/tags";
import { runningAsRoot } from "./helpers/posix";
import { makeTmpDir } from "./tmp";

const valid = {
  providers: { openai: { kind: "openai-compat", baseUrl: "https://api.openai.com/v1", credentialRef: "OPENAI_API_KEY" } },
  models: [{ provider: "openai", id: "gpt-4o-mini", tags: ["writing-code", "tools"], context: 128000 }] as ModelConfig[],
  agent: { model: "openai/gpt-4o-mini", maxSteps: 12, tools: ["read_file", "write_file", "run_command"] },
  paths: { ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" },
};

const validWithAgents = {
  ...valid,
  providers: {
    ...valid.providers,
    backup: { kind: "openai-compat", baseUrl: "https://api.openai.com/v1", credentialRef: "BACKUP_API_KEY" },
  },
  agents: {
    planner: { model: "openai/gpt-4o-mini", maxSteps: 10, tools: ["read_file"], systemPrompt: "Planeje a tarefa" },
    coder: { model: "openai/gpt-4o-mini", maxSteps: 15, tools: ["read_file", "write_file", "run_command"] },
    reviewer: { model: "openai/gpt-4o-mini", maxSteps: 5, tools: ["read_file"] },
  },
};

describe("config", () => {
  test("config válida ganha defaults", () => {
    const cfg = validateConfig(structuredClone(valid));
    expect(cfg.models[0].status).toBe("active");
    expect(cfg.providers.openai.quotaDomain).toBe("default");
  });
  test("credentialRef aceita env nomeada e vault:<credentialId>; vault malformado é erro (#311)", () => {
    const withRef = (ref: string) => {
      const raw = structuredClone(valid);
      raw.providers.openai.credentialRef = ref;
      return validateConfig(raw);
    };
    expect((withRef("OPENAI_API_KEY").providers.openai as { credentialRef?: string }).credentialRef).toBe("OPENAI_API_KEY");
    expect((withRef("vault:cred-12345678-abcd").providers.openai as { credentialRef?: string }).credentialRef).toBe("vault:cred-12345678-abcd");
    expect(() => withRef("vault:../etc")).toThrow(/credentialRef/);
    // fora dos dois formatos: erro que nomeia o campo e não ecoa o valor (I-03)
    expect(() => withRef("openai key")).toThrow(/credentialRef/);
    const secretish = ["s", "k", "-"].join("") + "live-abcdef12345";
    let message = "";
    try { withRef(secretish); } catch (error) { message = String(error); }
    expect(message).toContain("credentialRef");
    expect(message).toContain("looks like a secret");
    expect(message).not.toContain(secretish);
    // segredo com forma de nome de env (AWS) também é recusado sem eco (I-03)
    const awsSentinel = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    let awsMessage = "";
    try { withRef(awsSentinel); } catch (error) { awsMessage = String(error); }
    expect(awsMessage).toContain("looks like a secret");
    expect(awsMessage).not.toContain(awsSentinel);
    // nome de env é maiúsculo (documentado em docs/providers.md)
    expect(() => withRef("my_key")).toThrow(/credentialRef/);
  });
  test("tag fora do vocabulário fechado → ConfigError", () => {
    const bad = structuredClone(valid);
    bad.models[0].tags.push("telepathy");
    expect(() => validateConfig(bad)).toThrow(ConfigError);
  });
  test("modelo apontando para provider inexistente → ConfigError", () => {
    const bad = structuredClone(valid);
    bad.models[0].provider = "ghost";
    expect(() => validateConfig(bad)).toThrow(/provider/);
  });
  test("agent.model precisa referenciar modelo declarado", () => {
    const bad = structuredClone(valid);
    bad.agent.model = "openai/ghost";
    expect(() => validateConfig(bad)).toThrow(/agent\.model/);
  });
});

describe("agents (F3-1)", () => {
  test("config com agents válida passa", () => {
    const cfg = validateConfig(structuredClone(validWithAgents));
    expect(cfg.agents).toBeDefined();
    expect(Object.keys(cfg.agents!)).toEqual(["planner", "coder", "reviewer"]);
    expect(cfg.agents!.planner.model).toBe("openai/gpt-4o-mini");
    expect(cfg.agents!.planner.maxSteps).toBe(10);
    expect(cfg.agents!.planner.tools).toEqual(["read_file"]);
    expect(cfg.agents!.planner.systemPrompt).toBe("Planeje a tarefa");
  });
  test("nomes aceitos com _ e . passam no checkpoint (#135)", () => {
    for (const name of ["code_reviewer", "review.v2"]) {
      const raw = structuredClone(validWithAgents) as unknown as { agents: Record<string, unknown> };
      raw.agents = { [name]: { model: "openai/gpt-4o-mini", maxSteps: 3, tools: ["read_file"] } };
      expect(validateConfig(raw).agents![name]).toBeDefined();
    }
  });
  test("nome de agent que não vira segmento do checkpoint falha no load (#135)", () => {
    for (const name of ["review/security", "rev:sec", "..", "a".repeat(121), "rev\u202Esec"]) {
      const raw = structuredClone(validWithAgents) as unknown as { agents: Record<string, unknown> };
      raw.agents = { [name]: { model: "openai/gpt-4o-mini", maxSteps: 3, tools: ["read_file"] } };
      expect(() => validateConfig(raw)).toThrow(/checkpoint/);
    }
  });
  test("entryAgent com nome inválido para o checkpoint falha no load (#135)", () => {
    const raw = structuredClone(validWithAgents) as unknown as { agent: { entryAgent?: string } };
    raw.agent.entryAgent = "review/security";
    expect(() => validateConfig(raw)).toThrow(/checkpoint/);
  });
  test("agent com model inexistente → ConfigError", () => {
    const bad = structuredClone(validWithAgents);
    bad.agents!.planner.model = "openai/ghost";
    expect(() => validateConfig(bad)).toThrow(/agent.*references the model.*not declared/);
  });
  test("agent com model inativo (deprecated) → ConfigError", () => {
    const bad = structuredClone(validWithAgents);
    bad.models = [...bad.models, { provider: "openai", id: "old-model", tags: ["fast"], context: 8192, status: "deprecated" as const }];
    bad.agents!.planner.model = "openai/old-model";
    expect(() => validateConfig(bad)).toThrow(/agent.*references the model.*is not active/);
  });
  test("agent com tool fora da allowlist global → ConfigError", () => {
    const bad = structuredClone(validWithAgents);
    bad.agents!.planner.tools = ["read_file", "tool_inexistente"];
    expect(() => validateConfig(bad)).toThrow(/unknown tool.*of agent/);
  });
  test("agent sem maxSteps usa default do agent principal", () => {
    const noMaxSteps = structuredClone(validWithAgents);
    (noMaxSteps.agents!.planner as any).maxSteps = undefined;
    const cfg = validateConfig(noMaxSteps);
    expect(cfg.agents!.planner.maxSteps).toBe(valid.agent.maxSteps);
  });
  test("agent sem tools herda do agent principal", () => {
    const noTools = structuredClone(validWithAgents);
    (noTools.agents!.planner as any).tools = undefined;
    const cfg = validateConfig(noTools);
    expect(cfg.agents!.planner.tools).toEqual(valid.agent.tools);
  });
});

describe("spawn (A11)", () => {
  test("paralelo é opt-in e o valor precisa ser booleano", () => {
    expect(validateConfig(structuredClone(valid)).spawn).toBeUndefined();
    const raw = structuredClone(valid) as typeof valid & { spawn?: { parallel?: unknown } };
    raw.spawn = { parallel: true };
    expect(validateConfig(raw).spawn?.parallel).toBe(true);
    raw.spawn = { parallel: "yes" };
    expect(() => validateConfig(raw)).toThrow(/spawn\.parallel/);
  });

  test("conta do provider casa com a chave do lock em plugin sem credencial", () => {
    const accountOfLock = (provider: Parameters<typeof providerAccountRefFor>[1]) =>
      accountRefOf({ credentialRef: providerCredentialRefFor(provider), provider: "plug" });
    for (const provider of [
      { kind: "custom", baseUrl: "http://x" },
      { kind: "custom", baseUrl: "http://x", credentialRef: "" },
    ]) {
      expect(providerAccountRefFor("plug", provider as never)).toBe(accountOfLock(provider as never));
    }
  });
});

describe("handoff (F-24)", () => {
  test("sem seção handoff o ackTimeoutMs default é 30000 (D-15)", () => {
    const cfg = validateConfig(structuredClone(valid));
    expect(cfg.handoff?.ackTimeoutMs).toBe(30_000);
  });
  test("ackTimeoutMs inválido → ConfigError", () => {
    const bad = structuredClone(valid) as typeof valid & { handoff?: { ackTimeoutMs?: unknown } };
    bad.handoff = { ackTimeoutMs: 0 };
    expect(() => validateConfig(bad)).toThrow(/handoff\.ackTimeoutMs/);
  });
  test("ackTimeoutMs válido é preservado", () => {
    const cfg = validateConfig({ ...structuredClone(valid), handoff: { ackTimeoutMs: 5_000 } });
    expect(cfg.handoff?.ackTimeoutMs).toBe(5_000);
  });
});

test("vocabulário de tags é fechado", () => {
  expect(isKnownTag("writing-code")).toBe(true);
  expect(isKnownTag("telepathy")).toBe(false);
});

describe("cross-provider same-model-id semantics (S-06, #123)", () => {
  test("mesmo id em providers diferentes é válido e distinto (composite identity provider/id)", () => {
    const cfg = validateConfig({
      providers: {
        nvidia: { kind: "openai-compat", baseUrl: "https://integrate.api.nvidia.com/v1", credentialRef: "NVIDIA_API_KEY" },
        openrouter: { kind: "openai-compat", baseUrl: "https://openrouter.ai/api/v1", credentialRef: "OPENROUTER_API_KEY" },
      },
      models: [
        { provider: "nvidia", id: "llama-3.3-70b-instruct", tags: ["writing-code"], context: 128000 },
        { provider: "openrouter", id: "llama-3.3-70b-instruct", tags: ["writing-code"], context: 128000 },
      ],
      agent: { model: "nvidia/llama-3.3-70b-instruct", maxSteps: 1, tools: [] },
      paths: { ledger: "l", audit: "a" },
    });
    expect(cfg.models).toHaveLength(2);
    expect(cfg.models[0].provider).toBe("nvidia");
    expect(cfg.models[1].provider).toBe("openrouter");
    // Ambos selecionáveis via composite identity
    expect(cfg.models.find((m) => m.provider === "nvidia" && m.id === "llama-3.3-70b-instruct")).toBeDefined();
    expect(cfg.models.find((m) => m.provider === "openrouter" && m.id === "llama-3.3-70b-instruct")).toBeDefined();
  });

  test("duplicado exato provider/id ainda falha com mensagem existente", () => {
    const bad = {
      providers: { openai: { kind: "openai-compat", baseUrl: "https://api.openai.com/v1", credentialRef: "OPENAI_API_KEY" } },
      models: [
        { provider: "openai", id: "gpt-4o-mini", tags: ["writing-code"], context: 128000 },
        { provider: "openai", id: "gpt-4o-mini", tags: ["writing-code"], context: 128000 },
      ],
      agent: { model: "openai/gpt-4o-mini", maxSteps: 1, tools: [] },
      paths: { ledger: "l", audit: "a" },
    };
    expect(() => validateConfig(bad)).toThrow(/duplicate model/);
  });

  test("modelo id existente em um provider não é resolvido implicitamente por outro provider", () => {
    const cfg = validateConfig({
      providers: {
        nvidia: { kind: "openai-compat", baseUrl: "https://integrate.api.nvidia.com/v1", credentialRef: "NVIDIA_API_KEY" },
        openai: { kind: "openai-compat", baseUrl: "https://api.openai.com/v1", credentialRef: "OPENAI_API_KEY" },
      },
      models: [
        { provider: "nvidia", id: "meta/llama-3.3-70b-instruct", tags: ["writing-code"], context: 128000 },
        { provider: "openai", id: "gpt-4o-mini", tags: ["writing-code", "tools"], context: 128000 },
      ],
      agent: { model: "nvidia/meta/llama-3.3-70b-instruct", maxSteps: 1, tools: [] },
      paths: { ledger: "l", audit: "a" },
    });
    // openai/gpt-4o-mini NÃO resolve nvidia/meta/llama-3.3-70b-instruct
    // O registry lookup requer composite identity provider/id
    expect(cfg.models.find((m) => m.provider === "openai" && m.id === "meta/llama-3.3-70b-instruct")).toBeUndefined();
    expect(cfg.models.find((m) => m.provider === "nvidia" && m.id === "meta/llama-3.3-70b-instruct")).toBeDefined();
  });
});

describe("updateConfigPermissionsMode (#273)", () => {
  const minimal = {
    providers: { openai: { kind: "openai-compat", baseUrl: "https://api.openai.com/v1", credentialRef: "OPENAI_API_KEY" } },
    models: [{ provider: "openai", id: "gpt-4o-mini", tags: ["writing-code"], context: 128000 }],
    agent: { model: "openai/gpt-4o-mini", maxSteps: 12, tools: [] },
    paths: { ledger: "l", audit: "a" },
  };

  test("grava só permissions.mode, mantém o resto, revalida e não deixa tmp órfão", () => {
    const dir = makeTmpDir("astro-config-mode-");
    const path = join(dir, "astro.config.json");
    writeFileSync(path, JSON.stringify(minimal));
    updateConfigPermissionsMode(path, "bypass");
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(raw.permissions).toEqual({ mode: "bypass" });
    expect(raw.models).toEqual(minimal.models); // resto do arquivo intacto
    expect(loadConfig(path).permissions.mode).toBe("bypass"); // continua válido ao carregar
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("sobrescreve permissions.mode existente", () => {
    const dir = makeTmpDir("astro-config-mode-");
    const path = join(dir, "astro.config.json");
    writeFileSync(path, JSON.stringify({ ...minimal, permissions: { mode: "ask" } }));
    updateConfigPermissionsMode(path, "allow-edits");
    expect(loadConfig(path).permissions).toEqual({ mode: "allow-edits" });
  });

  test("modo inválido joga ConfigError e deixa o arquivo intacto", () => {
    const dir = makeTmpDir("astro-config-mode-");
    const path = join(dir, "astro.config.json");
    const original = JSON.stringify(minimal);
    writeFileSync(path, original);
    expect(() => updateConfigPermissionsMode(path, "yolo" as PermissionMode)).toThrow(ConfigError);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("arquivo que não é JSON válido joga ConfigError e não altera o arquivo", () => {
    const dir = makeTmpDir("astro-config-mode-");
    const path = join(dir, "astro.config.json");
    writeFileSync(path, "{ não é json");
    expect(() => updateConfigPermissionsMode(path, "ask")).toThrow(ConfigError);
    expect(readFileSync(path, "utf8")).toBe("{ não é json");
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("#1004: projeto parcial (sem providers/models, que vivem na camada global/store) salva o modo", () => {
    const dir = makeTmpDir("astro-config-mode-1004-");
    const path = join(dir, "astro.config.json");
    // camada de projeto válida e mínima: providers/models ficam no store global (ADR-0029)
    const partial = {
      preset: "default",
      agent: { model: "codex/gpt-6.2-astra" },
      shell: { approvals: [{ match: "gh *", effect: "allow" }] },
    };
    writeFileSync(path, JSON.stringify(partial));
    // RED #1004: hoje lança `invalid config: "providers" must be an object` e não grava
    updateConfigPermissionsMode(path, "bypass");
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(raw.permissions).toEqual({ mode: "bypass" });
    expect(raw.providers).toBeUndefined(); // o arquivo continua mínimo: defaults só na validação
    expect(raw.models).toBeUndefined();
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("#1004: providers/models presentes mas com tipo errado continuam rejeitados antes de gravar", () => {
    const dir = makeTmpDir("astro-config-mode-1004-bad-");
    const path = join(dir, "astro.config.json");
    const bad = { providers: "codex", models: [] };
    const original = JSON.stringify(bad);
    writeFileSync(path, original);
    const err = (() => {
      try { updateConfigPermissionsMode(path, "ask"); } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        return error as ConfigError;
      }
      throw new Error("esperava ConfigError");
    })();
    expect(err.message).toContain('"providers" must be an object');
    expect(readFileSync(path, "utf8")).toBe(original); // nada gravado
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("erros distintos ao salvar a config via /config (#470)", () => {
  const minimal = {
    providers: { openai: { kind: "openai-compat", baseUrl: "https://api.openai.com/v1", credentialRef: "OPENAI_API_KEY" } },
    models: [{ provider: "openai", id: "gpt-4o-mini", tags: ["writing-code"], context: 128000 }],
    agent: { model: "openai/gpt-4o-mini", maxSteps: 12, tools: [] },
    paths: { ledger: "l", audit: "a" },
  };
  const noTmp = (dir: string): void => {
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  };
  const capture = (fn: () => void): ConfigError & { code?: string } => {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      return error as ConfigError & { code?: string };
    }
    throw new Error("esperava ConfigError");
  };

  test("ENOENT: nomeia o caminho ausente e o próximo passo (--config), sem mensagem genérica", () => {
    const dir = makeTmpDir("astro-config-470-");
    const path = join(dir, "astro.config.json"); // não existe
    const err = capture(() => updateConfigPermissionsMode(path, "ask"));
    expect(err.code).toBe("config_not_found");
    expect(err.message).toContain(path);
    expect(err.message).toContain("--config");
    expect(err.message).not.toContain("leitura/JSON falhou");
    expect(err.message).not.toContain("could not update"); // mensagem genérica sumiu
    noTmp(dir);
  });

  test("EISDIR (caminho de diretório): leitura falhou, não é 'não encontrado'", () => {
    const dir = makeTmpDir("astro-config-470-");
    // `dir` é um diretório: readFileSync falha com EISDIR
    const err = capture(() => updateConfigPermissionsMode(dir, "ask"));
    expect(err.code).toBe("config_read_failed");
    expect(err.message).toContain("could not read");
    expect(err.message).toContain(dir);
    expect(err.message).toContain("EISDIR");
    expect(err.message).not.toContain("could not update");
    noTmp(dir);
  });

  test("JSON inválido: a posição reportada fica dentro do arquivo, nunca no frame da pilha", () => {
    const dir = makeTmpDir("astro-config-470-");
    const path = join(dir, "astro.config.json");
    const content = '{\n  "providers": {},\n  "models": [], "agent": {"model": "x", tokenAqui }\n}';
    writeFileSync(path, content);
    const err = capture(() => updateConfigPermissionsMode(path, "ask"));
    expect(err.code).toBe("config_invalid_json");
    expect(err.message).toMatch(/invalid JSON/);
    expect(err.message).toContain(path);
    expect(err.message).not.toContain("tokenAqui"); // conteúdo do arquivo nunca ecoa
    expect(err.message).toContain("was not changed");
    // Bun põe no erro o line/column do frame que chamou JSON.parse (config.ts), não o do
    // JSON; posição fora do arquivo nunca é reportada. Parser sem posição na mensagem
    // (Bun) => nenhuma linha/coluna é afirmada.
    const reported = /at line (\d+), column (\d+)/.exec(err.message);
    if (reported !== null) {
      const line = Number(reported[1]);
      expect(line).toBeGreaterThanOrEqual(1);
      expect(line).toBeLessThanOrEqual(content.split("\n").length);
      expect(Number(reported[2])).toBeGreaterThanOrEqual(1);
    }
    expect(readFileSync(path, "utf8")).toBe(content);
    noTmp(dir);
  });

  test("posição do JSON vem só da mensagem do parser (V8), com limites do arquivo", () => {
    const dir = makeTmpDir("astro-config-470-");
    const path = join(dir, "astro.config.json");
    const content = '{\n  "a": 1,\n  "b": foo\n}\n';
    writeFileSync(path, content);
    const index = content.indexOf("foo"); // linha 3, coluna 8
    /** Joga o erro que o parser jogaria; Bun não põe posição na mensagem, V8 põe. */
    const withParseError = (error: unknown, run: () => void): void => {
      const original = JSON.parse;
      JSON.parse = () => { throw error; };
      try {
        run();
      } finally {
        JSON.parse = original;
      }
    };

    withParseError(new SyntaxError(`Unexpected token 'o', "..." is not valid JSON at position ${index}`), () => {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.message).toContain("at line 3, column 8"); // position -> linha/coluna
    });
    withParseError(new SyntaxError(`Expected property name or '}' in JSON at position ${index} (line 3 column 8)`), () => {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.message).toContain("at line 3, column 8"); // (line N column M) vence position
    });
    withParseError(new SyntaxError("Bad JSON at position 4 (line 99 column 2)"), () => {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.message).not.toMatch(/at line \d+/); // fora do arquivo (4 linhas): descarta
    });
    // Offset bruto além do fim do arquivo: descartado, não realocado para o EOF
    // (realocar daria uma linha plausível e falsa).
    withParseError(new SyntaxError("Unexpected end of JSON input at position 9999"), () => {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.message).not.toMatch(/at line \d+/);
    });
    // Offset com dígitos demais (Number -> Infinity) e offset não inteiro seguro (2^53).
    withParseError(new SyntaxError(`Bad JSON at position ${"9".repeat(400)}`), () => {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.message).not.toMatch(/at line \d+/);
    });
    withParseError(new SyntaxError("Bad JSON at position 9007199254740992"), () => {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.message).not.toMatch(/at line \d+/);
    });
    // Fim da entrada: continua válido, uma coluna depois do último caractere.
    withParseError(new SyntaxError(`Unexpected end of JSON input at position ${content.length}`), () => {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.message).toContain("at line 5, column 1");
    });
    // Coluna além do fim da linha citada: mesma régua do offset.
    withParseError(new SyntaxError("Bad JSON at position 4 (line 1 column 999)"), () => {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.message).not.toMatch(/at line \d+/);
    });
    // Bun: line/column do frame da pilha (config.ts:1714), sem posição na mensagem.
    withParseError(Object.assign(new SyntaxError("JSON Parse error: Property name must be a string literal"), { line: 1714, column: 5 }), () => {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.message).not.toMatch(/at line \d+/);
    });
    expect(readFileSync(path, "utf8")).toBe(content);
    noTmp(dir);
  });

  test("ConfigError.code é opcional de verdade: sem código a propriedade não existe", () => {
    const legacy = new ConfigError("mensagem antiga");
    expect("code" in legacy).toBe(false); // consumidores gateiam por shape ("code" in error)
    expect(legacy.code).toBeUndefined();
    const coded = new ConfigError("falhou", "config_write_failed");
    expect("code" in coded).toBe(true);
    expect(coded.code).toBe("config_write_failed");
  });

  test("raiz que não é objeto: erro de schema nomeando o problema; arquivo intacto", () => {
    const dir = makeTmpDir("astro-config-470-");
    const path = join(dir, "astro.config.json");
    writeFileSync(path, "[1, 2]");
    const err = capture(() => updateConfigPermissionsMode(path, "ask"));
    expect(err.code).toBe("config_invalid_schema");
    expect(err.message).toMatch(/the root must be an object/);
    expect(err.message).toContain(path);
    expect(readFileSync(path, "utf8")).toBe("[1, 2]");
    noTmp(dir);
  });

  test("schema inválido (validateConfig): nomeia o campo e o esperado; arquivo intacto", () => {
    const dir = makeTmpDir("astro-config-470-");
    const path = join(dir, "astro.config.json");
    const original = JSON.stringify({ ...minimal, agent: { model: "openai/gpt-4o-mini", maxSteps: -1, tools: [] } });
    writeFileSync(path, original);
    const err = capture(() => updateConfigPermissionsMode(path, "ask"));
    expect(err.code).toBe("config_invalid_schema");
    expect(err.message).toContain("agent.maxSteps");
    expect(err.message).toContain("must be a positive integer");
    expect(err.message).toContain("was not changed");
    expect(err.message).not.toContain("could not update");
    expect(readFileSync(path, "utf8")).toBe(original);
    noTmp(dir);
  });

  // Permissão só dá para expressar fora do Windows (ACL não mapeia para EACCES).
  // Root também ignora o modo do arquivo: em uid 0 o chmod 000 não nega nada (#721).
  const itPosix = process.platform === "win32" || runningAsRoot() ? test.skip : test;

  itPosix("EACCES na leitura: nomeia caminho e operação negada", () => {
    const dir = makeTmpDir("astro-config-470-");
    const path = join(dir, "astro.config.json");
    writeFileSync(path, JSON.stringify(minimal));
    chmodSync(path, 0o000);
    try {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.code).toBe("config_read_denied");
      expect(err.message).toContain(path);
      expect(err.message).toMatch(/permission/i);
      expect(err.message).toContain("EACCES");
    } finally {
      chmodSync(path, 0o600);
    }
    noTmp(dir);
  });

  itPosix("EACCES na escrita: nomeia caminho e 'gravar'; original intacto e sem tmp", () => {
    const dir = makeTmpDir("astro-config-470-");
    const path = join(dir, "astro.config.json");
    const original = JSON.stringify(minimal);
    writeFileSync(path, original);
    chmodSync(dir, 0o555); // diretório sem escrita: o tmp+rename falha
    try {
      const err = capture(() => updateConfigPermissionsMode(path, "ask"));
      expect(err.code).toBe("config_write_denied");
      expect(err.message).toContain(path);
      expect(err.message).toMatch(/no permission to write/);
      expect(err.message).toContain("the original file was not changed");
      expect(readFileSync(path, "utf8")).toBe(original);
      noTmp(dir);
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});

describe("writeConfigFileAtomic (#495)", () => {
  const noTmp = (dir: string): void => {
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  };

  // O `inspectWindowsAcl` sobe o PowerShell 5.1, e o runner windows-latest paga
  // 20–50 s no primeiro spawn do processo (scan de antivírus); o orçamento
  // default de 20 s do CI mata o filho e a leitura volta `undefined`.
  const ACL_READ_BUDGET_MS = 120_000;

  test("grava conteúdo via tmp+rename e destino privado (0600 ou DACL owner-only)", () => {
    const dir = makeTmpDir("astro-config-495-");
    const path = join(dir, "astro.config.json");
    writeConfigFileAtomic(path, "{\n  \"a\": 1\n}\n");
    expect(readFileSync(path, "utf8")).toBe("{\n  \"a\": 1\n}\n");
    // Roda em toda plataforma: trocar o escritor atômico por `writeFileSync`
    // deixa de garantir a privacidade que o ADR-0028 exige.
    if (process.platform === "win32") {
      const acl = inspectWindowsAcl(path);
      expect(acl).toBeDefined();
      expect(windowsAclIsPrivate(acl!.sddl, acl!.userSid)).toBe(true);
    } else {
      expect(statSync(path).mode & 0o077).toBe(0);
    }
    noTmp(dir);
  }, ACL_READ_BUDGET_MS);

  // O runner windows-latest levava 20–40 s por spawn do PowerShell 5.1 e o
  // `Set-Acl` com `FileSecurity` falhava lá; um `SystemRoot` sem powershell.exe
  // reproduz a dependência sem depender do runner: a gravação atômica precisa
  // funcionar só com o `icacls` nativo.
  test.skipIf(process.platform !== "win32")("não depende do PowerShell para a DACL do temporário (#589)", () => {
    const fakeRoot = makeTmpDir("astro-acl-root-");
    mkdirSync(join(fakeRoot, "System32"));
    copyFileSync(join(process.env.SystemRoot!, "System32", "icacls.exe"), join(fakeRoot, "System32", "icacls.exe"));
    const dir = makeTmpDir("astro-config-495-");
    const path = join(dir, "astro.config.json");
    const saved = { SystemRoot: process.env.SystemRoot, windir: process.env.windir };
    process.env.SystemRoot = fakeRoot;
    process.env.windir = fakeRoot;
    try {
      writeConfigFileAtomic(path, "{\n  \"a\": 1\n}\n");
    } finally {
      process.env.SystemRoot = saved.SystemRoot;
      process.env.windir = saved.windir;
    }
    expect(readFileSync(path, "utf8")).toBe("{\n  \"a\": 1\n}\n");
    // Lido de volta com o PowerShell real (o `fakeRoot` não tem um).
    const acl = inspectWindowsAcl(path);
    expect(acl).toBeDefined();
    expect(windowsAclIsPrivate(acl!.sddl, acl!.userSid)).toBe(true);
    noTmp(dir);
  }, ACL_READ_BUDGET_MS);

  // Symlink de arquivo exige privilégio no Windows; a recusa é coberta no POSIX.
  test.skipIf(process.platform === "win32")("recusa destino symlink sem tocar no alvo e sem tmp (#495)", () => {
    const dir = makeTmpDir("astro-config-495-");
    const target = join(dir, "real.json");
    writeFileSync(target, "original");
    const link = join(dir, "link.json");
    symlinkSync(target, link);
    let message = "";
    try {
      writeConfigFileAtomic(link, "novo");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      message = (error as Error).message;
    }
    expect(message).toContain(link);
    expect(message).not.toContain("original");
    expect(readFileSync(target, "utf8")).toBe("original");
    noTmp(dir);
  });

  test("recusa destino não-regular nomeando só o caminho (#495)", () => {
    const dir = makeTmpDir("astro-config-495-");
    const path = join(dir, "dir-destino");
    mkdirSync(path);
    let message = "";
    let code: string | undefined;
    try {
      writeConfigFileAtomic(path, "novo");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      code = (error as ConfigError).code;
      message = (error as Error).message;
    }
    expect(code).toBe("config_write_denied");
    expect(message).toContain(path);
    expect(statSync(path).isDirectory()).toBe(true);
    noTmp(dir);
  });
});

describe("config mínima: allowlist e paths têm default", () => {
  test("agent sem tools herda as 8 tools do modo zero-config (inclui `question` e `subagent`, #805)", () => {
    const raw = structuredClone(valid) as Record<string, unknown>;
    delete (raw.agent as { tools?: string[] }).tools;
    const cfg = validateConfig(raw);
    expect(cfg.agent.tools).toEqual([
      "read_file",
      "write_file",
      "edit",
      "grep",
      "list_dir",
      "run_command",
      "question",
      "subagent",
    ]);
  });

  test("paths ausente herda .astro/ledger.jsonl e .astro/audit.jsonl", () => {
    const raw = structuredClone(valid) as Record<string, unknown>;
    delete raw.paths;
    const cfg = validateConfig(raw);
    expect(cfg.paths).toEqual({ ledger: ".astro/ledger.jsonl", audit: ".astro/audit.jsonl" });
  });

  test("agent.tools vazio continua negando tudo", () => {
    const raw = structuredClone(valid) as Record<string, unknown>;
    (raw.agent as { tools?: string[] }).tools = [];
    expect(validateConfig(raw).agent.tools).toEqual([]);
  });

  test("agent.tools explícito não é ampliado", () => {
    const raw = structuredClone(valid) as Record<string, unknown>;
    (raw.agent as { tools?: string[] }).tools = ["read_file"];
    expect(validateConfig(raw).agent.tools).toEqual(["read_file"]);
  });

  test("agents.<nome> sem tools herda a allowlist do agente principal", () => {
    const raw = structuredClone(validWithAgents) as Record<string, unknown>;
    (raw.agent as { tools?: string[] }).tools = ["read_file"];
    delete (raw.agents as Record<string, { tools?: string[] }>).coder.tools;
    const cfg = validateConfig(raw);
    expect(cfg.agents?.coder.tools).toEqual(["read_file"]);
  });

  test("agent com profile e sem tools herda o mesmo default", () => {
    const raw = structuredClone(valid) as Record<string, unknown>;
    const agent = raw.agent as { tools?: string[]; model?: string; profile?: string };
    delete agent.tools;
    delete agent.model;
    agent.profile = "fast";
    (raw as Record<string, unknown>).modelPool = { fast: { model: "openai/gpt-4o-mini" } };
    const cfg = validateConfig(raw);
    expect(cfg.agent.profile).toBe("fast");
    expect(cfg.agent.tools).toEqual([
      "read_file",
      "write_file",
      "edit",
      "grep",
      "list_dir",
      "run_command",
      "question",
      "subagent",
    ]);
  });
});

describe("turn and round limits (#594)", () => {
  test("schema 1.x refuses to reinterpret run.maxTurns silently", () => {
    const raw = structuredClone(valid) as Record<string, unknown>;
    raw.version = "1.0.0";
    raw.run = { maxTurns: 12 };
    let caught: unknown;
    try { validateConfig(raw); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).code).toBe("config_migration_required");
    expect((caught as Error).message).toMatch(/run\.maxTurns[\s\S]*rounds[\s\S]*turns[\s\S]*version: "2\.0\.0"/);
  });

  test("run continua válido sem maxTurns (guardas do loop)", () => {
    const raw = structuredClone(valid) as Record<string, unknown>;
    raw.run = { checkpointAt: 0.8, noProgressSegments: 3, judge: "off" };
    expect(validateConfig(raw).run?.checkpointAt).toBe(0.8);
  });
});
