---
name: arb
description: "Use Arbiter from the host session to delegate bounded repository work or coordinate changes that require independent review and recorded acceptance. Workers complete their assigned brief directly."
---

# Arbiter

## Choose the workflow

Keep a short, self-contained task or a lookup with a known target in the host when it is cheaper to complete and check there. Judge each prerequisite of a larger request as a whole. If discovering the inputs or assembling the evidence will take repeated tool calls, delegate as soon as you can describe the outcome. Use `explore` (Codex by default) for read-only evidence gathering. Use the configured role for specialist work and honor explicit delegation and engine choices.

Give collection and verification to the worker with authorized access to the source. When the requested collection uses a local command already approved in the user's Codex profile, launch a standard Codex job in the target workspace. Specify the source, permitted operations, output directory and verification in its brief. Its reply and artifacts provide external evidence for subsequent Arb attempts.

```bash
codex exec --sandbox workspace-write -C "$repo" -o "$reply" - < "$brief"
```

For an investigation or proposal, deliver the findings and finish. The host can save the requested document from the worker’s reply. If the design itself needs review, dispatch a standalone read-only `design_review` and incorporate its findings before delivery. Follow §4 when implementing an important change or accepting a candidate produced by an Arb writer. Important changes require independent cross-family approval.

### Implement a plan in its own Git worktree

Planning can use the current checkout. Before the first implementation edit or writable dispatch, the host creates or reuses a linked Git worktree for the task. This applies to host edits as well as worker edits. Use the current checkout when the user explicitly asks to work there.

Check `git -C "$repo" worktree list --porcelain` for the task branch. Reuse its listed path if already checked out. For a new task branch, choose the intended base commit and a sibling directory outside the original worktree.

```bash
git -C "$repo" worktree add -b "$task_branch" "$task_tree" "$base"
```

For an existing task branch with no checkout, use `git -C "$repo" worktree add "$task_tree" "$task_branch"`. A new worktree starts at the selected commit. Bring over only the plan or uncommitted inputs the task actually needs. Start a fresh implementation attempt with the plan or its reply attached via `--input-file` when it came from another worktree.

Record the worktree path, branch and base commit in the implementation brief. Use the task worktree for implementation, review, gates, acceptance, status and recovery. Scoped status shows locks affecting that worktree. Use `arb status --all` for the full ledger. In the commands below, `-C <repo>` points to that task worktree throughout implementation. Report the branch and worktree at handoff. Integrate or remove the worktree according to the user’s requested scope.

### Dispatch

For a new Arb dispatch, use `--submit <unique-name.md>` to save the brief from stdin and launch in one tool call. An identical retry attaches to the recorded attempt. Use `--brief <path>` for an existing file.

```bash
arb run --role explore --task "$task" --submit "$name" -C "$repo" <<'BRIEF'
Inspect the inputs named in this brief and return the evidence needed for the decision.
BRIEF
```

## 1. CLI Quick Reference

`~/.local/bin/arb` stores durable state under `ARB_HOME`, which defaults to `~/.arb`. For a new task, `arb project -C <repo>` prints its briefs directory. Use `--json` for the worktree, project slug and briefs directory. Consult Arbiter source when investigating its implementation or a discrepancy with documented CLI behavior.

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
arb run --role implement --task <task-id> --brief <brief.md> -C <repo>
arb run --role implement_fast --task <task-id> --brief <brief.md> -C <repo> [--codex | --fallback-codex]
arb run --role debug --task <task-id> --brief <debug-brief.md> -C <repo> [--codex]
arb run --role debug_fix --task <task-id> --brief <fix-brief.md> -C <repo> [--codex]
arb run --role audit --task <task-id> --brief <arch-audit-brief.md> -C <repo> [--codex | --fallback-codex]
arb run --role explore --task <task-id> --brief <slice-brief.md> -C <repo> [--evidence <file-or-dir>]...

# Resume a writable session or fork a read-only session into workspace-write
arb run --role implement --task <task-id> --resume <write-attempt-id> --brief <fix.md> -C <repo>
arb run --role implement --task <task-id> --fork <readonly-attempt-id> --brief <impl.md> -C <repo>

# Dispatch adversarial cold-read review (+ orthogonal cross-family leg on --important, or 3-family on --three-way)
arb review --task <task-id> --brief <impl-brief.md> -C <repo> [--important | --three-way] [--base <rev>] [--extra-file <probes.md>]

# Wait, inspect ledger, or reconcile after session compaction / disconnect
arb wait <attempt-id...> [--timeout <seconds>] [--kill-on-timeout]
arb cancel <attempt-id>
arb status [-C <repo>] [--task <task-id>] [--json]
arb reconcile [-C <repo>] [--abandon-dead]

