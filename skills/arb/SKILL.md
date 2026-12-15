---
name: arb
description: "Orchestrates multi-engine coding, debugging and review with arb. Use for explicit arb requests, including /arb usage for host and worker tokens and estimated USD costs, and Antigravity /swarm with Codex workers and a reviewer. Routes implementation and fixes to Sol, exploration and review to Astra, with host gates, tiered fixes and a two-round review cap."
---

# Arbiter (`arb`) — Host Orchestrates, Workers Execute

## Token report: /arb usage

For `/arb usage` or `$arb usage`, run **only** `arb usage` and stop after the
report. Pass through requested `--task <id>`, `-C <dir>`, `--all`, `--host
<engine:id|none>` and `--json` as separate arguments. Do not dispatch, run
gates or query quota. Report worker totals, measured/total attempts, missing
data and host sessions separately. Host numbers cover **whole sessions**,
including other work; never allocate them to individual tasks. Cache reads
and writes are included in input. Include estimated USD for workers, host
and the combined total. Flag unpriced tokens and missing sessions. Never
present API estimates as actual charges. Keep JSON intact when requested.

## Operating Principles

- **Default to a single host.** Use swarm only when independent
  work benefits from parallel ownership.
- **Swarm coordinates. Arb executes.** The board owns assignments,
  dependencies and rulings. Arb owns worker dispatch, execution,
  review and gates.
- **Keep one source of truth.** Git owns code and landing state.
  Arb's SQLite database owns execution records. Never duplicate
  runtime state in manually maintained ledgers.
- **One external job, one observer, one managed wait.** Prefer
  foreground arb commands. Never use repeated short polling loops.
- **Collapse to a single owner when parallelism ends.** Reassess
  ownership at every phase transition.
- **Preserve independent review and verification.** Simplify
  coordination without weakening correctness checks.

## Choose the execution mode

- Default to one host for one writer, including sequential fixes. Independent
  review and host gates already run through arb. Keep the risk-based checks.
- Suggest native swarm for two or more independent slices that benefit from
  separate owners. Respect explicit requests. The interactive entry point is
  `/swarm Use the arb skill to <task>`.
- In an active AGY swarm read [the swarm procedure](references/agy-swarm.md).
  Reassess after each phase. If work becomes serial, give one existing member
  the ordinary workflow. Keep the coordinator responsible for rulings.
