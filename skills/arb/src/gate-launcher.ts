import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";

// This pipe closes on CLI exit. EOF before a complete authorization cannot start a build.
const authorization = Buffer.alloc(3);
let received = 0;
try {
  while (received < authorization.length) {
    const count = fs.readSync(3, authorization, received, authorization.length - received, null);
    if (count === 0) break;
    received += count;
  }
} finally {
  fs.closeSync(3);
}
if (authorization.toString() !== "go\n") process.exit(125);

function failSpawn(error: unknown): never {
  const detail = error instanceof Error ? error.message : String(error);
  const code = (error as NodeJS.ErrnoException)?.code;
  const message = code && !detail.includes(code) ? `${code}: ${detail}` : detail;
  fs.writeFileSync(4, `spawn:${message}`);
  fs.writeFileSync(2, `${message}\n`);
  process.exit(1);
}

const [cwd, file, ...args] = process.argv.slice(2);
let command: ChildProcess;
try {
  command = spawn(file!, args, { cwd, env: process.env, stdio: ["ignore", 1, 2] });
} catch (error) {
  failSpawn(error);
}
command.once("error", failSpawn);
command.once("exit", (code, signal) => {
  if (!signal) process.exit(code ?? 1);
  fs.writeFileSync(4, `signal:${signal}`);
  try {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  } catch {
    // Use the conventional status if the launcher cannot die from the same signal.
  }
  process.exit(128 + constants.signals[signal]);
});
