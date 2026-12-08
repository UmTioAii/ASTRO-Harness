import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Auditor } from "../audit";
import { loadEffectiveConfig } from "../providers/profiles";
import { MCPRegistry, mcpToolName } from "./registry";
import { mcpTools } from "./tool";

const USAGE_MCP = `usage: mcp <subcommand> [--config <path>]
  list                  list MCP servers and discovered tools
  test <server> <tool>  run the tool; --args '<json>' (default: {})`;

/** Saída injetável para teste; defaults seguem o convênio do ASTRO. */
export interface McpCliOptions {
  cwd?: string;
  out?: (line: string) => void;
}

/** CLI de diagnóstico MCP (C2f, #56): list | test. Retorna exit code, nunca process.exit. */
export async function runMcpCommand(argv: string[], opts: McpCliOptions = {}): Promise<number> {
  const cwd = opts.cwd ?? process.cwd();
  const out = opts.out ?? ((line: string) => console.log(line));

  let sub: "list" | "test" | undefined;
  let server: string | undefined;
  let tool: string | undefined;
  let args: unknown = {};
  let argsProvided = false;
  let configProvided = false;
  let configPath = "astro.config.json";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--config" || arg === "--args") {
      if (arg === "--config" && configProvided) {
        out("error: duplicate --config");
        return 1;
      }
      if (arg === "--args" && argsProvided) {
        out("error: duplicate --args");
        return 1;
      }
      const value = argv.at(i + 1);
      if (value === undefined || value.startsWith("-")) {
        out(`error: missing value for ${arg}`);
        return 1;
      }
      i++;
      if (arg === "--config") {
        configPath = value;
        configProvided = true;
      } else {
        try {
          const parsed: unknown = JSON.parse(value);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("non-object");
          args = parsed;
          argsProvided = true;
        } catch {
          out("error: --args must be a valid JSON object");
          return 1;
        }
      }
      continue;
    }
    if (arg === "list" || arg === "test") {
      if (sub !== undefined) {
        out(`error: duplicate subcommand: "${arg}"`);
        return 1;
      }
      sub = arg;
      continue;
    }
    if (sub === "test") {
      if (server === undefined) server = arg;
      else if (tool === undefined) tool = arg;
      else {
        out(`error: too many arguments for test: "${arg}"`);
        return 1;
      }
      continue;
    }
    if (sub === "list") {
      out(`error: too many arguments for list: "${arg}"`);
      return 1;
    }
    out(`unknown subcommand: "${arg}"`);
    out(USAGE_MCP);
    return 1;
  }

  if (sub === undefined) {
    out(USAGE_MCP);
    return 1;
  }
  if (sub === "list" && argsProvided) {
    out("error: --args is only valid with test");
    return 1;
  }
  if (sub === "test" && (server === undefined || tool === undefined)) {
    out("error: test requires <server> and <tool>");
    out(USAGE_MCP);
    return 1;
  }

  try {
    const config = loadEffectiveConfig(resolve(cwd, configPath)).config;
    const servers = config.mcpServers ?? {};
    if (sub === "list" && Object.keys(servers).length === 0) {
      out("no MCP server configured");
      return 0;
    }

    const registry = new MCPRegistry({ servers, warn: (message) => out(`warning: ${message}`) });
    try {
      if (sub === "list") {
        const { failed } = await registry.connectAll();
        const failedOf = new Map(failed.map((entry) => [entry.server, entry.error]));
        const tools = mcpTools({
          registry,
          servers,
          // list não executa tool: nada a auditar, sem efeito de criar arquivo.
          audit: { append: () => {} },
          reserved: [],
          warn: (message) => out(`warning: ${message}`),
        });
        for (const name of Object.keys(servers)) {
          const serverConfig = servers[name]!;
          const state = serverConfig.enabled === false
            ? "disabled"
            : failedOf.has(name) ? `unavailable: ${failedOf.get(name)}` : "enabled";
          out(`Server: ${name} — ${serverConfig.transport}, ${state}`);
          if (serverConfig.enabled === false) continue;
          const namespace = mcpToolName(name, ""); // prefixo `mcp__<server>__` do contrato (#56)
          const mine = tools.filter((entry) => entry.manifest.name.startsWith(namespace));
          if (mine.length === 0) out("  (no tools discovered)");
          for (const entry of mine) out(`  ${entry.manifest.name}  ${entry.manifest.description}`);
        }
        return 0;
      }

      // test: descobre, executa e audita via adaptador (mcp.call sem argumentos/resposta, I-03).
      await registry.connectAll();
      const audit = new Auditor(resolve(cwd, config.paths.audit));
      const tools = mcpTools({
        registry,
        servers,
        audit,
        reserved: [],
        warn: (message) => out(`warning: ${message}`),
      });
      const wanted = mcpToolName(server!, tool!); // garantidos pelo check de "test" acima
      const found = tools.find((entry) => entry.manifest.name === wanted);
      if (found === undefined) {
        out(`error: tool "${wanted}" not found`);
        return 1;
      }
      const result = await found.execute(args, { cwd, run: `mcp-cli-${randomUUID()}`, agent: "cli" });
      if (result.isError) {
        out(`error: ${result.output}`);
        return 1;
      }
      out(result.output);
      return 0;
    } finally {
      registry.close();
    }
  } catch (error) {
    out(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
