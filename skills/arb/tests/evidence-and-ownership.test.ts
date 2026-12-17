import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ArbDatabase, openReadonlyDatabase } from "../src/db.ts";
import { createCodexOutput } from "../src/engines/codex.ts";
import { detectAgySubagentParent, recordAgySessionMetadata } from "../src/quota.ts";
import {
  aggregateJunitFiles,
  computeTaskReviewCoverage,
  parseJunitXmlContent,
  serializeCandidateSnapshot,
} from "../src/review-coverage.ts";
import {
  auditTestMutations,
  captureCandidateSnapshot,
  computeProjectSlug,
  diffCandidateSnapshots,
  isTestOrFixturePath,
  resolveRepoRoot,
} from "../src/tree.ts";

const ARB_BIN = path.resolve(import.meta.dir, "../bin/arb");

let tempRoot = "";
let homeDir = "";
let arbHome = "";
let repoDir = "";

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function runArbCli(args: string[], opts?: { cwd?: string; env?: Record<string, string>; input?: string }) {
  return spawnSync(process.execPath, [ARB_BIN, ...args], {
    cwd: opts?.cwd ?? repoDir,
    encoding: "utf8",
    input: opts?.input,
    env: {
      PATH: process.env.PATH,
      HOME: homeDir,
      ARB_HOME: arbHome,
      ARB_NO_COLOR: "1",
      ...opts?.env,
    },
  });
}

