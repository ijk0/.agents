import { spawnSync } from "node:child_process";
import { dlopen, FFIType } from "bun:ffi";

// Darwin's ps reports a redacted kernel pointer for "sess". getsid(2)
// returns the numeric POSIX session, including for reparented processes.
const libc = process.platform === "darwin"
  ? dlopen("/usr/lib/libSystem.B.dylib", { getsid: { args: [FFIType.i32], returns: FFIType.i32 } })
  : null;

export interface ProcessIdentity { pid: number; born: string }
interface Entry extends ProcessIdentity { parent: number; session: number; state: string }

export function attemptProcesses(worker: number, roots: ProcessIdentity[]): Entry[] {
  const fields = libc ? "pid=,ppid=,pgid=,stat=,lstart=" : "pid=,ppid=,sid=,stat=,lstart=";
  const ps = spawnSync("/bin/ps", ["-U", String(process.getuid!()), "-o", fields], {
    encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 8 * 1024 * 1024,
  });
  if (ps.status !== 0) throw new Error("cannot inspect attempt processes; lock retained");
  const table = ps.stdout.trim().split("\n").map(line => {
    const [pidText, parent, sid, state, ...start] = line.trim().split(/\s+/);
    if (!start.length) throw new Error("incomplete process inventory; lock retained");
    const pid = Number(pidText);
    return { pid, parent: Number(parent), session: libc ? libc.symbols.getsid(pid) : Number(sid),
      state: state!, born: start.join(" ") };
  });
  const owned = new Set<number>();
  const known = new Map(roots.map(p => [p.pid, p.born]));
  // Include all process groups in the detached worker's session. Independently
  // sessionized descendants are found by parentage or a saved birth identity.
  for (const p of table) if (p.session === worker || known.get(p.pid) === p.born) owned.add(p.pid);
  for (let size = -1; size !== owned.size;) {
    size = owned.size;
    for (const p of table) if (owned.has(p.parent)) owned.add(p.pid);
  }
  return table.filter(p => p.pid !== ps.pid && owned.has(p.pid) && !p.state.includes("Z"));
}

export function birthStamp(pid: number): string | null {
  const ps = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", env: { ...process.env, LC_ALL: "C" },
  });
  return ps.status === 0 ? ps.stdout.trim().split(/\s+/).join(" ") : null;
}

// An independent, recorded member preserves session identity if the worker and
// engine both die before the controller has observed their helpers.
export async function witnessSession(leader: number): Promise<void> {
  while (true) {
    try { process.kill(leader, 0); }
    catch { break; }
    await Bun.sleep(250);
  }
  while (attemptProcesses(leader, []).some(member => member.pid !== process.pid)) await Bun.sleep(250);
}

// Keep a trusted session leader until all same-session helpers exit. A timeout
// can still identify the group after a short-lived test runner exits first.
export async function superviseGate(cwd: string, argv: string[]): Promise<number> {
  if ((await Bun.stdin.text()) !== "ready\n") return 1;
  if (argv[0] !== "/usr/bin/sandbox-exec") throw new Error("missing gate sandbox");
  const command = Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const code = await command.exited;
  while (attemptProcesses(process.pid, []).some(member => member.pid !== process.pid)) await Bun.sleep(100);
  return code;
}
