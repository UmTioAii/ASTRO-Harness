# Execution roadmap — open issues (Harness 0.2)

> Summary: 17 open issues (10 in the "Harness 0.2" milestone); roadmap in 5 waves by priority × complexity, with a 2-reviewer protocol (security + correctness) before each merge.

**Date:** 2026-11-01 · **Base:** `main` @ `224c7e4` · **Milestone:** Harness 0.2 (10 issues in the milestone, 17 open in total). #112/#137/#148 were closed by #314/#315/#317 and left this plan.

## 1. Analysis of the open issues

| # | Title | Phase | Priority | Risk | Complexity | Depends on | What it implements |
|---|--------|------|-----------|-------|--------------|------------|------------------|
| #135 | Loop, checkpoint, no-progress guard | C0 | high | security | High | S-10, S-14, ADR-0014 | Robust loop: maxTurns, 80% checkpoint, no-progress guard, safe stop (I-19) |
| #265 | Tool/file approval prompt TUI+REPL | C0 | high | — | Medium | #259 (done) | same permission prompt in TUI and REPL (yes/no/session/once) |
| #311 | Credential vault (workstream B) | C0/B | high* | security | High | ADR-0019 (done) | `~/.astro/vault.json`, DPAPI/0600, refs `vault:<id>` |
| #267 | Trusted folders | C0 | medium | security | Medium | #259 (done) | trust per folder in `~/.astro/trusted.json`, prompt on first open, revocable |
| #270 | Permission mode indicator TUI | T2 | medium | — | Low | #259 (done) | active mode always visible in footer/banner, alert on `bypass` |
| #271 | /mode slash command | T2 | medium | — | Low | #259 (done) | `/mode` lists/switches bypass/allow-edits/ask, audited |
| #273 | /config screen TUI | T2 | medium | — | Medium | #259, #267 | `/config` screen with maxTurns, costs, mode, trusted folders |
| #63 | T2 TUI with Ink | T2 | high | — | High | T1 (done) | full TUI: panels, slash commands, keybinds, persistence |
| #64 | T3 UX refinements | T3 | medium | — | High | #63 | streaming, themes, toasts, diff viewer, session picker, accessibility |
| #65 | T4 sessions and memory (prep) | T4 | low | — | High | T1, T2 | session model + API + SQLite + hooks (no multi-agent memory) |
| #58 | C4 multi-agent and profiles | C4 | medium | — | High | F-02..F-26, #128 | permissions per agent, `task` tool, cheap/strong routing |
| #57 | C3 Web tools | C3 | low | — | Medium | F-00, F-09, F-11 | `web_search` + `web_fetch` with backends, rate limit, untrusted |
| #59 | C5 Quality and benchmark | C5 | low | — | Medium | F-14, F-15 | expanded golden, bench with success rate, CI matrix, docs |
| #61 | C7 Organization/security | C7 | low | security | High | C1–C6 | modular refactor, security policy, `astro doctor` |
| #316 | Implementation guide doc | docs | — | — | Low | — | consolidated implementation guide (closed by this plan's PR) |
| #138 | v2 backlog umbrella | C0 | low | — | None | — | tracking only; no implementation |
| #230 | Execution roadmap (tracking) | docs | high | — | None | — | tracking issue for the cycle; state lives here and in the milestone |

\* #311 has no priority label, but ADR-0019 + the security risk effectively make it high.

## 2. Priority × complexity matrix

```
                Complexity
                Low         Medium        High
           ┌────────────┬─────────────┬─────────────┐
    High   │ #316       │ #265        │ #135, #63   │
           │            │ #267, #273  │ #311       │
           ├────────────┼─────────────┼─────────────┤
    Medium │ #270, #271 │             │ #64, #58    │
           ├────────────┼─────────────┼─────────────┤
    Low    │            │ #57, #59    │ #65, #61    │
           └────────────┴─────────────┴─────────────┘
    Tracking: #230, #138 (no implementation)
```

## 3. Roadmap in 5 waves

### Wave 1 — Quick wins and docs (week 1) — DONE

Goal: close small bugs and update docs, with no risk.

| Order | Issue | Action | State |
|-------|-------|------|--------|
| 1 | #112 | fix parser skills over-indent | merged (#314) |
| 2 | #137 | refresh invariants.md coverage | merged (#315) |
| 3 | #148 | fix MCP backoff counting | merged (#317) |
| 4 | #316 | implementation guide doc | in this PR (#318) |

