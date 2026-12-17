// Managed Metro (M5.3): one launchd job of the user per session. Adapted from Flutter's jobs.mjs (M4.3),
// which is not changed and not shared: label dev.herdr.metro.<sid>, plist <base>/jobs/<label>.plist
// (0600, in a 0700 folder, never in ~/Library/LaunchAgents: nothing loads at login). RunAtLoad starts
// it when bootstrapped, never again; KeepAlive=false: launchd never restarts it. Its own coalition:
// a Force Quit of Herdr leaves it running.
//
// Identity is never one fact: launchd (by label) gives the job's pid; the process table must show that
// pid running this supervisor with this --sid and --base, started at the time state.json recorded.
// When launchd or ps cannot be asked the answer is "unknown", never "ended".
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export const LABEL_PREFIX = "dev.herdr.metro.";
export const EXIT_TIMEOUT_S = 20; // the supervisor's own stop takes at most 12 s (5 + 5 + 2)
export const TERMINAL = new Set(["stopped", "ended", "failed"]);
export const SYSTEM_REASON = "Ended by a macOS restart, shutdown or logout";
export const SID = /^[0-9a-f]{8}$/;

export const labelOf = (sid) => `${LABEL_PREFIX}${sid}`;
export const jobsDir = (base) => `${base}/jobs`;
export const plistOf = (base, sid) => `${jobsDir(base)}/${labelOf(sid)}.plist`;
export const errOf = (base, sid) => `${jobsDir(base)}/${labelOf(sid)}.err`;
export const domain = () => `gui/${process.getuid()}`;

