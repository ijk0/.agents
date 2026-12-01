---
name: arb
description: "Vendor-agnostic multi-engine orchestration workflow (Arbiter): the main orchestrator session (Antigravity Opus 5.5 / Gemini 4 Carbon / Neon, Codex gpt-6.2-astra, Official Claude Code Opus 5.5, or Pi relay) only decomposes, dispatches, runs host gates, and adjudicates via the `arb` CLI, routing implementation, hard debugging, exploration, and cross-family adversarial reviews across Codex (`gpt-6.2-sol` / `gpt-6.2-astra`), Official Claude Code (`claude-sonnet-5-5` at `max`), Antigravity (`claude-sonnet-5-5-high` / Gemini 4), and Pi (`deepseek/*`, third-party relay `openai/*` & `anthropic/*`) with OS-level read-only sandboxes, SQLite state locks, and tree-hash acceptance gates."
---

# `arb`: Multi-Engine Orchestration & Cross-Family Adjudication

The main session is the **Arbiter**: it plans, decomposes, writes briefs, dispatches bounded tasks through `arb`, runs host gates, reads `.reply.md` summaries, and adjudicates (`arb accept` / `arb reject`). **Never flood the main context with raw diffs, whole-file dumps, or build logs**, and **never let an implementer model family approve its own important changes**.

## 1. CLI Quick Reference

`arb` is installed at `~/.local/bin/arb` (canonical package: `.agents/skills/arb`), storing durable state and briefs outside repositories under `~/.arb/`:

```bash
# Inspect or switch active host preset and role routes (~/.arb/config.toml)
arb config
arb set host <agy-carbon|agy-neon|codex-astra|codex-sol|claude-opus|pi-astra|pi-opus> [--effort <tier>] [--sync-agy]
arb set role <role> <preset-or-codex-or-engine:model[@effort]>
# Examples:
#   arb set role debug codex                      (switches debug to canonical codex-astra-max)
#   arb set role debug_fix codex                  (switches debug_fix to canonical codex-sol-max)
#   arb set role cross_review agy-sonnet-high     (agy Sonnet backup)
#   arb set role explore pi-deepseek-flash        (DeepSeek backup)

# Inspect Antigravity 5h/weekly quota buckets or hand off an interrupted agy session to Codex/Claude
arb quota
arb handoff [codex-astra|codex-sol|claude-opus] [-C <repo>]

# Dispatch implementation, debugging, deep audit, or read-only exploration
# (Add `--codex` to force Codex Sol/Astra, or `--fallback-codex` to auto-switch when agy 5h quota is 0%)
arb run --role implement --task <task-id> --brief /Users/<user>/.arb/briefs/<proj>/<ts>-<task>.md -C <repo>
arb run --role implement_fast --task <task-id> --brief <brief.md> -C <repo> [--codex | --fallback-codex]
arb run --role debug --task <task-id> --brief <debug-brief.md> -C <repo> [--codex]
arb run --role debug_fix --task <task-id> --brief <fix-brief.md> -C <repo> [--codex]
arb run --role audit --task <task-id> --brief <arch-audit-brief.md> -C <repo> [--codex | --fallback-codex]
arb run --role explore --task <task-id> --brief <slice-brief.md> -C <repo>

# Resume a writable session or fork a read-only session into workspace-write
arb run --role implement --task <task-id> --resume <write-attempt-id> --brief <fix.md> -C <repo>
arb run --role implement --task <task-id> --fork <readonly-attempt-id> --brief <impl.md> -C <repo>

# Dispatch adversarial cold-read review (+ orthogonal cross-family leg on --important, or 3-family on --three-way)
arb review --task <task-id> --brief <impl-brief.md> -C <repo> [--important | --three-way] [--base <rev>] [--extra-file <probes.md>]

# Wait, inspect ledger, or reconcile after session compaction / disconnect
arb wait <attempt-id...>
arb cancel <attempt-id>
arb status [-C <repo>] [--task <task-id>] [--json]
arb reconcile [-C <repo>] [--abandon-dead]

# Host build/test gate and deterministic tree_hash acceptance / stop-rule rejection
arb gate --task <task-id> -C <repo> [--report-dir <dir>] [--expect-reports <N>] -- <executable> [args...]
# For a compound command use, for example, -- sh -c 'bun run build && bun test'
arb accept --task <task-id> -C <repo> [--important]
arb reject --task <task-id> -C <repo> --subsystem <name> --kind <defect-kind> --note "<summary>"
```

