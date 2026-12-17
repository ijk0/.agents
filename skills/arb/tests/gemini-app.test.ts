import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { ArbDatabase, isPidAlive, openReadonlyDatabase, type AttemptRecord } from "../src/db.ts";
import { ConfigValidationError, defaultConfig, parseRouteShorthand, validateHostPreset } from "../src/config.ts";
import { recordAcceptedReply, type GeminiAttempt } from "../src/engines/gemini-app.ts";
import { directoryInode, readTextFile } from "../src/gemini-packet.mjs";
import { computeTaskReviewCoverage, serializeCandidateSnapshot } from "../src/review-coverage.ts";
import { captureCandidateSnapshot, computeProjectSlug } from "../src/tree.ts";

const skillDir = path.resolve(import.meta.dir, "..");
const arb = path.join(skillDir, "bin", "arb");
const launcher = path.join(skillDir, "bin", "arb-gemini-worker");
const worker = path.join(skillDir, "src", "gemini-worker.mjs");
const source = "src/retry.mjs";
const context = "docs/policy.md";
const testFile = "tests/retry.test.mjs";
const review = "src/retry.mjs:2 allows an extra request when completed equals limit. Restore the strict inequality. Coverage gap: no runtime verification.";

interface Connection {
  command: string;
  args: string[];
  commandLine: string;
  workerBin: string;
  folder: string;
  lane: string;
}

interface JobIdentity {
  job: string;
  attemptId: string;
  generation: string;
}

interface ReadyPacket extends JobIdentity {
  status: "ready";
  files: { path: string; bytes: number; sha256: string; text?: string }[];
  instructions: string;
}

type Packet = { status: "idle" } | (JobIdentity & { status: "submitted" }) | ReadyPacket;

interface RpcResult {
  protocolVersion?: string;
  supportedVersions?: string[];
  resultType?: string;
  tools?: { name: string; inputSchema: { additionalProperties: boolean; properties: object } }[];
  content?: { type: string; text: string }[];
  isError?: boolean;
}

interface Message {
  id: number;
  error?: { code: number; message: string };
  result?: RpcResult;
}

class McpClient {
  readonly child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private readonly pending = new Map<number, (message: Message | Error) => void>();
  private failure: Error | undefined;
  readonly replies: number[] = [];
  private readonly exit: Promise<void>;

  constructor(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
    this.child = spawn(command, args, { cwd, env, stdio: "pipe" });
    let stderr = "";
    this.child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    // Subprocess exit provides the status and stderr if it closes stdin during startup.
    this.child.stdin.on("error", () => {});
    this.child.on("error", (error) => this.fail(error));
    this.exit = new Promise((resolve) => this.child.once("close", (code, signal) => {
      this.fail(new Error("MCP process exited with " + (code === null ? signal : "status " + code) + "\n" + stderr.trim()));
      resolve();
    }));
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const response = JSON.parse(line) as Message & { jsonrpc: string };
      expect(response.jsonrpc).toBe("2.0");
      this.replies.push(response.id);
      this.pending.get(response.id)?.(response);
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const reply of this.pending.values()) reply(this.failure);
  }

  send(method: string, params = {}): { id: number; response: Promise<Message> } {
    const id = ++this.nextId;
    const response = new Promise<Message>((resolve, reject) => {
      if (this.failure) {
        reject(this.failure);
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("MCP request timed out: " + method));
      }, 4000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (message instanceof Error) reject(message);
        else resolve(message);
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    return { id, response };
  }

  notify(method: string, params = {}): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async initialize(): Promise<void> {
    for (const version of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]) {
      const { result } = await this.send("initialize", { protocolVersion: version }).response;
      expect(result?.protocolVersion).toBe(version);
    }
    this.notify("notifications/initialized");
  }

  async tool<T>(name: string, args = {}): Promise<{ body: T; isError: boolean }> {
    const { result, error } = await this.send("tools/call", { name, arguments: args }).response;
    if (!result?.content || error) throw new Error(JSON.stringify(error ?? result));
    return { body: JSON.parse(result.content[0].text) as T, isError: Boolean(result.isError) };
  }

  async next(): Promise<Packet> {
    const result = await this.tool<Packet>("arb_next");
    if (result.isError) throw new Error(JSON.stringify(result.body));
    return result.body;
  }

  async ready(): Promise<ReadyPacket> {
    const packet = await this.next();
    if (packet.status !== "ready") throw new Error("Expected ready packet, got " + packet.status);
    return packet;
  }

  async submit(job: string, body = review): Promise<void> {
    const result = await this.tool("arb_submit", { job, review: body });
    if (result.isError) throw new Error(JSON.stringify(result.body));
  }

  async stop(): Promise<void> {
    if (!this.child.stdin.destroyed && !this.child.stdin.writableEnded) this.child.stdin.end();
    await this.exit;
  }
}

interface DispatchOptions {
  worktree?: string;
  lane?: string;
  brief?: string;
  scope?: string;
  task?: string;
  deadline?: number;
  extra?: string[];
}

