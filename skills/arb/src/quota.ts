import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { ensureArbDirs, getArbHome } from "./config.ts";
import { resolveWorktree } from "./tree.ts";
import { resolveExecutable } from "./engines/types.ts";

export interface AgyQuotaBucket {
  id: string;
  groupName: string;
  name: string;
  window: "5h" | "weekly" | string;
  remainingFraction: number;
  resetTimeIso: string;
  secondsUntilReset: number;
}

export interface AgyQuotaSnapshot {
  fetchedAtMs: number;
  buckets: AgyQuotaBucket[];
}

export interface AgySessionRef {
  conversationId: string;
  workspacePaths: string[];
  transcriptPath: string;
  modelName: string;
  updatedAt: string;
}

export function getQuotaCachePath(arbHome = getArbHome()): string {
  return path.join(arbHome, "agy-quota-cache.json");
}

export function getAgySessionsIndexPath(arbHome = getArbHome()): string {
  return path.join(arbHome, "agy-sessions.json");
}

function computeSecondsUntilReset(resetTimeIso: string, nowMs = Date.now()): number {
  if (!resetTimeIso || resetTimeIso.startsWith("1970-01-01")) {
    return 0;
  }
  const parsed = Date.parse(resetTimeIso);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.ceil((parsed - nowMs) / 1000));
}