### Host Wait & 5-Hour Quota Recovery Discipline
- **In Antigravity (`agy`)**: launch long `arb run`, `arb review`, and `arb gate` commands as background tasks (reactive wakeup notifies automatically on completion -- do NOT poll in a loop and do NOT run prompt-cache keepalive scripts).
- **Antigravity 5h Quota Guard (`~/.gemini/config/hooks.json`)**:
  1. When `PreInvocation` injects `[ARB QUOTA GUARD]` (`<= 4%` 5h quota remaining), immediately write a concise progress checkpoint and call the `schedule` tool (`DurationSeconds=<given>`, `TimerCondition="never"`) so the open `agy` TUI wakes itself automatically on reset.
  2. If a turn hits `0%` (`ERROR`), the `Stop` hook holds the TUI turn in-place until the 5h bucket resets and returns `{"decision": "continue"}` automatically. Pressing `Ctrl+C` aborts the wait immediately so the developer can run `arb handoff` (`codex-astra` / `claude-opus`) to continue without waiting.
- **In Codex CLI (`codex`)**: launch synchronous foreground `arb run` / `arb wait <attempt-id...>` within the turn.
- **Never pipe `arb` launches through `tail` or `head`** (`| tail -20` buffers stdout until EOF and hides liveness). Full progress streams to `<brief>.result.md`; final conclusions are written atomically to `<brief>.reply.md`.

---

## 2. Default Role Matrix & Hard Engine Rules

| Role (`--role`) | Primary Default | Codex (`Sol`/`Astra`) Route (`--codex`) | Backups (`agy-sonnet-high` / `pi-deepseek-flash` / relays) | Sandbox |
| :--- | :--- | :--- | :--- | :--- |
| `implement` | `codex:gpt-6.2-sol@max` | `codex-sol-max` | `agy-neon-xhigh`, `claude-sonnet-max`, `pi-sol-max`, `pi-deepseek-flash` | `workspace-write` |
| `implement_fast` | `agy:gemini-4-neon-xhigh` | `codex-sol-high` | `agy-hydrogen-xhigh`, `pi-deepseek-flash` | `workspace-write` |
| `debug` | `claude:claude-sonnet-5-5@max` | `codex-astra-max` (`codex-sol-max`) | `agy-sonnet-high`, `pi-sonnet-max`, `pi-deepseek-flash` | `read-only` (`ro-probe.sb`) |
| `debug_fix` | `claude:claude-sonnet-5-5@max` | `codex-sol-max` | `agy-sonnet-high`, `pi-sonnet-max`, `pi-deepseek-flash` | `workspace-write` |
| `explore` | `codex:gpt-6.2-astra@xhigh` | `codex-astra-xhigh` | `agy-neon-xhigh`, `pi-astra-xhigh`, `pi-deepseek-flash` | `read-only` (`-s read-only`) |
| `audit` | `agy:gemini-4-carbon-high` | `codex-astra-max` | `claude-opus-max`, `pi-deepseek-flash` | `read-only` (`ro-probe.sb`) |
| `design_review` | `codex:gpt-6.2-astra@max` | `codex-astra-max` | `agy-carbon-high`, `claude-sonnet-max`, `agy-sonnet-high` | `read-only` (`-s read-only`) |
| `cold_review` | `codex:gpt-6.2-astra@xhigh` (`max` on `--important`) | `codex-astra-xhigh` / `codex-sol-max` | `agy-carbon-high`, `pi-deepseek-flash` | `read-only` (`-s read-only`) |
| `cross_review` | `claude:claude-sonnet-5-5@max` | `codex-astra-max` (when non-GPT wrote) | `agy-carbon-high`, `agy-sonnet-high`, `pi-sonnet-max`, `pi-deepseek-flash` | `read-only` (`ro-probe.sb`) |
| `cross_review_alt` | `agy:gemini-4-carbon-high` | `codex-astra-max` (when non-GPT wrote) | `agy-sonnet-high`, `pi-deepseek-flash` | `read-only` (`ro-probe.sb`) |

