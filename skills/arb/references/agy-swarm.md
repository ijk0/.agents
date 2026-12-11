# Run arb inside Antigravity Swarm

Use this procedure only after the user starts a native AGY swarm with arb.
Choose one role below. Never recursively invoke the main workflow from an
assignment. A board member can supervise several sequential jobs.

## 1. Assign ownership before dispatch

| Native member | Owns | May launch |
| --- | --- | --- |
| Coordinator | Scope, dependencies, assignments, review budget, rulings and final report | Native members and board messages |
| One host operator, e.g. `@host` | Persistent worktrees, out-of-tree briefs and ledger, integration, host gates | Host Git operations and `arb gate` |
| Slice owner, e.g. `@api` | One assigned question, change or fix at a time | The assigned `arb run` role |
| One `@verifier` | Consolidated review of the integrated task | One `arb review` per authorized round |

Reuse existing members. A capable slice owner may also perform host duties
between assignments, with a clear handoff. If AGY adds multiple verifiers,
name exactly one review launcher. Any other verifier may check gate evidence
or coverage without launching reviews. Keep the existing optional independent
native opinion for important initial waves only. The monitor only flags stalls.

For a read-only investigation, use the existing checkout, parallel `explore`,
`audit` or `debug` assignments, and a synthesis. Skip integration, gates and
cold review unless the user requested them. For one writable slice use the
task worktree directly. Add sibling worktrees only for simultaneous writers.

Start AGY interactively, directly or via `arb host agy-neon` if configured.
The agy engine under `arb run` is a headless child with slash commands disabled.
An external worker with `ARB_ACTIVE_WORKER=1` must never dispatch arb again.
Use the board operations available in this session. Member names and message
formats below are conventions. They do not select Codex in AGY's model picker.

## 2. Establish a common execution environment

The coordinator posts the objective, acceptance criteria, a unique stable task
ID, ownership boundaries and dependencies. Give the host operator the absolute
skill path and this reference. Have it verify the local CLI, routes and paths.

```sh
command -v arb
command -v bun
arb config --json
git -C "$repo" worktree list --porcelain
git -C "$repo" rev-parse --verify HEAD
arb project -C "$tree" --json
```

Substitute the actual absolute paths and assignment values in all examples.
For each tree, use the returned `worktree`, `projectSlug` and `briefsDir`.
Create the briefs directory if needed. Keep it outside every checkout.
The host operator maintains a single task record in the canonical briefs
directory on the coordinator's instructions. For campaigns, use the existing
manifest. Keep its decisions separate from the clean acceptance brief.

- Pin the requested base commit before edits. If the task depends on uncommitted
  user work, account for it explicitly. A branch created from HEAD omits it.
- Make one persistent task worktree following section 1 of the skill. For
  simultaneous independent writers, create sibling worktrees from the assigned
  revision. Sequence overlapping contracts and dependent slices. Use shared
  native workspaces when possible and explicitly target each job with `-C`.
  Never rely on a disposable member checkout for durable evidence or live jobs.
- Give every supervisor the same arb executable, `ARB_HOME`, resolved route,
  skill/reference paths and access to its own absolute tree and brief paths.
  Check the requested role in `config.roles` and state directory in `paths`.
  Do not change a shared route as a side effect of dispatch.
- Check terminal and file access from each new supervisor before launching.
  If blocked, report the actual limitation. Transfer the assignment to a
  capable member only after reconciling any existing attempt. If none can
  run it, report the blocker. Do not substitute native coding or fake a gate.

Copy a complete assignment into the public brief. Workers have fresh context.
Keep logs and sensitive inputs off the board. Adapt this example to each job.

```text
@api own orders-42/api/impl-1. Task orders-42, role implement.
Read <absolute SKILL.md> and <absolute agy-swarm.md>, then <absolute brief>.
Use <absolute arb> with <absolute ARB_HOME> and -C <absolute api tree>.
Base <SHA>, branch <branch>. Own src/orders and its tests only. No schema edits.
Run once after the contract is released. Report the attempt ID immediately.
Wait for completion, then report paths, checks and any blockers to @coordinator.
Do not edit source yourself, run a review or initiate another fix.
```

The host operator records the assignment key, owner, task, role, tree, base,
brief, attempt, reply, phase and review rounds. The key is a ledger entry.
Board mentions wake members. A repeated mention does not authorize a new job.

## 3. Dispatch and observe

Keep the brief contract from section 3 of the skill. For concurrency, lifecycle
or shared authority, complete the upfront `design_review` and resolve contract
findings before releasing writes. Keep the existing configured routes and
user overrides. For each operation use a unique immutable brief name. Change
the name for a fix or any change of scope, input, target revision or route.

```sh
arb run --role "$role" --task "$task" -C "$tree" \
  --brief "$brief" --recover --detach --json
```

Read the top-level `attempt_id`, `status`, `worktree` and `reply_path`. Post
the actual ID with the assignment key. Check the returned role, engine,
requested model and effort. Recovery matches project, task, role and brief
path. It can return a running or completed attempt, even if the brief contents
or requested route changed. It can launch anew after failure or cancellation.
Use it only for the same approved operation. Never treat it as a status query.