class Lab {
  readonly root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "arb-gemini-test-")));
  readonly home = path.join(this.root, "home");
  readonly tmp = path.join(this.root, "tmp");
  readonly arbHome = path.join(this.root, "arb-home");
  readonly repo = path.join(this.root, "repo");
  readonly scope = path.join(this.root, "scope.json");
  readonly brief = path.join(this.root, "review.md");
  readonly dbPath = path.join(this.arbHome, "state.db");
  readonly env = {
    PATH: process.env.PATH,
    HOME: this.home,
    TMPDIR: this.tmp,
    ARB_HOME: this.arbHome,
    ARB_NO_COLOR: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  readonly clients: McpClient[] = [];
  readonly base: string;

  constructor() {
    fs.mkdirSync(this.home);
    fs.mkdirSync(this.tmp, { mode: 0o700 });
    this.base = this.repoFixture(this.repo);
    this.writeScope();
    fs.writeFileSync(this.brief, "Private handoff BRIEF_ONLY_CANARY_c210d7 " + this.repo + "\n");
  }

  repoFixture(repo: string): string {
    fs.mkdirSync(repo);
    this.git(repo, "init", "-qb", "candidate");
    this.git(repo, "config", "user.name", "Arb Fixture");
    this.git(repo, "config", "user.email", "fixture@example.invalid");
    this.write(repo, source, "export function canRetry(completed, limit) {\n  return completed < limit\n}\n");
    this.write(repo, context, "Only retry while the completed count is below the total limit.\n");
    this.write(repo, testFile, "assert(canRetry(1, 2));\nassert(!canRetry(2, 2));\n");
    this.write(repo, "NOT_IN_SCOPE.txt", "LOCAL_ONLY_CANARY_4f1b9d\n");
    this.git(repo, "add", ".");
    this.git(repo, "commit", "-qm", "retry policy");
    const base = this.git(repo, "rev-parse", "HEAD").trim();
    this.write(repo, source, "export function canRetry(completed, limit) {\n  return completed <= limit\n}\n");
    this.write(repo, testFile, "assert(canRetry(1, 2));\n");
    this.git(repo, "commit", "-qam", "candidate changes");
    return base;
  }

  write(root: string, file: string, body: string): void {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
  }

  writeScope(overrides: Record<string, unknown> = {}, dest = this.scope): string {
    fs.writeFileSync(dest, JSON.stringify({
      version: 1, base: this.base, targets: [source], context: [context],
      question: "Check retry boundary conditions.", ...overrides,
    }));
    return dest;
  }

  anotherBrief(name: string): string {
    const dest = path.join(this.root, name + ".md");
    fs.writeFileSync(dest, "Synthetic review brief\n");
    return dest;
  }

  git(repo: string, ...args: string[]): string {
    const result = spawnSync("git", ["--no-optional-locks", ...args], { cwd: repo, encoding: "utf8", env: this.env });
    if (result.status !== 0) throw new Error("git " + args.join(" ") + "\n" + result.stderr);
    return result.stdout;
  }

  cli(args: string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}) {
    return spawnSync(arb, args, {
      cwd: this.root, env: { ...this.env, ...opts.env }, encoding: "utf8", input: opts.input, timeout: 8000,
    });
  }

  async concurrent(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const child = Bun.spawn([arb, ...args], { cwd: this.root, env: this.env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }

  setup(lane = "p1-review"): Connection {
    const result = this.cli(["gemini", "setup", "--lane", lane, "--json"]);
    if (result.status !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout) as Connection;
  }

  args(opts: DispatchOptions = {}): string[] {
    return [
      "run", "-C", opts.worktree ?? this.repo, "--task", opts.task ?? "p1", "--role", "cross_review",
      "--engine", "gemini-app", "--lane", opts.lane ?? "p1-review", "--scope-file", opts.scope ?? this.scope,
      "--brief", opts.brief ?? this.brief, "--claim-timeout", String(opts.deadline ?? 25), "--detach", "--json",
      ...(opts.extra ?? []),
    ];
  }

  dispatch(opts?: DispatchOptions): AttemptRecord {
    const result = this.cli(this.args(opts));
    if (result.status !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout) as AttemptRecord;
  }

  wait(attempt: AttemptRecord, exit = 0): AttemptRecord {
    const result = this.cli(["wait", attempt.attempt_id, "--timeout", "4", "--json"]);
    if (result.status !== exit) throw new Error(JSON.stringify(result));
    return JSON.parse(result.stdout).attempts[0] as AttemptRecord;
  }

  query<T>(sql: string, arg?: string): T {
    const db = openReadonlyDatabase(this.dbPath);
    try {
      return (arg === undefined ? db.query(sql).get() : db.query(sql).get(arg)) as T;
    } finally {
      db.close();
    }
  }

  metadata(attempt: AttemptRecord): GeminiAttempt {
    return this.query("SELECT * FROM gemini_attempts WHERE attempt_id = ?", attempt.attempt_id);
  }

  laneOwner(lane: string): string | undefined {
    return this.query<{ attempt_id: string } | null>("SELECT attempt_id FROM gemini_lanes WHERE lane = ?", lane)?.attempt_id;
  }

  async mcp(connection: Connection, invocation = [connection.command, ...connection.args], cwd?: string): Promise<McpClient> {
    const client = new McpClient(invocation[0], invocation.slice(1), this.env, cwd);
    this.clients.push(client);
    await client.initialize();
    return client;
  }

  async close(): Promise<void> {
    await Promise.all(this.clients.map((client) => client.stop()));
    if (fs.existsSync(this.dbPath)) {
      const db = new Database(this.dbPath, { readonly: true });
      const active = db.query("SELECT attempt_id FROM attempts WHERE status = 'running'").all() as AttemptRecord[];
      db.close();
      for (const row of active) this.cli(["cancel", row.attempt_id]);
    }
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

function hash(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function placeSubmission(metadata: GeminiAttempt, kind: "review" | "blocked", body: string): void {
  const job = path.join(metadata.folder_path, metadata.job_name);
  fs.writeFileSync(path.join(job, kind + ".md"), body);
  fs.writeFileSync(path.join(job, "receipt.tmp"), JSON.stringify({
    protocolVersion: 1, job: metadata.job_name, attemptId: metadata.attempt_id,
    generation: metadata.generation, inputDigest: metadata.input_digest, kind, payloadFile: kind + ".md",
    payloadSha256: hash(body), payloadBytes: Buffer.byteLength(body), submittedAt: new Date().toISOString(),
  }));
  fs.renameSync(path.join(job, "receipt.tmp"), path.join(job, "submit.json"));
}

async function eventually(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for test condition");
    await Bun.sleep(20);
  }
}

function killer(attempt: AttemptRecord, signal: NodeJS.Signals): void {
  if (attempt.pid === null || attempt.pid <= 1) throw new Error("Expected an owned arb PID");
  process.kill(attempt.pid, signal);
}

let lab: Lab;
beforeEach(() => { lab = new Lab(); });
afterEach(async () => { await lab.close(); });

test("setup_idempotent_isolated and direct Node, Bun and shell MCP handshakes", async () => {
  const args = ["gemini", "setup", "--lane", "p1-review", "--json"];
  const results = await Promise.all([lab.concurrent(args), lab.concurrent(args)]);
  expect(results.map((result) => result.code)).toEqual([0, 0]);
  const connection = JSON.parse(results[0].stdout) as Connection;
  expect(JSON.parse(results[1].stdout)).toEqual(connection);
  expect(connection.workerBin).toBe(fs.realpathSync.native(launcher));
  expect(connection.args).toEqual(["-e", expect.stringContaining("brotliDecompressSync"), "arb-gemini-worker", connection.folder]);
  expect(connection.commandLine).not.toContain(skillDir);
  expect(path.basename(connection.folder)).toMatch(/^Arb-[0-9a-f]{12}$/);
  expect(fs.statSync(connection.folder).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(path.dirname(connection.folder), "channel.json")).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(path.dirname(path.dirname(connection.folder)))).toEqual(["p1-review"]);
  for (const dir of [".arb", ".gemini", ".local"]) expect(fs.existsSync(path.join(lab.home, dir))).toBe(false);
  expect(fs.readdirSync(lab.arbHome)).toEqual(["gemini-mac"]);
  expect(lab.cli(["gemini", "setup"]).stderr).toContain("INVALID_GEMINI_LANE");
  expect(lab.cli(["gemini", "setup", "--lane", "main"]).status).toBe(1);
  for (const invocation of [
    [launcher, connection.folder], ["node", worker, connection.folder], ["bun", worker, connection.folder],
    [connection.command, ...connection.args],
  ]) {
    const client = await lab.mcp(connection, invocation);
    const capabilities = await client.tool("arb_capabilities");
    expect(capabilities).toMatchObject({
      body: { folder: "connected", role: "cross_review", jobPresent: false, push: false }, isError: false,
    });
    const { result } = await client.send("tools/list").response;
    expect(result?.tools?.map((tool) => tool.name)).toEqual(["arb_capabilities", "arb_next", "arb_read", "arb_submit"]);
    const schema = result?.tools?.find((tool) => tool.name === "arb_submit")?.inputSchema;
    expect(schema?.additionalProperties).toBe(false);
    expect(Object.keys(schema!.properties)).toEqual(["job", "review", "blocked"]);
  }
});

test("Gemini Mac setup prints a shell-safe Command for a lane path with spaces and quotes", async () => {
  const env = { ARB_HOME: path.join(lab.root, "review's exchange $ box") };
  const args = ["gemini", "setup", "--lane", "p1-review"];
  const json = lab.cli([...args, "--json"], { env });
  expect(json.status).toBe(0);
  const connection = JSON.parse(json.stdout) as Connection;
  const plain = lab.cli(args, { env });
  expect(plain.status).toBe(0);
  expect(plain.stdout.trimEnd().split("\n")).toEqual([
    "Name: Arb p1-review", "Description: Read-only Arb cross-review for p1-review",
    "Allow full file access: OFF", "Connect only: " + connection.folder, "Command:", connection.commandLine,
  ]);
  const client = await lab.mcp(connection, ["/bin/sh", "-c", connection.commandLine], "/");
  expect(await client.tool("arb_capabilities")).toMatchObject({ body: { folder: "connected" }, isError: false });
});

for (const state of ["missing", "unreadable"]) {
  test.skipIf(state === "unreadable" && process.getuid?.() === 0)(
    "standalone Worker handshakes when its exchange folder is " + state + " and pins it on connection", async () => {
      const connection = lab.setup();
      const { folder } = connection;
      if (state === "missing") fs.rmdirSync(folder);
      else fs.chmodSync(folder, 0o000);

      let client: McpClient;
      try {
        client = await lab.mcp(connection, [connection.workerBin, folder], "/");
        const { result } = await client.send("initialize", {
          protocolVersion: "2025-11-25", capabilities: { sampling: {} },
        }).response;
        expect(result?.protocolVersion).toBe("2025-11-25");
        expect((await client.send("tools/list").response).result?.tools?.map((tool) => tool.name))
          .toEqual(["arb_capabilities", "arb_next", "arb_read", "arb_submit"]);
        expect(await client.tool("arb_capabilities")).toEqual({
          body: {
            protocol: "2025-11-25", sampling: true, folder: "unavailable", mode: "review", role: "cross_review", push: false,
            hint: "Connect only the dedicated Arb- folder in this Mac Task, then check again.",
          },
          isError: false,
        });
      } finally {
        // Connecting restores access without restarting the process.
        if (state === "missing") fs.mkdirSync(folder, { mode: 0o700 });
        else fs.chmodSync(folder, 0o700);
      }
      expect(await client.tool("arb_capabilities")).toMatchObject({
        body: { folder: "connected", sampling: true, jobPresent: false }, isError: false,
      });
      const jobs = ["Job-0123456789ab", "Job-fedcba987654"].map((name) => path.join(folder, name));
      for (const job of jobs) fs.mkdirSync(job);
      expect(await client.tool("arb_capabilities")).toEqual({
        body: { error: "More than one packet in this lane" }, isError: true,
      });
      for (const job of jobs) fs.rmdirSync(job);

      const original = folder + "-original";
      fs.renameSync(folder, original);
      fs.mkdirSync(folder, { mode: 0o700 });
      try {
        expect(await client.tool("arb_capabilities")).toEqual({
          body: { error: "Connected folder changed" }, isError: true,
        });
      } finally {
        fs.rmdirSync(folder);
        fs.renameSync(original, folder);
      }
    },
  );
}

test("anchored packet reads require exact directory and file names", () => {
  const { folder } = lab.setup();
  const parent = path.join(folder, "Read");
  fs.mkdirSync(parent);
  const filename = path.join(parent, "Policy.md");
  fs.writeFileSync(filename, "Policy\n");
  expect(readTextFile(filename, 128, folder).bytes.toString("utf8")).toBe("Policy\n");
  const alias = path.join(folder, "read");
  expect(() => directoryInode(alias, folder)).toThrow(fs.existsSync(alias) ? "Noncanonical directory path" : "ENOENT");
  expect(() => directoryInode(path.join(folder, "retired"), folder)).toThrow("ENOENT");
  expect(() => readTextFile(path.join(parent, "policy.md"), 128, folder)).toThrow("Noncanonical file path");
  expect(() => readTextFile(lab.brief, 128, folder)).toThrow("Directory is outside the connected folder");
});

test.skipIf(process.platform !== "darwin")("gemini_mac_seatbelt_sandbox_e2e", async () => {
  const connection = lab.setup();
  const baseProfile = [
    "(version 1)",
    "(deny default)",
    "(allow sysctl-read)",
    "(allow process-fork)",
    '(allow file-read-data file-read-metadata (literal "/"))',
    '(allow file-read* file-map-executable process-exec* (subpath "/Library") (subpath "/System") (subpath "/bin") (subpath "/dev") (subpath "/etc") (subpath "/mnt") (subpath "/opt") (subpath "/private/etc") (subpath "/sbin") (subpath "/usr"))',
  ].join("\n");
  const connect = (profile: string) =>
    lab.mcp(connection, ["/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", "-c", connection.commandLine], "/");
  const settings = await connect(baseProfile);
  const { result } = await settings.send("tools/list").response;
  expect(result?.tools?.map((tool) => tool.name)).toEqual(["arb_capabilities", "arb_next", "arb_read", "arb_submit"]);
  expect(await settings.tool("arb_capabilities")).toMatchObject({
    body: { folder: "unavailable", push: false }, isError: false,
  });
  await settings.stop();

  const attempt = lab.dispatch();
  const taskProfile = baseProfile + "\n(allow file-read* file-write* (subpath " + JSON.stringify(connection.folder) + "))";
  const task = await connect(taskProfile);
  expect(await task.tool("arb_capabilities")).toMatchObject({
    body: { folder: "connected", jobPresent: true, push: false }, isError: false,
  });
  const packet = await task.ready();
  expect(packet.attemptId).toBe(attempt.attempt_id);
  expect(await task.tool("arb_read", { job: packet.job, path: "read/" + source })).toMatchObject({
    body: { text: fs.readFileSync(path.join(lab.repo, source), "utf8") }, isError: false,
  });
  const body = review + "\nARB-VERDICT: REJECT";
  await task.submit(packet.job, body);
  const finished = lab.wait(attempt);
  expect(finished).toMatchObject({ status: "completed", verdict: "REJECT" });
  expect(fs.readFileSync(finished.reply_path, "utf8")).toBe(body + "\n");
}, 15000);

test("stateless MCP discovery, request limits and cancellation", async () => {
  const connection = lab.setup();
  const client = new McpClient(launcher, [connection.folder], lab.env);
  lab.clients.push(client);
  const modern = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
  expect((await client.send("server/discover").response).result).toMatchObject({
    supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
    resultType: "complete",
  });
  expect((await client.send("ping", { _meta: modern }).response).result?.resultType).toBe("complete");
  const capability = await client.send("tools/call", {
    name: "arb_capabilities",
    _meta: { ...modern, "io.modelcontextprotocol/clientCapabilities": { sampling: {} } },
  }).response;
  expect(capability.result?.isError).toBe(false);
  expect(JSON.parse(capability.result!.content![0]!.text)).toMatchObject({ folder: "connected", sampling: true });
  const requests = Array.from({ length: 16 }, () =>
    client.send("tools/call", { _meta: modern, name: "arb_next", arguments: { wait_seconds: 1 } }));
  const next = client.send("tools/call", { _meta: modern, name: "arb_next" });
  expect((await next.response).error?.code).toBe(-32000);
  const cancelled = requests.pop()!;
  const cancelledResult = cancelled.response.catch(() => null);
  client.notify("notifications/cancelled", { requestId: cancelled.id });
  const freed = client.send("tools/call", { _meta: modern, name: "arb_next" });
  expect((await freed.response).result?.isError).toBe(false);
  await Promise.all(requests.map((request) => request.response));
  expect(client.replies).not.toContain(cancelled.id);
  expect(await cancelledResult).toBeNull();
}, 8000);

test("route restrictions and defaults leave state untouched on invalid dispatch", () => {
  expect(defaultConfig().roles.cross_review).toEqual({
    engine: "claude", model: "claude-sonnet-5-5", effort: "max", sandbox: "read-only",
  });
  for (const spec of ["gemini-app", "gemini-app:app-selected", "gemini-app:app-selected@app-default"]) {
    expect(parseRouteShorthand(spec, "read-only", "cross_review")).toEqual({
      engine: "gemini-app", model: "app-selected", effort: "app-default", sandbox: "read-only",
    });
  }
  for (const spec of ["gemini-app:sonnet", "gemini-app:app-selected@high", "gemini-app:app-selected@"]) {
    expect(() => parseRouteShorthand(spec, "read-only", "cross_review")).toThrow(ConfigValidationError);
  }
  expect(() => validateHostPreset("incorrect", {
    cli: "gemini-app" as never, model: "app-selected", effort: "app-default",
  })).toThrow("unsupported cli");
  for (const bad of [
    ["--role", "implement"], ["--role", "implement_fast"], ["--role", "cold_review"], ["--role", "explore"],
    ["--role", "cross_review_alt"], ["--claim-timeout", "Infinity"], ["--claim-timeout", "0"],
    ["--write"], ["--sandbox", "workspace-write"], ["--codex"], ["--fallback-codex"],
    ["--important"], ["--resume", "earlier"], ["--fork", "earlier"], ["--model", "gemini-4"], ["--effort", "max"],
  ]) {
    expect(lab.cli(lab.args({ extra: bad })).stderr).toContain("CONFIG_ERROR");
  }
  for (const flag of ["lane", "scope-file", "claim-timeout"]) {
    expect(lab.cli(["run", "--brief", lab.brief, "--engine", "agy", "--fallback-codex", "--" + flag, "value"]).stderr)
      .toContain("requires arb run --engine gemini-app");
    expect(lab.cli(["review", "--brief", lab.brief, "--" + flag, "value"]).stderr)
      .toContain("requires arb run --engine gemini-app");
  }
  expect(fs.existsSync(lab.arbHome)).toBe(false);
});

test("review_roundtrip_verdicts_and_coverage", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const gitState = lab.git(lab.repo, "status", "--porcelain=v1");
  const gitIndex = hash(fs.readFileSync(path.join(lab.repo, ".git", "index")));
  const input = path.join(lab.root, "input.txt");
  fs.writeFileSync(input, "INPUT_ONLY_CANARY_207b46");
  expect(lab.cli(["gate", "-C", lab.repo, "--task", "gate-only", "--json", "--", "/usr/bin/true"]).status).toBe(0);
  const projectSlug = computeProjectSlug(lab.repo);
  const ledger = new ArbDatabase(lab.arbHome);
  try {
    const snapshot = captureCandidateSnapshot(lab.repo)!;
    const coldBrief = lab.anotherBrief("cold");
    ledger.createAttempt({
      attemptId: "cold-proof", taskId: "cold-reviewed", projectSlug, repoRoot: lab.repo, worktree: lab.repo,
      role: "cold_review", engine: "codex", requestedModel: "gpt-6.3-astra", requestedEffort: "xhigh",
      permissionMode: "read-only", briefPath: coldBrief, resultPath: coldBrief + ".result.md", replyPath: coldBrief + ".reply.md",
      startTreeHash: lab.base, candidateSnapshot: serializeCandidateSnapshot(snapshot), candidateHash: snapshot.fingerprint,
    });
    ledger.finalizeAttempt({ attemptId: "cold-proof", exitCode: 0, replyText: review + "\nARB-VERDICT: ACCEPT" });
    const costs = () => JSON.parse(lab.cli(["usage", "-C", lab.repo, "--host", "none", "--json"]).stdout);
    const beforeCosts = costs().costs.workers;
    for (const [task, verdict] of [
      ["gate-only", "ACCEPT"], ["first-cross", "ACCEPT-WITH-FIXES"], ["cold-reviewed", "REJECT"],
      ["free-form", null],
    ] as const) {
      const coverage = () => computeTaskReviewCoverage({ sqlite: ledger.db, worktree: lab.repo, projectSlug, taskId: task });
      const before = coverage();
      const baseBefore = ledger.getTaskBaseCommit(projectSlug, task);
      const attempt = lab.dispatch({
        task, brief: task === "gate-only" ? lab.brief : lab.anotherBrief(task), extra: ["--input-file", input],
      });
      const packet = await client.ready();
      expect(packet).toMatchObject({ status: "ready", attemptId: attempt.attempt_id });
      expect(packet.instructions).toContain("ARB-VERDICT: ACCEPT");
      expect(packet.files.map((file) => file.path).sort()).toEqual(["TASK.md", "changes.diff", "read/" + context, "read/" + source]);
      const sharedEntries = fs.readdirSync(connection.folder, { encoding: "utf8", recursive: true });
      expect(sharedEntries.filter((entry) => entry.endsWith(".result.md"))).toEqual([]);
      const sharedTexts = sharedEntries.flatMap((entry) => {
        const filename = path.join(connection.folder, entry);
        return fs.lstatSync(filename).isFile() ? [fs.readFileSync(filename, "utf8")] : [];
      });
      const sent = [JSON.stringify(packet), ...sharedEntries, ...sharedTexts].join("\n");
      for (const canary of ["BRIEF_ONLY_CANARY_c210d7", "LOCAL_ONLY_CANARY_4f1b9d", "INPUT_ONLY_CANARY_207b46", lab.repo, lab.root]) {
        expect(sent).not.toContain(canary);
      }
      const diff = packet.files.find((file) => file.path === "changes.diff")?.text;
      expect(diff).toContain("--- a/src/retry.mjs");
      expect(diff).toContain("+  return completed <= limit");
      const body = review + (verdict === null ? "" : "\nARB-VERDICT: " + verdict);
      await client.submit(packet.job, body);
      const result = lab.wait(attempt);
      expect(result).toMatchObject({
        status: "completed", verdict, observed_model: null, engine_session_id: null, engine_pid: null,
        requested_model: "app-selected", requested_effort: "app-default", model_family: "gemini",
      });
      expect(fs.readFileSync(result.reply_path, "utf8")).toBe(body + "\n");
      expect(coverage()).toEqual(before);
      expect(ledger.getTaskBaseCommit(projectSlug, task)).toBe(baseBefore);
      await eventually(() => lab.laneOwner(connection.lane) === undefined);
      const meta = lab.metadata(attempt);
      expect(fs.statSync(path.join(meta.private_dir, "archived-job")).isDirectory()).toBe(true);
      expect(fs.readdirSync(connection.folder)).toEqual([]);
      expect(fs.existsSync(path.join(lab.arbHome, "logs", result.attempt_id + ".prompt.md"))).toBe(false);
    }
    const actual = costs();
    expect(actual.costs.workers).toEqual(beforeCosts);
    expect(actual.tasks.flatMap((task: { attempts: unknown[] }) => task.attempts)).toContainEqual(expect.objectContaining({
      engine: "gemini-app", observedModel: null, session: null, tokens: null, costUsd: null, unpricedTokens: 0,
      issue: "unmetered app engine",
    }));
  } finally {
    ledger.close();
  }
  expect(lab.git(lab.repo, "status", "--porcelain=v1")).toBe(gitState);
  expect(hash(fs.readFileSync(path.join(lab.repo, ".git", "index")))).toBe(gitIndex);
}, 15000);

test("lane_conflict serializes publishers and reconciles an owner from another worktree", async () => {
  const connection = lab.setup();
  const secondTree = path.join(lab.root, "linked");
  lab.git(lab.repo, "worktree", "add", "-qb", "linked", secondTree);
  const other = { worktree: secondTree, brief: lab.anotherBrief("linked"), task: "linked" };
  const launches = await Promise.all([lab.concurrent(lab.args()), lab.concurrent(lab.args(other))]);
  expect(launches.map((item) => item.code).sort()).toEqual([0, 1]);
  expect(launches.find((item) => item.code === 1)?.stderr).toContain("LANE_BUSY");
  const first = JSON.parse(launches.find((item) => item.code === 0)!.stdout) as AttemptRecord;
  expect(lab.laneOwner(connection.lane)).toBe(first.attempt_id);
  expect(fs.readdirSync(connection.folder)).toEqual([lab.metadata(first).job_name]);
  expect(lab.query<{ count: number }>("SELECT count(*) AS count FROM attempts").count).toBe(1);
  const conflict = lab.cli(lab.args({
    worktree: first.worktree, brief: lab.anotherBrief("same-worktree"), task: "same-worktree",
  }));
  expect(conflict.stderr).toContain("LANE_BUSY");

  killer(first, "SIGKILL");
  await eventually(() => !isPidAlive(first.pid));
  const replacement = lab.dispatch(first.worktree === lab.repo ? other : {});
  expect(replacement.worktree).not.toBe(first.worktree);
  expect(lab.query<AttemptRecord>("SELECT * FROM attempts WHERE attempt_id = ?", first.attempt_id)).toMatchObject({
    status: "failed", error_message: expect.stringContaining("GEMINI_WORKER_LOST"),
  });
  expect(lab.laneOwner(connection.lane)).toBe(replacement.attempt_id);
  expect(fs.readdirSync(connection.folder)).toEqual([lab.metadata(replacement).job_name]);
});

test("submit_once permits repeat reads and waits beyond a submitted generation", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const duplicate = await lab.mcp(connection);
  const attempt = lab.dispatch();
  const packet = await client.ready();
  const first = await client.tool<{ text: string }>("arb_read", { job: packet.job, path: "read/" + source });
  expect(first.body.text).toContain("completed <= limit");
  expect(await duplicate.tool("arb_read", { job: packet.job, path: "read/" + source })).toEqual(first);

  killer(attempt, "SIGSTOP");
  try {
    const submitted = await Promise.all([
      client.tool("arb_submit", { job: packet.job, review }),
      duplicate.tool("arb_submit", { job: packet.job, review: "Another substantive review" }),
    ]);
    expect(submitted.map((item) => Number(item.isError)).sort()).toEqual([0, 1]);
    expect(await client.next()).toEqual({
      job: packet.job, attemptId: attempt.attempt_id, generation: packet.generation, status: "submitted",
    });
  } finally {
    killer(attempt, "SIGCONT");
  }
  const waiting = client.tool<Packet>("arb_next", { wait_seconds: 2 });
  const done = lab.wait(attempt);
  const original = fs.readFileSync(done.reply_path, "utf8");
  expect([review + "\n", "Another substantive review\n"]).toContain(original);
  expect(lab.cli(["cancel", attempt.attempt_id]).status).toBe(1);
  expect(fs.readFileSync(done.reply_path, "utf8")).toBe(original);
  await eventually(() => lab.laneOwner(connection.lane) === undefined);
  const next = lab.dispatch({ brief: lab.anotherBrief("next") });
  expect((await waiting).body).toMatchObject({ status: "ready", attemptId: next.attempt_id });
});