# Host build/test gate and deterministic tree_hash acceptance / stop-rule rejection
arb gate --task <task-id> -C <repo> [--required] [--timeout <seconds>] [--read-dir <dependency>] [--output-dir <ignored-dir>] [--downstream-output <later-dir>] [--report-dir <dir>] [--expect-reports <N>] -- <executable> [args...]
# For a compound command use, for example, -- sh -c 'bun run build && bun test'
arb accept --task <task-id> -C <repo> [--important]
arb reject --task <task-id> -C <repo> --subsystem <name> --kind <defect-kind> --note "<summary>" [--decision-id <id>]
arb resolve-review <dissenting-attempt-id> --note "<host evidence and ruling>"
```

### Host Wait & 5-Hour Quota Recovery Discipline
- Record each `attempt-id` when the launch returns. After an interruption, wait by ID when known. Otherwise replay the original `--submit` call or repeat the original file-based `arb run` with `--recover`. An exact task and brief match attaches to its original outcome. A prepared brief with no attempt launches once. Use a fresh brief for revised work or an intentional new dispatch. For direct Codex collections, check the original host job, its reply and the collected files before retrying missing work.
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
| `debug` | `agy:gemini-4-neon-xhigh` | `codex-astra-max` (`codex-sol-max`) | `agy-sonnet-high`, `pi-sonnet-max`, `pi-deepseek-flash` | `read-only` (`ro-probe.sb`) |
| `debug_fix` | `agy:gemini-4-neon-xhigh` | `codex-sol-max` | `agy-sonnet-high`, `pi-sonnet-max`, `pi-deepseek-flash` | `workspace-write` |
| `explore` | `codex:gpt-6.2-astra@xhigh` | `codex-astra-xhigh` | `agy-neon-xhigh`, `pi-astra-xhigh`, `pi-deepseek-flash` | `read-only` (native Codex profile) |
| `audit` | `agy:gemini-4-carbon-high` | `codex-astra-max` | `claude-opus-max`, `pi-deepseek-flash` | `read-only` (`ro-probe.sb`) |
| `design_review` | `codex:gpt-6.2-astra@max` | `codex-astra-max` | `agy-carbon-high`, `claude-sonnet-max`, `agy-sonnet-high` | `read-only` (native Codex profile) |
| `cold_review` | `codex:gpt-6.2-astra@xhigh` (`max` on `--important`) | `codex-astra-xhigh` / `codex-sol-max` | `agy-carbon-high`, `pi-deepseek-flash` | `read-only` (native Codex profile) |
| `cross_review` | `agy:gemini-4-neon-xhigh` | `codex-astra-max` (when non-GPT wrote) | `agy-carbon-high`, `agy-sonnet-high`, `pi-sonnet-max`, `pi-deepseek-flash` | `read-only` (`ro-probe.sb`) |
| `cross_review_alt` | `agy:gemini-4-carbon-high` | `codex-astra-max` (when non-GPT wrote) | `agy-sonnet-high`, `pi-deepseek-flash` | `read-only` (`ro-probe.sb`) |

The default reviewers span GPT and Gemini. For `--three-way`, supply `--cross-model <route>` from a third family independent of all contributing writers. Use the same override with `--important` when both GPT and Gemini contributed.

**Quota & Tier Policy**:
- **Codex (`gpt-6.2-sol` / `gpt-6.2-astra`) covers every sub-function**: pass `--codex` on any `arb run` (or `arb set role <role> codex`) to run on OpenAI Codex immediately.
- **Antigravity (`agy`) Claude quota conservation**: `agy`'s built-in Claude Opus/Sonnet quota is tight; `agy` defaults strictly to **Gemini 4 (`Carbon` / `Neon`)** for hosts and primary roles, keeping **only `agy-sonnet-high` as a backup** (never primary).
- **DeepSeek (`pi-deepseek-flash`) is backup-only**: never used as a default primary until next-gen capability upgrades; switch to it explicitly only as a fallback.

**Model & Sandbox Invariants (enforced in `arb` code)**:
1. **Effort.** `arb config` lists the permitted route values and defaults. Model availability and the effective thinking level depend on the installed CLI and provider. Antigravity routes validate the model-specific effort suffix.
2. **Codex effort.** Use one focused dispatch per task. Arbiter excludes `ultra` from its routes.
3. **Worktree locks.** Packages in one Git worktree and nested worktrees share writer exclusion. Candidate hashes recursively include checked-out submodule contents. Gate and acceptance reviews require initialized submodules. A non-ignored embedded repository needs a checked-out commit. Stable readers can overlap a gate. Use `explore --live` or `audit --live` during implementation for advisory results without a snapshot hash.
   `arb cancel <attempt-id>` freezes identified descendants, checks their birth times and terminates them across process groups. Writers and stable readers retain a recorded session witness and wait for their helpers. Reconciliation checks these identities before releasing the reservation. A service that started a separate session and was reparented before discovery can outlive its engine.
4. **Session continuity.** Resume and fork require the same engine and worktree. Claude resume also requires the original `-C` directory. Use `--fork` to continue in a sibling package directory within that worktree, or to move a read-only session into write mode on Codex, Claude or Pi. Acceptance reviews start fresh. Foreground run, review and wait return 124 on timeout. Use `--kill-on-timeout` to cancel outstanding attempts, or resume waiting by ID.
5. **Model evidence.** Missing or conflicting identity on a successful turn returns 4, an empty verified response returns 3, and incomplete or failed turns fail the attempt. Codex requires a completed turn and checks both CLI events and the current turn’s session records. Agy checks structured model events against its diagnostic stream. Pi records the selected provider and response model. Codex and Claude record the configured route, reported model and explicit endpoint origin when available. A relay controls the identity it reports.
6. **Engine sandboxes.** Codex starts in a controller-owned directory and private Codex home. Its shell tools use a native role-specific permission profile on fresh, resumed and forked attempts. On macOS, Seatbelt confines Claude, agy and Pi and their children. It protects the ledger, sibling briefs, Git metadata and project-level agent configuration. Each attempt has private scratch. Agy restores its archived conversation. Claude records its named session in the project transcript directory. Model clients retain access to their provider credentials and network. Use a controller outside the candidate when changing Arbiter itself.

---

## 3. Task Brief Contract

Give each dispatch a unique absolute brief path under the directory returned by `arb project`, outside the target repository. A routine brief states the outcome, permitted scope and how to verify the result. Refer to the current task’s inputs. Use `arb status --task <id>` to inspect a known task’s history when resuming or diagnosing it.

For read-only analysis of collected files, first check transfer completion and compare names, sizes and available checksums with the source inventory. Pass each finished file or directory with `--evidence`. Relative paths use the `-C` directory. Arb fingerprints contents, file identities, change times and directory membership before and after analysis. For symbolic links, select their real data paths. Inspect the per-path fingerprints with `arb wait <attempt-id> --json`. A changed input fails the attempt. A newly collected dataset gets a fresh brief.

### Implementation Brief for §4 (9 required sections, in order)

1. **Title, worktree and brief location.** Identify the task checkout, its branch and base commit. Keep the brief in that worktree’s project briefs directory.
2. **Read first.** Name source files, spec sections and test precedents. Attach each required prior brief, reply or manifest with `arb run --input-file <file>`. The worker receives the selected text in its frozen brief.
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

## 4. Implementation and acceptance

0. **Step 0 -- Design Review (concurrency, lifecycle, or shared-authority changes)**:
   - Write the implementation brief with its complete 5-column Contract Table first.
   - Run `arb run --role design_review --task <id> --brief <design-review-brief.md> -C <repo>` asking to find races, missing rows, and contradictory lock/ordering rules. Fold findings into the brief in place before coding.
1. **Step 1 -- Implementation**:
   - Dispatch `arb run --role implement --task <id> --brief <impl-brief.md> -C <repo> [--important]`.
   - Read `<impl-brief>.reply.md` (never `<impl-brief>.result.md` unless diagnosing a failure).
2. **Step 2 -- Parallel Verification (`review` + `gate`)**:
   - **Cold & Cross-Family Review**: `arb review --task <id> --brief <impl-brief.md> -C <repo> [--important]` (automatically embeds `agents/reviewer/SKILL.md`, registers the generated review brief SHA-256 per leg, auto-routes 1-leg `cold_review` away from any contributing writer family, and on `--important` runs an orthogonal family `cross_review` / `cross_review_alt` in parallel). Acceptance reviewers start fresh. For protected project configuration, use the host’s frozen path records in the review brief. They identify additions, changes, deletions and the candidate bytes even where the engine’s Git view reports a deletion.
   - **Host gate.** Pass the executable and arguments after `--`. Use `--required` for each check the task must pass on every subsequent writer. The host captures the exit status, output and reports. The gate runs offline with read-only source and a private home. On macOS, Arbiter admits the selected executable. On macOS, repeat `--read-dir` for additional toolchains or dependency caches. Linux rejects this option. Declared external inputs and ignored working files are fingerprinted. Repeat `--output-dir` for writable Git-ignored build products. Existing ignored `build`, `dist`, `target` and an ignored `--report-dir` qualify automatically. Links into the gate’s trusted system toolchain resolve automatically. JUnit discovery uses the explicit report directory, the declared output directories, or the working directory, in that order. The host OS and system toolchains are trusted inputs. Keep editors and external processes from changing the checkout during verification. Use `--timeout <seconds>` to bound the command and its identified helpers.
   - **Multiple gates on macOS.** Run producers before consumers. For a build writing `products/` followed by tests writing `reports/`, give the build `--output-dir products --downstream-output reports` and the tests `--output-dir reports`. This prepares both ignored directories on the first pass. Tests can read the build. A changed build invalidates the test receipt. When a later output is discovered after the first run, rerun the indicated checks in their original order. Use `--read-dir` to name an additional dependency explicitly.
   - **Interrupted gate.** Run `arb reconcile` and retry the same gate command and options. Arbiter can recover partial outputs after the old processes exit if the candidate, the other inputs and declared dependencies still match. The new run must pass.
3. **Step 3 -- Adjudication & Stop Rule**:
   - Filter findings for realistic reachability (ignore speculative style nits).
   - **Acceptance.** Run `arb accept --task <id> -C <repo> [--important]`. Every registered leg must match the writer, tree, frozen brief, family and minimum effort and return one dedicated `ARB-VERDICT: ACCEPT` line. A single-leg reviewer or the important cross leg must be independent of every family with a surviving contribution in this worktree, including changes from other tasks. Important tasks require two distinct families, three-way tasks require three. The latest gate and each required policy must pass on the current writer and inputs.
   - **Existing ledgers.** The first ledger command migrates to schema 8. Existing attempts retain their original receipts. New acceptance requires current-turn evidence from Codex and agy. Rerun affected review legs or dispatch a fresh writer when the historical attempt lacks that evidence. To accept a pending schema 5 candidate, obtain fresh reviews and rerun its required gates. Older writers that lack input fingerprints need a fresh dispatch. An unknown contributing writer is reported with its attempt ID and a surviving path when available. Clean or independently regenerate the affected input before dispatching the next writer.
   - **Fix rounds.** Wait for the active writer to finish or cancel it, then reject and dispatch the scoped fix. Pass the fix brief path to `arb review`. Each reviewer receives the frozen root requirements, current fix and current writer's reply. Its diff starts at the root writer’s starting revision. Rerun every required gate. For a demonstrably incorrect finding, record objective evidence with `arb resolve-review <attempt-id> --task <id> -C <repo> --note <ruling>` and obtain fresh approvals. A new writer on the same tree, build inputs and root contract retains earlier dissent and host rulings. Gate-generated outputs preserve that association. The acceptance receipt includes each ruling on this candidate.
   - **Retry one review leg.** Use `arb status --task <id> -C <repo> --json` to find the leg's generated `brief_path`, role, engine, model, and effort. For a tool failure or exit 6 (`INVALID_FORMAT`), start a fresh `arb run` with those values and the unmodified generated brief. Use `arb run --role <recorded-role> --engine <recorded-engine> --model <recorded-model> --effort <recorded-effort> --task <id> --brief <generated-brief.md> -C <repo>`. Starting an acceptance review role outside an active `arb review` round or with a modified/arbitrary brief is rejected. Use a fix brief for substantive findings. A fresh full `arb review` keeps the task's highest required leg count.
   - **2nd-Hit Stop Rule.** A second independent rejection of the same `(subsystem, kind)` in the project stops point fixes for that task. Repeating the same decision on one writer is idempotent. Supply a stable `--decision-id` for retries across writer changes. Enumerate the affected operations in the Contract Table, complete design review, then run `arb reset-stop` and dispatch the comprehensive fix. If the host approved a replacement contract, use `arb reset-stop --task <id> -C <repo> --brief <approved-contract.md>` to freeze it against the original comparison baseline. An ordinary reset keeps the existing contract.

---

## 5. Program-Scale Campaigns (> 3 Dispatches)

1. **Audit first & freeze `MANIFEST.md`**: fan out parallel `arb run --role explore` slice audits, then synthesize `<date>-MANIFEST.md` in the project briefs directory assigning every unit a verdict and wave number. Unresolved questions are marked `UNKNOWN` until ruled on.
2. **Rewrite rulings in place**: update brief/spec sections in place rather than appending contradictory addenda; keep normative bullets under ~500 characters and log one dated line under `## Changelog`.
3. **Risk-order waves**: zero-dependent changes -> shared infrastructure refactors -> data/schema migrations last. Tag a git restore point before each risky wave.
4. **Full wave gates & fixture baselines**: run full regression `arb gate` between waves; commit accepted fixtures immediately or record `shasum -a 256` in `MANIFEST.md`.
5. **Irreversible operations**: run a read-only task first to emit the exact inventory; get explicit user approval on that literal list; execute only the approved list and re-verify counts.
6. **Closeout**: update repository agent docs (`AGENTS.md` / `CLAUDE.md` / architecture docs) so future sessions inherit the new invariants.