**Quota & Tier Policy**:
- **Codex (`gpt-6.2-sol` / `gpt-6.2-astra`) covers every sub-function**: pass `--codex` on any `arb run` (or `arb set role <role> codex`) to run on OpenAI Codex immediately.
- **Antigravity (`agy`) Claude quota conservation**: `agy`'s built-in Claude Opus/Sonnet quota is tight; `agy` defaults strictly to **Gemini 4 (`Carbon` / `Neon`)** for hosts and primary roles, keeping **only `agy-sonnet-high` as a backup** (never primary).
- **DeepSeek (`pi-deepseek-flash`) is backup-only**: never used as a default primary until next-gen capability upgrades; switch to it explicitly only as a fallback.

**Model & Sandbox Invariants (enforced in `arb` code)**:
1. **Effort ceilings per CLI**: Official `claude` supports `low|medium|high|xhigh|max` (including true `max` on `claude-sonnet-5-5` and `claude-opus-5-5`). `pi` supports `off..max` across `deepseek/*`, `openai/*`, and `anthropic/*` relays. `agy` caps `claude-opus-5-5`, `claude-sonnet-5-5`, and `gemini-4-carbon` at `low|medium|high` (`high` max) while `gemini-4-neon` reaches `xhigh`.
2. **No `ultra` in Codex**: `ultra` spawns nested subagents inside Codex; keep one `arb` dispatch = one focused task.
3. **Worktree locks.** All package directories in a Git worktree share one writer lock. Stable readers can run with a source-preserving gate. Use `arb run --role explore --live` or `--role audit --live` for an advisory read while a writer is active. These results carry no snapshot hash and cannot count towards acceptance.
   `arb cancel <attempt-id>` freezes identified descendants, checks their birth times and terminates them across process groups. Reconciliation checks the worker session and recorded processes before releasing the lock. A service that started a separate session and was reparented before discovery can outlive its engine.
4. **Session continuity.** Resume and fork require the same engine and worktree. Moving a read-only session into write mode requires `--fork` on Codex, Claude, or Pi. Acceptance reviews start fresh sessions.
5. **Model evidence.** Missing or mismatched model identity on an otherwise successful invocation returns exit 4. Empty output with a verified identity returns exit 3. Codex evidence comes from CLI events or the current turn’s session record. A relay controls the identity it reports.
6. **Engine sandboxes.** Codex receives its native permission mode, including on resume. On macOS, Claude, agy, and Pi get private scratch and scoped runtime directories. Writers also receive the worktree. The sandbox protects briefs, Arbiter state, and Git metadata in both modes. Claude writes only the records of the session `arb` names for the attempt, pinned to the current worktree's project directory. Shell snapshots, project memory, settings, other projects' directories, and other transcripts stay read-only because unsandboxed sessions execute or load them. Claude Bash uses the attempt scratch via `CLAUDE_CODE_TMPDIR`.

---

## 3. Task Brief Contract

Store every brief at a unique expanded absolute path under `/Users/<user>/.arb/briefs/<project-slug>/<timestamp>-<task>.md` (never `/tmp`, never inside the target repo). Keep briefs lean: name file paths and line ranges instead of pasting large source files.