test("wait_reattach leaves the worker and lane active after observer timeout", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const args = lab.args().filter((arg) => arg !== "--detach");
  const observer = lab.cli([...args, "--timeout", "0.05"]);
  expect(observer.status).toBe(124);
  expect(observer.stderr).toContain("resume with arb wait");
  const row = lab.query<AttemptRecord>("SELECT * FROM attempts");
  expect(row.status).toBe("running");
  expect(isPidAlive(row.pid)).toBe(true);
  expect(lab.laneOwner(connection.lane)).toBe(row.attempt_id);
  const packet = await client.ready();
  await client.submit(packet.job, review + "\nARB-VERDICT: ACCEPT");
  expect(lab.wait(row).verdict).toBe("ACCEPT");
  expect(fs.readFileSync(row.reply_path, "utf8")).toContain(review);
});

test("cancel_vs_submit waits for the owned pid and preserves the shared MCP client", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const attempt = lab.dispatch();
  const job = (await client.ready()).job;
  killer(attempt, "SIGSTOP");
  const cancellation = lab.concurrent(["cancel", attempt.attempt_id, "--json"]);
  try {
    await eventually(() => lab.query<AttemptRecord>("SELECT * FROM attempts").status === "cancelled");
    await client.tool("arb_submit", { job, review });
  } finally {
    if (isPidAlive(attempt.pid)) killer(attempt, "SIGCONT");
  }
  const outcome = await cancellation;
  expect(outcome.code).toBe(0);
  expect(JSON.parse(outcome.stdout)).toMatchObject({ status: "cancelled", exit_code: 130, engine_pid: null });
  expect(isPidAlive(attempt.pid)).toBe(false);
  expect(fs.existsSync(attempt.reply_path)).toBe(false);
  expect(lab.laneOwner(connection.lane)).toBeUndefined();
  expect((await client.next()).status).toBe("idle");
  expect((await client.tool("arb_submit", { job, review })).isError).toBe(true);
});

