MCP (Model Context Protocol) client in ASTRO (C2, #56): `mcpServers` config, stdio/http/sse transports and registry with isolation.

| Covers | Does not cover |
|---|---|
| Config, transports, lifecycle, reconnection with backoff, trust model, tool adapter, wiring in `runTask` and CLI | JSON-RPC protocol details (`src/mcp/`) |

## Config (`mcpServers`)

| Field | Rule | Default |
|---|---|---|
| `transport` | `stdio` \| `sse` \| `http` | mandatory |
| `command` + `args` + `env` | `command` mandatory in stdio; an `env` value or `args` entry in credential shape is refused naming only the field — the same screening as `config push` (#496) | `args: []` |
| `url` + `headers` | `url` mandatory in sse/http; header name follows the token grammar (RFC 7230); an auth header only as `env:NOME` (live literal, kept verbatim); the `env:` prefix is reserved and a literal value that looks like a credential is refused | — |
| `retryBackoffMs` | positive integer, base of the exponential backoff between reconnections; 30s ceiling | `1000` |
| `timeoutMs` | positive integer, per request | `30000` |
| `enabled` | boolean; `false` stays out of the registry | `true` |
| name (`mcpServers.<nome>`) — key notation kept verbatim | `[A-Za-z0-9][A-Za-z0-9_-]*`, without `__` (the namespace separator) or `/` | — |

`env:NOME` (kept verbatim) uses an uppercase variable name (`[A-Z_][A-Z0-9_]*`) and **only counts in `headers`**: in `env` and `args` the value is literal, so a secret there is refused by name (last segment `KEY`/`TOKEN`/`SECRET`/`PASSWORD`… or names `AUTH`/`COOKIE`; `AUTH_MODE` and `TOKEN_ENDPOINT` pass) or by value (prefixes, `--flag=valor`, `chave=valor`, `--flag valor` — live value shapes, kept verbatim —, PEM, JWT, long hex). It is heuristic, not a guarantee — as in `headers`. The `env:` prefix is reserved in headers: a literal value starting with it is treated as a reference and rejected if the name is invalid. `headers` only take effect in `sse`/`http`; in `stdio` they are ignored.

## Transports (`src/mcp/transport/`)

| Transport | Semantics |
|---|---|
| `stdio` | process spawn; JSON-RPC over newlines. **Sanitized env** (reuse of `sanitizedEnv`): inherits from the host only what does not look like a secret (PATH/HOME etc.); keys, tokens and passwords are removed (I-03). The config's explicit `env` is additional |
| `http` | streamable HTTP: one POST per request with `mcp-session-id` kept; JSON response or `data:` stream event. **404 with a session sent = expired session** → dead transport → the registry reconnects with a new session. A network/5xx error does not kill it: each request is a new fetch and self-heals |
| `sse` | legacy: GET opens the stream and receives the `endpoint`; a 2xx POST is fire-and-forget (responses over the stream, correlated by id); a non-2xx POST rejects the pending item with `HTTP <status>`. The `endpoint` must have the **same origin** as `url`: another origin fails the connect before any POST, and the first endpoint received stays pinned (I-03) |

Per-request timeout on all three: it aborts only its own pending item; the transport stays usable.

Stdio pipe failure: an `error` on the child's stdin/stdout, or a failed write/flush, fails **every** pending request with an `MCPError` that describes the transport failure, closes the transport and kills the child — the failure path reaps it, not only `close()` (#643). Later calls keep that first cause, and the stream detail is capped at 200 characters so the description stays bounded whatever the config. `close()` is idempotent.

Redirects are not followed on the `http` and `sse` transports (GET and POST use `redirect: "error"`): a 3xx becomes a network failure and the credential header never reaches the `Location` destination (I-03); on connect that marks the server unavailable and, in an already-open request, the error surfaces to the caller.

## Registry (`src/mcp/registry.ts`)

- Tool namespace seen by the model: `mcp__<server>__<tool>`; a collision with a builtin/plugin or another MCP tool is ignored with a warn (a builtin is never overwritten).
- `connectAll` with isolation: an individual failure becomes warn + `failed`, it does not bring the others down.
- `call`: a tool error (protocol, live transport) propagates raw, **without re-execution**; transport death reconnects **once** (dedup per server; concurrent callers share the attempt) and resends the `tools/call` — the tool may execute twice (at-least-once).
- Backoff: a connection failure enters exponential cooldown (`retryBackoffMs × 2^(failures−1)`, 30s ceiling); during the cooldown, `call` fails fast with `nova tentativa em <ms>` (live message, kept verbatim) and **does not spawn**. Success zeroes the backoff. The failure is counted **once per shared reconnection attempt**, not per concurrent caller (#148).
- `close` is terminal: `call`/`connectAll` after `close` reject with `registro MCP fechado` (live message, kept verbatim) and nothing spawns afterwards.
- Lifecycle without orphans: every discarded client is closed first; an in-flight reconnection respects `close()`.

## Adapter (`src/mcp/tool.ts`)

- The namespaced tool enters the **same allowlist** as the agent (I-01); outside it it does not appear in `defs()` nor run.
- Audit `mcp.call` with `{server, tool, durationMs, status}` — without arguments or response (I-03); the server's `isError` counts as `error`.
- A tool failure becomes an error `ToolResult`; the executor timeout covers the worst case of the registry retry.
- Manifest: `risk: high`, `idempotent: false`, `retryable: false` (opaque tool) and `sideEffects` per transport.

## Wiring (`src/core/app.ts`)

- `connectAll` at the start of the run; a server that failed stays unavailable and the run continues.
- A `mcp__*` tool on the allowlist that was not discovered is skipped with a warn; it does not bring the config down (only an unknown tool without a prefix stays an error).
- The MCP servers' explicit `env` and the **union** of the names referenced by `headers` (`env:NOME`) enter `secretEnvNames`, except system names (PATH/HOME/TEMP etc.): `run_command` and any stdio child do not see the remaining values (I-03).
- `close()` in the run's `finally`, including when the session fails — no orphan process.

## Trust model

An MCP stdio server is **arbitrary code**: it runs with a sanitized env and the `command` is the responsibility of whoever writes the config. In `headers`, use `"env:NOME_DA_VARIAVEL"`: the value is resolved at connect time, only reaches the HTTP/SSE server and is not written back to the config (I-03). A missing variable, a value with a non-printable-ASCII character or a literal auth header fail before the network; the message cites only the name. In a neutral header, the literal-value block is **heuristic** (known prefixes, `Bearer`/`Basic` with token, JWT); it is not a guarantee that any arbitrary secret will be detected — that is why the header variable name, of any server, is also removed from `run_command` and from every stdio child.

## CLI (`astro mcp list|test`)

- `astro mcp list`: connects the enabled ones and lists the discovered tools; a down server becomes `indisponível` (live output, kept verbatim) and does not bring the command down.
- `astro mcp test <server> <tool> [--args '<json>']`: runs the tool via the adapter (audit `mcp.call` without arguments/response, I-03); `isError` exits with code 1.
- `--config <path>`: alternative config (default: `astro.config.json`); a repeated flag is rejected — the duplicate guard applies to `--config` **and** to `--args`.
- `--args` only counts in `test` and is validated before connecting; `list` rejects extra arguments.

## Limitations and pending items

Tree kill on win32 and stderr draining in stdio (#115); CRLF SSE framing in sse (pending micro-PR).

`close()` while a `connectAll` handshake is still parked waits for that `initialize` to answer or hit `timeoutMs` before the child is killed (the connecting client is not in `state.client` yet). This is pre-existing and bounded; the intended behaviour for the next slice is to close the client that is still connecting, so shutdown never waits for the handshake.

## References

#56, PRs #115/#116/#117/#143/#144 and issue #139 (headers via `env:NOME`); I-01/I-03/I-04 in `docs/invariants.md`; D-02 (zero deps), D-09 (audit).
