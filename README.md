# .agents

Harness-neutral skills and agent workflows shared across Codex, Antigravity, and other `.agents/skills/`-compatible LLM harnesses.

## Structure

- `skills/` — reusable task and tool skills (e.g. `local-design`)
- `agents/` — reusable role workflows packaged as `SKILL.md` units (e.g. `reviewer`)
- `sync.mjs` — idempotently symlinks `skills/*` and `agents/*` into `~/.agents/skills/` (preserving unmanaged skills) and registers `~/.agents/skills` in `~/.gemini/config/skills.json`

## Sync & Test

```bash
node sync.mjs
node --test skills/local-design/tests/seed.test.mjs skills/local-design/tests/browser.test.mjs
```