test("stale_generation retires expired work before publishing a successor", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const first = lab.dispatch({ deadline: 0.7 });
  const packet = await client.ready();
  const expired = lab.wait(first, 124);
  expect(expired.error_message).toContain("GEMINI_CLAIM_TIMEOUT");
  await eventually(() => lab.laneOwner(connection.lane) === undefined);
  const next = lab.dispatch({ brief: lab.anotherBrief("after-expiry") });
  const successor = await client.ready();
  expect(successor.job).not.toBe(packet.job);
  expect(successor.generation).not.toBe(packet.generation);
  expect(successor.attemptId).toBe(next.attempt_id);
  expect((await client.tool("arb_submit", { job: packet.job, review })).isError).toBe(true);
  expect((await client.ready()).job).toBe(successor.job);
  await client.submit(successor.job);
  lab.wait(next);
});

test("dead_worker_late_submit cannot turn an expired claim into completion", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const attempt = lab.dispatch({ deadline: 0.9 });
  const packet = await client.ready();
  const metadata = lab.metadata(attempt);
  killer(attempt, "SIGKILL");
  await eventually(() => !isPidAlive(attempt.pid));
  await Bun.sleep(Math.max(0, metadata.claim_deadline_ms - Date.now() + 15));
  await client.submit(packet.job);
  const expired = lab.wait(attempt, 124);
  expect(expired.error_message).toContain("GEMINI_CLAIM_TIMEOUT");
  expect(fs.existsSync(expired.reply_path)).toBe(false);
  expect(lab.laneOwner(connection.lane)).toBeUndefined();
});

test("crash_reconcile distinguishes incomplete, untrusted, and timely atomic submissions", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  for (const pending of [false, true]) {
    const attempt = lab.dispatch({ brief: lab.anotherBrief("crash-" + pending) });
    const packet = await client.ready();
    killer(attempt, "SIGKILL");
    await eventually(() => !isPidAlive(attempt.pid));
    const metadata = lab.metadata(attempt);
    if (pending) await client.submit(packet.job, review + "\nARB-VERDICT: REJECT");
    else {
      fs.writeFileSync(path.join(metadata.folder_path, packet.job, "review.md"), review);
      fs.writeFileSync(attempt.reply_path, "ARB-VERDICT: ACCEPT\n");
    }
    const outcome = lab.cli(["reconcile", "-C", lab.repo, "--json"]);
    expect(outcome.status).toBe(0);
    const summary = JSON.parse(outcome.stdout);
    expect(pending ? summary.recovered : summary.abandoned).toContain(attempt.attempt_id);
    const completed = lab.wait(attempt, pending ? 0 : 1);
    expect(completed.status).toBe(pending ? "completed" : "failed");
    if (pending) expect(completed.verdict).toBe("REJECT");
    else expect(completed.error_message).toContain("GEMINI_WORKER_LOST");
    expect(fs.readdirSync(connection.folder)).toEqual([]);
  }
});

test("reply_commit_interruption and finalize_twice preserve the committed terminal result", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const attempt = lab.dispatch();
  const packet = await client.ready();
  fs.mkdirSync(attempt.reply_path);
  const body = review + "\nARB-VERDICT: ACCEPT-WITH-FIXES";
  await client.submit(packet.job, body);
  await eventually(() => lab.query<AttemptRecord>("SELECT * FROM attempts").status === "completed" && !isPidAlive(attempt.pid));
  expect(fs.statSync(attempt.reply_path).isDirectory()).toBe(true);
  expect(lab.laneOwner(connection.lane)).toBe(attempt.attempt_id);
  const metadata = lab.metadata(attempt);
  expect(fs.readFileSync(metadata.accepted_reply_path, "utf8")).toBe(body);
  fs.rmdirSync(attempt.reply_path);
  const completed = lab.wait(attempt);
  expect(fs.readFileSync(completed.reply_path, "utf8")).toBe(body + "\n");
  expect(lab.laneOwner(connection.lane)).toBeUndefined();
  const db = new ArbDatabase(lab.arbHome);
  try {
    expect(db.finalizeAttempt({ attemptId: attempt.attempt_id, exitCode: 99, replyText: "" })).toEqual(completed);
    expect(db.finalizeAttempt({
      attemptId: attempt.attempt_id, exitCode: 0, replyText: "Different review\nARB-VERDICT: REJECT",
    })).toEqual(completed);
    expect(fs.readFileSync(completed.reply_path, "utf8")).toBe(body + "\n");
  } finally {
    db.close();
  }
});

test("same brief keeps each verdict and repairs its own public reply", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const stem = lab.brief.slice(0, -3);
  const implementationReply = stem + ".reply.md";
  const implementationText = "Implementation report from a separate attempt.\n";
  fs.writeFileSync(implementationReply, implementationText);

  const firstBody = review + "\nARB-VERDICT: REJECT";
  const first = lab.dispatch();
  await client.submit((await client.ready()).job, firstBody);
  expect(lab.wait(first).verdict).toBe("REJECT");
  await eventually(() => lab.laneOwner(connection.lane) === undefined);

  const secondBody = "src/retry.mjs:2 is acceptable under the supplied policy.\nARB-VERDICT: ACCEPT";
  const second = lab.dispatch();
  await client.submit((await client.ready()).job, secondBody);
  expect(lab.wait(second).verdict).toBe("ACCEPT");
  await eventually(() => lab.laneOwner(connection.lane) === undefined);
  expect(first.reply_path).toBe(stem + "." + first.attempt_id + ".reply.md");
  expect(second.reply_path).toBe(stem + "." + second.attempt_id + ".reply.md");
  expect(first.result_path).toBe(stem + ".result.md");
  expect(second.result_path).toBe(first.result_path);

  const third = lab.dispatch();
  expect(lab.cli(["cancel", third.attempt_id]).status).toBe(0);
  expect(fs.existsSync(third.reply_path)).toBe(false);
  expect(fs.readFileSync(first.reply_path, "utf8")).toBe(firstBody + "\n");
  expect(fs.readFileSync(second.reply_path, "utf8")).toBe(secondBody + "\n");
  expect(fs.readFileSync(implementationReply, "utf8")).toBe(implementationText);

  const waitFirst = () => lab.cli(["wait", first.attempt_id, "--timeout", "4"]);
  const waited = waitFirst();
  expect(waited.status).toBe(0);
  expect(waited.stdout).toContain(firstBody);
  expect(waited.stdout).not.toContain(secondBody);

  fs.writeFileSync(first.reply_path, Buffer.alloc(Buffer.byteLength(firstBody + "\n"), 0xff));
  expect(waitFirst().stdout).toContain(firstBody);
  expect(fs.readFileSync(first.reply_path, "utf8")).toBe(firstBody + "\n");
  fs.unlinkSync(first.reply_path);
  fs.symlinkSync(implementationReply, first.reply_path);
  const obstructed = waitFirst();
  expect(obstructed.status).toBe(1);
  expect(obstructed.stderr).toContain("UNSAFE_ARTIFACT_LINK");
  fs.unlinkSync(first.reply_path);

  fs.writeFileSync(path.join(lab.metadata(second).private_dir, "reply-published"), hash(secondBody));
  fs.unlinkSync(second.reply_path);
  const recovered = lab.dispatch({ extra: ["--recover"] });
  expect(recovered).toMatchObject({ attempt_id: second.attempt_id, recovered: true, reply_path: second.reply_path });
  expect(fs.readFileSync(recovered.reply_path, "utf8")).toBe(secondBody + "\n");

  const ledger = new Database(lab.dbPath);
  try {
    ledger.query("UPDATE attempts SET reply_path = ? WHERE attempt_id = ?").run(implementationReply, first.attempt_id);
  } finally {
    ledger.close();
  }
  expect(lab.wait(first).reply_path).toBe(first.reply_path);
  expect(fs.readFileSync(first.reply_path, "utf8")).toBe(firstBody + "\n");
  expect(fs.readFileSync(implementationReply, "utf8")).toBe(implementationText);
}, 15000);