/** launchctl (absolute, no shell): {code, out}. */
export function launchctl(args, timeout = 8000) {
  try { return { code: 0, out: execFileSync("/bin/launchctl", args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] }) }; }
  catch (e) { return { code: typeof e.status === "number" ? e.status : -1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` }; }
}

/** Our jobs: Map(label -> {pid|null, status}); null when launchd cannot be asked. */
export function listJobs() {
  const r = launchctl(["list"]);
  if (r.code !== 0) return null;
  const jobs = new Map();
  for (const line of r.out.split("\n")) {
    const [pid, status, label] = line.split("\t");
    if (label?.startsWith(LABEL_PREFIX) && SID.test(label.slice(LABEL_PREFIX.length))) jobs.set(label, { pid: /^\d+$/.test(pid) ? Number(pid) : null, status: status ?? null });
  }
  return jobs;
}

/** One job: {loaded:false} | {loaded, running, pid, path, runs, lastExit} | null (unknown). */
export function jobDetail(sid) {
  const r = launchctl(["print", `${domain()}/${labelOf(sid)}`]);
  if (r.code === 113 || /Could not find service/.test(r.out)) return { loaded: false };
  if (r.code !== 0) return null;
  const g = (re) => re.exec(r.out)?.[1] ?? null;
  const pid = Number(g(/\n\tpid = (\d+)/)) || null;
  return { loaded: true, running: g(/\n\tstate = (\S+)/) === "running" && pid !== null, pid, path: g(/\n\tpath = ([^\n]+)/), runs: Number(g(/\n\truns = (\d+)/)) || 0, lastExit: g(/last exit code = ([^\n]+)/) };
}

/**
 * The environment of a `ps` call that prints `lstart`: the C locale (e.g. "Wed Dec 16 20:24:42 2026"),
 * whatever the user's (a day-first locale prints "Wed 16 Dec …", which parseTable would not read).
 * Only that call's environment; nothing global changes.
 */
export const psEnv = () => ({ ...process.env, LC_ALL: "C" });

/** The process table with start times and groups: [{pid, ppid, pgid, start, command}] or null. */
export function processTable() {
  let out;
  try { out = execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,pgid=,lstart=,command="], { encoding: "utf8", maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "ignore"], env: psEnv() }); }
  catch { return null; }
  return parseTable(out);
}
export function parseTable(out) {
  const rows = [];
  for (const line of String(out).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: m[4].replace(/\s+/g, " "), command: m[5] });
  }
  return rows;
}

export function baseNames(base) { const n = new Set([base]); try { n.add(realpathSync(base)); } catch { /* not yet */ } return [...n]; }

/** Supervisors of this session (not a --launch/--stop/--list helper), by command line. */
export function supervisorsOf(sid, base, table) {
  const bases = baseNames(base);
  return table.filter((p) => p.command.includes("/metro-supervisor.mjs ") && p.command.includes(` --sid ${sid} `) && bases.some((b) => p.command.includes(` --base ${b} `))
    && / --managed launchd( |$)/.test(p.command)).map((p) => p.pid);
}

/** The Metro process this session started, only if every recorded fact still holds:
 *  pid, start time, own process group, the command (its node + its CLI + start) and its parent. */
export function metroOf(st, table, { orphanOk = false } = {}) {
  if (!st?.metro?.pid || !table) return null;
  const p = table.find((r) => r.pid === st.metro.pid);
  if (!p || p.start !== st.metro.start || p.pgid !== st.metro.pid) return null;
  if (!p.command.startsWith(`${st.metro.node} ${st.metro.cli} start`)) return null;
  const parentOk = p.ppid === st.supervisor?.pid || (orphanOk && p.ppid === 1);
  return parentOk ? p : null;
}

export function bootMs() {
  try { const m = /sec = (\d+)/.exec(execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8" })); return m ? Number(m[1]) * 1000 : null; }
  catch { return null; }
}
export function snapshot() { return { jobs: listJobs(), table: processTable(), boot: bootMs() }; }

/**
 * kind:
 *   running       launchd runs the job, that pid is this session's supervisor, started when recorded
 *   inconsistent  launchd and the process table disagree (or the start time differs: pid reused)
 *   crashed       job registered but not running and the session had not ended
 *   orphan        nothing supervises it but its own Metro still runs (verified): only a person's Stop ends it
 *   system        ended by a macOS restart, shutdown or logout
 *   lost          not ended, nothing runs it, no job
 *   finished      stopped, ended or failed
 *   unknown       launchd or ps cannot be asked: alive null
 */
export function classify(sid, base, st, snap) {
  if (!snap.jobs || !snap.table) return { kind: "unknown", alive: null, pid: null };
  const job = snap.jobs.get(labelOf(sid)) ?? null;
  const sups = supervisorsOf(sid, base, snap.table);
  const startOk = (pid) => !st?.supervisor?.start || snap.table.find((r) => r.pid === pid)?.start === st.supervisor.start;
  if (job?.pid) {
    const ok = sups.length === 1 && sups[0] === job.pid && startOk(job.pid);
    return { kind: ok ? "running" : "inconsistent", alive: true, pid: ok ? job.pid : null, jobPid: job.pid, registered: true };
  }
  if (sups.length) return { kind: "inconsistent", alive: true, pid: null, registered: Boolean(job) };
  const orphan = st && !TERMINAL.has(st.phase) ? metroOf(st, snap.table, { orphanOk: true }) : null;
  if (orphan) return { kind: "orphan", alive: true, pid: null, metroPid: orphan.pid, registered: Boolean(job) };
  if (!st) return { kind: "lost", alive: false, pid: null, registered: Boolean(job) };
  if (TERMINAL.has(st.phase)) {
    const bySystem = st.endedBy === "system" || (st.reason === "SIGTERM received" && snap.boot !== null && (st.at ?? 0) < snap.boot);
    return { kind: bySystem ? "system" : "finished", alive: false, pid: null, registered: Boolean(job) };
  }
  if (job) return { kind: "crashed", alive: false, pid: null, registered: true };
  if (snap.boot !== null && (st.startedAt ?? Infinity) < snap.boot) return { kind: "system", alive: false, pid: null, registered: false };
  return { kind: "lost", alive: false, pid: null, registered: false };
}

// --- environment: a named list, never secrets -------------------------------------------------------
const PASS = new Set(["HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME", "DEVELOPER_DIR", "WATCHMAN_SOCK"]);
const PASS_PREFIX = ["LC_", "FAKE_METRO", "RN_SUPERVISOR_"]; // locale; the tests' fake Metro and bounds
const SECRET = /TOKEN|SECRET|PASSW|PASS$|KEY|AUTH|CREDENTIAL|COOKIE|SESSION/i;
const okDir = (d) => typeof d === "string" && d.startsWith("/") && !d.includes(":") && !/(^|\/)\.\.(\/|$)/.test(d) && (() => { try { return statSync(d).isDirectory(); } catch { return false; } })();

/** The supervisor job's variables. Metro gets these plus its fixed non-interactive switches. */
export function jobEnv(env, { node }) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string" || v.length > 4096 || /[\u0000-\u001f]/.test(v) || SECRET.test(k) || !/^[A-Z_][A-Z0-9_]*$/.test(k)) continue;
    if (PASS.has(k) || PASS_PREFIX.some((p) => k.startsWith(p))) out[k] = v;
  }
  const dirs = [path.dirname(node), ...String(env.PATH ?? "").split(":"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  out.PATH = [...new Set(dirs.filter(okDir))].join(":");
  return out;
}

// --- plist ------------------------------------------------------------------------------------------
const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const str = (s) => { if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(String(s))) throw new Error("a value has control characters"); return `<string>${xml(s)}</string>`; };

export function plistXml({ label, program, cwd, env, log }) {
  if (!label.startsWith(LABEL_PREFIX) || !SID.test(label.slice(LABEL_PREFIX.length)) || !program.every((a) => typeof a === "string") || !program[0].startsWith("/")) throw new Error("bad job");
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

export function privateDirOk(dir) {
  const s = lstatSync(dir, { throwIfNoEntry: false });
  return !s || (s.isDirectory() && !s.isSymbolicLink() && s.uid === process.getuid() && !(s.mode & 0o077));
}
