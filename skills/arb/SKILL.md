---
name: arb
description: "Use Arbiter from the host session to delegate bounded repository work or coordinate changes that require independent review and recorded acceptance. Workers complete their assigned brief directly."
---

# Arbiter

## Choose the workflow

Keep a short, self-contained task or a lookup answerable from a specific symbol or short cited range in the host when it is cheaper to complete and check there. Judge each prerequisite of a larger request as a whole. If discovering the inputs or assembling the evidence will take repeated tool calls, delegate as soon as you can describe the outcome. Use `explore` (Codex by default) for read-only evidence gathering. Use the configured role for specialist work and honor explicit delegation and engine choices.

Give collection and verification to the worker with authorized access to the source. When the requested collection uses a local command already approved in the user's Codex profile, launch a standard Codex job in the target workspace. Specify the source, permitted operations, output directory and verification in its brief. Its reply and artifacts provide external evidence for subsequent Arb attempts.

```bash
codex exec --sandbox workspace-write -C "$repo" -o "$reply" - < "$brief"
```

For an investigation or proposal, deliver the findings and finish. The host can save the requested document from the worker’s reply. When the user requests a design review, dispatch a standalone read-only `design_review`. Follow §4 when implementing an important change or accepting a candidate produced by an Arb writer. Important changes require independent cross-family approval.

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

# Run the two configured reviewers in parallel
arb review --task <task-id> --brief <impl-brief.md> -C <repo> [--important] [--base <rev>] [--extra-file <probes.md>]

# Wait, inspect ledger, or reconcile after session compaction / disconnect
arb wait <attempt-id...> [--timeout <seconds>] [--kill-on-timeout]
arb cancel <attempt-id>
arb status [-C <repo>] [--task <task-id>] [--json]
arb reconcile [-C <repo>] [--abandon-dead]

# Host build/test gate and deterministic tree_hash acceptance / stop-rule rejection
arb gate --task <task-id> -C <repo> [--required | --replace-required] [--timeout <seconds>] [--read-dir <dependency>] [--output-dir <ignored-dir>] [--downstream-output <later-dir>] [--report-dir <dir>] [--expect-reports <N>] -- <executable> [args...]
# For a compound command use, for example, -- sh -c 'bun run build && bun test'
arb accept --task <task-id> -C <repo> [--important]
arb reject --task <task-id> -C <repo> --subsystem <name> --kind <defect-kind> --note "<summary>" [--decision-id <id>]
arb resolve-review <dissenting-attempt-id> --note "<host evidence and ruling>"
```

### Host Wait & 5-Hour Quota Recovery Discipline
- Record each `attempt-id` when the launch returns. After an interruption, wait by ID when known. Otherwise replay the original `--submit` call or repeat the original file-based `arb run` with `--recover`. An exact task and brief match attaches to its original outcome. A prepared brief with no attempt launches once. Use a fresh brief for revised work or an intentional new dispatch. For direct Codex collections, check the original host job, its reply and the collected files before retrying missing work.
- **In Antigravity (`agy`)**: read the initial `arb review --json` response in the host turn. For each `nativeReview`, call the host's `invoke_subagent` with its returned `args` verbatim. Use the returned `nativeReview.wait` command with the child’s `conversationId` to collect both reports in one background wait. Arb collects the child's report and checks its model, frozen brief and candidate. A host-model mismatch requires selecting the requested model with `/model` and retrying. This also applies when retrying an agy cross-review leg with `arb run`. If the shell lacks the conversation ID, pass `--agy-host <current conversation UUID>`. Use background completion notifications for long-running workers and gates.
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

Formal review uses the configured `cold_review` and `cross_review`. The defaults are Codex Astra and agy Neon xhigh. `--important` raises the Codex cold review to max effort. Model changes come from the user's role configuration.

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
6. **Engine sandboxes.** Codex starts in a controller-owned directory and private Codex home. Its shell tools use a native role-specific permission profile on fresh, resumed and forked attempts. On macOS, Seatbelt confines standalone Claude, agy and Pi workers and their children. It protects the ledger, sibling briefs, Git metadata and project-level agent configuration. Each standalone attempt has private scratch. A native agy cross reviewer inherits the host's permissions and receives a read-only brief. Arb checks the candidate before and after the review. To stop a native subagent, stop it from the host and cancel its Arb attempt. Standalone agy restores its archived conversation. Claude records its named session in the project transcript directory. Model clients retain access to their provider credentials and network. Use a controller outside the candidate when changing Arbiter itself.

---

## 3. Task Brief Contract

Give each dispatch a unique absolute brief path under the directory returned by `arb project`, outside the target repository. A routine brief states the outcome, permitted scope and how to verify the result. Refer to the current task’s inputs. Use `arb status --task <id>` to inspect a known task’s history when resuming or diagnosing it.

For read-only analysis of collected files, first check transfer completion and compare names, sizes and available checksums with the source inventory. Pass each finished file or directory with `--evidence`. Relative paths use the `-C` directory. Arb fingerprints contents, file identities, change times and directory membership before and after analysis. For symbolic links, select their real data paths. Inspect the per-path fingerprints with `arb wait <attempt-id> --json`. A changed input fails the attempt. A newly collected dataset gets a fresh brief.

### Implementation brief

Give the worker the task worktree, intended change, constraints and a way to verify the result. Attach the relevant inputs. Use a small contract table when event ordering or shared state needs explanation. Use independent expected values for fixtures. Ask the worker for the changed behavior, checks run and any gaps. If a fact requires tracing source, delegate that question and use the worker’s cited answer.

### Read-only brief

State the question, scope and expected evidence. The worker reads the specified candidate and writes any probe artifacts under `$TMPDIR`.

## 4. Implementation and acceptance

1. **Implement.** Dispatch the implementation brief in the task worktree. Read the writer’s `.reply.md`.
2. **Verify.** Run `arb review --task <id> --brief <writer-brief> -C <worktree>` once. Both reviewers start fresh and review the full candidate. The same pair covers mixed-author changes, so every writer has a reviewer from another family. Run the project’s relevant tests in parallel with `arb gate --task <id> -C <worktree> -- <test-command>`. Use an ordinary gate while setting up a test command. A `--required` check solidifies once it passes and must pass on every later fix; pass `--replace-required` when a passing replacement command supersedes earlier required checks. Use `arb gate --help` for report, dependency and build-output options.
3. **Decide.** Accept after both reviewers approve and the gate passes on that writer and tree. For a substantive finding, reject, fix and review the changed candidate. For a tool failure on the same candidate, retry only the affected role with its registered brief and effort. Use `arb resolve-review` to record evidence for a disputed finding. A second rejection for the same issue calls for revisiting the failing requirement and its regression test before `arb reset-stop`.

The host owns the gate and acceptance. It can ask a worker for a reproducible command. Use native `invoke_subagent` for an agy-hosted cross review as described in §1. A separate design review is available on request.

---

## 5. Larger changes

Use a short manifest when units depend on one another or span worktrees. Record the units, their dependencies and the next deliverable. Batch related edits into a reviewable candidate and use the same two-reviewer flow for each one. Obtain the user's approval for the specific targets of irreversible operations.
