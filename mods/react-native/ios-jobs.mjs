// iOS Run Manager (M5.4): one launchd job per native operation (prebuild, pods, build), separate from Metro's
// (dev.herdr.metro.*, unchanged) and from the app on the simulator. Label dev.herdr.ios.<sid>, plist in
// <base>/jobs/ (0600, 0700 folder, never in ~/Library/LaunchAgents), RunAtLoad only when bootstrapped,
// KeepAlive=false: launchd never restarts it. A long build survives the panel and Herdr closing.
// Generic launchd and process helpers are imported, read-only, from metro-jobs.mjs.
import { launchctl, domain, parseTable, processTable, psEnv, jobEnv, privateDirOk } from "./metro-jobs.mjs";

export { launchctl, domain, parseTable, processTable, psEnv, jobEnv, privateDirOk };
export const LABEL_PREFIX = "dev.herdr.ios.";
export const SID = /^[0-9a-f]{8}$/;
export const TERMINAL = new Set(["succeeded", "failed", "cancelled", "ended"]);
export const EXIT_TIMEOUT_S = 30;

export const labelOf = (sid) => `${LABEL_PREFIX}${sid}`;
export const jobsDir = (base) => `${base}/jobs`;
export const plistOf = (base, sid) => `${jobsDir(base)}/${labelOf(sid)}.plist`;
export const errOf = (base, sid) => `${jobsDir(base)}/${labelOf(sid)}.err`;

/** Our jobs: Map(label -> {pid|null}); null when launchd cannot be asked. */
export function listJobs() {
  const r = launchctl(["list"]);
  if (r.code !== 0) return null;
  const jobs = new Map();
  for (const line of r.out.split("\n")) {
    const [pid, , label] = line.split("\t");
    if (label?.startsWith(LABEL_PREFIX) && SID.test(label.slice(LABEL_PREFIX.length))) jobs.set(label, { pid: /^\d+$/.test(pid) ? Number(pid) : null });
  }
  return jobs;
}

/** One job: {loaded:false} | {loaded, running, pid, runs, lastExit} | null (unknown). */
export function jobDetail(sid) {
  const r = launchctl(["print", `${domain()}/${labelOf(sid)}`]);
  if (r.code === 113 || /Could not find service/.test(r.out)) return { loaded: false };
  if (r.code !== 0) return null;
  const g = (re) => re.exec(r.out)?.[1] ?? null;
  const pid = Number(g(/\n\tpid = (\d+)/)) || null;
  return { loaded: true, running: g(/\n\tstate = (\S+)/) === "running" && pid !== null, pid, runs: Number(g(/\n\truns = (\d+)/)) || 0, lastExit: g(/last exit code = ([^\n]+)/) };
}

/**
 * An operation's state as one word. Identity: launchd's pid for the label must be the supervisor
 * recorded in state.json (same pid, same start time, running this file with this --sid).
 *   running · finished (terminal phase) · lost (not terminal, nothing runs it) · unknown
 */
export function classifyOp(sid, base, st, { jobs, table }) {
  if (!jobs || !table) return { kind: "unknown", alive: null };
  const job = jobs.get(labelOf(sid));
  if (st && TERMINAL.has(st.phase)) return { kind: "finished", alive: false, registered: Boolean(job) };
  const sup = st?.supervisor;
  const row = sup ? table.find((p) => p.pid === sup.pid) : null;
  if (job?.pid && row && job.pid === sup.pid && row.start === sup.start && row.command.includes("ios-supervisor.mjs") && row.command.includes(`--sid ${sid}`))
    return { kind: "running", alive: true, pid: sup.pid, registered: true };
  if (!st) return { kind: job ? "starting" : "lost", alive: Boolean(job), registered: Boolean(job) };
  return { kind: "lost", alive: false, registered: Boolean(job) };
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const str = (s) => { if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(String(s))) throw new Error("a value has control characters"); return `<string>${xml(s)}</string>`; };

/** umask: 63 (0077) for Herdr's own folders (build), 18 (0022) for files written into the project (prebuild, pods), as any tool there would. */
export function plistXml({ label, program, cwd, env, log, umask = 63 }) {
  if (![18, 63].includes(umask)) throw new Error("bad umask");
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
<key>Umask</key><integer>${umask}</integer>
<key>StandardInPath</key><string>/dev/null</string>
<key>StandardOutPath</key>${str(log)}
<key>StandardErrorPath</key>${str(log)}
</dict></plist>
`;
}
