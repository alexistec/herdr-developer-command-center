// Flutter sessions as launchd jobs of the user (M4.3). Shared by supervisor.mjs and flutterctl.mjs
// (the panel asks them; it never runs launchctl itself).
//
// Why launchd: macOS ends an app's whole resource coalition on Force Quit, and every process the
// app starts (setsid or not) stays in it. A job of the user's own launchd domain (gui/<uid>) gets a
// coalition of its own, so a session outlives Herdr, its panels and agents. Verified in M4.3.
//
// One job per session, label dev.herdr.flutter.<sid>, plist <base>/jobs/<label>.plist (0600, in a
// 0700 folder, never in ~/Library/LaunchAgents: nothing loads at login). RunAtLoad starts it when
// it is bootstrapped, never again; KeepAlive=false: launchd never restarts it.
//
// Identity: launchd (by label) says whether the job runs and its pid; the process table says
// which process is a supervisor of this session (by command line). A pid read from state.json is
// never enough by itself. When either cannot be asked (a sandbox), the answer is "unknown": a
// session is never called ended unless it is known to be.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export const LABEL_PREFIX = "dev.herdr.flutter.";
export const EXIT_TIMEOUT_S = 20; // the supervisor's own stop takes at most 18 s (10 + 5 + 3)
export const TERMINAL = new Set(["stopped", "ended", "failed"]);
export const SYSTEM_REASON = "Ended by a macOS restart, shutdown or logout";
const SIDRE = /^[0-9a-f]{8}$/;

export const labelOf = (sid) => `${LABEL_PREFIX}${sid}`;
export const jobsDir = (base) => `${base}/jobs`;
export const plistOf = (base, sid) => `${jobsDir(base)}/${labelOf(sid)}.plist`;
export const errOf = (base, sid) => `${jobsDir(base)}/${labelOf(sid)}.err`;
export const domain = () => `gui/${process.getuid()}`;

/** launchctl, without a shell: {code, out}. */
export function launchctl(args, timeout = 8000) {
  try { return { code: 0, out: execFileSync("launchctl", args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] }) }; }
  catch (e) { return { code: typeof e.status === "number" ? e.status : -1, out: `${e.stdout ?? ""}${e.stderr ?? ""}`, error: e.code ?? null }; }
}

/** Every job of this domain with our prefix: Map(label -> {pid|null, status}). null: cannot be known. */
export function listJobs() {
  const r = launchctl(["list"]);
  if (r.code !== 0) return null;
  const jobs = new Map();
  for (const line of r.out.split("\n")) {
    const [pid, status, label] = line.split("\t");
    if (label?.startsWith(LABEL_PREFIX) && SIDRE.test(label.slice(LABEL_PREFIX.length))) jobs.set(label, { pid: /^\d+$/.test(pid) ? Number(pid) : null, status: status ?? null });
  }
  return jobs;
}

/** One job in detail. {loaded:false}; or {loaded, running, pid, path, runs, lastExit}; null when unknown. */
export function jobDetail(sid) {
  const r = launchctl(["print", `${domain()}/${labelOf(sid)}`]);
  if (r.code === 113 || /Could not find service/.test(r.out)) return { loaded: false };
  if (r.code !== 0) return null;
  const g = (re) => re.exec(r.out)?.[1] ?? null;
  const pid = Number(g(/\n\tpid = (\d+)/)) || null;
  return { loaded: true, running: g(/\n\tstate = (\S+)/) === "running" && pid !== null, pid, path: g(/\n\tpath = ([^\n]+)/), runs: Number(g(/\n\truns = (\d+)/)) || 0, lastExit: g(/last exit code = ([^\n]+)/) };
}

/** The process table: [{pid, ppid, command}], or null when it cannot be read (a sandbox). */
export function processTable() {
  let out;
  try { out = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 16 << 20, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return null; }
  const rows = [];
  for (const line of out.split("\n")) { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line); if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }); }
  return rows;
}

/** The ways a runs folder may be written on a command line: as given, and resolved. */
export function baseNames(base) { const n = new Set([base]); try { n.add(realpathSync(base)); } catch { /* not there yet */ } return [...n]; }

/** Supervisors of this session (its own process, not a --launch/--cleanup/--spawn helper), by command line. */
export function supervisorsOf(sid, base, table) {
  const bases = baseNames(base);
  return table.filter((p) => p.command.includes("/supervisor.mjs ") && p.command.includes(` --sid ${sid} `) && bases.some((b) => p.command.includes(` --base ${b} `))
    && !/ --(launch|spawn|cleanup|reconcile|retire)( |$)/.test(p.command)).map((p) => p.pid);
}