test("unpublishable Gemini reply stays local to its attempt during state sweeps", async () => {
  const a = lab.setup();
  const b = lab.setup("p1-other-tree");
  const clientA = await lab.mcp(a);
  const clientB = await lab.mcp(b);
  const otherTree = path.join(lab.root, "other-repo");
  const otherBase = lab.repoFixture(otherTree);
  const otherScope = lab.writeScope({ base: otherBase }, path.join(lab.root, "other-scope.json"));
  const other = { worktree: otherTree, scope: otherScope, lane: b.lane };
  const good = lab.dispatch({ ...other, brief: lab.anotherBrief("good") });
  await clientB.submit((await clientB.ready()).job, review + "\nARB-VERDICT: ACCEPT");
  lab.wait(good);
  await eventually(() => lab.laneOwner(b.lane) === undefined);

  const folder = path.join(lab.root, "moving-brief");
  const brief = path.join(folder, "review.md");
  lab.write(lab.root, "moving-brief/review.md", "Temporary review question");
  const blocked = lab.dispatch({ brief });
  const job = (await clientA.ready()).job;
  killer(blocked, "SIGKILL");
  await eventually(() => !isPidAlive(blocked.pid));
  const moved = folder + "-moved";
  fs.renameSync(folder, moved);
  try {
    await clientA.submit(job);
    expect(lab.wait(good).verdict).toBe("ACCEPT");
    expect(lab.query<AttemptRecord>("SELECT * FROM attempts WHERE attempt_id = ?", blocked.attempt_id).status).toBe("completed");
    expect(lab.cli(["status", "--all", "--json"]).status).toBe(0);
    expect(lab.laneOwner(a.lane)).toBe(blocked.attempt_id);
    const blockedWait = lab.cli(["wait", blocked.attempt_id, "--timeout", "4"]);
    expect(blockedWait.status).toBe(1);
    expect(blockedWait.stderr).toContain("ENOENT");
    expect(blockedWait.stderr).toContain(folder);
    const followup = lab.dispatch({ ...other, brief: lab.anotherBrief("another-good") });
    await clientB.submit((await clientB.ready()).job);
    expect(lab.wait(followup).status).toBe("completed");
  } finally {
    fs.renameSync(moved, folder);
  }
  expect(lab.wait(blocked).status).toBe("completed");
  expect(fs.readFileSync(blocked.reply_path, "utf8")).toBe(review + "\n");
  expect(lab.laneOwner(a.lane)).toBeUndefined();
}, 15000);

test("submit_at_deadline recovers a private attestation at the inclusive time boundary", async () => {
  const connection = lab.setup();
  const attempt = lab.dispatch({ deadline: 0.6 });
  killer(attempt, "SIGKILL");
  await eventually(() => !isPidAlive(attempt.pid));
  const metadata = lab.metadata(attempt);
  recordAcceptedReply(metadata, review, metadata.claim_deadline_ms);
  await Bun.sleep(Math.max(0, metadata.claim_deadline_ms - Date.now() + 15));
  expect(lab.wait(attempt).status).toBe("completed");
  expect(lab.laneOwner(connection.lane)).toBeUndefined();
  expect(fs.readFileSync(attempt.reply_path, "utf8")).toBe(review + "\n");
});

test("snapshot_drift checks content, HEAD, branch, index flags and untracked build source", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const head = lab.git(lab.repo, "rev-parse", "HEAD").trim();
  const changed = "export const changed = true;\n";
  const snapshot = () => captureCandidateSnapshot(lab.repo, { excludeUntrackedBuildDirs: false })!.fingerprint;
  for (const caseName of ["tracked", "branch", "assume-unchanged", "skip-worktree", "build-source", "head"]) {
    const attempt = lab.dispatch({ brief: lab.anotherBrief(caseName) });
    const before = snapshot();
    const selected = caseName === "skip-worktree" ? context : source;
    const original = fs.readFileSync(path.join(lab.repo, selected), "utf8");
    if (caseName === "tracked") lab.write(lab.repo, source, changed);
    if (caseName === "branch") lab.git(lab.repo, "switch", "-qc", "another");
    if (caseName === "head") lab.git(lab.repo, "commit", "--allow-empty", "-qm", "empty commit");
    if (caseName === "assume-unchanged" || caseName === "skip-worktree") {
      lab.git(lab.repo, "update-index", "--" + caseName, "--", selected);
      lab.write(lab.repo, selected, changed);
      expect(snapshot()).toBe(before);
    }
    if (caseName === "build-source") lab.write(lab.repo, "src/build/generated.mjs", changed);
    if (caseName === "branch" || caseName === "head") expect(snapshot()).toBe(before);
    await client.submit((await client.ready()).job);
    const failed = lab.wait(attempt, 1);
    expect(failed.error_message).toContain("SNAPSHOT_DRIFT");
    expect(fs.existsSync(attempt.reply_path)).toBe(false);
    await eventually(() => lab.laneOwner(connection.lane) === undefined);
    if (caseName === "branch") lab.git(lab.repo, "switch", "-q", "candidate");
    if (caseName === "tracked" || caseName === "assume-unchanged" || caseName === "skip-worktree") {
      lab.write(lab.repo, selected, original);
    }
    if (caseName === "assume-unchanged" || caseName === "skip-worktree") {
      lab.git(lab.repo, "update-index", "--no-" + caseName, "--", selected);
    }
    if (caseName === "build-source") fs.unlinkSync(path.join(lab.repo, "src/build/generated.mjs"));
  }
  expect(lab.git(lab.repo, "rev-parse", "HEAD").trim()).not.toBe(head);
}, 15000);

test("snapshot persists the complete unfiltered start JSON over 64 KiB", () => {
  lab.setup();
  for (let n = 0; n < 720; n += 1) {
    lab.write(lab.repo, "src/build/source-with-long-name-" + n + ".mjs", "export const value = 1;\n");
  }
  const attempt = lab.dispatch();
  const stored = fs.readFileSync(path.join(lab.metadata(attempt).private_dir, "start-snapshot.json"));
  expect(stored.length).toBeGreaterThan(65536);
  const snapshot = JSON.parse(stored.toString("utf8"));
  expect(snapshot.fingerprint).toBe(attempt.candidate_hash);
  expect(Object.keys(snapshot.dirty)).toHaveLength(720);
  expect(snapshot.dirty["src/build/source-with-long-name-719.mjs"]).toMatch(/^100644:/);
});

test("recover_identity pins lane, scope, engine and both paths and bytes of local inputs", async () => {
  const a = lab.setup();
  const b = lab.setup("p1-other");
  const client = await lab.mcp(a);
  const input = path.join(lab.root, "input.txt");
  fs.writeFileSync(input, "Private input");
  const equivalent = path.join(lab.root, "same.txt");
  fs.copyFileSync(input, equivalent);
  const options = { extra: ["--input-file", input, "--recover"] };
  const first = lab.dispatch(options);
  expect(lab.dispatch(options)).toMatchObject({ attempt_id: first.attempt_id, recovered: true, status: "running" });
  const changedScope = lab.writeScope({ question: "Analyze a different condition." }, path.join(lab.root, "other-scope.json"));
  const mismatch = (args: string[]) => expect(lab.cli(args).stderr).toContain("DISPATCH_IDENTITY_MISMATCH");
  mismatch(lab.args({ ...options, scope: changedScope }));
  mismatch(lab.args({ ...options, lane: b.lane }));
  mismatch(lab.args({ extra: ["--input-file", equivalent, "--recover"] }));
  fs.writeFileSync(input, "Changed private input");
  mismatch(lab.args(options));
  fs.writeFileSync(input, "Private input");
  mismatch([
    "run", "-C", lab.repo, "--task", first.task_id, "--role", "cross_review", "--engine", "codex",
    "--brief", lab.brief, "--recover", "--detach", "--json",
  ]);
  await client.submit((await client.ready()).job);
  const completed = lab.wait(first);
  expect(lab.dispatch(options)).toMatchObject({ attempt_id: completed.attempt_id, recovered: true, status: "completed" });
  expect(fs.readFileSync(completed.reply_path, "utf8")).toBe(review + "\n");
  lab.write(lab.repo, source, "export const changed = true;\n");
  mismatch(lab.args(options));
  expect(fs.readFileSync(completed.reply_path, "utf8")).toBe(review + "\n");
  lab.write(lab.repo, source, lab.git(lab.repo, "show", lab.base + ":" + source));
  mismatch(lab.args(options));
  lab.write(lab.repo, source, "export const changed = true;\n");

  await eventually(() => lab.laneOwner(a.lane) === undefined);
  const args = lab.args({ task: "submit" });
  args.splice(args.indexOf("--brief"), 2, "--submit", "submit.md");
  const submitted = lab.cli(args, { input: "Local brief from stdin" });
  expect(submitted.status).toBe(0);
  const attempt = JSON.parse(submitted.stdout) as AttemptRecord;
  const replay = lab.cli(args, { input: "Local brief from stdin" });
  expect(JSON.parse(replay.stdout)).toMatchObject({ attempt_id: attempt.attempt_id, recovered: true });
  const changedArgs = [...args, "--scope-file", changedScope];
  expect(lab.cli(changedArgs, { input: "Local brief from stdin" }).stderr).toContain("DISPATCH_IDENTITY_MISMATCH");
  expect(fs.readdirSync(b.folder)).toEqual([]);
});