**Wave exit criterion:** met — 3 PRs merged with green CI, no new risk; #316 closes with this PR.

### Wave 2 — Core security and robustness (weeks 2–3)

Goal: close the `risco:seguranca` items of high/medium priority.

| Order | Issue | Action | Dependency |
|-------|-------|------|-------------|
| 4 | #135 | loop + checkpoint + no-progress guard | S-10/S-14 already delivered? check |
| 5 | #265 | unified approval prompt TUI+REPL | #259 done |
| 6 | #267 | trusted folders | #259 done |
| 7 | #311 | credential vault B.1 | ADR-0019 done |

**Internal order:** #135 first (biggest operational risk), then #265/#267 (security UX), #311 last (biggest change, isolated in its own workstream).

### Wave 3 — TUI: permission mode and config (weeks 3–4)

Goal: deliver the governance commands visible in the TUI.

| Order | Issue | Action | Depends on |
|-------|-------|------|------------|
| 8 | #270 | always-visible mode indicator | #259 done |
| 9 | #271 | `/mode` command | #270 |
| 10 | #273 | `/config` screen | #267, #271 |

### Wave 4 — Full TUI and refinements (weeks 4–6)

| Order | Issue | Action | Depends on |
|-------|-------|------|------------|
| 11 | #63 | full T2 TUI (if there is still residual vs. #230) | T1 done |
| 12 | #64 | T3 streaming/themes/diff viewer | #63 |

> Note: #63/#64 may be partially delivered (the TUI already exists in `src/tui/`). Audit first: what #230 marks as residual in Block 1.

### Wave 5 — Capabilities and polish (weeks 6–8)

| Order | Issue | Action | Depends on |
|-------|-------|------|------------|
| 13 | #58 | C4 multi-agent + profiles | waves 1–2 |
| 14 | #57 | C3 web tools | F-00/F-09/F-11 |
| 15 | #59 | C5 quality/benchmark | #57, F-14/F-15 |
| 16 | #65 | T4 sessions/memory (prep) | #63 |
| 17 | #61 | C7 organization + doctor (last) | all previous |

**Tracking (do not implement now):** #230, #138.

## 4. Execution protocol per issue

Following `docs/workflow.md` + the owner rule (2 reviewers):

1. **Issue** — confirm it exists with a testable acceptance criterion. If it does not exist, create it before starting.
2. **Branch** — `git worktree add .worktrees/<tipo>-<n>-<slug> -b <tipo>/<n>-<slug> origin/main`.
3. **RED→GREEN** — failing test first (`test:`), then implementation (`feat:`/`fix:`), both with `Refs #n`.
4. **PR** — draft while working; `Closes #n`; target 200 lines, ceiling 400.
5. **2 reviewers in parallel, fresh context:**
   - **Reviewer A (security):** I-03 (secret), I-01 (allowlist), I-11 (path/sandbox), leaks in log/audit/ledger, permission bypass. A security finding **always blocks**.
   - **Reviewer B (correctness/contract):** tests, types, edge cases, the issue's acceptance criteria, updated docs.
   - Both post `Review: APPROVE` or `Review: REQUEST_CHANGES` on the PR. A blocking finding cites `file:line` + a concrete scenario.
6. **Merge** — squash, green CI, 2 approvals, docs in the same PR.

## 5. Release gate (npm) — unchanged from #230

- [ ] All waves 1–4 merged (TUI + providers + context/cost)
- [ ] `bun test` green in 10 consecutive runs; `bun run typecheck` green
- [ ] `bun run build` + `bun run smoke` green
- [ ] `npm pack` in a clean dir: `astro --help`, TUI opens, mock provider works
- [ ] Version bumped and published as `@umtioai/astro-harness`
- [ ] #58 and #138 explicitly outside the gate

## 6. Risks and mitigations

| Risk | Affected issue | Mitigation |
|-------|--------------|-----------|
| #135 depends on S-10/S-14 not delivered | #135 | check the real state before starting; if pending, open a dependency issue |
| #311 changes the credential model (breaking) | #311 | workstream B isolated; B.1 only module + storage, B.2/B.3 later |
| #63/#64 may be partially done | #63, #64 | audit residual vs. #230 Block 1 before opening the PR |
| 2 reviewers on the same PR can deadlock | all | reviewers in parallel, not sequential; the author fixes and re-review covers only the new commit |
| Wave 5 too big for the 0.2 cycle | #58, #61 | #58 and #61 can be pushed to 0.3 if the npm gate tightens |