```sh
arb wait "$attempt" --timeout 60 --json
```

Keep one observer per live job. On wait exit 124, continue observing the same
ID after checking status. Do not kill it on a routine timeout. A sleeping AGY
member has no guaranteed wakeup when a detached process exits. Stay with the
wait or explicitly transfer observation before ending the turn.

Read the matching record in `attempts` and its bounded final `reply_path`.
Require `completed`, a nonempty reply and evidence of the requested result.
An empty reply or exit 3 is unfinished. Inspect the actual failure before any
retry. Use only bounded excerpts of `result_path`. A successful review process
can return `REJECT`. Read its findings even if `verdict` is missing.

Post meaningful transitions using the actual member names and job details.

```text
@coordinator orders-42/api/impl-1 RUNNING attempt=<id> tree=<path>
@coordinator orders-42/api/impl-1 READY attempt=<id> reply=<path> changes=<scope> checks=<summary>
@coordinator orders-42/review/1 REVIEWED attempt=<id> base=<SHA> head=<SHA> verdict=<verdict> evidence=<path>
```

## 4. Integrate once and verify one stable candidate

After all required slice attempts finish, the host operator checks scope,
including new files. Bring only task-owned changes into the canonical tree
in dependency order using authorized local commits or reviewed patches.
Preserve unmerged work. Route substantive conflicts to Sol in the target
tree. Keep the user's original branch and unrelated edits intact.

Record the integrated HEAD and any staged, unstaged and untracked inputs.
Prefer a clean task commit when permitted. Otherwise compare content as well
as paths before and after checks. Stop writers, integration and checkouts on
this tree while checks run. The write and gate locks are separate. A gate
checks HEAD drift but cannot detect every uncommitted edit.

For one logical task keep the same `ARB_HOME`, canonical worktree and task ID
for all cold reviews. The database counts completed reviews by project slug
and task ID. A different worktree path creates a different slug. Never move
the review to a slice, run a review per worker, or switch IDs to reset the cap.

The host operator runs the agreed gate outside the Codex worker under actual
host permissions. This example runs the arb tests in the .agents repository.

```sh
arb gate --task "$task" -C "$canonical" --json -- bun test skills/arb/tests/arb.test.ts
```

Use the target project's real command and report freshness options where
needed. Record `gate.status`, `gate.log_path` and the bounded summary. Only
`passed` satisfies the gate. Run source-changing preparation before freezing.
Run a source-preserving gate in parallel with the review when feasible.

For round one, create a new acceptance brief containing the integrated scope,
requirements, contract table and independent probes. Give it a unique stem
with no sibling `.reply.md`. Do not supply `--reply` or paste author verdicts.
The CLI otherwise auto-includes an existing sibling reply. The board itself
is public. Do not claim strict blinding.

Only the designated verifier launches the authorized review. Resolve the
original base to a commit SHA. Use `--important` on high-risk work.

```sh
arb review --task "$task" -C "$canonical" --base "$base_sha" \
  --brief "$acceptance" --detach --json
```

Capture `attempt.attempt_id` and `reviewBrief`, then observe the ID as above.
Review creates a separate brief. The acceptance brief's sibling reply is
not the review result. Use the returned attempt's `reply_path`. Without
`--base`, a clean tree defaults to the latest commit, which can miss slices.
An explicit `--scope` replaces the default scope text. Include the whole
range and relevant untracked files if overriding it.

The coordinator adjudicates realistic findings after both checks finish.
Only the coordinator releases another write. Apply the skill's small-fix,
second-hit and substantial-fix rules. Use a fresh fix brief in the canonical
tree if the old attempt ran in a sibling tree. Resume only a compatible
same-tree implementation. Recheck targeted fixes with a gate and bounded
diff. For substantial fixes, allow at most one further review. The runner
deliberately includes the prior report in round two when available.

Record completed rounds even if the candidate later changed. Invalidate
stale results. Never replace a consumed round with an audit. On unresolved
architectural issues after round two, stop and present the decision needed.

## 5. Recover and hand off

```sh
arb status -C "$tree" --task "$task" --json
arb reconcile -C "$tree" --json
arb wait "$attempt" --timeout 60 --json
```

Look up the original attempt first. Use reconciliation for interrupted or
ambiguous jobs, then recheck. Status lists only the latest 30 matching
attempts. Use the recorded IDs for older ones. Never replay a lost review
launch blindly. Check the canonical tree for a running or completed review.
`--recover` applies to `arb run` only. If a member disappears, give the
replacement the existing attempt. If cancellation is requested, use
`arb cancel` and confirm the outcome before releasing the tree.

On quota pressure checkpoint owners, active IDs, evidence, revisions,
completed reviews and next actions. Preserve the existing guard and handoff
policy. Do not assume native pause or member removal stopped external jobs.
Keep all jobs observed and preserve changes before retiring members.

Report the task tree and branch, integrated scope, gate result, review
rounds used, rulings, open risks and any live attempts. A read-only task
finishes with the requested evidence and the actual attempt IDs.