- Review rounds, fix attempts, retries and build gates do not constitute 
  independent work units and never justify creating additional swarm members on their own.

  ## 1. Division of Labor
  
  The host session's context window is the scarcest resource. Flooded with raw file dumps, build logs, or multi-round manual patching across compactions, decomposition and adjudication quality degrade rapidly.
  
  - **Keep trivial work in the host**: a lookup of a known symbol/line range (`grep -n`, bounded `read_file`) or a tiny self-contained edit that is cheaper to do and verify directly than to brief a worker.
  - **The host orchestrates; workers execute concrete heavy work**:
    - **Implementation, multi-file refactors, debugging fixes, and ALL fix rounds on concurrency / lifecycle / state-machine code** → `arb run --role implement` (**`codex:gpt-6.2-sol@max`** by default). **Never** hand-patch complex state machines or lock ordering in the host session across review rounds.
    - **Read-only repo exploration, slice audits, design reviews, and cold-read diff reviews** → **`codex:gpt-6.3-astra`** (`xhigh` for routine `explore`/`audit`/`cold_review`; `max` for `design_review` and `arb review --important`).
    - **Host build/test gates** → `arb gate` on the host (unsandboxed, single build-tool mutex per worktree, full output logged to `~/.arb/logs/`, returning only exit status + bounded summary + optional `TEST-*.xml` freshness check).
    - **Outside native swarm, use host subagents by exception only** for an optional native read-only `reviewer` (`agents/reviewer/SKILL.md`) on important initial implementation waves, or for host-only triage that worker sandboxes cannot reach. Never add a second opinion on fixes or design reviews.
  - **Honor explicit user engine/model choices** (`--codex`, `--engine`, `--model`, `--effort`, or `arb set role`).
  
  ### Git Worktree & Concurrency Rules
  
  - Planning and exploration can use the current checkout. Before the first implementation edit or writable dispatch, create or reuse a linked Git worktree for the task unless the user explicitly asks to work in the current checkout:
    ```bash
    git -C "$repo" worktree list --porcelain
    git -C "$repo" worktree add -b "$task_branch" "$task_tree" "$base"
    ```
  - **At most one writable (`workspace-write`) worker and one `arb gate` per worktree at a time**. These are separate locks. Freeze all writes on the candidate during verification. Parallelize read-only exploration, audits and design checks. Only one cold review may be in flight per worktree and task.
  - Report the task worktree and branch at handoff; merge or remove the worktree only within the user's requested scope.
  
  ---
  
  ## 2. CLI Quick Reference
  
  `~/.local/bin/arb` stores config, briefs, logs, and lightweight job state under `ARB_HOME` (default `~/.arb`). Run `arb project -C <worktree>` (or `--json`) to get the out-of-tree briefs directory for that repository.
  
  ```bash
  # Inspect or configure host presets and role routes (~/.arb/config.toml)
  arb config
  arb set host <agy-carbon|agy-neon|codex-astra|codex-sol|claude-opus|pi-astra|pi-opus> [--effort <tier>] [--sync-agy]
  arb set role <role> <preset-or-codex-or-engine:model[@effort]>
  
  # Print out-of-tree briefs directory for a repository/worktree
  arb project -C <worktree> [--json]
  
  # Dispatch workers (--submit saves stdin to the project briefs dir and launches in one call)
  arb run --role explore --task <task-id> -C <worktree> --submit <unique-name.md> <<'BRIEF'
  ...
  BRIEF
  
  arb run --role implement --task <task-id> --brief <brief.md> -C <worktree>
  arb run --role design_review --task <task-id> --brief <design-brief.md> -C <worktree>
  arb run --role debug --task <task-id> --brief <debug-brief.md> -C <worktree>
  arb run --role cold_review --task <task-id> --brief <custom-review.md> -C <worktree>
  
  # Continue a writable session or fork a read-only session
  arb run --role implement --task <task-id> --resume <attempt-id> --brief <fix-brief.md> -C <worktree>
  arb run --role implement --task <task-id> --fork <attempt-id> --brief <impl-brief.md> -C <worktree>
  
  # Single-leg Codex Astra cold-read review (xhigh default; --important upgrades to max; hard cap = 2 rounds)
  arb review --task <task-id> --brief <impl-brief.md> -C <worktree> [--important] [--base <rev>] [--scope <text>] [--extra-file <probes.md>]
  
  # Unsandboxed host build/test gate (bounded summary + optional JUnit XML freshness check)
  arb gate --task <task-id> -C <worktree> [--report-dir <dir>] [--expect-reports <N>] [--timeout <sec>] -- <cmd...>
  # Compound command example: -- sh -c './gradlew testDebugUnitTest'
  
  # Background detachment, wait, status, cancellation, and quota/handoff utilities
  arb wait <attempt-id...> [--timeout <sec>] [--kill-on-timeout] [--json]
  arb status [-C <worktree>] [--task <task-id>] [--all] [--json]
  arb cancel <attempt-id>
  arb reconcile [-C <worktree>]
  arb quota
  arb handoff [codex-astra|codex-sol|claude-opus] [-C <worktree>]
  ```
  
  ### Launch, Waiting & Quota Discipline
  - Foreground `arb run` and `arb review` already wait. For a live detached job, use one managed `arb wait <id> --json`. Keep the task handle if the host returns asynchronously. Avoid short polling loops. On interruption check the original attempt before resuming observation.
  - **Never pipe `arb` launches through `tail`, `head`, or `grep`**: pipes buffer stdout until EOF and hide liveness. Compact execution traces (160-byte single-line command summaries with command ID, status, exit code, model/session records, and errors) stream live to `<brief>.result.md` — neither host nor workers may read `*.result.md` by default (exclude `-g '!*.result.md'` in directory searches; use targeted `rg` only when diagnosing execution failures). The full final worker conclusion is written atomically to `<brief>.reply.md`.
  - **Empty-reply guard (`exit 3`)**: if an engine exits 0 without a final reply (`EMPTY_REPLY`), treat the thread as unfinished and inspect or `--resume`.
  - **Recovery after interruption**: replay `--submit` or pass `--recover` on `arb run`, or wait by `attempt-id` (`arb wait <id>`).
  - **Antigravity 5h Quota Guard**: when `[ARB QUOTA GUARD]` warns (`<= 4%` remaining), save a concise checkpoint in the briefs directory and call `schedule` (`DurationSeconds=<given>`, `TimerCondition="never"`), or let the developer run `arb handoff` to switch to Codex/Claude immediately.
  
  ### Default Role Matrix
  
  | Role (`--role`) | Default Route | Sandbox | Purpose |
  | :--- | :--- | :--- | :--- |
  | `implement` | `codex:gpt-6.2-sol@max` | `workspace-write` | Heavy implementation, refactors, test fixing, fix rounds |
  | `implement_fast` | `codex:gpt-6.2-sol@high` | `workspace-write` | Bounded smaller implementation tasks |
  | `debug` | `codex:gpt-6.3-astra@max` | `read-only` | Root-cause diagnosis and reproduction design |
  | `debug_fix` | `codex:gpt-6.2-sol@max` | `workspace-write` | Bug fix implementation with regression test |
  | `explore` | `codex:gpt-6.3-astra@xhigh` | `read-only` | Repo slicing, evidence gathering, spec extraction |
  | `audit` | `codex:gpt-6.3-astra@xhigh` | `read-only` | Read-only architectural or slice audit |
  | `design_review` | `codex:gpt-6.3-astra@max` | `read-only` | Step-0 contract-table & architecture review before coding |
  | `cold_review` | `codex:gpt-6.3-astra@xhigh` (`max` on `--important`) | `read-only` | Independent cold-read diff review (`arb review`) |
  
  ---
  
  ## 3. Task Brief Contract
  
  Write every brief to a unique absolute path under `arb project -C <worktree>` (never `/tmp`, never inside the target repo).
  
  ### Implementation Brief Skeleton (in order)
  
  1. **Title + Worktree + Out-of-tree statement**: name the worktree/branch and state explicitly: *"This brief and every brief or manifest it references live outside the worktree at absolute paths under `<briefs-dir>/`; read referenced `*.md` and `*.reply.md` files by absolute path. Do not read `*.result.md` execution logs by default (exclude `-g '!*.result.md'` in directory searches); use targeted `rg` only when diagnosing execution failures."*
  2. **Read first**: exact spec sections, existing seams to reuse, test-fake precedents, prior briefs by absolute path.
  3. **Deliver**: exact files, type/function signatures, and test classes/cases required.
  4. **Contract Table (mandatory for lifecycle, concurrency, state machines, callbacks, locks, or safety arbitration)**:
     - One row per state-mutating operation and one row per event that invalidates an in-flight action (timeout, disconnect/restart, stale epoch/generation, reordered callback, blocked I/O).
     - Columns: `# | operation or event | shared state it mutates | in-flight actions it invalidates | ordering or lock rule | named test`.
     - Every row must name a concrete test.
  5. **Constraints**: allowed imports, protected files, backwards-compatibility invariants (e.g. `minSdk`, legacy policy versions).
  6. **Fixture Rule (whenever golden files or fixtures exist)**: *"Fixtures run under production default configuration. Expected outputs must be derived independently from the spec, never regenerated from the implementation under test, and thresholds/tolerances must keep production values — report disagreements instead of tuning either side."*
  7. **In-Sandbox Self-Check Clause**: worker sandboxes block loopback sockets (so daemons like Gradle cannot start inside Codex). Require the worker to: (1) compile changed sources directly against real project jars/types (`kotlinc`, `tsc`, `cargo check`, etc. — never stubs), (2) run touched package unit tests directly (`java -cp`, `pytest`, `bun test`), and (3) check all callers of changed signatures.
  8. **Standing Escalation Clause (last)**: *"If reality contradicts this brief — a missing seam, an incompatible type, or an approach that cannot work — stop and report the contradiction. Do not improvise a redesign or expand scope."*
  
  ### Read-Only Briefs (`explore`, `audit`, `design_review`)
  
  Keep concise: title + location statement, concrete question, target paths/specs by absolute path, output contract (`file:line` evidence, severity-ranked for reviews, no full file/diff dumps), and *"Read-only: do not modify repository files; write any temporary probe artifacts ONLY under `$TMPDIR`; do not read `*.result.md` logs by default (targeted `rg` only when diagnosing execution failures)."*
  
  ---
  
  ## 4. Standard Heavy-Task Flow & Anti-Churn Convergence Rules
  
  1. **Step 0 — Design Review (concurrency, lifecycle, or shared-authority modules only)**:
     Before writing code, run `arb run --role design_review` (`gpt-6.3-astra@max`) on the implementation brief and its Contract Table to catch races, missing invalidation rows, and contradictory rules upfront. Fold findings into the brief once, then implement. (One upfront design review replaces 5–8 rounds of post-code whack-a-mole.)
  2. **Step 1 — Implement**:
     Dispatch `arb run --role implement` (`gpt-6.2-sol@max`) in the task worktree. On completion, read `<brief>.reply.md` (never `.result.md`).
  3. **Step 2 — Parallel Checks**:
     - **Codex cold-read review**: `arb review --task <id> --brief <impl-brief.md> -C <worktree>` (add `--important` for concurrency/lifecycle/safety waves so Astra runs at `max` effort; pass `--base <rev>` when reviewing committed task history). **Never `--resume` an implementation session to self-review.**
     - **Host gate** (in parallel): `arb gate --task <id> -C <worktree> [--report-dir <dir> --expect-reports <N>] -- <build-and-test-cmd>`.
     - **Cross-family reviewer subagent (important initial waves ONLY — never fix rounds)**: in parallel, invoke the host's native read-only `reviewer` subagent (`agents/reviewer/SKILL.md`) with the brief path, `.reply.md` path, and diff scope.
  4. **Step 3 — Adjudication, Tiered Re-Review & Hard 2-Round Stop**:
     - **Filter findings for realistic reachability**: review output is decision input, NOT an automatic pass/fail stamp. Only act on defects whose triggering state/input occurs in realistic operation. **Drop** speculative extreme-edge-case nits, synthetic thread-pause/reflection micro-races, and over-defensive hardening demands rather than dispatching fixes for them.
     - **Tiered fix verification (do NOT re-run Codex review on small fixes)**:
       - **Small / targeted fixes** (guards added at exact reviewer-cited lines, test additions, renames, non-concurrency fixes): after the fix lands, **verify directly in the host with `arb gate` + bounded `git diff` checks and move on — do NOT launch another `arb review`**.
       - **Substantial / concurrency fixes**: dispatch the fix to `arb run --role implement` (`gpt-6.2-sol@max`, via `--resume <impl-attempt-id>` or a fresh self-contained fix brief), then run `arb gate` + at most **one** follow-up `arb review`.
     - **2nd-Hit Full-Enumeration Stop Rule**:
       If a second defect of the same kind hits the same subsystem (e.g. a second lock/callback race in the same runtime class, or a second association miss in the same tracker), **stop point fixes immediately**. Enumerate *every* operation and invalidating event of that subsystem into the Contract Table and dispatch **one comprehensive full-table fix** to `gpt-6.2-sol@max` with one named test per row.
     - **Hard 2-Round Review Cap (`REVIEW_ROUND_LIMIT`)**:
       `arb` enforces a default ceiling of **2 completed `cold_review` rounds per task** (`--max-rounds 2`). If Round 2 still flags unresolved architectural blockers, **stop autonomous looping immediately** and present a concise summary of the remaining trade-offs to the user for ruling. Never raise `--max-rounds` without explicit user direction.
  
  ---
  
  ## 5. Program-Scale Campaigns

  Use a campaign for multiple coordinated work units or migration waves.
  Sequential attempts, retries and reviews on one change do not trigger one.
  Keep the irreversible-operation rule below for every task.
  
  1. **Slice audits → frozen Manifest**: fan out parallel read-only `explore` dispatches across affected slices, then synthesize `<date>-MANIFEST.md` in the project briefs directory assigning each unit a wave and scope boundary. Every subsequent brief cites the manifest as authoritative.
  2. **Rulings rewrite in place, never append**: when a design ruling or review changes a requirement, rewrite that section cleanly in place (with a 1-line bottom `## Changelog` entry) instead of stacking contradictory "revised again" paragraphs.
  3. **Risk-ordered waves + restore tags + inter-wave gates**: sequence lowest-risk/no-dependent waves first, shared-state surgery in the middle, irreversible migrations last. Tag `restore/pre-<wave>` before each wave and pass a full host regression `arb gate` before starting the next wave.
  4. **Irreversible operations**: run a read-only dispatch first to emit the literal target inventory (files, rows, migrations), get user approval on that exact list, then execute only the approved inventory.