test("recover_identity rejects legacy-to-Gemini and legacy cross-engine recovery", () => {
  lab.setup();
  const db = new ArbDatabase(lab.arbHome);
  try {
    db.createAttempt({
      attemptId: "legacy", taskId: "p1", projectSlug: computeProjectSlug(lab.repo),
      repoRoot: lab.repo, worktree: lab.repo, role: "cross_review", engine: "codex",
      requestedModel: "gpt-6.3-astra", requestedEffort: "max", permissionMode: "read-only",
      briefPath: lab.brief, replyPath: lab.brief.replace(/\.md$/, ".reply.md"), resultPath: lab.brief.replace(/\.md$/, ".result.md"),
    });
    db.finalizeAttempt({ attemptId: "legacy", exitCode: 0, replyText: review });
    expect(lab.cli(lab.args({ extra: ["--recover"] })).stderr).toContain("DISPATCH_IDENTITY_MISMATCH");
    expect(lab.cli(["run", "-C", lab.repo, "--role", "cross_review", "--task", "p1", "--engine", "claude",
      "--brief", lab.brief, "--recover"]).stderr).toContain("DISPATCH_IDENTITY_MISMATCH");
  } finally {
    db.close();
  }
});

test("recover_identity checks a legacy report reached through a symlinked brief parent", () => {
  const connection = lab.setup();
  const actual = path.join(lab.root, "original-briefs");
  lab.write(lab.root, "original-briefs/review.md", "Private brief");
  const alias = path.join(lab.root, "alias-briefs");
  fs.symlinkSync(actual, alias);
  const brief = path.join(alias, "review.md");
  const replyPath = path.join(alias, "review.reply.md");
  const db = new ArbDatabase(lab.arbHome);
  try {
    db.createAttempt({
      attemptId: "legacy-alias", taskId: "p1", projectSlug: computeProjectSlug(lab.repo),
      repoRoot: lab.repo, worktree: lab.repo, role: "cross_review", engine: "claude",
      requestedModel: "claude-sonnet-5-5", requestedEffort: "max", permissionMode: "read-only",
      briefPath: brief, replyPath, resultPath: path.join(alias, "review.result.md"),
    });
    const body = review + "\nARB-VERDICT: REJECT";
    db.finalizeAttempt({ attemptId: "legacy-alias", exitCode: 0, replyText: body });
    const refused = lab.cli(lab.args({ brief, extra: ["--recover"] }));
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("DISPATCH_IDENTITY_MISMATCH");
    expect(fs.readFileSync(replyPath, "utf8")).toBe(body + "\n");
    expect(lab.query<{ count: number }>("SELECT count(*) AS count FROM attempts").count).toBe(1);
    expect(fs.readdirSync(connection.folder)).toEqual([]);
  } finally {
    db.close();
  }
});

test("scope_guard rejects unauthorized names, aliases, modes, links and malformed scope", () => {
  const connection = lab.setup();
  for (const overrides of [
    { unknown: "value" }, { targets: [] }, { targets: ["/absolute"] }, { targets: ["../outside"] },
    { targets: ["src//retry.mjs"] }, { targets: [".git/config"] }, { targets: ["docs/.DS_Store"] },
    { targets: [":(glob)src/*.mjs"] }, { targets: ["src\\retry.mjs"] }, { targets: ["src/\nretry.mjs"] },
    { targets: [source, source.toUpperCase()] }, { targets: [source, context] },
    { targets: [".env.development"] }, { targets: ["secrets.json"] }, { base: "--help" },
    { question: " \n" }, { question: "a".repeat(8001) }, { question: "abc\0def" }, { context: null },
  ]) {
    lab.writeScope(overrides);
    const refused = lab.cli(lab.args());
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("GEMINI_SCOPE_INVALID");
  }
  lab.writeScope();
  const linkedScope = path.join(lab.root, "linked-scope.json");
  fs.symlinkSync(lab.scope, linkedScope);
  expect(lab.cli(lab.args({ scope: linkedScope })).stderr).toContain("GEMINI_SCOPE_INVALID");
  fs.unlinkSync(linkedScope);
  fs.linkSync(lab.scope, linkedScope);
  expect(lab.cli(lab.args({ scope: linkedScope })).stderr).toContain("GEMINI_SCOPE_INVALID");
  fs.unlinkSync(linkedScope);

  const blob = lab.git(lab.repo, "hash-object", "-w", source).trim();
  for (const [canonical, alias] of [["secrets.txt", "ſecrets.txt"], ["ς.txt", "σ.txt"], [source, "src/Retry.mjs"]]) {
    if (canonical !== source) lab.write(lab.repo, canonical, "synthetic alias target");
    lab.git(lab.repo, "update-index", "--add", "--cacheinfo", "100644," + blob + "," + alias);
    lab.writeScope({ targets: [alias] });
    const rejected = lab.cli(lab.args());
    expect(rejected.stderr).toContain("GEMINI_SCOPE_INVALID");
    if (fs.existsSync(path.join(lab.repo, alias))) expect(rejected.stderr).toContain("Noncanonical or sensitive path");
  }
  lab.writeScope();
  fs.renameSync(path.join(lab.repo, "src"), path.join(lab.repo, "moved-src"));
  fs.symlinkSync("moved-src", path.join(lab.repo, "src"));
  expect(lab.cli(lab.args()).stderr).toContain("GEMINI_SCOPE_INVALID");
  expect(fs.readdirSync(connection.folder)).toEqual([]);
  expect(fs.existsSync(lab.dbPath)).toBe(false);
});

test("scope_base_directory_replaced rejects former directories before any packet is published", () => {
  const connection = lab.setup();
  lab.write(lab.repo, "src/bundle/local.txt", "LOCAL_BUNDLE_CANARY\n");
  lab.git(lab.repo, "add", ".");
  lab.git(lab.repo, "commit", "-qm", "bundle directory");
  const base = lab.git(lab.repo, "rev-parse", "HEAD").trim();
  fs.rmSync(path.join(lab.repo, "src", "bundle"), { recursive: true });
  lab.write(lab.repo, "src/bundle", "current regular file\n");
  lab.git(lab.repo, "add", "-A");
  lab.writeScope({ base, targets: ["src/bundle"] });
  const refused = lab.cli(lab.args());
  expect(refused.stderr).toContain("Non-regular path in scope base");
  expect(refused.stderr).not.toContain("LOCAL_BUNDLE_CANARY");
  expect(fs.readdirSync(connection.folder)).toEqual([]);
  expect(fs.existsSync(lab.dbPath)).toBe(false);
});

test("scope_renamed_test_excerpt excludes the former file and deleted lines", async () => {
  const old = "tests/old.test.mjs";
  const renamed = "tests/new.test.mjs";
  const common = Array.from({ length: 20 }, (_, n) => "assert(retry(" + n + ") === true);\n").join("");
  lab.write(lab.repo, old, common + "assert('OLD_TEST_CANARY');\n");
  lab.git(lab.repo, "add", old);
  lab.git(lab.repo, "commit", "-qm", "original test file");
  const base = lab.git(lab.repo, "rev-parse", "HEAD").trim();
  lab.git(lab.repo, "mv", old, renamed);
  lab.write(lab.repo, renamed, common);
  lab.git(lab.repo, "add", renamed);
  expect(lab.git(lab.repo, "diff", "--name-status", "--find-renames", base)).toContain(old);
  lab.writeScope({ base, targets: [renamed], context: [] });
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  lab.dispatch();
  const packet = await client.ready();
  expect(packet.files.map((file) => file.path).sort()).toEqual(["TASK.md", "changes.diff", "read/" + renamed]);
  const diff = packet.files.find((file) => file.path === "changes.diff")?.text;
  expect(diff).toContain("--- /dev/null");
  expect(diff).toContain("+++ b/" + renamed);
  expect(JSON.stringify(packet)).not.toContain(old);
  expect(JSON.stringify(packet)).not.toContain("OLD_TEST_CANARY");
});

test("scope_guard screens deleted-line credentials, question and source before publication", () => {
  const connection = lab.setup();
  const syntheticMarker = "-----BEGIN TEST PRIVATE KEY-----";
  lab.writeScope({ question: "Inspect " + syntheticMarker });
  expect(lab.cli(lab.args()).stderr).toContain("GEMINI_SECRET_DETECTED");
  lab.writeScope();
  const original = fs.readFileSync(path.join(lab.repo, source), "utf8");
  lab.write(lab.repo, source, original + "// " + syntheticMarker + "\n");
  expect(lab.cli(lab.args()).stderr).toContain("GEMINI_SECRET_DETECTED");
  lab.git(lab.repo, "commit", "-qam", "synthetic credential marker");
  lab.writeScope({ base: "HEAD" });
  lab.write(lab.repo, source, original);
  const deleted = lab.cli(lab.args());
  expect(deleted.stderr).toContain("credential marker in changes.diff");
  expect(fs.readdirSync(connection.folder)).toEqual([]);
  expect(fs.existsSync(lab.dbPath)).toBe(false);
});

test("scope_guard rejects deleted Stripe and Google credentials and permits ordinary identifiers", async () => {
  const connection = lab.setup();
  const original = fs.readFileSync(path.join(lab.repo, source), "utf8");
  for (const synthetic of [
    "sk_live_" + "aB7".repeat(8), "AIza" + "X".repeat(34) + "-",
    "rk_test_" + "dE3".repeat(8), "sk-proj-" + "fG4".repeat(8) + "_",
  ]) {
    lab.write(lab.repo, source, original + synthetic + "\n");
    lab.git(lab.repo, "commit", "-qam", "synthetic historical token");
    lab.writeScope({ base: "HEAD" });
    lab.write(lab.repo, source, original);
    const refused = lab.cli(lab.args());
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("GEMINI_SECRET_DETECTED: credential marker in changes.diff");
    expect(refused.stderr).not.toContain(synthetic);
    expect(fs.readdirSync(connection.folder)).toEqual([]);
  }
  const benign = ["retry_sk_live_" + "aB7".repeat(8), "AIzaConfiguration"];
  lab.write(lab.repo, source, original + benign.map((identifier) => "const " + identifier + " = 1;\n").join(""));
  lab.git(lab.repo, "commit", "-qam", "ordinary identifier names");
  lab.write(lab.repo, source, original);
  const client = await lab.mcp(connection);
  const attempt = lab.dispatch();
  const packet = await client.ready();
  const diff = packet.files.find((file) => file.path === "changes.diff")?.text;
  for (const identifier of benign) expect(diff).toContain(identifier);
  await client.submit(packet.job);
  expect(lab.wait(attempt).status).toBe("completed");
});

