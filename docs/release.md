# npm release

Goal: publish `@umtioai/astro-harness` (gate in #230), from the bump to post-publish verification and rollback.

| Covers | Does not cover |
|---|---|
| Version, notes, CI gate, pack, clean install, TUI with mock provider, publish, verification, rollback | Merge (`docs/ci.md`), user installation (`README.md`), credentials and vault (`docs/providers.md`) |

## 1. Prerequisites

| # | Condition | Owner |
|---|---|---|
| 1 | Blocks 0–4 of #230 closed; #58 and #138 outside the gate | #230 |
| 2 | `name` in `package.json` equal to the published package (same scope spelling) | `package.json` |
| 3 | `bun test` green in 10 consecutive runs and `bun run typecheck` green | §3 |
| 4 | Release-PR CI green: `test` on both OSes, `eval` and `secrets` | `docs/ci.md` |
| 5 | `npm config get "@umtioai:registry"` = `https://registry.npmjs.org/` (if `undefined`: `npm config set "@umtioai:registry" https://registry.npmjs.org/`); another value aborts | human |
| 6 | npm account in the public scope, 2FA/`npm login` and `gh` authenticated; version/tag/notes agreed in the issue | human |

The `.npmrc` `@scope:registry` beats `--registry` and `publishConfig.registry`: with a divergent `name`, a wrong map (`@umtioaii:registry=https://npm.pkg.github.com`, one `i` too many) publishes outside npmjs with exit 0; that is why publish, view, install and rollback pin `--@umtioai:registry=https://registry.npmjs.org/`.

`export PKG=@umtioai/astro-harness` (= `npm pkg get name`). A new scope is not an update: `npm view "$PKG" version` must answer on the public registry.

## 2. Version and notes

- `version` in `package.json` is the only source (`npm pkg get version`); `dist/` is generated and does not enter git. Pre-release: `0.1.0-alpha.N` → `N+1`; a new base (`0.2.0-alpha.1`) only when the milestone closes; config compatibility follows `ADR-0028`.
- Notes: there is no `CHANGELOG.md`; the GitHub Release of the tag is the record. Group by type (`feat`, `fix`, `docs`, `chore`) the PRs since the previous tag (`git log --oneline <previous-tag>..HEAD`; without a tag, use `npm view <pkg> time.modified`) and highlight config deprecations.
- Bump in a `chore/230-release-<version>` PR (`package.json` only), squash merge; the tag stays on the merge commit, never local.

## 3. CI gate

At the head of the release branch, in Git Bash/WSL (the loop is bash), with a frozen lockfile:

```bash
bun install --frozen-lockfile
bun run typecheck
for i in $(seq 1 10); do bun test || { echo "run $i failed"; exit 1; }; done
bun run build
bun run smoke
```

- The 10 runs are consecutive and on the same commit; intermittency fails the gate, it does not become "green with a caveat". The `docs/ci.md` jobs run on the PR and block the merge; record it in the issue. `smoke` re-runs the build and validates `dist/launcher.js` with Node without Bun on the `PATH` (`scripts/smoke.ts`), including `astro --help` and the help without TTY.

## 4. Package and clean install

After the merge, at the repo root, create the tag on the merge commit and work on it (on stable, remove `--prerelease` and swap `--tag alpha` for `--tag latest` in §6; `<notas.md>` outside the repo, otherwise the dirty tree aborts before the Release); §1 and §4–§8 in the same shell, without a dirty worktree:

```bash
MERGE=$(gh pr view "<pr-do-bump>" --json state,mergeCommit -q 'select(.state=="MERGED") | .mergeCommit.oid') || exit 1
[ -n "$MERGE" ] && [ "$MERGE" != "null" ] || exit 1
git fetch origin main --force && git switch --detach "$MERGE" && [ "$(git rev-parse HEAD)" = "$MERGE" ] && [ -z "$(git status --porcelain)" ] || exit 1
TAG="v$(npm pkg get version | tr -d '"')" && [ "${#TAG}" -gt 1 ] || exit 1
REMOTE_TAG=$(git ls-remote --tags origin "refs/tags/$TAG") || exit 1
[ -z "$REMOTE_TAG" ] || { echo "tag $TAG already exists"; exit 1; }
gh release create "$TAG" --title "$TAG" --target "$MERGE" --prerelease --notes-file "<notas.md>" || exit 1
bun install --frozen-lockfile
PACKDIR=$(mktemp -d) && npm pack --pack-destination "$PACKDIR"
TARBALL=$(ls "$PACKDIR"/*.tgz 2>/dev/null) && [ -n "$TARBALL" ] && [ "$(printf '%s\n' "$TARBALL" | wc -l)" -eq 1 ] || { echo "pack: expected 1 .tgz"; exit 1; }
```

- `prepack` runs the build and `prepublishOnly` the typecheck; do not use `--ignore-scripts`. The clean install downloads the pinned `bun` (`ADR-0017`, `ADR-0018`): ~100 MB and network.

Clean install, without host config or `ASTRO_HOME`:

```bash
TMP=$(mktemp -d) && cd "$TMP"
npm init -y >/dev/null
npm install "$TARBALL"
./node_modules/.bin/astro --help | grep -q "astro run" && echo "help ok"
```

- `--help` exits 0 and lists `astro run`; without TTY, `astro` with no arguments prints the help. Windows/PowerShell: `.\node_modules\.bin\astro.cmd --help`.

## 5. TUI and mock provider

The gate has two parts: automatic (`bun run smoke:packed`, #542) and manual (wizard, `/model` and approvals), both without a real credential.

```bash
bun run smoke:packed          # --json: machine summary
```

| Step | Proof |
|---|---|
| build + `npm pack` + install | 1 `.tgz` with the `package.json` version; `npm i --no-audit --no-fund <tgz>` in a temp dir with the identity checked |
| `--version` / `--help` / `doctor` | `astro <version>`; `astro run` and `astro chat`; `0 fail` with a temporary `ASTRO_HOME` |
| TUI | first frame `ASTRO v<version> · mock/mock-model`; `/providers` → `t` → enter shows `mock: ok · <latency>`; 1 turn; `/log` opens with a header (endpoint `http://127.0.0.1:<port>/v1`) and a `[turn] turn completed` line (live lane, kept verbatim); mock with exactly 1 `POST /chat/completions` (model, prompt, `Authorization`); ctrl+c (keypress) at exit 0 |

- The TUI runs the installed `dist/cli.js` with the package's Bun (the same order as `dist/launcher.js`: platform package, then `bun/bin` without the ~450-byte placeholder; never the host's PATH) plus `--preload scripts/packed-smoke-tty.ts`, which makes the pipe pass through a TTY (Ink and `runTui` only look at `isTTY`). The step is mandatory on every platform and has no tolerance flag: the preload falsifies `isTTY`, so the message "needs an interactive terminal" means the preload did not run and the run fails. No frame in 30 s also fails (with the child dead, it fails immediately). The `--json` summary brings `tuiBooted` and `ok` is only `true` with the TUI step `passed`; any other combination exits `ok: false` and exit 1.
- The fake TTY proves neither signals nor termios: `\u0003` on the pipe is an Ink keypress (not SIGINT) and that is what the table above exercises; the size is fixed at 100x40 and `setRawMode` is a no-op; real ctrl+c stays in the manual smoke.
- Signals: the handler kills the child (SIGKILL after ~2 s if the normal kill is not enough), removes the temporary root and exits once with 130 (SIGINT) or 143 (SIGTERM). Windows limitation: a programmatic `kill` of the child arrives as `exit=143` without running the handler, and `kill -9`/`taskkill /F` may leave `astro-packed-smoke-*` in temp; the handler covers Ctrl+C/SIGTERM on the smoke process, not an external kill.
- Hermetic: mock on `127.0.0.1` with an ephemeral port (a non-positive port is an error, never `:0`), a fake key via `credentialRef` (`ASTRO_PACKED_SMOKE_KEY`; the mock's health answers 401 without the Bearer, so the `ok` line proves the ref resolution), `ASTRO_HOME`/project/trust/tarball under a single temporary root removed at the end (trust is seeded with the canonical path `ensureTrustedCwd` compares; terms acceptance is seeded at the current version, for the same reason, because the #479 gate runs before the first frame) and, without an inherited `NPM_CONFIG_CACHE`, the npm cache points outside the host's `~/.npm`. Network only on `npm install` (§4).
- The terms screen is **not** exercised by the smoke (the home already comes with the acceptance): refusal, acceptance, `trust`/`migrations` preservation and the no-TTY path are in `tests/terms.test.ts`, `tests/chat-boot.test.ts` and `tests/tui-terms-boot.test.ts`.

Manual — what the script does not cover (wizard and screens), in the clean directory of §4 in an interactive terminal:

```bash
node scripts/mock-openai.mjs &          # from the repo root; loopback, no external call
cd "$TMP" && mkdir -p "$TMP/astro-home" && export ASTRO_HOME="$TMP/astro-home"
ASTRO_ALLOW_PRIVATE_URLS=1 ./node_modules/.bin/astro    # opt-in of this process only
```

| Step | Value |
|---|---|
| add (`a`) | `custom`, name `mock`, base URL `http://127.0.0.1:8787/v1` |
| models / credential / save | `mock-model` / empty (local provider, no key); saving activates and opens the TUI |
| in the TUI | `/model` (#511): model card with a price label (`free`/`price`/`n/d` — live labels) |

- `ASTRO_ALLOW_PRIVATE_URLS` applies to the process and its children and only affects `outboundUrlProblem` URLs (provider, `web_fetch`, webhook, MCP, telemetry, skill); contract in `docs/web-tools.md`. Outside the TUI, `astro providers test mock` requires `astro.config.json`; `401/403` is credential, timeout or refusal becomes `outage`; the screen and `providers.json` never show a secret (`I-03`). Real provider: `docs/providers.md`.

## 6. Publication

Publish the already-tested `.tgz`, with the pre-release tag:

```bash
[ -n "$TAG" ] && [ -f "$TARBALL" ] && [ "$(tar -xOf "$TARBALL" package/package.json | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).version')" = "${TAG#v}" ] || exit 1
npm publish "$TARBALL" --tag alpha "--@umtioai:registry=https://registry.npmjs.org/"
```

- `publishConfig.access: public` comes from the `package.json`; do not pass a divergent `--access`. Publishing a `.tgz` runs no hooks (§3/§4 apply). `--tag alpha` moves only `alpha`; `latest` only by decision (§7); a failed publish may have written the version: follow §8 (check the registry, new version/deprecate). 2FA: let npm ask for the code; do not pass `--otp` (it stays in history); token via `npm login` or `//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}` in the `.npmrc` (never in the repository, `I-03`).

## 7. Post-publish verification

```bash
npm view "$PKG" version dist-tags --json "--@umtioai:registry=https://registry.npmjs.org/"
TB=$(npm view "$PKG@alpha" dist.tarball "--@umtioai:registry=https://registry.npmjs.org/")
printf '%s\n' "$TB" | grep -q '^https://registry.npmjs.org/' || { echo "wrong registry: $TB"; exit 1; }
TMP2=$(mktemp -d) && cd "$TMP2" && npm init -y >/dev/null
npm install "$PKG@alpha" "--@umtioai:registry=https://registry.npmjs.org/"
./node_modules/.bin/astro --help | grep -q "astro run" && echo "publish ok"
```

| Verification | Expected |
|---|---|
| `version`, `dist-tags.alpha`, `latest` and the `dist.tarball` host | published version; `latest` unchanged or moved by issue decision; host `registry.npmjs.org` |
| New install via `@alpha`; `--help` and TUI + mock | exit 0, commands listed; §5 |
| GitHub Release `v<version>` | tag and release created in §4; **title is exactly the tag** — `gh release view "$TAG" --repo UmTioAii/ASTRO-Harness --json name -q .name` prints `$TAG` (`--repo` is required: §7 ends inside `$TMP2`, not a git repository); without it the fallback in #1034 appears; notes match |

## 8. Rollback

| When | Action |
|---|---|
| Before the merge | close the PR; nothing was published |
| After the merge, publish did not run | `gh release delete "v<version>" --repo UmTioAii/ASTRO-Harness --cleanup-tag --yes` |
| After the merge, publish failed | `npm view "$PKG@<version>" version "--@umtioai:registry=https://registry.npmjs.org/"`: absent → delete tag/Release as above; present → keep/repair the Release at `$MERGE` (recreate with §4) and publish a new version/deprecate |
| Defective version (includes a secret) | revoke the credential (`I-03`); publish the next version with the fix, without rewriting the existing one; `npm unpublish` only within 72 h, without dependents and with the owner's decision |
| Wrong pre-release or `latest` | `npm dist-tag add "$PKG@<good>" alpha "--@umtioai:registry=https://registry.npmjs.org/"` (or `latest`); if the bad version stays installable, `npm deprecate "$PKG@<bad>" "broken; use <good>" "--@umtioai:registry=https://registry.npmjs.org/"` |

- `npm unpublish` is an exception: it breaks installations and the registry may refuse. Prefer deprecate + a fixed version; a published version accepts no overwrite. Adjust the GitHub Release (pre-release/deprecated) and record it in the issue.

## References: `#230` (gate), `docs/ci.md`, `docs/workflow.md`, `docs/providers.md` (provider and vault), `docs/providers-runtime.md` (manual smoke), `README.md`, `package.json`, `ADR-0017`/`ADR-0018`, `ADR-0028`.