beforeEach(() => {
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arb-waves-")));
  homeDir = path.join(tempRoot, "home");
  arbHome = path.join(homeDir, ".arb");
  repoDir = path.join(tempRoot, "main-repo");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(arbHome, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  git(repoDir, "init", "-q");
  git(repoDir, "config", "user.email", "dev@example.com");
  git(repoDir, "config", "user.name", "Dev");
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("Wave 1 & Wave 2: test mutation audit, JUnit stats, candidate fingerprints, review coverage", () => {
  test("isTestOrFixturePath matches cross-language test/fixture paths without false-matching production names", () => {
    expect(isTestOrFixturePath("src/testPhase2/java/com/example/OwnerTest.kt")).toBe(true);
    expect(isTestOrFixturePath("skills/arb/tests/arb.test.ts")).toBe(true);
    expect(isTestOrFixturePath("pkg/engine/router_test.go")).toBe(true);
    expect(isTestOrFixturePath("tools/replay/test_decoder.py")).toBe(true);
    expect(isTestOrFixturePath("fixtures/expected.jsonl")).toBe(true);
    expect(isTestOrFixturePath("snapshots/panel.snap")).toBe(true);

    expect(isTestOrFixturePath("src/main/latest.ts")).toBe(false);
    expect(isTestOrFixturePath("src/contest.go")).toBe(false);
    expect(isTestOrFixturePath("src/attest.rs")).toBe(false);
    expect(isTestOrFixturePath("src/flowone/V6FrameRelease.kt")).toBe(false);
  });

  test("parseJunitXmlContent handles single suites, wrapper testsuites, nested suites, and testcase-only XML without double-counting", () => {
    // 1. Gradle / Surefire single suite with skipped tests (e.g. 5095 total, 5 skipped -> 5090 passed)
    expect(
      parseJunitXmlContent(
        `<?xml version="1.0" encoding="UTF-8"?>
         <testsuite name="Phase2Suite" tests="5095" skipped="5" failures="0" errors="0" time="12.3">
         </testsuite>`,
      ),
    ).toEqual({ total: 5095, passed: 5090, failed: 0, skipped: 5 });

    // 2. <testsuites> wrapper repeating aggregate attributes + multiple child <testsuite> tags
    expect(
      parseJunitXmlContent(
        `<testsuites tests="10" failures="1" errors="1" skipped="2">
           <testsuite name="A" tests="6" failures="1" errors="0" skipped="1"/>
           <testsuite name="B" tests="4" failures="0" errors="1" skipped="1"/>
         </testsuites>`,
      ),
    ).toEqual({ total: 10, passed: 6, failed: 2, skipped: 2 });

    // 3. Nested <testsuite> inside outer <testsuite> counts outer summary once
    expect(
      parseJunitXmlContent(
        `<testsuite name="outer" tests="5" failures="1" skipped="0">
           <testsuite name="inner1" tests="3" failures="1" skipped="0"/>
           <testsuite name="inner2" tests="2" failures="0" skipped="0"/>
         </testsuite>`,
      ),
    ).toEqual({ total: 5, passed: 4, failed: 1, skipped: 0 });

    // 4. Attribute-less <testsuite> falls back to <testcase> children
    expect(
      parseJunitXmlContent(
        `<testsuite name="cases">
           <testcase name="t1"/>
           <testcase name="t2"><skipped/></testcase>
           <testcase name="t3"><failure message="boom"/></testcase>
           <testcase name="t4"><error message="err"/></testcase>
         </testsuite>`,
      ),
    ).toEqual({ total: 4, passed: 1, failed: 2, skipped: 1 });

    // 5. Empty self-closing <testsuite/>
    expect(parseJunitXmlContent("<testsuite/>")).toEqual({
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
    });

    const xmlDir = path.join(tempRoot, "xml");
    fs.mkdirSync(xmlDir, { recursive: true });
    const f1 = path.join(xmlDir, "TEST-1.xml");
    const f2 = path.join(xmlDir, "TEST-2.xml");
    fs.writeFileSync(f1, `<testsuite tests="8" skipped="2" failures="0" errors="0"/>`, "utf8");
    fs.writeFileSync(f2, `<testsuite tests="4" skipped="0" failures="1" errors="0"/>`, "utf8");
    expect(aggregateJunitFiles([f1, f2])).toEqual({ total: 12, passed: 9, failed: 1, skipped: 2 });
  });

  test("auditTestMutations ignores purely additive tests while flagging shrunk inputs, skips, and deletions in review briefs", () => {
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "planner.ts"), "export const limit = 260;\n", "utf8");
    fs.writeFileSync(
      path.join(repoDir, "tests", "planner.test.ts"),
      [
        'import { test, expect } from "bun:test";',
        'test("completes from 168mm", () => {',
        "  const initialOffset = 168;",
        "  expect(initialOffset).toBeLessThan(260);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "baseline");
    const baseSha = git(repoDir, "rev-parse", "HEAD");

    // 1. Purely appending a new test and creating a brand-new test file -> 0 mutations
    fs.appendFileSync(
      path.join(repoDir, "tests", "planner.test.ts"),
      '\ntest("new boundary case", () => {\n  expect(175).toBeLessThan(260);\n});\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "tests", "extra.test.ts"),
      'test("fresh file", () => {});\n',
      "utf8",
    );
    expect(auditTestMutations(repoDir, baseSha).mutations).toEqual([]);

    // 2. Shrinking baseline input 168 -> 161 and adding test.skip -> flagged and injected into arb review brief
    fs.writeFileSync(
      path.join(repoDir, "tests", "planner.test.ts"),
      [
        'import { test, expect } from "bun:test";',
        'test.skip("completes from 168mm", () => {',
        "  const initialOffset = 161;",
        "  expect(initialOffset).toBeLessThan(260);",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );

    const audit = auditTestMutations(repoDir, baseSha);
    expect(audit.mutations).toHaveLength(1);
    expect(audit.mutations[0]).toMatchObject({
      path: "tests/planner.test.ts",
      kind: "modified",
      addedSkipMarkers: 1,
    });
    expect(audit.mutations[0]!.removedLines).toBeGreaterThanOrEqual(2);

    const implBrief = path.join(tempRoot, "impl-brief.md");
    fs.writeFileSync(implBrief, "# Planner Update\nKeep 168mm baseline intact.\n", "utf8");
    const reviewGen = runArbCli([
      "review",
      "--task",
      "planner-wave",
      "--brief",
      implBrief,
      "--base",
      baseSha,
      "--no-launch",
      "--json",
    ]);
    expect(reviewGen.status).toBe(0);
    const { reviewBrief } = JSON.parse(reviewGen.stdout) as { reviewBrief: string };
    const reviewText = fs.readFileSync(reviewBrief, "utf8");
    expect(reviewText).toContain("## Baseline Test & Fixture Mutation Audit (auto-generated)");
    expect(reviewText).toContain("tests/planner.test.ts");
    expect(reviewText).toContain("-  const initialOffset = 168;");
    expect(reviewText).toContain("+  const initialOffset = 161;");
  });

  test("candidate snapshots, post-REJECT untested fix detection, and commit-invariant review coverage work end-to-end", () => {
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "release.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "tests", "release.test.ts"), "export const t = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "build/\n", "utf8");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "init");
    const baseHead = git(repoDir, "rev-parse", "HEAD");
    const slug = computeProjectSlug(repoDir);

    // Uncommitted candidate v2 reviewed by Round 2 REJECT
    fs.writeFileSync(path.join(repoDir, "src", "release.ts"), "export const v = 2;\n", "utf8");
    const snapAtReview = captureCandidateSnapshot(repoDir)!;
    expect(snapAtReview.head).toBe(baseHead);

    const db = new ArbDatabase(arbHome);
    db.createAttempt({
      attemptId: "att-r1",
      taskId: "batch2",
      projectSlug: slug,
      repoRoot: repoDir,
      worktree: repoDir,
      role: "cold_review",
      engine: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "max",
      permissionMode: "read-only",
      briefPath: path.join(tempRoot, "r1.md"),
      resultPath: path.join(tempRoot, "r1.result.md"),
      replyPath: path.join(tempRoot, "r1.reply.md"),
      startTreeHash: baseHead,
      candidateHash: snapAtReview.fingerprint,
      candidateSnapshot: serializeCandidateSnapshot(snapAtReview),
    });
    db.finalizeAttempt({
      attemptId: "att-r1",
      exitCode: 0,
      replyText: "Blocker: lateral regression at 171mm.\nARB-VERDICT: REJECT",
    });

    // Immediately after REJECT with zero edits -> matched + unresolvedReject
    const covUnchanged = computeTaskReviewCoverage({
      sqlite: db.db,
      worktree: repoDir,
      projectSlug: slug,
      taskId: "batch2",
    });
    expect(covUnchanged.status).toBe("matched");
    expect(covUnchanged.unresolvedReject).toBe(true);
    expect(covUnchanged.postRejectUntestedFix).toBe(false);
    db.close();

    // Production file edited WITHOUT any test update -> gate flags POST_REJECT_UNTESTED_FIX + parses JUnit XML counts
    fs.writeFileSync(path.join(repoDir, "src", "release.ts"), "export const v = 3;\n", "utf8");
    const gateUntested = runArbCli([
      "gate",
      "--task",
      "batch2",
      "--report-dir",
      "build/reports",
      "--expect-reports",
      "1",
      "--json",
      "--",
      "sh",
      "-c",
      'mkdir -p build/reports && printf \'<testsuite name="S" tests="100" skipped="5" failures="0" errors="0"/>\' > build/reports/TEST-S.xml',
    ]);
    expect(gateUntested.status).toBe(0);
    const untestedPayload = JSON.parse(gateUntested.stdout);
    expect(untestedPayload.gate).toMatchObject({
      status: "passed",
      fresh_reports: 1,
      tests_total: 100,
      tests_passed: 95,
      tests_failed: 0,
      tests_skipped: 5,
    });
    expect(untestedPayload.reviewCoverage).toMatchObject({
      status: "unreviewed_delta",
      unreviewedFiles: ["src/release.ts"],
      unreviewedProductionFiles: ["src/release.ts"],
      unreviewedTestFiles: [],
      postRejectUntestedFix: true,
    });

    // Now add the counterexample regression test -> postRejectUntestedFix clears, both files listed in unreviewedFiles
    fs.appendFileSync(
      path.join(repoDir, "tests", "release.test.ts"),
      "export const repro171mm = true;\n",
      "utf8",
    );
    const statusAfterTest = runArbCli(["status", "--task", "batch2", "--json"]);
    expect(statusAfterTest.status).toBe(0);
    const statusJson = JSON.parse(statusAfterTest.stdout);
    expect(statusJson.reviewCoverage[0]).toMatchObject({
      status: "unreviewed_delta",
      unreviewedFiles: ["src/release.ts", "tests/release.test.ts"],
      unreviewedProductionFiles: ["src/release.ts"],
      unreviewedTestFiles: ["tests/release.test.ts"],
      postRejectUntestedFix: false,
    });

    // Commit-invariance check: committing the exact reviewed snapshot matches across HEAD advance
    const snapBeforeCommit = captureCandidateSnapshot(repoDir)!;
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "land batch2");
    const snapAfterCommit = captureCandidateSnapshot(repoDir)!;
    expect(snapAfterCommit.head).not.toBe(snapBeforeCommit.head);
    expect(diffCandidateSnapshots(repoDir, snapBeforeCommit, snapAfterCommit)).toEqual({
      ok: true,
      changedFiles: [],
    });

    // Mid-gate tracked file modification triggers INPUT_DRIFT failure
    const driftGate = runArbCli([
      "gate",
      "--task",
      "batch2",
      "--json",
      "--",
      "sh",
      "-c",
      'echo "export const v = 4;" > src/release.ts',
    ]);
    expect(driftGate.status).toBe(1);
    expect(JSON.parse(driftGate.stdout).gate.error_message).toContain("INPUT_DRIFT");
  });

  test("regressions 1, 4, 5, 7, 9: untracked source drift, recreated repo unverified, Node/partial JUnit & XML failure gate, branch/relative --base, and deleted-test post-REJECT guard", () => {
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "core.ts"), "export const limit = 260;\n", "utf8");
    fs.writeFileSync(
      path.join(repoDir, "tests", "core.test.ts"),
      'test("baseline 168", () => {\n  const x = 168;\n  expect(x).toBe(168);\n});\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, "tests", "obsolete.test.ts"),
      'test("legacy", () => {\n  expect(1).toBe(1);\n});\n',
      "utf8",
    );
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "c0");
    git(repoDir, "branch", "baseline");

    // Finding 7: shrink 168 -> 161 across 2 commits and verify branch name (`baseline`) and `HEAD~2` both catch it
    fs.writeFileSync(
      path.join(repoDir, "tests", "core.test.ts"),
      'test("baseline 168", () => {\n  const x = 161;\n  expect(x).toBe(161);\n});\n',
      "utf8",
    );
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "c1-shrink");
    fs.writeFileSync(path.join(repoDir, "src", "core.ts"), "export const limit = 260;\nexport const step = 15;\n", "utf8");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "c2-prod");

    expect(auditTestMutations(repoDir, "baseline").mutations.map((m) => m.path)).toEqual(["tests/core.test.ts"]);
    expect(auditTestMutations(repoDir, "HEAD~2").mutations.map((m) => m.path)).toEqual(["tests/core.test.ts"]);

    const briefFile = path.join(tempRoot, "b.md");
    fs.writeFileSync(briefFile, "# Core\n", "utf8");
    const branchRev = runArbCli([
      "review",
      "--task",
      "core-t",
      "--brief",
      briefFile,
      "--base",
      "baseline",
      "--no-launch",
      "--json",
    ]);
    expect(branchRev.status).toBe(0);
    expect(fs.readFileSync(JSON.parse(branchRev.stdout).reviewBrief, "utf8")).toContain("-  const x = 168;");

    const badBase = runArbCli([
      "review",
      "--task",
      "core-t",
      "--brief",
      briefFile,
      "--base",
      "nonexistent-branch-ref",
      "--no-launch",
    ]);
    expect(badBase.status).toBe(1);
    expect(badBase.stderr).toContain("INVALID_BASE_REV");

    // Finding 1: untracked source file `new.ts` modified mid-gate MUST fail with INPUT_DRIFT and keep pre-drift fingerprint
    fs.writeFileSync(path.join(repoDir, "src", "new.ts"), "export const value = 1;\n", "utf8");
    const preDriftSnap = captureCandidateSnapshot(repoDir)!;
    const untrackedDrift = runArbCli([
      "gate",
      "--task",
      "untracked-drift",
      "--json",
      "--",
      "sh",
      "-c",
      'grep -q "value = 1" src/new.ts && echo "export const value = 2;" > src/new.ts',
    ]);
    expect(untrackedDrift.status).toBe(1);
    const driftPayload = JSON.parse(untrackedDrift.stdout);
    expect(driftPayload.gate.status).toBe("failed");
    expect(driftPayload.gate.error_message).toContain("INPUT_DRIFT");
    expect(driftPayload.gate.error_message).toContain("src/new.ts");
    expect(driftPayload.gate.candidate_hash).toBe(preDriftSnap.fingerprint);
    fs.rmSync(path.join(repoDir, "src", "new.ts"));

    // Finding 5: (a) real `node --test --test-reporter=junit` format (`<testsuites><testcase .../></testsuites>` + `>` in attr),
    // (b) `<testsuite tests="2">` with `<skipped/>` only on child `<testcase>`,
    // (c) XML failure failing `arb gate` even when command exits 0
    const nodeJunitXml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      "<testsuites>",
      '\t<testcase name="handles x > 0 comparison" time="0.009" classname="test"/>',
      '\t<testcase name="handles second case" time="0.005" classname="test"/>',
      "\t<!-- tests 2 -->",
      "</testsuites>",
    ].join("\n");
    expect(parseJunitXmlContent(nodeJunitXml)).toEqual({
      total: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
    });

    const partialSuiteXml = [
      '<testsuite name="PartialAttrs" tests="2" failures="0" errors="0">',
      '  <testcase name="runs"/>',
      '  <testcase name="ignored"><skipped message="pending"/></testcase>',
      "</testsuite>",
    ].join("\n");
    expect(parseJunitXmlContent(partialSuiteXml)).toEqual({
      total: 2,
      passed: 1,
      failed: 0,
      skipped: 1,
    });

    const realSyncTest = path.resolve(import.meta.dir, "../../../tests/sync.test.mjs");
    const realNodeGate = runArbCli([
      "gate",
      "--task",
      "real-node-junit",
      "--report-dir",
      "build/node-junit",
      "--expect-reports",
      "1",
      "--json",
      "--",
      "sh",
      "-c",
      `mkdir -p build/node-junit && node --test --test-reporter=junit "${realSyncTest}" > build/node-junit/junit.xml`,
    ]);
    expect(realNodeGate.status).toBe(0);
    const realNodeData = JSON.parse(realNodeGate.stdout);
    expect(realNodeData.gate.status).toBe("passed");
    expect(realNodeData.gate.fresh_reports).toBe(1);
    expect(realNodeData.gate.tests_passed).toBe(2);
    expect(realNodeData.gate.tests_failed).toBe(0);

    const xmlFailGate = runArbCli([
      "gate",
      "--task",
      "xml-fail",
      "--report-dir",
      "build/junit",
      "--expect-reports",
      "1",
      "--json",
      "--",
      "sh",
      "-c",
      'mkdir -p build/junit && printf \'<testsuite tests="2" failures="0" errors="0"><testcase name="ok"/><testcase name="bad"><failure message="1 > 2"/></testcase></testsuite>\' > build/junit/TEST-1.xml && exit 0',
    ]);
    expect(xmlFailGate.status).toBe(1);
    const xmlFailData = JSON.parse(xmlFailGate.stdout);
    expect(xmlFailData.gate.status).toBe("failed");
    expect(xmlFailData.gate.tests_failed).toBe(1);
    expect(xmlFailData.gate.error_message).toContain("JUNIT_FAILURES");

    // Finding 9: deleting an existing test file (or adding only comments/skips) after REJECT keeps postRejectUntestedFix = true
    const slug = computeProjectSlug(repoDir);
    const snapBeforeReject = captureCandidateSnapshot(repoDir)!;
    const db = new ArbDatabase(arbHome);
    db.createAttempt({
      attemptId: "att-r2-rej",
      taskId: "del-test-guard",
      projectSlug: slug,
      repoRoot: repoDir,
      worktree: repoDir,
      role: "cold_review",
      engine: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "max",
      permissionMode: "read-only",
      briefPath: briefFile,
      resultPath: `${briefFile}.result.md`,
      replyPath: `${briefFile}.reply.md`,
      startTreeHash: snapBeforeReject.head,
      candidateHash: snapBeforeReject.fingerprint,
      candidateSnapshot: serializeCandidateSnapshot(snapBeforeReject),
    });
    db.finalizeAttempt({
      attemptId: "att-r2-rej",
      exitCode: 0,
      replyText: "Blocker: unhandled edge.\nARB-VERDICT: REJECT",
    });

    // Modify production code AND delete `tests/obsolete.test.ts` + add comment & skip to `tests/core.test.ts`
    fs.appendFileSync(path.join(repoDir, "src", "core.ts"), "export const fixed = true;\n", "utf8");
    fs.rmSync(path.join(repoDir, "tests", "obsolete.test.ts"));
    fs.appendFileSync(
      path.join(repoDir, "tests", "core.test.ts"),
      '// comment only\ntest.skip("skipped placeholder", () => {});\n',
      "utf8",
    );
    const covAfterDelete = computeTaskReviewCoverage({
      sqlite: db.db,
      worktree: repoDir,
      projectSlug: slug,
      taskId: "del-test-guard",
    });
    expect(covAfterDelete.postRejectUntestedFix).toBe(true);

    // Adding a real assertion clears postRejectUntestedFix
    fs.appendFileSync(
      path.join(repoDir, "tests", "core.test.ts"),
      'test("repro fixed", () => {\n  expect(true).toBe(true);\n});\n',
      "utf8",
    );
    const covAfterRealTest = computeTaskReviewCoverage({
      sqlite: db.db,
      worktree: repoDir,
      projectSlug: slug,
      taskId: "del-test-guard",
    });
    expect(covAfterRealTest.postRejectUntestedFix).toBe(false);
    db.close();

    // Finding 4: recreate a completely different repository at the exact same repoDir path -> old review is `unverified`, never `matched`
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-q");
    git(repoDir, "config", "user.email", "dev@example.com");
    git(repoDir, "config", "user.name", "Dev");
    fs.writeFileSync(path.join(repoDir, "completely-different.txt"), "new history\n", "utf8");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "fresh root");

    const statusRecreated = JSON.parse(runArbCli(["status", "--task", "del-test-guard", "--json"]).stdout);
    expect(statusRecreated.reviewCoverage[0].status).toBe("unverified");
  });
});

