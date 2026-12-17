# .agents

Harness-neutral skills, CLI control planes, and agent workflows shared across Codex, Antigravity (`agy`), Pi, and other `.agents/skills/`-compatible LLM harnesses.

## Structure

- `rules/` -- canonical user-level global rules (`rules/AGENTS.md`) shared across LLM CLIs
- `mcp/` -- personal stdio server registrations for Codex, Claude Code and Antigravity (separate opt-in sync)
- `skills/` -- reusable task skills and CLI control planes:
  - `arb` -- vendor-agnostic multi-engine orchestration control plane (`~/.local/bin/arb` + portable `SKILL.md`)
  - `local-design` -- local `.dc.html` design canvas workflow and exporter
- `agents/` -- reusable role workflows packaged as `SKILL.md` units (e.g. `reviewer`)
- `sync.mjs` -- idempotently symlinks `skills/*` and `agents/*` into `~/.agents/skills/` (and `~/.claude/skills/`), links package `bin/*` executables into `~/.local/bin/`, symlinks `rules/AGENTS.md` into installed CLI global rule locations (`~/.gemini/config/AGENTS.md`, `~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.pi/agent/AGENTS.md`, backing up any pre-existing unmanaged file to `.bak`), and registers `/Users/<user>/.agents/skills` + `arb-quota-guard` lifecycle hooks in `~/.gemini/config/`

## Sync & Test

```bash
node sync.mjs
node --test tests/sync.test.mjs skills/local-design/tests/seed.test.mjs skills/local-design/tests/browser.test.mjs
bun test skills/arb/tests
```

## Personal MCP servers

Edit [mcp/servers.json](mcp/servers.json) and run from the repository root:

```sh
bun mcp/sync.mjs           # preview only
bun mcp/sync.mjs --apply   # apply through the installed clients' native CLIs
bun test mcp/sync.test.mjs # integration tests: real codex, claude, agy; temporary HOME
```

Each entry has `enabled`, `clients` (a subset of `codex`, `claude`, `agy`),
`command` and `args`. Use a command on PATH or an absolute path. A leading
`~/` expands in commands and arguments. Keep keys and tokens out of this
file, including arguments. Use a local executable that retrieves credentials
when needed. HTTP, plugin and project registrations stay with the client.

The Blender entry starts disabled. Keep third-party checkouts under
`~/Projects/github/mcp/`. Build `rust-blender-mcp` with `cargo build --release`
in its checkout and run `./target/release/rust-blender-mcp install` there to
install its Blender extension before enabling the entry. Sync only registers
the command; it does not build the checkout or start Blender.

Sync targets the default user files (`~/.codex/config.toml`, `~/.claude.json`,
`~/.gemini/config/mcp_config.json`). The `DOT_AGENTS_MCP` environment entry
records a fingerprint of each managed command. Disabling a server, removing
a client or deleting an entry prunes only managed registrations on apply.
Conflicting names and manual edits stop the sync. Preview again after any
CLI failure: changes are applied one registration at a time. The regular
`node sync.mjs` command leaves MCP untouched.

## Arb token usage

Use `/arb usage` in a host that supports slash skills (reload skills after an
update), or `arb usage` in a terminal. The CLI reads local logs only.

```bash
arb usage                         # current worktree and its dispatches
arb usage --task <id> -C <dir>    # attempts, roles and models
arb usage --all --json            # across worktrees, including recorded hosts
arb usage --host agy:<id>         # select one whole host session
arb usage --host none             # workers only
```

Workers are grouped by target worktree and task. Each attempt counts only
events within its execution interval, including failed and running attempts.
Missing counts are shown as `-` or JSON `null`. The total adds input (including
cache reads/writes) and output once. Keep the Codex, AGY, Claude or Pi
session logs for history.

`est. USD` applies a fixed [rate table](skills/arb/src/usage-cost.ts) to
each logged model, falling back to the observed then requested worker model
when absent. Rates are the 2026-12-14 standard text API prices from
[OpenAI](https://developers.openai.com/api/docs/pricing/),
[Gemini](https://ai.google.dev/gemini-api/docs/pricing) and
[Anthropic](https://platform.claude.com/docs/en/about-claude/pricing).
Cache reads and writes replace ordinary input charges for those tokens.
Assume 30-minute OpenAI and 5-minute Claude writes unless Claude reports
1-hour writes. Estimates exclude tool fees, subscription terms, discounts,
service-tier and long-context adjustments. Historical logs use the same rates.

JSON includes `costUsd` and `unpricedTokens` for each host, host-spawned
subagent, task and attempt and under `costs.workers`, `costs.host`,
`costs.subagents` and `costs.combined`. An asterisk marks excluded tokens with
no applicable price. A missing estimate is `null`.

New dispatches record the host from `ARB_HOST_SESSION=<engine>:<id>`, a
native session environment variable, or the same workspace's (or main Git
repository's) AGY hook index updated within five minutes (best effort, ignoring
subagent hook invocations so top-level host bindings are preserved). Main-repo
queries (`arb usage -C <repo>`) aggregate attempts across both active and
deleted linked Git worktrees of that repository. AGY subagents spawned by a
selected host are measured separately under `subagents` without double-counting.
A worktree report also includes the current host or the latest indexed AGY
session for that workspace. `--task` and `--all` use recorded links only. For
historical jobs or concurrent hosts, use `--host codex:<id>`, `agy:<id>`,
`claude:<id>` or `pi:<id>` to override host selection. Each host is counted
once per report, in full, even if it handled multiple tasks. Do not sum host
totals across task reports.

## Optional Antigravity Swarm with arb

Keep a single-writer change with one arb host, even after a parallel audit.
Use the board for independent assignments and decisions. Let arb track the
jobs. For an existing swarm, reuse one member when work becomes serial.
Keep the default foreground wait. No manual status ledger is needed.

Use an interactive `agy` with `/swarm` support (CLI 1.5.5 or later).
Run `agy update` for an older install. Check `arb config` and confirm the
desired routes. If the skill was already linked, start a new session or use
`/skills reload`. Follow the [swarm procedure](skills/arb/references/agy-swarm.md).

Try this read-only exercise from the root of this repository. It launches
two real exploration jobs using the configured engine and consumes quota.

```text
/swarm Use the arb skill and references/agy-swarm.md. Have @routes trace the implement and cold_review routes and @limits trace the review budget key. Each runs arb run --role explore --json once under a shared new task ID. Return IDs with file:line evidence at completion. Stop after synthesis. No repository edits, gates or reviews.
```

Open `/swarm board`. Expect two distinct IDs under one task. Compare them
with `arb status -C . --task <task-id>` in another terminal. The board shows
native AGY members. Each member reports on the external job it supervises.

For a code change, give AGY ownership boundaries and an acceptance command.

```text
/swarm Use arb and its swarm procedure. Add examples for arb wait in README.md and a timeout regression test in skills/arb/tests/arb.test.ts. Give each change a separate Sol job and worktree. Integrate once. Run bun test skills/arb/tests/arb.test.ts via arb gate and one Astra review against the original base. Return gate evidence, review attempts and remaining risks.
```
