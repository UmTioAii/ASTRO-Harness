# Contributing to ASTRO

1. Open or pick an issue. Every change has an issue.
2. Create a branch `<type>/<n>-<slug>` from `main`.
3. Write the test before the code and record the RED in the PR.
4. Open the PR through the template, with `Closes #n`.
5. The PR only lands with an `APPROVE` review and green CI.

Full flow: [docs/workflow.md](docs/workflow.md). Rules for code agents: [AGENTS.md](AGENTS.md).

## New tool or skill

- **Tool:** manifest with an explicit `class`, agent allowlist, a denial test (I-01), a path-confinement test (I-11) and sanitized output with no secret (I-03). A new dependency requires an ADR.
- **Skill:** `SKILL.md` + `.sha256` sidecar; a skill with a divergent sidecar is skipped at load with a warn, a manual skill without a sidecar still loads. `permissions.tools` ⊆ the agent's allowlist; loader test for an invalid skill.
- New behavior requires a RED test before the GREEN; the owning docs are updated in the same PR.

## Release

The gate, the bump, the tag and the rollback live in [docs/release.md](docs/release.md). No npm publish without the full gate.
