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