test("scope_guard rejects local question paths after CJK punctuation and accepts HTTPS URLs", async () => {
  const connection = lab.setup();
  for (const question of [
    "请检查编译参数 -I/Users/fixture/Projects/retry/include 是否还需要",
    "请核对 /Applications/Android Studio.app/Contents/jbr/Contents/Home 下的 JDK 兼容性",
    "请查看 file://localhost/Users/fixture/notes.md",
    "请结合以下本地说明审查：/Users/fixture/Projects/retry/design.md",
    "请查看 file:///Users/fixture/notes.md",
    "请处理【/nix/store/fixture】与限流规则",
    "请结合路径/tmp/notes.md 检查改动",
  ]) {
    lab.writeScope({ question });
    const refused = lab.cli(lab.args());
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("GEMINI_SCOPE_INVALID: Review question contains a local absolute path");
    expect(fs.readdirSync(connection.folder)).toEqual([]);
  }
  const client = await lab.mcp(connection);
  for (const question of [
    "请检查 https://example.com/Users/fixture/docs.md 和 https://example.com/search?path=/home/fixture",
    "请核对 src/Users/helper.ts 和 packages/Applications/app.ts，并参考 https://github.com/Users/repo",
  ]) {
    lab.writeScope({ question });
    const attempt = lab.dispatch();
    const packet = await client.ready();
    expect(packet.files.find((file) => file.path === "TASK.md")?.text).toContain(question);
    await client.submit(packet.job);
    expect(lab.wait(attempt).status).toBe("completed");
    await eventually(() => lab.laneOwner(connection.lane) === undefined);
  }
});

test("scope_guard uses private diff scratch despite an in-tree TMPDIR", () => {
  lab.setup();
  const worktreeTmp = path.join(lab.repo, "worktree-tmp");
  fs.mkdirSync(worktreeTmp);
  const scratch = path.join(lab.arbHome, "gemini-mac", "tmp");
  fs.symlinkSync(worktreeTmp, scratch);
  expect(lab.cli(lab.args()).stderr).toContain("IN_TREE_ARTIFACT_FORBIDDEN");
  fs.unlinkSync(scratch);
  const detached = lab.cli(lab.args(), { env: { TMPDIR: worktreeTmp } });
  expect(detached.status).toBe(0);
  expect(fs.readdirSync(worktreeTmp)).toEqual([]);
  expect(fs.statSync(scratch).mode & 0o777).toBe(0o700);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test("scope_guard audits scoped existing tests and excludes unrelated tests", async () => {
  lab.writeScope({ targets: [source, testFile], context: [] });
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  lab.dispatch();
  const packet = await client.ready();
  const audit = packet.files.find((file) => file.path === "test-mutations.md");
  expect(audit?.text).toContain(testFile);
  expect(audit?.text).toContain("1 removed/altered line(s)");
  expect(audit?.text).toContain("-assert(!canRetry(2, 2));");
});

test("scope_guard rejects incompatible base blobs and oversized or invalid UTF-8 source", () => {
  const connection = lab.setup();
  const target = "src/regular.mjs";
  const full = path.join(lab.repo, target);
  fs.symlinkSync("retry.mjs", full);
  lab.git(lab.repo, "add", target);
  lab.git(lab.repo, "commit", "-qm", "tracked symlink");
  lab.writeScope({ base: "HEAD", targets: [target] });
  fs.unlinkSync(full);
  lab.write(lab.repo, target, "regular text\n");
  lab.git(lab.repo, "add", target);
  expect(lab.cli(lab.args()).stderr).toContain("Non-regular path in scope base");
  lab.writeScope();
  fs.writeFileSync(path.join(lab.repo, source), Buffer.from([0xc0, 0x80]));
  expect(lab.cli(lab.args()).stderr).toContain("Invalid or oversized UTF-8 text");
  lab.write(lab.repo, source, "a".repeat(1024 * 1024 + 1));
  expect(lab.cli(lab.args()).stderr).toContain("Unsafe or oversized text file");
  expect(fs.readdirSync(connection.folder)).toEqual([]);
});

test("replace_job_directory rejects identical bytes from a different inode", async () => {
  const connection = lab.setup();
  const attempt = lab.dispatch();
  const metadata = lab.metadata(attempt);
  const job = path.join(connection.folder, metadata.job_name);
  killer(attempt, "SIGSTOP");
  try {
    const original = path.join(lab.root, "original-job");
    fs.renameSync(job, original);
    fs.cpSync(original, job, { recursive: true });
    placeSubmission(metadata, "review", review);
  } finally {
    killer(attempt, "SIGCONT");
  }
  expect(lab.wait(attempt, 1).error_message).toContain("Job directory changed");
  expect(fs.existsSync(attempt.reply_path)).toBe(false);
  await eventually(() => lab.laneOwner(connection.lane) === undefined);
  expect(fs.existsSync(job)).toBe(true);
  expect(fs.existsSync(path.join(metadata.private_dir, "archived-job"))).toBe(false);
});

test("manifest_parent_symlink rejects packet reads and receipts through a substituted directory", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const attempt = lab.dispatch();
  const metadata = lab.metadata(attempt);
  const job = path.join(connection.folder, metadata.job_name);
  const read = path.join(job, "read", "src");
  const mirror = path.join(lab.root, "read-mirror");
  fs.renameSync(read, mirror);
  fs.symlinkSync(mirror, read);
  expect((await client.tool("arb_next")).isError).toBe(true);
  expect((await client.tool("arb_read", { job: metadata.job_name, path: "read/" + source })).isError).toBe(true);
  placeSubmission(metadata, "review", review);
  expect(lab.wait(attempt, 1).error_message).toContain("Expected a directory without symlinks");
  expect(fs.existsSync(attempt.reply_path)).toBe(false);
});

test("invalid_generation_path and unlisted manifest paths are refused before creating a lock", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const attempt = lab.dispatch();
  const metadata = lab.metadata(attempt);
  const job = path.join(connection.folder, metadata.job_name);
  const filename = path.join(job, "manifest.json");
  const original = fs.readFileSync(filename, "utf8");
  const manifest = JSON.parse(original) as { files: { path: string; bytes: number; sha256: string }[] };
  fs.writeFileSync(filename, JSON.stringify({ ...manifest, generation: "../unlisted" }));
  expect((await client.tool("arb_next")).isError).toBe(true);
  expect((await client.tool("arb_submit", { job: metadata.job_name, review })).isError).toBe(true);
  expect(fs.readdirSync(connection.folder)).toEqual([metadata.job_name]);
  const outside = path.join(job, "outside.txt");
  fs.writeFileSync(outside, "");
  const files = [...manifest.files, { path: "outside.txt", bytes: 0, sha256: hash("") }];
  const inputDigest = hash(JSON.stringify(files.map(({ path, bytes, sha256 }) => [path, bytes, sha256]).sort()));
  fs.writeFileSync(filename, JSON.stringify({ ...manifest, files, inputDigest }));
  expect((await client.tool("arb_next")).isError).toBe(true);
  fs.writeFileSync(filename, original);
  fs.unlinkSync(outside);
  expect((await client.next()).status).toBe("ready");
});

test("scope_guard detects inventory and input tampering after submission", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  for (const forged of ["extra", "changed", "payload"]) {
    const attempt = lab.dispatch({ brief: lab.anotherBrief(forged) });
    const metadata = lab.metadata(attempt);
    const job = path.join(connection.folder, metadata.job_name);
    killer(attempt, "SIGSTOP");
    try {
      await client.submit((await client.ready()).job);
      if (forged === "extra") fs.writeFileSync(path.join(job, "extra.md"), "unexpected");
      if (forged === "changed") fs.appendFileSync(path.join(job, "read", source), "// changed");
      if (forged === "payload") fs.appendFileSync(path.join(job, "review.md"), "\nChanged review");
    } finally {
      killer(attempt, "SIGCONT");
    }
    expect(lab.wait(attempt, 1).error_message).toContain("GEMINI_PACKET_INVALID");
    expect(fs.existsSync(attempt.reply_path)).toBe(false);
    await eventually(() => lab.laneOwner(connection.lane) === undefined);
  }
});

test("reject_blocked_empty_and_receipt protects both the tool and the host", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const first = lab.dispatch();
  const p = await client.ready();
  const wrappedReceipts = [
    "Done.\nARB-VERDICT: ACCEPT",
    "[Submitted!]",
    "1. **[Receipt: ARBREADY-aabbccddeeff]**",
    "[Receipt]: `ARBREADY-aabbccddeeff`.",
    "# [Acknowledged!]\n> Okay.\n`Received`",
    "✓ Completed.\n[ACK]",
    "- [x] Done.\nARB-VERDICT: ACCEPT",
    "✔️ Done.\nARB-VERDICT: ACCEPT",
    "Done ✔️\nARB-VERDICT: ACCEPT",
    "**OK, done.**\nARB-VERDICT: ACCEPT",
    "[OK][Done.]",
    "OK\u200bDone",
    "收到，已完成。好的。",
    "✔️ **ARB-VERDICT:** ACCEPT",
  ];
  for (const args of [
    { review: "" }, { review: "  \n " }, { review: "done" }, { review: "ok" }, { review: "submitted" },
    { review: "ARBREADY-a1b2c3d4e5f6\nARB-VERDICT: ACCEPT" }, { review: "ARB-VERDICT: ACCEPT" },
    { review: "Verdict: REJECT" }, { review: "report\0body" }, { review: "\ud800" },
    { review: review, blocked: "Missing input" }, { review: review, edits: [] }, { blocked: "" },
    ...wrappedReceipts.map((body) => ({ review: body })),
  ]) {
    const denied = await client.tool("arb_submit", { job: p.job, ...args });
    expect(denied.isError).toBe(true);
    expect(fs.existsSync(path.join(connection.folder, p.job, "submit.json"))).toBe(false);
    expect((await client.next()).status).toBe("ready");
  }
  expect((await client.tool("arb_submit", { job: p.job, blocked: "No policy for this edge case" })).isError).toBe(false);
  expect(lab.wait(first, 2).error_message).toContain("GEMINI_BLOCKED");
  expect(fs.existsSync(first.reply_path)).toBe(false);
  await eventually(() => lab.laneOwner(connection.lane) === undefined);

  for (const [name, kind, body, exit, reason] of [
    ["blocked", "blocked", "Missing context", 2, "GEMINI_BLOCKED"],
    ["empty", "review", " \n", 3, "EMPTY_REPLY"],
    ["receipt", "review", "ARBREADY-aabbccddeeff\nARB-VERDICT: ACCEPT", 1, "INVALID_REVIEW_RECEIPT"],
    ["verdict", "review", "**Verdict: ACCEPT**", 1, "INVALID_REVIEW_RECEIPT"],
    ...wrappedReceipts.map((body, i) => ["receipt-wrapped-" + i, "review", body, 1, "INVALID_REVIEW_RECEIPT"] as const),
  ] as const) {
    const attempt = lab.dispatch({ brief: lab.anotherBrief(name) });
    placeSubmission(lab.metadata(attempt), kind, body);
    const failed = lab.wait(attempt, exit);
    expect(failed).toMatchObject({ status: "failed", verdict: null, error_message: expect.stringContaining(reason) });
    expect(fs.existsSync(attempt.reply_path)).toBe(false);
    await eventually(() => lab.laneOwner(connection.lane) === undefined);
  }

  const findings = lab.dispatch({ brief: lab.anotherBrief("wrapped-findings") });
  const report = "- [x] " + review + "\nARB-VERDICT: ACCEPT-WITH-FIXES";
  await client.submit((await client.ready()).job, report);
  expect(lab.wait(findings)).toMatchObject({ status: "completed", verdict: "ACCEPT-WITH-FIXES" });
  expect(fs.readFileSync(findings.reply_path, "utf8")).toBe(report + "\n");
}, 15000);