### Implementation Brief (9 required sections, in order)

1. **Title + repo path + outside-repo location statement** (verbatim):
   > *"This brief and every brief or manifest it references live outside the repo at absolute paths under `/Users/<user>/.arb/briefs/<project-slug>/`; read them by absolute path -- the worktree contains none of them."*
2. **Read first**: spec sections, named seams to reuse, test-fake precedents, prior briefs/replies by absolute path.
3. **Deliver**: exact files, type/function signatures, and test names with required cases.
4. **Contract Table (mandatory for lifecycle, concurrency, state machines, locks, callbacks, or shared authority)**:
   - One row per operation mutating shared state (`start`, `submit`, `stop`, `tick`, config/generation change, detach, callbacks) and one row per invalidating event (`timeout`, `restart`, `stale data`, `reordered delivery`, `blocked I/O`, `late callback from prior session`).
   - Columns: `# | operation or event | shared state it mutates | in-flight actions it invalidates | ordering or lock rule | named test`.
   - Every row MUST have a named test before implementation begins.
5. **Constraints**: allowed imports, protected files, zero unrequested dependencies, sandbox notes.
6. **Fixture rule (verbatim whenever fixtures/goldens exist)**:
   > *"Fixtures and their expected outputs run under production default configuration. Expected outputs are derived by hand from the spec or from an independent reference computation, and the final reply marks each one hand-derived or regenerated; an expected file regenerated from the implementation under test is a snapshot, not evidence. Thresholds, tolerances and policy constants keep their production values -- when a fixture and the implementation disagree, report the disagreement instead of tuning either side."*
7. **Final reply format**: changed files with line numbers, judgment calls, test names and counts, fixture provenance.
8. **Self-check clause (verbatim, immediately before Escalation)**:
   > *"Before reporting completion, run this self-check and report each item's outcome with the command used: (1) compile every changed source against the real project seams with the direct toolchain (never stubs of project types); (2) run the existing test suite of every touched package directly with the standalone toolchain; (3) enumerate every caller of every changed signature and state per caller: updated or unaffected; (4) for lifecycle or concurrency code, probe each of: timeout, restart after stop, stale data, reordered events, blocked I/O, and a late callback from a previous session -- one named test or a reported reason per probe. An item that could not run is reported as not run, with the reason."*
9. **Escalation clause (verbatim, last)**:
   > *"If reality contradicts this brief -- a file does not exist, an assumed dependency is absent, or the described approach cannot work -- stop and report the contradiction. Do not improvise a different approach and do not expand scope. The brief (and the manifest, if one exists) is authoritative; corrections come from the orchestrator."*

### Read-Only Brief (`explore`, `debug`, `design_review`)
Shorter structure: Title + outside-repo location statement, exact question, scope (paths + absolute spec paths), concise output format (`file:line` evidence, severity-ranked for reviews, no full-file/diff dumps), and verbatim: *"Read-only: do not modify any files in the repo; write any temporary probe artifacts only under `$TMPDIR`."*

---

## 4. Standard Heavy-Task Loop

0. **Step 0 -- Design Review (concurrency, lifecycle, or shared-authority changes)**:
   - Write the implementation brief with its complete 5-column Contract Table first.
   - Run `arb run --role design_review --task <id> --brief <design-review-brief.md> -C <repo>` asking to find races, missing rows, and contradictory lock/ordering rules. Fold findings into the brief in place before coding.
1. **Step 1 -- Implementation**:
   - Dispatch `arb run --role implement --task <id> --brief <impl-brief.md> -C <repo> [--important]`.
   - Read `<impl-brief>.reply.md` (never `<impl-brief>.result.md` unless diagnosing a failure).
