# Providers, credenciais e SDKs

Objetivo: guia de configuração de providers, validação manual de credenciais e criação de extensões (providers e tools).

| Cobre | Não cobre |
|---|---|
| Providers builtin, credenciais, preço, SDK de provider, SDK de tool, smoke manual | Contratos internos de sessão (ver `docs/decisions.md`) |

## Providers builtin

| Kind | Providers | Credencial | Onde |
|---|---|---|---|
| `openai-compat` | NVIDIA NIM, OpenRouter, Ollama/LM Studio | `credentialRef` (env nomeada ou `vault:<credentialId>`; opcional para provider local) | `src/providers/openai-compat.ts` |
| `codex-oauth` | Codex OAuth | `~/.codex/auth.json` (lido em runtime; o login da TUI grava nesse caminho) | `src/providers/codex-oauth.ts` |

Kinds de plugin são aceitos com `kind` custom e factory registrada por plugin (`src/plugins.ts`, `src/core/config.ts`).

Model cards e o layout `src/providers/<provider>/` ficam em `docs/provider-cards.md` (#553).

## Contas por subagente e fan-out (A4/A11)

Desde a ADR-0037 a conta deixa de ser exclusiva: cada execução registra `agent.created`/`agent.destroyed`, a conta é compartilhada até o limite (default 2, `spawn.maxConcurrent`; `agents.maxActive` é o teto do run e a requisição explícita) e o `astro locks` reporta execuções por conta. Um move de fallback/profile (A7) troca a conta do agente de forma atômica e gated, sob o mesmo limite. `spawn.parallel: true` (ADR-0008, #452) habilita o fan-out de `task` via lista `tasks`; o fan-out admite `limite - execuções já ativas` por conta e recusa o excedente. `spawn.parallel` ausente mantém a execução serial e uma falha/aborto de um filho não cancela os irmãos.

## Redirects (fail-closed, #442)

Nenhum fetch de provider segue redirect: completion, health, refresh e login usam `redirect: "error"`. Um 3xx vira erro classificado (`invalid_request` no completion e no refresh; `outage` no login) cuja mensagem pede a URL final, sem retry e sem reenviar `authorization` ou tokens a outro host (I-03). Não há upgrade automático de `http` para `https`: configure a URL final no `baseUrl`. Detalhe na linha SSRF de `docs/security-threat-matrix.md`.

## Sementes do catálogo e `astro models list` (#307)

`PROVIDER_CATALOG` (`src/providers/catalog.ts`) alimenta o wizard (`/provider add`) e `astro models list --seeds`:

| Chave | Kind | Endpoint / credencial | Modelos |
|---|---|---|---|
| `nvidia` | `openai-compat` | `https://integrate.api.nvidia.com/v1` · `NVIDIA_API_KEY` | `meta/llama-3.3-70b-instruct` |
| `codex` | `codex-oauth` | `~/.codex/auth.json` | `gpt-5.5` |
| `openrouter` | `openai-compat` | `https://openrouter.ai/api/v1` · `OPENROUTER_API_KEY` | `openai/gpt-4o-mini` |
| `openai-compatible` | `openai-compat` | definido no wizard (sem endpoint nem chave fixos) | vazio (modelo custom) |

`astro models list [--config <path>] [--seeds] [--json]` lista os modelos da config efetiva (união projeto/global/env; projeto vence na mesma `provider/id`) com origem, status, tags, contexto e preço, sem ler valor de credencial (I-03). `--seeds` acrescenta as quatro sementes; `--json` imprime um único payload `{ models, seeds? }`. A descoberta `GET /models` no endpoint é entrega separada, fora desta frente.

The shared `/provider add|edit` core (#629) serves the REPL, `astro setup`, and the TUI. The flow is catalog, name, endpoint, models and key; a pasted key is masked, kept out of React state and TTY history, and written through the same save/discard vault handler pair with rollback and redacted errors, while `codex-oauth` asks for the credentials file instead. In the TUI, Enter preserves the existing credential reference and explicitly emptying the field removes it; the REPL keeps its empty-input fallback.

## Perfis globais e `--provider` (#201)

Perfis vivem em `$ASTRO_HOME/config.json` (`ASTRO_HOME` sobrescreve); `~/.astro/providers.json` é o store legado, modo 0600, e nunca guarda segredo: só `credentialRef`. O schema rejeita campo desconhecido, header de autenticação e credencial embutida na `baseUrl`. Na primeira carga com `providers.json` válido e `state.json` sem `migrations.providers`, os perfis são importados para `config.json` (`providers` + `models`; em conflito por chave `config.json` vence e modelos unem por `provider/id`, sem duplicar; legado sem perfis não cria `config.json`); `activeProfileId` acompanha e o legado fica preservado byte a byte. Depois da migração, `config.json` é a única fonte: o legado não é mais lido por nenhum loader nem pela TUI, e `saveProfileStore` recusa a escrita direta com `ProfileStoreMigratedError` apontando `config.json`. O CRUD da TUI/REPL e `providers vault-import --apply` gravam nessa camada global por `saveProfileStoreToConfig`/`updateGlobalProviderCredentialRef` (#492/#491, `docs/config-parity.md`); o rótulo de exibição mora em `providers.<id>.name`. `--no-global-config` desliga a camada global, inclusive o store derivado. Store legado inválido falha com `ProfileStoreError` citando só o caminho, nunca o conteúdo (I-03).

| Precedência | Ordem |
|---|---|
| Definição do provider | `astro.config.json` > `$ASTRO_HOME/config.json` > perfil global de mesmo nome |
| Provider ativo | `--provider` > `ASTRO_PROVIDER` > `activeProfileId` (`providers.json` legado ou `config.json` após a migração) > provider do `agent.model` |
| Modelos | união; o projeto vence no mesmo `provider/id` |

## Broken references (PL-2, ADR-0041)

A missing or inactive executable model, provider, profile or credential reference fails before any provider request with `BrokenReferenceError` (`code: "broken_reference"`). The safe DTO names the known `source`, JSON `pointer`, `kind`, `reason`, an optional safe `displayRef`, and `actions = ["restore", "switch", "migrate"]`; control characters, secret-like values and opaque long-hex tokens are suppressed rather than copied into messages, causes or serialization.

Composition preserves an explicit orphan stored selection instead of silently substituting the project default. A stale lower-precedence selection hidden by flag, env or project profile remains inert; `resume` ignores stored selection and preflights the ledger identity. The next chat turn revalidates its frozen selected model, so reload cannot silently replace a vanished model. See [ADR-0041](adr/0041-provider-model-credential-lifecycle.md).

`baseUrl` precisa ser `http(s)` e não pode embutir credencial (userinfo ou query `key`/`token`/`secret`), no projeto e no store. `headers` aceitam só metadados (`X-Title`, `HTTP-Referer`): nome ou valor com cara de credencial (`Authorization`, `*api-key`, `*key`, `*secret`, `cookie`, `*token`, `Bearer sk-…`) é recusado nos dois (I-03); use `credentialRef`. O projeto não pode mudar o endpoint (`baseUrl`/`kind`) de um provider global herdando a referência global (`credentialRef`/`credentialsPath`) nem reutilizar em outro endpoint uma referência declarada na camada global ou no store (`$ASTRO_HOME/config.json` ou `~/.astro/providers.json`): a referência só chega ao endpoint onde foi declarada (ADR-0029). O endpoint é a URL canonicalizada (esquema, host, path e query) junto com o `kind` do provider. O mesmo endpoint com a mesma referência é aceito — a comparação canonicaliza a URL e o caminho do arquivo e compara o nome de variável de ambiente sem diferenciar maiúsculas (regra igual em todas as plataformas, para o comportamento não depender do SO); no store, use outra variável de ambiente para o provider do projeto. O contrato de paridade entre CLI, TUI e REPL — quem lê/grava cada ajuste e o que vence entre flag e valor salvo — está em `docs/config-parity.md` (D-31, D-CFG2/Q-10).

`quotaDomain` também é política: ele diz em qual conta o gasto do provider entra. Quando o domínio de origem de um provider que o projeto declara (mesmo id de um provider global ou reuso da referência global) tem limite em `quota`, o gasto continua em um domínio com limite declarado na camada global: um domínio sem limite passa no enforcement (que corta por domínio) e a troca fragmentaria o contador da conta. O limite do destino precisa estar na camada global — um limite só do projeto não conta, porque o projeto pode aumentá-lo. A regra vale só para o que o projeto declara — `config.json` e `providers.json` discordando sobre o domínio da mesma conta é divergência do usuário, não erro do projeto.

O ambiente declara providers por conjunto de variáveis: `OPENAI_*`, `NVIDIA_*` e `OPENROUTER_*`, cada um com `_API_KEY`, `_MODEL` e `_BASE_URL` opcional (defaults: `https://api.openai.com/v1`, `https://integrate.api.nvidia.com/v1`, `https://openrouter.ai/api/v1`). O conjunto completo vira um perfil efêmero com o id do provider (`openai`, `nvidia`, `openrouter`), usado só naquela execução e nunca gravado. Resolução (#472): `ASTRO_PROVIDER` escolhe o conjunto; sem ele, exatamente um conjunto completo (chave + modelo) é usado; sem ele e com dois ou mais conjuntos completos, `provider_env_ambiguous` lista os conjuntos e nada é escolhido. `ASTRO_PROVIDER` desconhecido é `provider_unknown`; apontando para um conjunto incompleto é `provider_env_incomplete`, citando a variável que falta — nunca há fallback para outro conjunto. Conjunto parcial nunca seleciona e as variáveis de um provider nunca selecionam outro. O ambiente é fallback: só entra quando as camadas (projeto/global) e o store não resolvem provider + modelo — dois conjuntos exportados não quebram uma config completa — ou quando `ASTRO_PROVIDER` nomeia um conjunto completo. Se uma camada já declara o mesmo id, o provider declarado vence e os modelos do ambiente não entram (evita mandar modelo de um provider para o endpoint/credencial de outro); seletor explícito nesse id é `provider_env_collision`. O conjunto do ambiente nunca sobrescreve perfil salvo nem no `/provider list`, e os ids `openai`/`nvidia`/`openrouter` são reservados no `add`/`edit` quando o conjunto correspondente existe no ambiente (o legado `env` continua sempre reservado), então o preset do catálogo segue funcionando sem as variáveis exportadas. Seletor apontando para conjunto incompleto com provider configurado de mesmo nome vira aviso, não erro. `ASTRO_MODEL` e `ASTRO_BASE_URL` foram removidos. `http://` em `*_BASE_URL` exige confirmação explícita (`ASTRO_ALLOW_INSECURE_BASE_URL=1`, dev); `https://` passa direto. Sem `astro.config.json` nem camada global, `chat`/`tui` usam as tools padrão (`read_file`, `write_file`, `edit`, `grep`, `list_dir`, `run_command`) com `permissions.mode: ask`: leitura comum é automática; caminhos críticos, escrita e shell pedem aprovação; `run` continua exigindo config explícita. `run_command` só executa com sandbox Docker (ADR-0027). Na TUI sem nenhum provider, `astro` abre a tela de providers antes da sessão; adicionar e ativar um perfil continua direto para a TUI. `chat` mantém o erro pedindo provider/config. Em projeto com `agent.profile`, `--provider` divergente é erro (o profile decide o modelo); `run.started` registra `providerSource` (definição) e `providerSelection` (quem escolheu).

CRUD: `/provider add` (catálogo ou custom), `/provider edit <nome|id>`, `/provider remove <nome|id>` e `/provider use <nome|id>`. Na TUI, o passo de credencial aceita o nome de uma variável de ambiente ou a chave colada; a chave vai para o cofre e o perfil guarda só `vault:<credentialId>` (I-03). `/provider` abre a tela cheia (a adicionar, e editar, d remover, t testar, l login Codex, → modelos do provider selecionado, enter ativar, esc voltar); com `→`, a tela lista os modelos do provider com `ref status contexto · preço` (cards de `modelInfo`, ou os modelos declarados do perfil como `active`), e `enter` no modelo troca o modelo da sessão inline (#555). O teste pede confirmação, usa a mesma chamada mínima de `providers test` e mostra `ok`/erro/latência. Em um perfil `codex-oauth`, `l` inicia o device flow, mostra URL/código e grava só o arquivo de credenciais (0600). A status bar mostra o provider ativo e a saúde (`n/d` até o primeiro teste ou troca de provider). `/provider use <nome>` continua trocando inline. `●` marca o perfil ativo salvo e `em uso:` mostra o modelo da sessão — os dois podem divergir após um `/model`. Perfis do projeto e o perfil efêmero do ambiente são somente leitura; remover um perfil referenciado pelo projeto é recusado.

PL-5 (#668): `/provider remove` and the TUI remove key run a guarded removal (`src/providers/removal.ts`). `preflightRemoval` reports safe blockers before any prompt — surviving model/profile references outside the provider's own defining layer, a revealed project layer shadowing the stored provider, and shared `vault:<id>` credential refs for credential targets — plus a random non-secret `operationId`. After the user confirms, `commitRemoval` revalidates turn activity, account locks, references and the credential revision synchronously under the target store lock (no await before the atomic `mutate()`), then audits `<kind>.remove.requested/.denied/.failed/.completed`; audit payloads carry only `operationId`, `target` and `reason`, never secrets, revisions or raw lock values (I-03). Credential deletion is compare-and-delete by id + `expectedRevision` (`Vault.removeExpected`) and is never cascaded from a provider removal; a failed wizard add compensates through the internal `ProfileManager.rollbackAddedProfile`, not through the interactive removal.

## Cofre local de credenciais (ADR-0019, #311)

O cofre vive em `~/.astro/vault.json` (`ASTRO_HOME` sobrescreve): diretório 0700, arquivo 0600, escrita atômica (`src/vault.ts`). No Windows o segredo é cifrado com DPAPI via PowerShell (segredo só por variável de ambiente do processo filho, nunca na linha de comando); fora do Windows o modo é `plain` 0600, aceito explicitamente com aviso em `astro health` e no start de `chat`/`tui` (`vaultPlainWarning`, fora do agregado de providers). Validação estrita rejeita campo desconhecido e erro cita só o caminho (I-03); `vault.json` é caminho crítico em `src/permissions.ts`; `redactSecrets` cobre o par `"secret": "..."` inteiro. A classe `Vault` (uma credencial ativa por provider) guarda o valor decifrado só em memória durante o uso — listagens e health nunca o expõem. `credentialRef` aceita `vault:<credentialId>` além de env nomeada: a resolução (`src/credential-ref.ts`) lê o valor do cofre em memória, erros nomeiam só o ref e id ausente ou malformado vira `ConfigError` (I-03); o ledger/audit continuam gravando o ref, nunca o valor. O load da config recusa ref que não seja env nomeada nem `vault:<credentialId>`, nomeando o campo e sem ecoar o valor (`parece um segredo` quando for o caso, inclusive para um segredo colado que tenha forma de nome de env, como `AKIA…`). Nome de env é maiúsculo (`[A-Z_][A-Z0-9_]*`), igual a `webSearch.apiKeyEnv`; ref em minúsculas é recusada no load. `astro providers health` e `providers test` resolvem o mesmo ref e mostram a origem no check (`credencial: vault` ou `credencial: env`), nunca o valor: id ausente é check `down` citando só o ref, ref malformada é `down` sem ecoar o conteúdo colado, e cofre plain vira check `warn` (fora do agregado `provider:`).

Migração: `astro providers vault-import <provider>` (`src/providers/vault-import.ts`) é dry-run por default — valida que o provider tem `credentialRef` de env e que o valor existe no ambiente sem gravar nada; `--apply` cria a credencial no cofre (`label` = nome da env) e troca só a referência no `astro.config.json` (provider do projeto) ou no `$ASTRO_HOME/config.json` (perfil global, #491), pela escrita atômica existente. Se a escrita falhar, a credencial recém-criada é removida (e a ativa anterior é restaurada). Perfil efêmero do ambiente, kinds que não leem o cofre e refs já migradas são recusados; no `--apply`, o modo `plain` fora do Windows exige `--allow-plain` (o dry-run já mostra o aviso). A saída mostra só refs, nunca o valor (I-03).

## Custo e preço

| Campo | Tipo | Comportamento |
|---|---|---|
| `price` | opcional por modelo | Sem preço curado, o ledger grava `costUsd: null` e os cards/listas mostram `n/d` — modelo FREE (slug `:free` ou preço 0/0, ADR-0025) mostra `grátis` (#511) |
| `price.fonte` / `price.verificado` | string / boolean | Curadoria: mantenha `verificado: false` até conferir na fonte |
| `pricing` (global) | `Record<"provider/model-id", PriceConfig>` | Sobrescreve `model.price` de modelos declarados para todo cálculo de custo; curadoria igual à de `price` |

Cálculo em `src/ledger.ts` (`estimateCost`), por 1M de tokens. Preço nunca vive no profile (ADR-0007); a tabela global é a única sobrescrita.

## Fallback entre providers (C6)

| Campo | Default | Comportamento |
|---|---|---|
| `priority` | 100 | Ordem da cadeia: menor atende primeiro; empate mantém a ordem declarada |
| `fallback` | `[]` (desligado) | Providers a tentar em falha, em ordem de prioridade |
| `maxRetries` | 2 | Retries por provider além da primeira tentativa; inteiro não negativo. Não se aplica quando o adapter `openai-compat` já esgotou as tentativas internas |
| `retryBackoffMs` | 1000 | Backoff linear entre retries (`retryBackoffMs × attempt`) |
| `timeoutMs` | 300000 | Prazo por tentativa para conexão, request e cabeçalhos; sem streaming, cobre também a resposta inteira. Estouro vira `network_timeout` citando o limite, a fase e `providers.<name>.timeoutMs` |
| `chunkTimeoutMs` | 900000 | Silêncio máximo entre chunks de um stream SSE, incluindo a espera pelo primeiro chunk; cada chunk reinicia o prazo (#475). Estouro vira `network_timeout` citando o limite, a inatividade e `providers.<name>.chunkTimeoutMs` |
| `streamTimeoutMs` | ausente (sem teto) | Teto total opcional de uma chamada com streaming; nunca reinicia por chunk. Estouro vira `network_timeout` citando o teto e `providers.<name>.streamTimeoutMs` (#519) |

Os três prazos (`timeoutMs`, `chunkTimeoutMs`, `streamTimeoutMs`) são inteiros positivos limitados a 2^31-1 ms (2147483647): a config rejeita acima disso e o timer interno faz clamp no mesmo teto, então um valor acima do alcance de `setTimeout` nunca vira um disparo espúrio de ~1ms (#735). Um corpo de resposta de erro cuja leitura é interrompida pelo próprio timer do adapter classifica `network_timeout` na fase de cabeçalhos ("resposta incompleta"), não a classe do status HTTP (#735).

Só `transient_rate_limit`, `outage` e `network_timeout` retryam (D-14); erros duros vão direto ao próximo da cadeia; esgotada a cadeia, o último erro sobe. Cada tentativa audita `provider.failure` {provider, errorClass, attempt} e o atendimento audita `provider.complete` {provider, model, durationMs, attempt} mais `costUsd` quando o preço é conhecido (callback por entry; sem preço o campo é omitido, D-10); o ledger registra o provider real que atendeu, não o wrapper. No caminho direto (sem fallback), cada tentativa do adapter audita `provider.attempt` {provider, model, attempt, durationMs, outcome, errorClass?, phase?} — sem prompt, corpo ou credencial (I-03); com fallback, o evento convive com `provider.failure`/`provider.complete` do C6, que seguem sendo a visão da cadeia. No Codex o adapter não tem retry interno, então `attempt` é sempre 1 por invocação e a numeração da cadeia fica nos eventos do C6. Falha de fábrica (ex.: credencial de um fallback ausente) não aborta a cadeia: vira `provider.failure` e o próximo é tentado.

Retry interno do openai-compat (F2): até 3 tentativas por chamada, com backoff exponencial (250ms → 10s) e `retry-after` limitado a 15 min. A janela interna do adapter (`windowMs`, default 60s, hoje não configurável por provider) limita só a **espera** entre tentativas, nunca a duração de uma tentativa — um timeout de 300s não consome a janela e mata o retry seguinte. Rede inalcançável (`ENOTFOUND`, `EAI_AGAIN`, `ENETUNREACH`, `EHOSTUNREACH`, `ENETDOWN`) é `outage` com piso de 30s. Quando o adapter esgota as tentativas internas, marca o erro e o fallback do C6 não repete a chamada: o teto composto segue sendo as tentativas internas, sem 3 × (1 + `maxRetries`) chamadas HTTP.

Cada chamada combina o cancelamento do run com prazos próprios (`src/providers/network.ts`): abort do caller continua cancelamento; o timeout próprio vira `network_timeout`, nunca `hard_quota` (#257). As fases são separadas — `timeoutMs` cobre conexão, request e cabeçalhos, e sem streaming cobre a resposta inteira; quando a resposta é um stream SSE, a fase troca ao reconhecê-lo e cada chunk, inclusive o primeiro, reinicia `chunkTimeoutMs` (#475), então uma geração longa e saudável não morre no limite de conexão; `streamTimeoutMs`, quando declarado, é o único teto total (#519). Um timeout próprio é classificado como `network_timeout` mesmo quando o cancelamento do run acontece na mesma janela (#519).

Gerenciamento: `bun src/cli.ts providers list` (prioridade e cadeia), `providers health` (relatório com prioridade) e `providers test <provider>` (1 chamada real mínima) — `src/health.ts`, `src/cli.ts`.

**Attempt capture (PL-3, #668).** Each logical provider call captures provider/model/endpoint/credential atomically in a per-turn `TurnCredentialGuard` (`RunRuntime.credentialGuard`, keyed by frozen `credentialRef` + `quotaDomain`); every same-provider retry — adapter-internal or outer C6 — reuses that capture. Credential-consuming leaves are recreated per logical call, so a credential that changes mid-turn (env, vault rotation, Codex auth file/account claim) is rejected before any fetch with `CredentialChangedError` (`auth`, `code: "credential_changed"`), which never retries and never falls back to another destination; the next turn accepts the new pair. Vault entries carry an opaque random `revision` (`randomUUID` on create/rotate; `"legacy"` until first rotation); captures stay private and redacted in JSON (I-03). Codex re-reads `auth.json` per logical call (read-only), refreshes at most once, and verifies the refreshed account claim before the request.

## Served models per turn (PL-7, #668)

Every primary completion that succeeds contributes its effective identity to an additive, ordered `servedModels: string[]` (`provider/id`) on the session-loop results, `RunReport` and `TurnResult`. `RunReport.model` / `TurnResult.model` keep the **requested** base model; `servedModels` lists who actually **served** — direct, routed, or the fallback destination that answered. Handoffs in the same multi-agent loop contribute in execution order with first-occurrence dedupe (A→B→A yields `A,B`). Auxiliary calls (compaction summarize, judge) and children created by `spawn_agent` are excluded and keep only their own ledger identity; no ledger, persisted-message or live-event schema changed. Collection validates each identity against a frozen catalog built from `RunRuntime.registry` at turn start plus the safe identifier rules (`safeReferenceDisplay`, `src/providers/references.ts`); rendering revalidates with the same safe rules, so a reload that drops a provider never erases a finished turn's served refs. Unsafe external values (opaque hex, secret-looking or control-carrying refs) are suppressed, never copied into reports or UI. REPL status and TUI `/log` show `[requested]` plus the served list: one identity in short form (`served q/b1`), several as a compact ordered summary (`served 2× q/b1 → r/c1`).

## Profile fallback (F-31)

Model pool profiles accept `fallback?: string[]` with names of other profiles. Startup validation rejects a missing profile, self-reference and cycles (the message cites the path, e.g. `p1 -> p2 -> p1`); `[]` is accepted and equals no fallback.

The `ProfileFallbackProvider` router (`src/providers/profile-fallback-provider.ts`) tries the requested profile and walks `fallback` in declared order (depth-first, without repeating a profile), rewriting `model` to each profile's model. The policy is the existing one (F-01/D-14): `auth`/`invalid_request` abort, `hard_quota` (`provider_quota_exhausted` on Codex) skips and `transient_rate_limit`/`outage` fall to the next profile after the internal retries. Each switch audits `profile.failure`/`profile.fallback`; C6's `provider.*` events carry the affected `profile`. Per the A7/S-13 rule, the destination requires a free account: the agent's lock migrates to the destination's account (`agent.identity` + `agent.lock.moved`) and an occupied destination is skipped (`profile.fallback_skipped`) before the gate, without entering the `fallbacks[]` trail; if no destination is free, the last error surfaces. The primary's credential never follows the switch — each profile uses its own `createProvider`. After a successful fallback, the run stays on the profile that served (sticky) while the agent holds that account; handoff/a new agent returns to the primary. Each profile's C6 chain follows the same account rule (`agent.lock.moved`, `provider.fallback_skipped`) and the provider that served also stays sticky for the run.

The `app` builds the router when the config declares `modelPool`. Providers are created on demand: a missing credential in one profile does not block the fallback. Each profile's chain is always wrapped by C6 (F-01 retry and `profile` in the audit); a request without `profile` follows the previous path (base model and C6 only with a declared provider fallback).

The ledger (F-31d) records the effective identity that served — `provider`, `model`, `credentialRef`, `quotaDomain` and the destination model's price — and the additive trail `fallbacks: [{profile, from_provider, to_provider, reason}]`; `profile` remains the requested profile, not the destination. Quota is checked per chain entry, in the destination domain and before the call, so `hard_quota` at the origin does not block a healthy destination. `credential.acquired` is only emitted when the provider is actually created, with the real identity; a cache hit does not acquire a credential. `run.started` carries the agent's `profile`.

`bun src/cli.ts pool health` extends `health` (F6-6): prints `{status, profiles, providers}` as JSON, with a per-profile status — `ok` when the primary provider responds, `degraded` when it is down but there is a healthy fallback in the chain, `down` when no path responds. Exits 0 only with the aggregate `ok`.

## Cheap/strong routing per agent (#58)

`agents.<name>.modelRouting` declares `cheapModel`/`strongModel` (`provider/id` active, in the same provider as the agent — an account switch requires approval). Compaction (summarization) calls with `purpose: "cheap"`; generation uses `strong` by default, and an undeclared side falls back to the agent's `model`. The router (`src/providers/model-routing.ts`) resolves the provider saved for the destination model — quota, cache and audit land on the model that served — and the ledger records the effective identity. `profile` and `modelRouting` do not combine: the pool already routes.

## Call profile per model (E1-E8, ADR-0012)

`models[].call` binds the uniform `lvl` scale 0 (low) … 4 (ultra) to each provider's parameter, without hardcoding:

```json
{
  "call": {
    "effort": { "param": "reasoning.effort", "map": { "0": "minimal", "1": "low", "2": "medium", "3": "high", "4": "max" } },
    "thinking": { "mode": "toggle", "param": "thinking.type", "on": "enabled", "off": "disabled" },
    "forbidden": ["temperature"]
  }
}
```

| Field | Behavior |
|---|---|
| `effort.param` / `effort.map` | `lvl` 0..4 → value accepted by the provider; without `lvl` it uses 2 when the model declares effort (E1); the path cannot point at a protocol root |
| `thinking.mode` | `always` sends `on`; `adaptive` sends `on` (the provider decides); `toggle` uses `on`/`off` per the choice (default `on`); `none` sends nothing (E2) |
| `forbidden` | paths removed from the body before sending and recorded in `usage["param.stripped"]` as `[{name, reason:"forbidden"}]`; protocol roots (`model`, `messages`, `input`, `stream`, `stream_options`, `tools`, `instructions`) are refused in the config (E8) |
| `call` in the session | `RunOptions.call`/`SessionOptions.call` = `{lvl?, thinking?}`; the E4/E5 automation receives `fixed` in `planEffortChange`/`applyEffortChange`, never overwriting the fixed value (E3) |
| `effort.auto` / `effort.autoJumpMax` / `effort.maxCumulativeJump` (root) | automatic escalation (M5, ADR-0024): `auto` defaults to `false` and only applies to models declaring `models[].call.effort`; on the no-progress signal it climbs up to `autoJumpMax` (1..2) per decision and up to `maxCumulativeJump` (0..4) above the baseline, never past `lvl` 4; each allowed jump and each cap/ceiling denial becomes `effort.jump` in the ledger, and a denial for an already-tried segment is silent |

`planEffortChange`/`applyEffortChange` (`src/call-profile.ts`) implement the E4/E5 rules as primitives: going down and up 1–2 levels is automatic; going up 3+ requires approval. With `effort.auto`, `planAutoJump` raises the level after the loop guard (L6, `run.noProgressSegments`) detects a no-progress segment, shrinking the delta to the `lvl 4` ceiling and to the accumulated budget; each allowed jump and each cap/ceiling denial becomes `effort.jump` in the ledger with `{from,to,delta,baseline,cumulative,allowed,reason,segment}`, without prompting (I-03), and a denial for an already-tried segment is not recorded. The lock is per run+agent: resume re-reads the last valid `effort.jump` of the same run, so caps and baseline do not reset; in multi-agent each agent has its own state and inherits only the config. `usage` records `lvl`, `effort`, `thinking` and `param.stripped` (E7); on a cache hit the `call` is not echoed, because no call was sent. Reasoning text (`reasoning_content`) is never persisted: the parser reads `content`, tool calls and usage, and only when the model card declares `reasoning` copies `reasoning_content` into a runtime-only field that becomes a turn event, never a message, ledger or audit entry (I-03, Q-08, #600). The Codex Responses adapter follows the same card gate and reads `response.reasoning_summary_text.delta` / `output_item.done` summaries per item; the final summary, including an empty one, replaces that item's deltas, and distinct items are concatenated in stream order without an added separator (#661).

Plugin providers do not receive `models[].call`; the plugin factory must read the config itself if it wants to apply effort/thinking. The fallback chain uses the destination provider's `models[]` entry when declared and, without it, does not inherit the primary's `call` (another protocol's parameter would break the call). The cache sits above the chain: changing a fallback destination's `call` only invalidates the entry after the TTL; the per-profile scope covers the profile's resolved model.

### E6 — official values re-verified (2026-10-30)

| Provider | Effort | Thinking | Source |
|---|---|---|---|
| Anthropic (4.6+) | `output_config.effort`: `low`, `medium`, `high`, `max`; default `high` (Opus/Haiku 5.5: `medium`) | `thinking.type: "adaptive"`; `enabled`+`budget_tokens` is legacy and 4.7+ rejects it | `docs.claude.com` (extended thinking / effort) |
| OpenAI (gpt-5.5/gpt-6) | `reasoning.effort`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; gpt-5.5 default `medium` | no toggle; reasoning is model-owned | `platform.openai.com` (reasoning guide) |
| DeepSeek | top-level `reasoning_effort` (official example: `high`) | `thinking.type: "enabled" \| "disabled"` | `api-docs.deepseek.com` |
| Kimi K3 (`kimi-k3.1-pro`) | top-level `reasoning_effort`: `low`, `high`, `max`; default `max` | always on, no toggle | `platform.kimi.ai` (chat completions) |
| Kimi K2.6 | — | `thinking.type: "enabled" \| "disabled"` | same |
| Kimi K2.7-code | — | always `enabled`; `disabled` returns an error | same |
| NVIDIA NIM (openai-compat) | `reasoning.effort` **when the model exposes it**; not verified for `meta/llama-3.3-70b-instruct` | model-dependent | `integrate.api.nvidia.com`; omit `call` if the model does not document the parameter |
| GLM via NIM | not verified | not verified | requires explicit config; nothing is hardcoded (E9) |

Suggested maps: Anthropic `{0:"low",1:"low",2:"medium",3:"high",4:"max"}`; OpenAI `{0:"minimal",1:"low",2:"medium",3:"high",4:"max"}`; DeepSeek `{0:"low",1:"low",2:"medium",3:"high",4:"high"}`; Kimi K3 `{0:"low",1:"low",2:"high",3:"high",4:"max"}`. The map is config, not a harness constant.

## Token counting (S-19, D-22)

`src/tokens.ts` counts messages and requests without a network call: native tokenizer registered per provider (`registerTokenizer`) or the documented 4 chars/token estimate. The result is `{tokens, source: "measured"|"estimate", tokenizer?}`; non-empty text never counts zero. `countMessageTokens`/`countRequestTokens` include content, tool calls and tool definitions; they are deterministic and read neither the environment nor secrets (I-03). `sanitize-external` and `handoff/compact` reuse `estimateTokens`; the chat `context-guard` keeps its own formula until S-17. Compaction (S-17) and the overflow retry consume this count.

## Objective judge (L4, ADR-0014, #450)

| `run.judge` | Calls | When |
|---|---|---|
| `off` (default) | none | — |
| `on` | one per completion | every completion without tool calls |
| `auto` | one per signal | first completion, checkpoint saved, resumed no-progress or previous `continue` |

Full contract (prompt, fail-safe, ceiling, audit) in `docs/adr/0014-loop-checkpoint-e-nao-progresso.md` (L4).

## Streaming (T3)

With `CompletionRequest.onToken`, `openai-compat` requests `stream: true` + `stream_options.include_usage` and consumes SSE (`data:`), aggregating content, sliced tool calls and usage. A 200 response that is not `text/event-stream` falls into the normal JSON parser (no deltas); error frames (`data: {"error":...}`) are classified by `code`/text as in the HTTP path (#554: `hard_quota`/`auth`/`invalid_request`/`outage`, never `hard_quota` from a timeout), and a stream with no frame at all becomes `ProviderError("outage")`. After the first token there is no retry and no provider/profile switch (`streamStarted`), to avoid duplicating text; cost uses the final chunk's usage (without a usage chunk, usage stays zero).

## Provider SDK (`src/sdk/provider.ts`)

Contracts: `Provider`, `CompletionRequest/Response`, `ToolDef`, `ProviderError` with `ErrorClass` (D-18). Registrable factory: `defineProviderFactory(kind, create)`. Test harness: `createMockProvider(script)` with `mockResponse`/`mockToolCall`. `Provider.complete(req, signal?)` receives the cancellation `AbortSignal` (F-06): pass it to `fetch` and do not classify abort as a provider error. At runtime, provider/profile switches in fallback and multi-agent handoff go through `approveSwap` (F-19); without it the switch stays `pending` and the run stops at a safe point. Multi-agent uses `providerFor(model)` to talk to the agent model's provider (F-31d), not the entry's.

Full example: `examples/provider-ollama/ollama.ts` (~90 lines).

## Tool SDK (`src/sdk/tool.ts`)

Contracts: `Tool`, `ToolManifest`, `ToolContext`, `ToolResult`, `ToolError`. `validateManifest` (I-12) fails early at plugin load via `defineTool`. Harness: `createMockTool`. Errors come back as a result (`toolFailure`/`toolSuccess`), not as an exception.

Full example: `examples/tool-sql/sql.ts` (~70 lines).

## Creating a provider

| Step | What |
|---|---|
| 1 | Implement `Provider.complete(req)` returning `CompletionResponse` |
| 2 | Classify failures with `ProviderError` (`transient_rate_limit`, `hard_quota`, `auth`, `outage`, `network_timeout`, `invalid_request`) |
| 3 | Read the secret from `env[credentialRef]` or `vault:<credentialId>` (I-03) — never from plaintext config |
| 4 | Wrap with `defineProviderFactory("meu-kind", create)` and export it in a plugin `definePlugin({ name, providers: [factory] })` (`meu-kind` is a placeholder, kept verbatim) |
| 5 | Test with `createMockProvider` and a mock server — no real network |

## Plugin trust (I-13)

| Entry in `plugins` | Loads? |
|---|---|
| Local path (`./x.ts`, absolute) inside the run's cwd | Only with the cwd trusted/approved in trust (#255). Untrusted folder and no TTY: warn and continue without the plugin — importing would run project code before approval |
| Remote package (`meu-plugin`, `@org/plugin`) | Only if listed in the run env's `ASTRO_PLUGIN_ALLOWLIST` (comma-separated); outside it, warn and continue without the plugin |

A relative path resolves from the run's cwd, not the process directory. A local path outside the cwd (including via symlink) is ignored: folder trust does not cover external code. A `file:` URL is treated as a remote package: it requires the env's `ASTRO_PLUGIN_ALLOWLIST` and does NOT go through cwd confinement; prefer a local path to inherit folder trust.

The loader validates the full tool manifest (I-12); a plugin tool without the required fields is ignored at load with a warn. Dispatch revalidates and denies with `invalid_manifest` (#264).

`astro config push` does not publish a config with `plugins` without `--allow-plugins`, and `pull` strips plugins from the pulled config without the same flag (the saved config records `provenance.registry`). The env is the only trust anchor a pulled config cannot change.

## Manual smoke per provider

Automated tests never call real providers. To validate real credentials, once per provider:

| Provider | Preparation | Command | `agent.model` |
|---|---|---|---|
| NVIDIA NIM | export `NVIDIA_API_KEY` | `bun src/cli.ts run "diga oi"` | `nvidia/meta/llama-3.3-70b-instruct` |
| OpenRouter | export `OPENROUTER_API_KEY` | same | `openrouter/openai/gpt-4o-mini` |
| Codex OAuth | authenticated session in `~/.codex/auth.json` | same (no key export) | `codex/gpt-5.5` |

Missing variable: fails before any call, with typed error `credential_missing` (#510) — `erro: credential_missing: defina <NOME_DA_VARIAVEL> no ambiente (provider "<id>") · exporte a variável no shell ou salve a credencial no cofre (astro providers vault-import; /provider na TUI)` (live error message, kept verbatim until the UI wave). The message cites the name, never the value. A missing vault id follows the same rule: the message cites only `vault:<credentialId>` and the next step is saving to the vault.

In the TUI, an active provider/model credential that does not resolve is detected locally before the first prompt (#616), with no network call: boot names only the ref and opens the saved provider's credential step, keeping provider and model. The pasted key goes to the vault and only `credentialRef` changes in the layer that declared the provider (project or `$ASTRO_HOME/config.json`); an env var name remains accepted and its value is never stored. Cancelling, or saving a reference that still does not resolve, exits with an actionable message and without switching identity (I-08); `--provider`/`ASTRO_PROVIDER` follow the documented precedence and non-interactive commands neither ask nor write.
