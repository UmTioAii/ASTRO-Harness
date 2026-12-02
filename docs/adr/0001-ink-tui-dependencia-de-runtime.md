# ADR-0001: Ink and React as the first runtime dependency (isolated TUI)

- Status: accepted
- Date: 2026-10-28
- Issue: #63
- Related decisions: D-02

## Context

T2 asks for panels, markdown, a multi-line editor, autocomplete and resize. The zero-dep REPL from T1 covers chat and governance, but reimplementing layout reconciliation and an editor on raw ANSI would greatly increase the code and its edge cases. The constraint is D-02: no runtime dependencies.

## Decision

Adopt **Ink 8 + React 19** as the only runtime dependency, loaded through a dynamic `import()` only when the TUI opens (no subcommand). `run`, `eval`, `bench`, `chat`, `health` and the rest of the CLI keep running without loading Ink.

## Consequences

- Gain: layout, focus, resize and component tests (`ink-testing-library`) ready out of the box; less terminal code to maintain.
- Cost: `bun install` becomes mandatory to use the TUI; new supply-chain surface (fixed lockfile and `^` ranges); larger bundle/startup only when the TUI opens.
- Invariants affected: D-02 gains an explicit exception; I-03 and I-01 are unchanged (the TUI consumes the same `AgentSession` and the same allowlist).

## Rejected alternatives

- Zero-dep ANSI TUI: rewrite layout, editor and resize; high cost and visual regression risk.
- Local web UI (Bun.serve + SSE): solves the visuals but leaves the terminal and does not close T2's scope.
- Staying REPL-only: does not deliver the panels, autocomplete or keybindings T2 asked for.