2. **Step 2 -- Parallel Verification (`review` + `gate`)**:
   - **Cold & Cross-Family Review**: `arb review --task <id> --brief <impl-brief.md> -C <repo> [--important]` (automatically embeds `agents/reviewer/SKILL.md`, registers the generated review brief SHA-256 per leg, auto-routes 1-leg `cold_review` away from any contributing writer family, and on `--important` runs an orthogonal family `cross_review` / `cross_review_alt` in parallel). Never `--resume` the implementation thread to review itself.
   - **Host gate.** Pass the executable and its arguments after `--`. Keep build products in ignored directories. The gate requires a successful exit, fresh reports where requested, and identical starting and ending tree hashes. Run source generators during implementation and gate their output.
3. **Step 3 -- Adjudication & Stop Rule**:
   - Filter findings for realistic reachability (ignore speculative style nits).
   - **Acceptance.** Run `arb accept --task <id> -C <repo> [--important]` after the latest writer completes. Every registered leg in the current `arb review` round must match its unmodified generated brief and contain one dedicated `ARB-VERDICT: ACCEPT` line. The latest gate must pass for this implementation and tree. All tasks require a reviewer independent of every contributing writer family; important tasks require a separate independent cross-review leg, and three-way tasks keep all three legs on retry. Rejected tasks need a new fix attempt. Stopped tasks also need the stop-rule reset.
   - **Existing ledgers.** The first ledger command upgrades the schema transactionally. Pending work requires a fresh review and gate. An implementation missing historical model evidence needs a new verified write.
   - **Fix rounds.** Record a defect with `arb reject` and dispatch a scoped fix brief. Pass that same fix brief to the next `arb review --brief`. Passing the original implementation brief after a successful fix produces `BRIEF_MISMATCH`. A cancelled writer whose edits were discarded is excluded from contributor checks when the next writer starts at its original tree hash.
   - **Retry one review leg.** Use `arb status --task <id> -C <repo> --json` to find the leg's generated `brief_path`, role, engine, model, and effort. For a tool failure or exit 6 (`INVALID_FORMAT`), start a fresh `arb run` with those values and the unmodified generated brief. For example, `arb run --role cross_review --engine claude --model claude-sonnet-5-5 --effort max --task <id> --brief <generated-cross-review.md> -C <repo>`. Starting an acceptance review role outside an active `arb review` round or with a modified/arbitrary brief is rejected. Use a fix brief for substantive findings. A fresh full `arb review` keeps the task's highest required leg count.
   - **2nd-Hit Stop Rule**: on the 2nd rejection of the same `(subsystem, kind)` in the project, `arb reject` exits `2` (`STOP_RULE_TRIGGERED`) and locks further point-fix writes on that task. Stop patching one path at a time: enumerate every operation and event of that kind into the Contract Table, run Step 0 `design_review` at `max`, clear with `arb reset-stop --task <id> -C <repo>`, and fix every row in one pass.

---

## 5. Program-Scale Campaigns (> 3 Dispatches)

1. **Audit first & freeze `MANIFEST.md`**: fan out parallel `arb run --role explore` slice audits, then synthesize `/Users/<user>/.arb/briefs/<project-slug>/<date>-MANIFEST.md` assigning every unit a verdict and wave number. Unresolved questions are marked `UNKNOWN` until ruled on.
2. **Rewrite rulings in place**: update brief/spec sections in place rather than appending contradictory addenda; keep normative bullets under ~500 characters and log one dated line under `## Changelog`.
3. **Risk-order waves**: zero-dependent changes -> shared infrastructure refactors -> data/schema migrations last. Tag a git restore point before each risky wave.
4. **Full wave gates & fixture baselines**: run full regression `arb gate` between waves; commit accepted fixtures immediately or record `shasum -a 256` in `MANIFEST.md`.
5. **Irreversible operations**: run a read-only task first to emit the exact inventory; get explicit user approval on that literal list; execute only the approved list and re-verify counts.
6. **Closeout**: update repository agent docs (`AGENTS.md` / `CLAUDE.md` / architecture docs) so future sessions inherit the new invariants.
