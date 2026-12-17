# Use arb in an active Antigravity swarm

## Assign only independent work

- The board owns assignments, dependencies, blockers and rulings. Arb owns
  attempts, replies, locks, reviews and gate results. Git owns landing state.
  Never mirror these in a manual status ledger. Keep campaign manifests for
  scope and contracts. Use a short pointer-only checkpoint for handoff.
- Give each independent slice one owner. Supply the task ID, absolute tree,
  immutable brief, boundaries, role, shared ARB_HOME and acceptance criteria.
  Members start with fresh context. Share the skill and this reference.
  Keep secrets and full logs off the board. Confirm access and configured routes.
- For parallel investigation, use the current checkout with read-only roles.
  Return IDs and file:line evidence. Stop after synthesis unless asked to act.
- Reconsider the split at every phase change. When only one writer remains,
  give one existing member the whole ordinary arb workflow, including the
  independent external review and host gate. The coordinator rules on findings.
  Let other members wait. Do not spawn wrappers for routine commands.
- Respect explicit assignments. Use native AGY for coordination and the
  configured arb routes for execution. Never nest arb inside an arb worker.

## One owner, one wait

Prefer one AGY-managed, non-daemon command per job. Foreground arb already
waits for completion. Report the ID with the result unless it is needed sooner.

```sh
arb run --role "$role" --task "$task" -C "$tree" --brief "$brief" --recover --json
```

If an early ID is required, add `--detach` to the launch *instead*. Read
`attempt_id` for run or `attempt.attempt_id` for review. For a live detached
attempt, run this once as an AGY-managed command without shell backgrounding.

```sh
arb wait "$id" --json
```

- AGY's async threshold is separate from arb's deadline (default 3600 s).
  Keep the managed task handle and rely on its completion notification without
  setting short periodic `NotificationTimeoutSeconds`. While the managed task is
  alive, never poll `arb status`, loop short waits, or spawn a second `arb wait`
  observer on top of a running foreground `arb` command. A monitor alert warrants
  checking the existing task handle, not launching another job.
- On interruption, missing output or a real deadline, check the managed task
  and `arb status -C "$tree" --task "$task" --json`. Reattach by ID only after
  the waiter ended and the attempt is still live. Preserve stderr. Waiter
  failure alone cannot establish worker failure. Never kill on routine timeout.
- `--recover` matches project, task, role and absolute brief path for running or
  completed runs. It may relaunch failed jobs. Use a new path for changed work.
  Never replay a review blindly. Check canonical status first.
- Inspect `attempts[]` and the bounded final reply. Report completion, evidence
  and blockers. A completed reviewer may reject the change.

## Integrate and verify once per candidate

Follow the skill's brief, contract, design, fix and review rules. Pin the base
before edits. Use persistent sibling worktrees only for simultaneous writers.
One owner integrates task-owned changes into the canonical tree. Freeze HEAD
and staged, unstaged and untracked inputs while checking the candidate.

Run the real host gate and one independent review in parallel when feasible.
Use one review launcher, the same ARB_HOME, canonical tree and task ID across
both rounds. Use a clean acceptance brief without a sibling .reply.md for
the first review. Add --important for high-risk work.

```sh
arb review --task "$task" -C "$canonical" --base "$base_sha" --brief "$acceptance" --json
```

Use `arb gate --json` with the agreed command. Keep the gate ID, revision,
candidate fingerprint, parsed JUnit `passed/skipped/failed` counts, review
coverage delta, result and log path from its output. A missing lock proves no
gate result. For an authorized landing, report the actual merged commit and its
required post-merge gate separately. A passed worktree gate cannot cover a failed
or missing landing gate. Preserve the failed run and identify any retry separately.