export function formatDurationCompact(totalSec: number): string {
  if (totalSec <= 0) return "ready";
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function parseAgyUsageJson(rawStdout: string, nowMs = Date.now()): AgyQuotaSnapshot {
  const trimmed = rawStdout.trim();
  const jsonLine = trimmed.startsWith("{")
    ? trimmed
    : (trimmed
        .split(/\r?\n/)
        .reverse()
        .find((ln) => ln.trim().startsWith("{")) ?? "");

  if (!jsonLine) {
    throw new Error("empty JSON output from `agy -p /usage`");
  }

  const parsed = JSON.parse(jsonLine) as Record<string, unknown>;
  const cmd = parsed.command as Record<string, unknown> | undefined;
  const data = cmd?.data as Record<string, unknown> | undefined;
  const groups = Array.isArray(data?.groups) ? (data!.groups as Record<string, unknown>[]) : [];

  const buckets: AgyQuotaBucket[] = [];
  for (const grp of groups) {
    const groupName = String(grp.name || "Unknown");
    const rawBuckets = Array.isArray(grp.buckets) ? (grp.buckets as Record<string, unknown>[]) : [];
    for (const b of rawBuckets) {
      const resetTimeIso = String(b.reset_time || "1970-01-01T00:00:00Z");
      const remainingFraction = b.remaining_fraction;
      if (typeof remainingFraction !== "number" || !Number.isFinite(remainingFraction) ||
          remainingFraction < 0 || remainingFraction > 1) continue;
      buckets.push({
        id: String(b.id || ""),
        groupName,
        name: String(b.name || ""),
        window: String(b.window || ""),
        remainingFraction,
        resetTimeIso,
        secondsUntilReset: computeSecondsUntilReset(resetTimeIso, nowMs),
      });
    }
  }

  return { fetchedAtMs: nowMs, buckets };
}

export function fetchAgyQuotaLive(arbHome = getArbHome()): AgyQuotaSnapshot {
  ensureArbDirs(arbHome);

  // Test hook for deterministic unit & fault-probe verification
  const mockJson = process.env.ARB_MOCK_QUOTA_JSON;
  const mockFile = process.env.ARB_MOCK_QUOTA_FILE;
  if (mockFile && fs.existsSync(mockFile)) {
    const snap = parseAgyUsageJson(fs.readFileSync(mockFile, "utf8"));
    fs.writeFileSync(getQuotaCachePath(arbHome), `${JSON.stringify(snap, null, 2)}\n`, "utf8");
    return snap;
  }
  if (mockJson && mockJson.trim()) {
    const snap = parseAgyUsageJson(mockJson);
    fs.writeFileSync(getQuotaCachePath(arbHome), `${JSON.stringify(snap, null, 2)}\n`, "utf8");
    return snap;
  }

  const agyBin = resolveExecutable("ARB_AGY_BIN", "agy");
  // IMPORTANT: Do NOT pass --disable-slash-commands here; "/usage" must be handled
  // as a built-in read-only slash command (0 tokens consumed).
  const res = spawnSync(agyBin, ["-p", "/usage", "--output-format", "json"], {
    encoding: "utf8",
    timeout: 25_000,
    env: { ...process.env, ARB_AGY_WORKER: "1" },
  });

  if (res.status !== 0) {
    throw new Error(
      `agy /usage failed (exit=${res.status}): ${(res.stderr || "").trim().slice(0, 300)}`,
    );
  }

  const snap = parseAgyUsageJson(res.stdout);
  fs.writeFileSync(getQuotaCachePath(arbHome), `${JSON.stringify(snap, null, 2)}\n`, "utf8");
  return snap;
}

export function readQuotaCache(arbHome = getArbHome()): AgyQuotaSnapshot | null {
  const cachePath = getQuotaCachePath(arbHome);
  if (!fs.existsSync(cachePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as AgyQuotaSnapshot;
    const nowMs = Date.now();
    return {
      fetchedAtMs: raw.fetchedAtMs,
      buckets: (raw.buckets || []).map((b) => ({
        ...b,
        secondsUntilReset: computeSecondsUntilReset(b.resetTimeIso, nowMs),
      })),
    };
  } catch {
    return null;
  }
}

export function resolveActive5hBucketId(modelName?: string): "gemini-5h" | "3p-5h" {
  let effective = (modelName || "").trim().toLowerCase();
  if (!effective || effective === "auto") {
    const settingsPath = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
    if (fs.existsSync(settingsPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
        if (typeof cfg.model === "string") effective = cfg.model.toLowerCase();
      } catch {
        // Ignore unreadable settings.json
      }
    }
  }
  if (effective.startsWith("claude-") || effective.startsWith("gpt-")) {
    return "3p-5h";
  }
  return "gemini-5h";
}

const MAX_FIRST_RECORD_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 65_536;

function readFirstNonEmptyJsonLine(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const chunks: Buffer[] = [];
    let offset = 0;
    let totalBytes = 0;
    let sawNonWhitespace = false;

    while (totalBytes < MAX_FIRST_RECORD_BYTES) {
      const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      totalBytes += bytesRead;

      let start = 0;
      if (!sawNonWhitespace) {
        while (start < bytesRead && (buf[start] === 0x20 || buf[start] === 0x09 || buf[start] === 0x0d || buf[start] === 0x0a)) {
          start += 1;
        }
        if (start >= bytesRead) continue;
        sawNonWhitespace = true;
      }

      const nlIdx = buf.indexOf(0x0a, start);
      if (nlIdx >= 0) {
        chunks.push(Buffer.from(buf.subarray(start, nlIdx)));
        return Buffer.concat(chunks).toString("utf8").trim();
      }
      chunks.push(Buffer.from(buf.subarray(start, bytesRead)));
    }

    return chunks.length > 0 ? Buffer.concat(chunks).toString("utf8").trim() : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

export function detectAgySubagentParent(transcriptPath: string): string | null {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const firstLine = readFirstNonEmptyJsonLine(transcriptPath);
    if (!firstLine || !firstLine.startsWith("{")) return null;
    const first = JSON.parse(firstLine) as Record<string, unknown>;
    if (first.type === "USER_INPUT") return null;
    if (first.type === "SYSTEM_MESSAGE" && typeof first.content === "string") {
      // Capture the entire non-whitespace sender token so `sender=conv/task-1` never
      // backtracks to a partial prefix of `conv`.
      const m = /\[Message\]\s+timestamp=\S+\s+sender=(\S+)/.exec(first.content);
      const rawSender = m?.[1] ?? "";
      if (rawSender && /^[a-zA-Z0-9_-]+$/.test(rawSender)) {
        return rawSender;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function recordAgySessionMetadata(
  payload: Record<string, unknown>,
  arbHome = getArbHome(),
): void {
  const convId = typeof payload.conversationId === "string" ? payload.conversationId : "";
  if (!convId) return;
  ensureArbDirs(arbHome);

  const wsList = Array.isArray(payload.workspacePaths)
    ? (payload.workspacePaths.filter((x) => typeof x === "string") as string[])
    : [];
  const transcriptPath =
    typeof payload.transcriptPath === "string" ? payload.transcriptPath : "";
  const modelName = typeof payload.modelName === "string" ? payload.modelName : "auto";
  const explicitParent =
    typeof payload.parentConversationId === "string" && payload.parentConversationId.trim()
      ? payload.parentConversationId.trim()
      : null;
  const subagentParentId = explicitParent ?? detectAgySubagentParent(transcriptPath);

  const keys = wsList.map(ws => {
    try {
      return resolveWorktree(ws);
    } catch {
      return path.resolve(ws);
    }
  });
  const indexPath = getAgySessionsIndexPath(arbHome);
  // Keep the existing JSON format for handoff and hook consumers. SQLite's
  // process lock is released by the OS even if a hook dies mid-update.
  const lock = new Database(indexPath + ".lock", { create: true });
  try {
    lock.exec("PRAGMA busy_timeout=5000");
    lock.transaction(() => {
      let store: Record<string, AgySessionRef> = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) store = parsed;
      } catch (err) {
        // Rebuild missing or malformed indexes. A read I/O failure must not overwrite history.
        if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const nowIso = new Date().toISOString();
      if (subagentParentId) {
        // Subagent turns must never overwrite top-level workspace host entries; only refresh
        // the parent host timestamp when the workspace is still bound to that parent session.
        let touched = false;
        for (const key of ["__latest__", ...keys]) {
          if (store[key]?.conversationId === subagentParentId) {
            store[key] = { ...store[key]!, updatedAt: nowIso };
            touched = true;
          }
        }
        if (!touched) return;
      } else {
        const entry: AgySessionRef = {
          conversationId: convId, workspacePaths: wsList, transcriptPath, modelName, updatedAt: nowIso,
        };
        for (const key of ["__latest__", ...keys]) store[key] = entry;
      }
      const tmp = indexPath + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, indexPath);
    }).immediate();
  } finally {
    lock.close();
  }
}

function recordHookSession(payload: Record<string, unknown>, arbHome: string): void {
  try {
    recordAgySessionMetadata(payload, arbHome);
  } catch (err) {
    // Session discovery is advisory; the quota decision still belongs to this hook.
    process.stderr.write(`[arb quota-guard] Could not update session index: ${(err as Error).message}\n`);
  }
}

function triggerBackgroundQuotaRefresh(skillDir: string, arbHome: string): void {
  const arbEntrypoint = path.join(skillDir, "bin", "arb");
  const child = spawn(process.execPath, [arbEntrypoint, "quota", "--refresh-quiet"], {
    env: { ...process.env, ARB_HOME: arbHome },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

export function handlePreInvocationHook(
  stdinText: string,
  opts: { skillDir: string; arbHome?: string; softThreshold?: number },
): string {
  if (process.env.ARB_AGY_WORKER === "1") return "{}\n";
  const arbHome = opts.arbHome || getArbHome();
  const softThreshold = opts.softThreshold ?? 0.04;
  let payload: Record<string, unknown> = {};
  try {
    if (stdinText.trim()) payload = JSON.parse(stdinText) as Record<string, unknown>;
  } catch {
    return "{}\n";
  }

  recordHookSession(payload, arbHome);

  const bucketId = resolveActive5hBucketId(
    typeof payload.modelName === "string" ? payload.modelName : undefined,
  );

  let snap = readQuotaCache(arbHome);
  const nowMs = Date.now();

  if (process.env.ARB_MOCK_QUOTA_JSON || process.env.ARB_MOCK_QUOTA_FILE) {
    snap = fetchAgyQuotaLive(arbHome);
  } else if (!snap) {
    triggerBackgroundQuotaRefresh(opts.skillDir, arbHome);
    return "{}\n";
  } else {
    const bucket = snap.buckets.find((b) => b.id === bucketId);
    const ageSec = (nowMs - snap.fetchedAtMs) / 1000;
    const ttlSec = bucket && bucket.remainingFraction <= 0.15 ? 60 : 180;
    if (ageSec > ttlSec) {
      if (bucket && bucket.remainingFraction <= 0.08) {
        // Close to empty: refresh synchronously so we catch the soft threshold accurately
        try {
          snap = fetchAgyQuotaLive(arbHome);
        } catch {
          // Keep stale cache on transient network error
        }
      } else {
        triggerBackgroundQuotaRefresh(opts.skillDir, arbHome);
      }
    }
  }

  const activeBucket = snap?.buckets.find((b) => b.id === bucketId);
  if (
    activeBucket &&
    activeBucket.remainingFraction > 0 &&
    activeBucket.remainingFraction <= softThreshold &&
    activeBucket.secondsUntilReset > 0
  ) {
    const pct = (activeBucket.remainingFraction * 100).toFixed(1);
    const waitSec = activeBucket.secondsUntilReset + 15;
    const msg = `[ARB QUOTA GUARD] Antigravity 5-hour quota bucket "${bucketId}" is critically low (${pct}% remaining; resets at ${activeBucket.resetTimeIso} in ${activeBucket.secondsUntilReset}s). Before starting heavy work: (1) save a concise progress checkpoint, and (2) call the \`schedule\` tool with DurationSeconds=${waitSec}, TimerCondition="never", Prompt="5-hour quota has reset; resume from the checkpoint." (or tell the user they can press Ctrl+C and run \`arb handoff\` to switch to Codex/Claude immediately).`;
    return `${JSON.stringify({ injectSteps: [{ ephemeralMessage: msg }] })}\n`;
  }

  return "{}\n";
}

function looksLikeQuotaError(errText: string): boolean {
  return /(quota|rate[_\s-]?limit|resource[_\s-]?exhausted|429|too many requests|limit remaining|five hour limit)/i.test(
    errText,
  );
}

export async function handleStopHook(
  stdinText: string,
  opts?: { arbHome?: string; pollIntervalMs?: number; maxWaitSec?: number },
): Promise<string> {
  if (process.env.ARB_AGY_WORKER === "1") return "{}\n";
  const arbHome = opts?.arbHome || getArbHome();
  const maxWaitSec = opts?.maxWaitSec ?? 18_600; // 5h 10m ceiling
  const tickMs = opts?.pollIntervalMs ?? 5_000;

  let payload: Record<string, unknown> = {};
  try {
    if (stdinText.trim()) payload = JSON.parse(stdinText) as Record<string, unknown>;
  } catch {
    return "{}\n";
  }

  recordHookSession(payload, arbHome);

  const reason = String(payload.terminationReason || "");
  const errStr = String(payload.error || "");

  // Fast exit on normal completions or explicit user cancellations
  if (reason !== "ERROR" && !looksLikeQuotaError(errStr)) {
    return "{}\n";
  }

  let snap: AgyQuotaSnapshot;
  try {
    snap = fetchAgyQuotaLive(arbHome);
  } catch {
    return "{}\n";
  }

  const bucketId = resolveActive5hBucketId(
    typeof payload.modelName === "string" ? payload.modelName : undefined,
  );
  const bucket = snap.buckets.find((b) => b.id === bucketId);

  const isExhausted =
    bucket &&
    (bucket.remainingFraction <= 0.01 || (looksLikeQuotaError(errStr) && bucket.remainingFraction <= 0.05)) &&
    bucket.secondsUntilReset >= 0;

  if (!isExhausted || !bucket) {
    return "{}\n";
  }

  if (bucket.secondsUntilReset > maxWaitSec) {
    process.stderr.write(
      `[arb quota-guard] Quota exhausted on ${bucketId}, but reset is ${formatDurationCompact(bucket.secondsUntilReset)} away (> 5h window). Run 'arb handoff' to continue in Codex/Claude.\n`,
    );
    return "{}\n";
  }

  let cancelled = false;
  const onSignal = () => {
    cancelled = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const initialWaitSec =
      process.env.ARB_MOCK_WAIT_MS !== undefined
        ? Math.ceil(Number(process.env.ARB_MOCK_WAIT_MS) / 1000)
        : bucket.secondsUntilReset + 15;

    const targetWakeMs =
      process.env.ARB_MOCK_WAIT_MS !== undefined
        ? Date.now() + Number(process.env.ARB_MOCK_WAIT_MS)
        : Date.now() + initialWaitSec * 1000;

    const resetLocal =
      bucket.resetTimeIso && !bucket.resetTimeIso.startsWith("1970-")
        ? new Date(bucket.resetTimeIso).toLocaleTimeString()
        : "shortly";

    process.stderr.write(
      `\n[arb quota-guard] 5-hour quota exhausted on ${bucketId} (resets at ${resetLocal}, waiting ${formatDurationCompact(initialWaitSec)}).\n` +
        `[arb quota-guard] Mode A active: holding this TUI turn in-place to auto-resume on reset.\n` +
        `[arb quota-guard] Press Ctrl+C anytime to stop waiting and run 'arb handoff' to switch to Codex/Claude immediately.\n`,
    );

    while (!cancelled && Date.now() < targetWakeMs) {
      const remMs = targetWakeMs - Date.now();
      await Bun.sleep(Math.min(tickMs, Math.max(20, remMs)));
    }

    if (cancelled) {
      process.stderr.write(
        `\n[arb quota-guard] Auto-wait cancelled. Run 'arb handoff' (or 'arb handoff claude-opus') to continue right away!\n`,
      );
      return "{}\n";
    }

    // Verify quota actually replenished (up to 5 checks)
    for (let attempt = 0; attempt < 5 && !cancelled; attempt += 1) {
      try {
        const refreshed = fetchAgyQuotaLive(arbHome);
        const updated = refreshed.buckets.find((b) => b.id === bucketId);
        if (updated && updated.remainingFraction > 0.01) {
          process.stderr.write(
            `[arb quota-guard] Quota replenished (${(updated.remainingFraction * 100).toFixed(0)}%)! Auto-resuming session...\n`,
          );
          return `${JSON.stringify({
            decision: "continue",
            reason: `[ARB QUOTA RECOVERY] Your 5-hour Antigravity quota (${bucketId}) has reset and replenished. Resume the interrupted task seamlessly from where the previous turn stopped.`,
          })}\n`;
        }
      } catch {
        // Retry on transient check failure
      }
      if (process.env.ARB_MOCK_WAIT_MS !== undefined) break;
      await Bun.sleep(Math.min(15_000, tickMs * 3));
    }

    return "{}\n";
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