describe("Wave 4: linked worktree ownership, AGY subagent isolation & accounting, rollout backfill, readonly safety", () => {
  test("main repo aggregates active and deleted linked worktrees while linked worktree -C stays scoped", () => {
    fs.writeFileSync(path.join(repoDir, "app.txt"), "v1\n", "utf8");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "initial");
    const initHead = git(repoDir, "rev-parse", "HEAD");

    const linkedWt = path.join(tempRoot, "linked-wave-wt");
    git(repoDir, "worktree", "add", "-q", "-b", "feat/wave", linkedWt, "HEAD");
    const realLinkedWt = fs.realpathSync(linkedWt);
    expect(resolveRepoRoot(realLinkedWt)).toBe(repoDir);

    const db = new ArbDatabase(arbHome);
    // 1. Modern attempt with repo_root recorded
    db.createAttempt({
      attemptId: "att-modern",
      taskId: "wave-a",
      projectSlug: computeProjectSlug(realLinkedWt),
      repoRoot: resolveRepoRoot(realLinkedWt),
      worktree: realLinkedWt,
      role: "implement",
      engine: "codex",
      requestedModel: "gpt-6.2-sol",
      requestedEffort: "max",
      permissionMode: "workspace-write",
      briefPath: path.join(tempRoot, "a.md"),
      resultPath: path.join(tempRoot, "a.result.md"),
      replyPath: path.join(tempRoot, "a.reply.md"),
      startTreeHash: initHead,
    });
    db.finalizeAttempt({
      attemptId: "att-modern",
      exitCode: 0,
      replyText: "ok",
      engineSessionId: "sess-a",
    });
    db.db
      .query("UPDATE attempts SET started_at='2026-01-01T00:00:01.000Z', finished_at='2026-01-01T00:00:09.000Z' WHERE attempt_id='att-modern'")
      .run();

    // 2. Legacy historical attempt from an ALREADY-DELETED worktree (repo_root = NULL, no host link, commit exists in main repo)
    const deletedLegacyWt = path.join(tempRoot, "deleted-legacy-wt");
    db.createAttempt({
      attemptId: "att-legacy",
      taskId: "wave-legacy",
      projectSlug: "deleted-legacy-12345678",
      worktree: deletedLegacyWt,
      role: "explore",
      engine: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "xhigh",
      permissionMode: "read-only",
      briefPath: path.join(tempRoot, "leg.md"),
      resultPath: path.join(tempRoot, "leg.result.md"),
      replyPath: path.join(tempRoot, "leg.reply.md"),
      startTreeHash: initHead,
    });
    db.finalizeAttempt({
      attemptId: "att-legacy",
      exitCode: 0,
      replyText: "legacy ok",
      engineSessionId: "sess-leg",
    });
    db.db
      .query("UPDATE attempts SET started_at='2026-01-01T00:00:10.000Z', finished_at='2026-01-01T00:00:19.000Z' WHERE attempt_id='att-legacy'")
      .run();
    db.close();

    const codexSessDir = path.join(homeDir, ".codex", "sessions", "2026", "01", "01");
    fs.mkdirSync(codexSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexSessDir, "rollout-sess-a.jsonl"),
      [
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-sol" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-01-01T00:00:05.000Z",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(codexSessDir, "rollout-sess-leg.jsonl"),
      [
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.3-astra" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-01-01T00:00:15.000Z",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 200 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Scoped query on linked worktree sees ONLY wave-a
    const linkedUsage = JSON.parse(runArbCli(["usage", "-C", realLinkedWt, "--json"]).stdout);
    expect(linkedUsage.tasks.map((t: { taskId: string }) => t.taskId)).toEqual(["wave-a"]);

    // Main repo status --task wave-a finds linked worktree task even before worktree removal
    const statusFromMain = JSON.parse(runArbCli(["status", "--task", "wave-a", "--json"]).stdout);
    expect(statusFromMain.attempts.map((a: { attempt_id: string }) => a.attempt_id)).toEqual(["att-modern"]);

    // Remove the linked worktree (simulating post-merge cleanup)
    git(repoDir, "worktree", "remove", "--force", realLinkedWt);
    expect(fs.existsSync(realLinkedWt)).toBe(false);

    // Main repo usage STILL aggregates BOTH the deleted modern worktree AND the deleted legacy worktree, plus backfills observedModel!
    const mainUsage = JSON.parse(runArbCli(["usage", "-C", repoDir, "--json"]).stdout);
    expect(mainUsage.tasks.map((t: { taskId: string }) => t.taskId).sort()).toEqual([
      "wave-a",
      "wave-legacy",
    ]);
    expect(mainUsage.totals.workers.total).toBe(3300);
    const legAttempt = mainUsage.tasks.find((t: { taskId: string }) => t.taskId === "wave-legacy").attempts[0];
    expect(legAttempt.observedModel).toBe("gpt-6.3-astra");
  });

  test("AGY subagent hooks never clobber parent host index and arb usage accounts subagents separately without double-billing", () => {
    const parentId = "c1439783-1647-431d-bec1-b5f7edf7d11d";
    const sub1Id = "8e7f9ac7-a6ea-4dda-8fe7-a6757fe8f814";
    const sub2Id = "90d9fd47-7149-4e43-8c6d-0b36752fe9f3";

    const mkTranscript = (id: string, rows: object[]) => {
      const p = path.join(
        homeDir,
        ".gemini/antigravity-cli/brain",
        id,
        ".system_generated/logs/transcript_full.jsonl",
      );
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      return p;
    };

    const parentTranscript = mkTranscript(parentId, [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-01-01T00:00:01Z",
        content: "<USER_REQUEST>/arb run wave</USER_REQUEST>",
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-carbon-high",
        created_at: "2026-01-01T00:00:02Z",
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 100,
      },
      {
        step_index: 2,
        type: "GENERIC",
        created_at: "2026-01-01T00:00:03Z",
        content: `Created the following subagent:\n{\n  "conversationId": "${sub1Id}"\n}`,
      },
      {
        step_index: 3,
        type: "GENERIC",
        created_at: "2026-01-01T00:00:04Z",
        content: `Created the following subagent:\n{\n  "conversationId": "${sub2Id}"\n}`,
      },
    ]);

    const sub1Transcript = mkTranscript(sub1Id, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-01-01T00:00:03Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:03Z sender=${parentId} priority=HIGH content=Review W3`,
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-carbon-high",
        created_at: "2026-01-01T00:00:05Z",
        input_tokens: 400,
        cache_read_tokens: 0,
        output_tokens: 40,
      },
    ]);

    mkTranscript(sub2Id, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-01-01T00:00:04Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:04Z sender=${parentId} priority=HIGH content=Review W4`,
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-carbon-high",
        created_at: "2026-01-01T00:00:06Z",
        input_tokens: 600,
        cache_read_tokens: 0,
        output_tokens: 60,
      },
    ]);

    expect(detectAgySubagentParent(parentTranscript)).toBeNull();
    expect(detectAgySubagentParent(sub1Transcript)).toBe(parentId);

    // Parent hook indexes parentId; subsequent subagent hook MUST NOT overwrite parentId!
    recordAgySessionMetadata(
      { conversationId: parentId, workspacePaths: [repoDir], transcriptPath: parentTranscript },
      arbHome,
    );
    recordAgySessionMetadata(
      { conversationId: sub1Id, workspacePaths: [repoDir], transcriptPath: sub1Transcript },
      arbHome,
    );
    const idx = JSON.parse(fs.readFileSync(path.join(arbHome, "agy-sessions.json"), "utf8"));
    expect(idx[repoDir].conversationId).toBe(parentId);
    expect(idx.__latest__.conversationId).toBe(parentId);

    // Even if a historical attempt_hosts row was misbound to `agy:sub1Id`, usage remaps it to `agy:parentId`
    // and accounts both sub1 and sub2 once under `subagents`!
    const db = new ArbDatabase(arbHome);
    db.createAttempt({
      attemptId: "att-w3",
      taskId: "w3",
      projectSlug: computeProjectSlug(repoDir),
      repoRoot: repoDir,
      worktree: repoDir,
      host: { worktree: repoDir, session: `agy:${sub1Id}`, source: "agy-index" },
      role: "implement",
      engine: "codex",
      requestedModel: "gpt-6.2-sol",
      requestedEffort: "max",
      permissionMode: "workspace-write",
      briefPath: path.join(tempRoot, "w3.md"),
      resultPath: path.join(tempRoot, "w3.result.md"),
      replyPath: path.join(tempRoot, "w3.reply.md"),
    });
    db.finalizeAttempt({ attemptId: "att-w3", exitCode: 0, replyText: "done" });
    db.close();

    const rep = JSON.parse(runArbCli(["usage", "--all", "--json"]).stdout);
    expect(rep.hosts.map((h: { session: string }) => h.session)).toEqual([`agy:${parentId}`]);
    expect(rep.subagents.map((s: { session: string }) => s.session)).toEqual([
      `agy:${sub1Id}`,
      `agy:${sub2Id}`,
    ]);
    expect(rep.totals.host.total).toBe(1100);
    expect(rep.totals.subagents.total).toBe(440 + 660);
    expect(rep.totals.combined.total).toBe(1100 + 1100);

    const textOut = runArbCli(["usage", "--all"]).stdout;
    expect(textOut).toContain("Subagents (host-spawned)");
    expect(textOut).toContain(`agy:${sub1Id} [subagent/agy:${parentId}]`);
  });

  test("createCodexOutput backfills observedModel and compactedCount from CODEX_HOME rollout log", () => {
    const codexHome = path.join(tempRoot, "codex-home");
    const sessId = "01a279a3-f29c-7400-8cf4-1f00371a8008";
    const sessDir = path.join(codexHome, "sessions", "2026", "12", "15");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessDir, `rollout-2026-12-15T20-18-37-${sessId}.jsonl`),
      [
        JSON.stringify({ type: "session_meta", payload: { id: sessId } }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.2-sol" } }),
        JSON.stringify({ type: "compacted", timestamp: "2026-12-15T13:50:00Z" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      const resultPath = path.join(tempRoot, "run.result.md");
      const lastMsgFile = path.join(tempRoot, "last.md");
      fs.writeFileSync(lastMsgFile, "Completed slice.\n", "utf8");
      const out = createCodexOutput({
        resultPath,
        lastMsgFile,
        maxSummaryBytes: 160,
      });
      // Stdout omits `model` on thread.started, matching real Codex CLI behavior
      out.onStdout(Buffer.from(`${JSON.stringify({ type: "thread.started", thread_id: sessId })}\n`));
      out.onStdout(Buffer.from(`${JSON.stringify({ type: "turn.completed" })}\n`));
      const res = out.finish(0);
      expect(res.observedModel).toBe("gpt-6.2-sol");
      expect(res.compactedCount).toBe(1);
      expect(fs.readFileSync(resultPath, "utf8")).toContain("observed=gpt-6.2-sol compacted=1");
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  test("arb status does not create state.db on empty ARB_HOME and openReadonlyDatabase never uses immutable=1", () => {
    const emptyArb = path.join(tempRoot, "empty-arb");
    fs.mkdirSync(emptyArb, { recursive: true });
    const st = runArbCli(["status", "--json"], { env: { ARB_HOME: emptyArb } });
    expect(st.status).toBe(0);
    expect(fs.existsSync(path.join(emptyArb, "state.db"))).toBe(false);
    expect(JSON.parse(st.stdout).attempts).toEqual([]);

    // Verify openReadonlyDatabase opens real WAL database normally when accessible and rejects unreadable paths cleanly
    const db = new ArbDatabase(arbHome);
    db.close();
    const ro = openReadonlyDatabase(path.join(arbHome, "state.db"));
    expect(ro.query("SELECT name FROM sqlite_master WHERE type='table'").all().length).toBeGreaterThan(0);
    ro.close();

    //Ensure zero `immutable=1` usage anywhere in skills/arb/src
    for (const file of new Bun.Glob("**/*.ts").scanSync({ cwd: path.resolve(import.meta.dir, "../src") })) {
      const src = fs.readFileSync(path.resolve(import.meta.dir, "../src", file), "utf8");
      expect(src).not.toContain("immutable=1");
    }
  });

  test("regressions 2, 3, 6, 8, 10: concurrent schema upgrade, cross-repo gate isolation, clone worktree ownership, >8KB subagent line & sender slash, readonly status gates", async () => {
    // Finding 2: 5 groups x 4 concurrent `arb status` against legacy pre-migration state.db -> 20/20 succeed
    for (let group = 0; group < 5; group += 1) {
      const groupArbHome = path.join(tempRoot, `concurrent-arb-${group}`);
      fs.mkdirSync(groupArbHome, { recursive: true });
      const legDb = new Database(path.join(groupArbHome, "state.db"), { create: true });
      legDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE attempts (
          attempt_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          project_slug TEXT NOT NULL,
          worktree TEXT NOT NULL,
          role TEXT NOT NULL,
          engine TEXT NOT NULL,
          requested_model TEXT NOT NULL,
          requested_effort TEXT NOT NULL,
          observed_model TEXT,
          model_family TEXT NOT NULL,
          permission_mode TEXT NOT NULL,
          resume_from TEXT,
          brief_path TEXT NOT NULL,
          result_path TEXT NOT NULL,
          reply_path TEXT NOT NULL,
          pid INTEGER,
          status TEXT NOT NULL,
          verdict TEXT,
          exit_code INTEGER,
          error_message TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE TABLE gates (
          gate_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          project_slug TEXT NOT NULL,
          worktree TEXT NOT NULL,
          command TEXT NOT NULL,
          tree_hash TEXT NOT NULL DEFAULT '',
          log_path TEXT NOT NULL,
          status TEXT NOT NULL,
          exit_code INTEGER,
          fresh_reports INTEGER NOT NULL DEFAULT 0,
          stale_reports INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          started_at_ms INTEGER NOT NULL,
          finished_at_ms INTEGER
        );
        CREATE TABLE worktree_locks (
          worktree TEXT NOT NULL,
          lock_kind TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          pid INTEGER NOT NULL,
          acquired_at TEXT NOT NULL,
          PRIMARY KEY (worktree, lock_kind)
        );
      `);
      legDb.close();

      const procs = Array.from({ length: 4 }, () =>
        Bun.spawn([process.execPath, ARB_BIN, "status", "--json"], {
          cwd: repoDir,
          env: {
            PATH: process.env.PATH,
            HOME: homeDir,
            ARB_HOME: groupArbHome,
            ARB_NO_COLOR: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const results = await Promise.all(
        procs.map(async (p) => ({
          code: await p.exited,
          stderr: await new Response(p.stderr).text(),
        })),
      );
      for (const r of results) {
        expect(r.stderr).toBe("");
        expect(r.code).toBe(0);
      }
    }

    // Finding 3 & Finding 6: Repo A and independent clone Repo B never leak gates or deleted worktrees across repos
    fs.writeFileSync(path.join(repoDir, "shared.txt"), "seed\n", "utf8");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "shared commit");
    const sharedHead = git(repoDir, "rev-parse", "HEAD");

    const cloneB = path.join(tempRoot, "clone-b");
    git(tempRoot, "clone", "-q", repoDir, cloneB);
    const realCloneB = fs.realpathSync(cloneB);

    // Run a passing `release` gate in clone B
    const gateB = runArbCli(["gate", "--task", "release", "-C", realCloneB, "--json", "--", "sh", "-c", "true"]);
    expect(gateB.status).toBe(0);

    // Querying `arb status --task release` in Repo A MUST NOT return clone B's gate!
    const statusA = JSON.parse(runArbCli(["status", "--task", "release", "-C", repoDir, "--json"]).stdout);
    expect(statusA.gates).toEqual([]);
    expect(statusA.attempts).toEqual([]);

    // Run a task in Repo A's linked worktree, then delete that worktree -> Repo A counts it, clone B does NOT!
    const wtA = path.join(tempRoot, "repo-a-wt");
    git(repoDir, "worktree", "add", "-q", "-b", "feat/a-only", wtA, "HEAD");
    const realWtA = fs.realpathSync(wtA);

    const db = new ArbDatabase(arbHome);
    db.createAttempt({
      attemptId: "att-a-wt",
      taskId: "only-in-a",
      projectSlug: computeProjectSlug(realWtA),
      repoRoot: resolveRepoRoot(realWtA),
      worktree: realWtA,
      role: "explore",
      engine: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "xhigh",
      permissionMode: "read-only",
      briefPath: path.join(tempRoot, "a-only.md"),
      resultPath: path.join(tempRoot, "a-only.result.md"),
      replyPath: path.join(tempRoot, "a-only.reply.md"),
      startTreeHash: sharedHead,
    });
    db.finalizeAttempt({ attemptId: "att-a-wt", exitCode: 0, replyText: "ok" });
    db.close();

    git(repoDir, "worktree", "remove", "--force", realWtA);
    const usageA = JSON.parse(runArbCli(["usage", "-C", repoDir, "--json"]).stdout);
    const usageB = JSON.parse(runArbCli(["usage", "-C", realCloneB, "--json"]).stdout);
    expect(usageA.tasks.map((t: { taskId: string }) => t.taskId)).toEqual(["only-in-a"]);
    expect(usageA.tasks[0].inferredRepo).toBe(false);
    expect(usageB.tasks).toEqual([]);

    // Finding 8: >9.5 KB first subagent SYSTEM_MESSAGE line still detects parent, and `sender=conv/task-99` never backtracks!
    const parentConv = "c1439783-1647-431d-bec1-b5f7edf7d11d";
    const subConv = "8e7f9ac7-a6ea-4dda-8fe7-a6757fe8f814";
    const longPrompt = "X".repeat(12_000);
    const parentFile = path.join(tempRoot, "parent-transcript.jsonl");
    const longSubFile = path.join(tempRoot, "long-sub-transcript.jsonl");
    const taskNotifFile = path.join(tempRoot, "task-notif-transcript.jsonl");

    fs.writeFileSync(
      parentFile,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hello" })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      longSubFile,
      `${JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T00:00:00Z sender=${parentConv} priority=HIGH content=${longPrompt}`,
      })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      taskNotifFile,
      `${JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T00:00:00Z sender=${parentConv}/task-99 priority=HIGH content=done`,
      })}\n`,
      "utf8",
    );

    expect(Buffer.byteLength(fs.readFileSync(longSubFile, "utf8"))).toBeGreaterThan(12_000);
    expect(detectAgySubagentParent(longSubFile)).toBe(parentConv);
    expect(detectAgySubagentParent(taskNotifFile)).toBeNull();

    recordAgySessionMetadata(
      { conversationId: parentConv, workspacePaths: [repoDir], transcriptPath: parentFile },
      arbHome,
    );
    recordAgySessionMetadata(
      { conversationId: subConv, workspacePaths: [repoDir], transcriptPath: longSubFile },
      arbHome,
    );
    const agyIdx = JSON.parse(fs.readFileSync(path.join(arbHome, "agy-sessions.json"), "utf8"));
    expect(agyIdx[repoDir].conversationId).toBe(parentConv);

    // Finding 10: read-only fallback on unmigrated DELETE-journal ledger returns existing gate records instead of `[]`
    const roArbHome = path.join(tempRoot, "ro-arb-home");
    fs.mkdirSync(roArbHome, { recursive: true });
    const roDbFile = path.join(roArbHome, "state.db");
    const seedRo = new Database(roDbFile, { create: true });
    seedRo.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE attempts (
        attempt_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_slug TEXT NOT NULL,
        worktree TEXT NOT NULL,
        role TEXT NOT NULL,
        engine TEXT NOT NULL,
        requested_model TEXT NOT NULL,
        requested_effort TEXT NOT NULL,
        model_family TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        brief_path TEXT NOT NULL,
        result_path TEXT NOT NULL,
        reply_path TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL
      );
      CREATE TABLE gates (
        gate_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_slug TEXT NOT NULL,
        worktree TEXT NOT NULL,
        command TEXT NOT NULL,
        tree_hash TEXT NOT NULL DEFAULT '',
        log_path TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        fresh_reports INTEGER NOT NULL DEFAULT 0,
        stale_reports INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER
      );
    `);
    const roSlug = computeProjectSlug(repoDir);
    seedRo
      .query(
        "INSERT INTO gates (gate_id, task_id, project_slug, worktree, command, tree_hash, log_path, status, exit_code, started_at_ms, finished_at_ms) VALUES ('gate-ro-1', 'ro-task', ?, ?, '[]', 'abc1234', '/tmp/g.log', 'passed', 0, 1, 2)",
      )
      .run(roSlug, repoDir);
    seedRo.close();

    fs.chmodSync(roDbFile, 0o444);
    fs.chmodSync(roArbHome, 0o555);
    try {
      const roStatus = runArbCli(["status", "-C", repoDir, "--json"], { env: { ARB_HOME: roArbHome } });
      expect(roStatus.status).toBe(0);
      const roJson = JSON.parse(roStatus.stdout);
      expect(roJson.gates).toHaveLength(1);
      expect(roJson.gates[0]).toMatchObject({ gate_id: "gate-ro-1", task_id: "ro-task", status: "passed" });
    } finally {
      fs.chmodSync(roArbHome, 0o755);
      fs.chmodSync(roDbFile, 0o644);
    }
  });
});