/** When this Mac last started (ms), or null. */
export function bootMs() {
  try { const m = /sec = (\d+)/.exec(execFileSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8" })); return m ? Number(m[1]) * 1000 : null; }
  catch { return null; }
}

/** Everything classify needs, read once. */
export function snapshot() { return { jobs: listJobs(), table: processTable(), boot: bootMs() }; }

/**
 * What a session is. kind:
 *   running        launchd runs its job and that pid is this session's supervisor
 *   inconsistent   launchd and the process table disagree: alive, never cleaned up
 *   legacy         a supervisor started by setsid (before M4.3) runs it
 *   crashed        its job is registered but not running, the session had not ended: supervisor died
 *   system         it ended with a restart, shutdown or logout of macOS
 *   lost           not ended, nothing runs it and no job (removed by hand, or an older supervisor died)
 *   finished       ended (stopped, ended, failed)
 *   unknown        launchd or the process table cannot be asked: alive is null, never "ended"
 * alive: true / false / null. pid: the supervisor, only when both sources agree.
 */
export function classify(sid, base, st, snap) {
  if (!snap.jobs || !snap.table) return { kind: "unknown", alive: null, managedBy: st?.managedBy ?? null, pid: null };
  const job = snap.jobs.get(labelOf(sid)) ?? null;
  const sups = supervisorsOf(sid, base, snap.table);
  if (job?.pid) {
    const ok = sups.length === 1 && sups[0] === job.pid;
    return { kind: ok ? "running" : "inconsistent", alive: true, managedBy: "launchd", pid: ok ? job.pid : null, jobPid: job.pid };
  }
  if (sups.length) return { kind: job ? "inconsistent" : "legacy", alive: true, managedBy: job ? "launchd" : "process", pid: sups.length === 1 ? sups[0] : null };
  const managedBy = job ? "launchd" : st?.managedBy ?? "process";
  if (!st) return { kind: "lost", alive: false, managedBy, pid: null, registered: Boolean(job) };
  if (TERMINAL.has(st.phase)) {
    // A launchd job gets SIGTERM from macOS when it restarts, shuts down or logs out. A session started
    // before M4.3 (setsid) also got it from a Force Quit of Herdr: its reason is left as it was.
    const bySystem = st.endedBy === "system" || (st.managedBy === "launchd" && st.reason === "SIGTERM received" && snap.boot !== null && (st.at ?? 0) < snap.boot);
    return { kind: bySystem ? "system" : "finished", alive: false, managedBy, pid: null, registered: Boolean(job) };
  }
  if (job) return { kind: "crashed", alive: false, managedBy, pid: null, registered: true };
  if (snap.boot !== null && (st.startedAt ?? Infinity) < snap.boot) return { kind: "system", alive: false, managedBy, pid: null, registered: false };
  return { kind: "lost", alive: false, managedBy, pid: null, registered: false };
}

// --- the job's environment: named variables only ---------------------------------------------------

const PASS = new Set(["HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "PUB_CACHE", "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME",
  "GEM_HOME", "GEM_PATH", "RBENV_ROOT", "CP_HOME_DIR", "DEVELOPER_DIR", "FLUTTER_STORAGE_BASE_URL", "PUB_HOSTED_URL"]);
const PASS_PREFIX = ["LC_", "FAKE_FLUTTER", "FLUTTER_SUPERVISOR_"]; // locale; and the tests' fake SDK and bounds (they change nothing else)
const SECRET = /TOKEN|SECRET|PASSW|PASS$|KEY|AUTH|CREDENTIAL|COOKIE|SESSION/i;
const okDir = (d) => typeof d === "string" && d.startsWith("/") && !d.includes(":") && !/(^|\/)\.\.(\/|$)/.test(d) && (() => { try { return statSync(d).isDirectory(); } catch { return false; } })();

/**
 * The variables a session's job gets: a fixed list, never one that looks like a secret, and a PATH of
 * the node and SDK used, the tools found, then the caller's own absolute folders, then the system's.
 * Nothing global changes: this is the job's own environment.
 */
export function jobEnv(env, { node, sdk, tools = [] }) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || v.length > 4096 || /[\u0000-\u001f]/.test(v) || SECRET.test(k) || !/^[A-Z_][A-Z0-9_]*$/.test(k)) continue;
    if (PASS.has(k) || PASS_PREFIX.some((p) => k.startsWith(p))) out[k] = v;
  }
  const dirs = [path.dirname(node), `${sdk}/bin`, ...tools.filter(Boolean).map((t) => path.dirname(t)), ...String(env.PATH ?? "").split(":"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  out.PATH = [...new Set(dirs.filter(okDir))].join(":");
  return out;
}

// --- the plist --------------------------------------------------------------------------------------

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const str = (s) => { if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(String(s))) throw new Error("a value has control characters"); return `<string>${xml(s)}</string>`; };

/** The job's plist: no shell, absolute program, RunAtLoad only at bootstrap, never kept alive. */
export function plistXml({ label, program, cwd, env, log }) {
  if (!label.startsWith(LABEL_PREFIX) || !program.every((a) => typeof a === "string") || !program[0].startsWith("/")) throw new Error("bad job");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${str(label)}
<key>ProgramArguments</key><array>${program.map(str).join("")}</array>
<key>WorkingDirectory</key>${str(cwd)}
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${xml(k)}</key>${str(v)}`).join("")}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
<key>ProcessType</key><string>Interactive</string>
<key>ExitTimeOut</key><integer>${EXIT_TIMEOUT_S}</integer>
<key>Umask</key><integer>63</integer>
<key>StandardInPath</key><string>/dev/null</string>
<key>StandardOutPath</key>${str(log)}
<key>StandardErrorPath</key>${str(log)}
</dict></plist>
`;
}

/** The jobs folder: ours, 0700, not a link (true also when it does not exist yet). */
export function jobsFolderOk(base) {
  const s = lstatSync(jobsDir(base), { throwIfNoEntry: false });
  return !s || (s.isDirectory() && !s.isSymbolicLink() && s.uid === process.getuid() && !(s.mode & 0o077));
}
