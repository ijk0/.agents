# .agents

Harness-neutral skills, CLI control planes, and agent workflows shared across Codex, Antigravity (`agy`), Pi, and other `.agents/skills/`-compatible LLM harnesses.

## Structure

- `skills/` -- reusable task skills and CLI control planes:
  - `arb` -- vendor-agnostic multi-engine orchestration control plane (`~/.local/bin/arb` + portable `SKILL.md`)
  - `local-design` -- local `.dc.html` design canvas workflow and exporter
- `agents/` -- reusable role workflows packaged as `SKILL.md` units (e.g. `reviewer`)
- `sync.mjs` -- idempotently symlinks `skills/*` and `agents/*` into `~/.agents/skills/` (and `~/.claude/skills/`), links package `bin/*` executables into `~/.local/bin/`, and registers `/Users/<user>/.agents/skills` + `arb-quota-guard` lifecycle hooks in `~/.gemini/config/`

## Sync & Test

```bash
node sync.mjs
bun test skills/arb/tests/arb.test.ts
node --test skills/local-design/tests/seed.test.mjs skills/local-design/tests/browser.test.mjs
```

## Optional Antigravity Swarm with arb

Use an interactive `agy` with `/swarm` support (CLI 1.5.5 or later).
Run `agy update` for an older install. Check `arb config` and confirm the
desired routes. If the skill was already linked, start a new session or use
`/skills reload`. Follow the [swarm procedure](skills/arb/references/agy-swarm.md).

Try this read-only exercise from the root of this repository. It launches
two real exploration jobs using the configured engine and consumes quota.

```text
/swarm Use the arb skill and its references/agy-swarm.md procedure. Have @routes trace the default implement and cold_review routes and @limits trace the review budget key. Each must use arb run --role explore once under a shared new task ID. Post the task and attempt IDs with file:line evidence. No repository edits, gates or reviews.
```

Open `/swarm board`. Expect two distinct IDs under one task. Compare them
with `arb status -C . --task <task-id>` in another terminal. The board shows
native AGY members. Each member reports on the external job it supervises.

For a code change, give AGY ownership boundaries and an acceptance command.

```text
/swarm Use arb and its swarm procedure. Add examples for arb wait in README.md and a timeout regression test in skills/arb/tests/arb.test.ts. Give each change a separate Sol job and worktree. Integrate once. Run bun test skills/arb/tests/arb.test.ts via arb gate and one Astra review against the original base. Return gate evidence, review attempts and remaining risks.
```