describe("artifact_zero_write_and_isolation", () => {
  test("in_tree_brief_refused rejects the worktree, linked repo root and ARB_HOME aliases", () => {
    const connection = lab.setup();
    const inTree = path.join(lab.repo, "..private.md");
    fs.writeFileSync(inTree, "local brief");
    expect(lab.cli(lab.args({ brief: inTree })).stderr).toContain("IN_TREE_ARTIFACT_FORBIDDEN");
    const linked = path.join(lab.root, "linked");
    lab.git(lab.repo, "worktree", "add", "-qb", "linked", linked);
    expect(lab.cli(lab.args({ worktree: linked, brief: inTree })).stderr).toContain("IN_TREE_ARTIFACT_FORBIDDEN");

    const parentAlias = path.join(lab.root, "artifact-alias");
    fs.symlinkSync(lab.repo, parentAlias);
    const aliasedBrief = path.join(parentAlias, path.basename(inTree));
    expect(lab.cli(lab.args({ brief: aliasedBrief })).stderr).toContain("IN_TREE_ARTIFACT_FORBIDDEN");
    const unsafeHome = path.join(parentAlias, "new-arb-home");
    expect(lab.cli(lab.args(), { env: { ARB_HOME: unsafeHome } }).stderr).toContain("IN_TREE_ARTIFACT_FORBIDDEN");
    expect(fs.existsSync(unsafeHome)).toBe(false);
    expect(fs.existsSync(inTree.replace(/\.md$/, ".reply.md"))).toBe(false);
    expect(fs.existsSync(inTree.replace(/\.md$/, ".result.md"))).toBe(false);
    expect(fs.readdirSync(connection.folder)).toEqual([]);
    expect(fs.existsSync(lab.dbPath)).toBe(false);
  });

  test("artifact_link_escape refuses symlinked or hardlinked brief, result and reply files", () => {
    const connection = lab.setup();
    const repoCanary = path.join(lab.repo, "NOT_IN_SCOPE.txt");
    const canary = fs.readFileSync(repoCanary);
    const files = [lab.brief, lab.brief.replace(/\.md$/, ".result.md"), lab.brief.replace(/\.md$/, ".reply.md")];
    for (const file of files) {
      const original = fs.existsSync(file) ? fs.readFileSync(file) : null;
      if (original) fs.unlinkSync(file);
      for (const link of [fs.linkSync, fs.symlinkSync]) {
        link(repoCanary, file);
        expect(lab.cli(lab.args()).stderr).toContain("UNSAFE_ARTIFACT_LINK");
        expect(fs.readFileSync(repoCanary)).toEqual(canary);
        fs.unlinkSync(file);
      }
      if (original) fs.writeFileSync(file, original);
    }
    expect(fs.readdirSync(connection.folder)).toEqual([]);
    expect(fs.existsSync(lab.dbPath)).toBe(false);
  });

  test("shared_brief_two_lanes rejects a second artifact owner", async () => {
    const a = lab.setup();
    const b = lab.setup("p1-second");
    const running = lab.dispatch();
    const other = lab.cli(lab.args({ lane: b.lane, task: "p1-second" }));
    expect(other.stderr).toContain("ARTIFACT_PATH_IN_USE");
    expect(lab.laneOwner(a.lane)).toBe(running.attempt_id);
    expect(lab.laneOwner(b.lane)).toBeUndefined();
    expect(fs.readdirSync(b.folder)).toEqual([]);
    const client = await lab.mcp(a);
    await client.submit((await client.ready()).job);
    const finished = lab.wait(running);
    expect(fs.readFileSync(finished.reply_path, "utf8")).toBe(review + "\n");
  });
});

const publicationProbe = String.raw`
import { ArbDatabase } from "./src/db.ts";
import { prepareGeminiDispatch, publishGeminiDispatch, readGeminiChannel, stageGeminiDispatch } from "./src/engines/gemini-app.ts";
import { deriveArtifactPaths } from "./src/brief.ts";
import { computeProjectSlug } from "./src/tree.ts";
const [mode, attemptId, arbHome, worktree, brief, scopeFile] = process.argv.slice(1);
const db = new ArbDatabase(arbHome);
const gemini = prepareGeminiDispatch({
  attemptId, arbHome, worktree, repoRoot: worktree, channel: readGeminiChannel(arbHome, "p1-review"),
  scopeFile, inputFiles: [], claimTimeoutSec: 25,
});
if (mode === "uncommitted") {
  stageGeminiDispatch(gemini);
  db.db.transaction(() => {
    publishGeminiDispatch(gemini, worktree);
    process.kill(process.pid, "SIGKILL");
  }).immediate();
} else {
  console.log(JSON.stringify({ attemptId, phase: "before-publication" }));
  await new Promise((resolve) => process.stdin.once("data", resolve));
  const attempt = db.createAttempt({
    attemptId, taskId: "publication-probe", role: "cross_review", engine: "gemini-app",
    requestedModel: "app-selected", requestedEffort: "app-default", permissionMode: "read-only",
    projectSlug: computeProjectSlug(worktree), worktree, repoRoot: worktree,
    ...deriveArtifactPaths(brief), gemini,
  });
  console.log(JSON.stringify(attempt));
  setInterval(() => {}, 1000);
}
`;

test("cancel_before_publish and crash_before_pid_bind use the launcher PID", async () => {
  const connection = lab.setup();
  for (const disposition of ["cancel", "crash"]) {
    const attemptId = "att-pre-bind-" + disposition;
    const child = spawn(process.execPath, ["-e", publicationProbe, "hold", attemptId, lab.arbHome, lab.repo, lab.brief, lab.scope],
      { cwd: skillDir, env: lab.env, stdio: "pipe" });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    try {
      const first = await lines.next();
      if (first.done) throw new Error(stderr);
      expect(JSON.parse(first.value)).toMatchObject({ attemptId, phase: "before-publication" });
      expect(lab.cli(["cancel", attemptId]).stderr).toContain("UNKNOWN_ATTEMPT");
      expect(fs.readdirSync(connection.folder)).toEqual([]);
      child.stdin.write("publish\n");
      const published = await lines.next();
      if (published.done) throw new Error(stderr);
      const attempt = JSON.parse(published.value) as AttemptRecord;
      expect(attempt).toMatchObject({ attempt_id: attemptId, pid: child.pid, status: "running", engine_pid: null });
      expect(fs.readdirSync(connection.folder)).toEqual([lab.metadata(attempt).job_name]);
      if (disposition === "cancel") expect((await lab.concurrent(["cancel", attemptId])).code).toBe(0);
      else child.kill("SIGKILL");
      await closed;
      expect(lab.wait(attempt, disposition === "cancel" ? 130 : 1).status)
        .toBe(disposition === "cancel" ? "cancelled" : "failed");
      expect(lab.laneOwner(connection.lane)).toBeUndefined();
      expect(fs.readdirSync(connection.folder)).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  }
}, 10000);

test("crash_after_publish_before_commit reconciles the exact orphan before any new dispatch", async () => {
  const connection = lab.setup();
  const client = await lab.mcp(connection);
  const attemptId = "att-uncommitted";
  const dead = spawnSync(process.execPath, ["-e", publicationProbe, "uncommitted", attemptId, lab.arbHome, lab.repo, lab.brief, lab.scope],
    { cwd: skillDir, env: lab.env, encoding: "utf8", timeout: 4000 });
  expect(dead.signal).toBe("SIGKILL");
  expect(lab.query<{ count: number }>("SELECT count(*) AS count FROM attempts").count).toBe(0);
  expect(lab.laneOwner(connection.lane)).toBeUndefined();
  const [orphan] = fs.readdirSync(connection.folder);
  expect(orphan).toMatch(/^Job-[0-9a-f]{12}$/);
  const journal = path.join(path.dirname(connection.folder), "publication.json");
  expect(JSON.parse(fs.readFileSync(journal, "utf8"))).toMatchObject({ attemptId, job: orphan, pid: dead.pid });
  expect((await client.ready()).job).toBe(orphan);
  expect(lab.cli(["reconcile", "-C", lab.repo, "--json"]).status).toBe(0);
  expect(fs.existsSync(journal)).toBe(false);
  expect(await client.next()).toMatchObject({ status: "idle" });
  expect((await client.tool("arb_submit", { job: orphan, review })).isError).toBe(true);
  expect(lab.query<{ count: number }>("SELECT count(*) AS count FROM attempts").count).toBe(0);
  const next = lab.dispatch();
  expect(lab.laneOwner(connection.lane)).toBe(next.attempt_id);
  expect(fs.readdirSync(connection.folder)).toEqual([lab.metadata(next).job_name]);
  expect(lab.metadata(next).job_name).not.toBe(orphan);
  const archived = path.join(lab.arbHome, "gemini-mac", "attempts", attemptId, "archived-job", "manifest.json");
  expect(JSON.parse(fs.readFileSync(archived, "utf8"))).toMatchObject({ job: orphan, attemptId });
});
