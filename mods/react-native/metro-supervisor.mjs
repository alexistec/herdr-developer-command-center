#!/usr/bin/env node
// Managed Metro supervisor (M5.3). One session = one launchd job of the user (metro-jobs.mjs) that owns
// one Metro process for as long as it runs. Modes (one JSON line on stdout each, except the supervisor):
//
//   --plan    --base B --project P --port N   what Start would do, and whether it may: changes nothing
//   --launch  --base B --sid S --project P --port N
//                                             checks again, takes the project and port locks, writes the
//                                             job's private plist and bootstraps it; answers once the
//                                             session exists. Never kills anything to free a port.
//   --managed launchd --base B --sid S --project P --port N
//                                             the supervisor itself (launchd runs it)
//   --list    --base B                        every session: its files, launchd and ps agreeing
//   --stop    --base B --sid S [--orphan]     a person's Stop: only a verified session of this folder;
//                                             graceful (SIGTERM through launchd), forced only for the
//                                             verified Metro group; an orphan only with --orphan
//   --reconcile --base B                      forgets ended jobs; marks sessions a restart ended;
//                                             starts and ends nothing
//
// Session folder <base>/<sid>/ (0700, files 0600): state.json, metro.log (+ metro.log.1), tail.json,
// launchd.err, stop.json (the reason a person gave). Locks <base>/locks/: one per project, one per port.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { SID, labelOf, plistOf, errOf, jobsDir, domain, launchctl, jobDetail, snapshot, classify, jobEnv, plistXml, metroOf, parseTable, psEnv, privateDirOk, TERMINAL, SYSTEM_REASON } from "./metro-jobs.mjs";
import { planMetro, freePorts, portOk, DEFAULT_PORT, metroEnv } from "./metro-plan.mjs";
import { resolveRnContext, nodeIo } from "./discovery.mjs";
import { observe, parseListeners, redactArgs } from "./observer.mjs";

const SELF = new URL(import.meta.url).pathname;
const knob = (name, dflt, min) => Math.max(min, Number(process.env[`RN_SUPERVISOR_${name}`]) || dflt);
const LOG_MAX = knob("LOG_MAX", 2 << 20, 4096), READY_MS = knob("READY_MS", 60000, 1000), POLL_MS = knob("POLL_MS", 500, 50);
const HEALTH_MS = knob("HEALTH_MS", 5000, 100), STOP_MS = knob("STOP_MS", 5000, 200), RATE = knob("RATE", 500, 20);
const TAIL = 300, TAIL_BYTES = 256 << 10, TEXT_MAX = 4000, MISSES = 3;
const io = nodeIo(fsp);

// --- arguments ---------------------------------------------------------------------------------------
function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!/^--[a-z]+$/.test(a)) throw new Error(`unexpected argument ${String(a).slice(0, 40)}`);
    const k = a.slice(2);
    if (["plan", "launch", "list", "stop", "reconcile", "orphan"].includes(k)) { o[k] = true; continue; }
    const v = argv[++i];
    if (typeof v !== "string" || v.length > 1024 || /[\0-\x1f]/.test(v)) throw new Error(`bad value for ${a}`);
    o[k] = v;
  }
  return o;
}
const absOk = (p) => typeof p === "string" && p.startsWith("/") && !/(^|\/)\.\.(\/|$)/.test(p);
function validate(o, { needSid = true, needProject = true } = {}) {
  if (!absOk(o.base)) throw new Error("bad --base");
  if (needSid && !SID.test(o.sid ?? "")) throw new Error("bad --sid");
  if (needProject) {
    if (!absOk(o.project)) throw new Error("bad --project");
    let real; try { real = realpathSync(o.project); } catch { throw new Error("the project folder does not exist"); }
    if (real !== o.project) throw new Error("--project must be a canonical path");
    o.port = o.port === undefined ? DEFAULT_PORT : Number(o.port);
    if (!portOk(o.port)) throw new Error("bad --port");
  }
  return o;
}
function checkBase(base) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  if (!privateDirOk(base)) throw new Error("the runs folder is not a private folder of yours");
}
const say = (v, code = v.ok ? 0 : 1) => { process.stdout.write(`${JSON.stringify(v)}\n`); process.exitCode = code; return v; };
function readJson(p) { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } }
function writeJson(p, v) { const t = `${p}.tmp`; writeFileSync(t, JSON.stringify(v), { mode: 0o600 }); renameSync(t, p); }
const ps1 = (pid) => { try { return parseTable(execFileSync("/bin/ps", ["-ww", "-o", "pid=,ppid=,pgid=,lstart=,command=", "-p", String(pid)], { encoding: "utf8", env: psEnv() }))[0] ?? null; } catch { return null; } };

// --- redaction of log lines ----------------------------------------------------------------------------
export function redactLine(s) {
  return String(s).slice(0, TEXT_MAX)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1‹redacted›@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ‹redacted›")
    .replace(/([?&;\s"']|^)((?:access_|refresh_|id_|api[-_]?|auth[-_]?|session[-_]?)?(?:token|secret|password|passwd|pwd|key|signature|sig))(["']?\s*[=:]\s*["']?)[^\s&"',;]+/gi, "$1$2$3‹redacted›")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, "‹redacted›")
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

// --- locks: one Metro per project, one per port ----------------------------------------------------------
const lockDir = (base) => `${base}/locks`;
const projectLock = (base, project) => `${lockDir(base)}/project-${createHash("sha256").update(project).digest("hex").slice(0, 16)}.json`;
const portLock = (base, port) => `${lockDir(base)}/port-${port}.json`;
/** Take a lock, or say who has it. A lock whose session is known to have ended is taken over. */
function takeLock(base, file, sid, what, snap) {
  mkdirSync(lockDir(base), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try { writeFileSync(file, JSON.stringify({ sid, ...what, at: Date.now() }), { mode: 0o600, flag: "wx" }); return null; }
    catch (e) { if (e.code !== "EEXIST") return `lock: ${e.message}`; }
    const held = readJson(file);
    if (!held || !SID.test(held.sid ?? "")) return "a lock file is unreadable: nothing was started";
    if (held.sid === sid) return null;
    const st = readJson(`${base}/${held.sid}/state.json`);
    // A session still being started has no state yet: its lock is not abandoned (a minute's grace, or its job exists).
    if (!st && (Date.now() - (held.at ?? 0) < 60000 || snap.jobs.has(labelOf(held.sid)))) return `session ${held.sid} is being started`;
    const c = classify(held.sid, base, st, snap);
    if (c.alive !== false) return `session ${held.sid} already ${what.port ? `uses port ${what.port}` : "runs Metro for this project"}${c.alive === null ? " (cannot be verified)" : ""}`;
    rmSync(file, { force: true });
  }
  return "the lock could not be taken";
}
function freeLock(file, sid) { if (readJson(file)?.sid === sid) rmSync(file, { force: true }); }
const lockedPorts = (base) => { try { return readdirSync(lockDir(base)).map((f) => /^port-(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number); } catch { return []; } };

// --- preflight: what runs, and whether it may -----------------------------------------------------------
const execSys = (cmd, a, o = {}) => new Promise((res) => { import("node:child_process").then(({ execFile }) => execFile(cmd, a, { timeout: o.timeout ?? 3000, maxBuffer: 8 << 20 }, (e, so, se) => res({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, stdout: String(so ?? ""), stderr: String(se ?? "") }))); });
async function obsSys() { const { herdrSys } = await import("./observer.mjs"); return herdrSys({ exec: execSys, readTextFile: (f) => fsp.readFile(f, "utf8"), home: process.env.HOME ?? null }); }

async function preflight(o, { herdrPids = new Set() } = {}) {
  const home = process.env.HOME ?? "/";
  const ctx = await resolveRnContext({ home, space: null, focusedCwd: o.project, terminalCwds: [o.project] }, io);
  const p = ctx.project;
  if (!p || p.dir !== o.project) return { ok: false, reason: "not-an-app", detail: ctx.reason };
  const plan = await planMetro(p, { port: o.port }, io);
  if (!plan.ok) return { ...plan, project: summary(p) };
  const sys = await obsSys();
  const obs = await observe({ project: p, hints: [{ port: o.port, source: "chosen" }], herdrPids }, sys);
  if (obs.state === "unknown") return { ok: false, reason: "listeners-unavailable", detail: "local listeners cannot be listed: nothing was started", plan, project: summary(p) };
  const listening = parseListeners(await sys.listeners()).map((l) => l.port);
  const ext = obs.servers.find((s) => s.compatibility === "match" && s.ownership !== "herdr");
  if (ext) return { ok: false, reason: "external-compatible", detail: `a Metro server of this project already runs on port ${ext.port} (pid ${ext.pid}), outside Herdr: use it (read-only); it is never stopped by Herdr`, plan, project: summary(p), port: ext.port };
  const onPort = listening.includes(o.port) ? obs.servers.find((s) => s.port === o.port) ?? { port: o.port, status: "unknown" } : null;
  if (onPort) {
    const who = onPort.ownership === "herdr" ? "a Metro managed by Herdr" : onPort.compatibility === "other" ? `Metro of another project (${onPort.headerRoot ?? "?"})` : onPort.status === "running" ? "a Metro server of unknown project" : `a process that is not Metro (${onPort.command ?? "unknown"})`;
    return { ok: false, reason: "port-in-use", detail: `port ${o.port} is used by ${who}: choose another port; nothing is stopped to free it`, suggestions: freePorts(listening, lockedPorts(o.base)), plan, project: summary(p) };
  }
  return { ok: true, plan, project: summary(p), observation: obs.state };
}
const summary = (p) => ({ dir: p.dir, name: p.name, framework: p.framework, runtime: p.runtime, versions: Object.fromEntries(Object.entries(p.versions ?? {}).map(([k, v]) => [k, v?.installed ?? null])) });

// --- --plan ---------------------------------------------------------------------------------------------
async function planCmd(o) {
  validate(o, { needSid: false });
  if (existsSync(o.base) && !privateDirOk(o.base)) throw new Error("the runs folder is not a private folder of yours"); // read only: never created here
  const r = await preflight(o, { herdrPids: herdrPids(o.base) });
  return say(r.ok ? { ok: true, plan: show(r.plan), project: r.project } : r, 0);
}
const show = (plan) => plan && ({ strategy: plan.strategy, cwd: plan.cwd, command: ["node", plan.cli, ...plan.args].join(" "), host: plan.host, port: plan.port, env: [...Object.entries(plan.env).map(([k, v]) => `${k}=${v}`), ...(plan.unset ?? []).map((k) => `(no ${k})`)], versions: plan.versions, checks: plan.checks });

// --- --launch -------------------------------------------------------------------------------------------
const ended = (d) => Boolean(d?.loaded && !d.running && d.runs > 0 && d.lastExit && !/never exited/.test(d.lastExit));
async function launchCmd(o) {
  validate(o);
  checkBase(o.base);
  const no = (reason, detail = null, more = {}) => say({ ok: false, sid: o.sid, reason, detail, ...more }, 1);
  if (existsSync(`${o.base}/${o.sid}`)) return no("sid-used", "this session id is already used");
  const j = jobDetail(o.sid);
  if (j === null) return no("launchd-unavailable", "launchd could not be asked: nothing was started");
  if (j.loaded) return no("job-exists", `the launchd job ${labelOf(o.sid)} already exists`);
  const snap = snapshot();
  if (!snap.jobs || !snap.table) return no("launchd-unavailable", "launchd or the process table cannot be read: nothing was started");
  // Locks first (two Starts at once: the second one stops here), then the checks.
  const pl = projectLock(o.base, o.project), po = portLock(o.base, o.port);
  const busy = takeLock(o.base, pl, o.sid, { project: o.project }, snap);
  if (busy) return no("already-managed", busy);
  const busyPort = takeLock(o.base, po, o.sid, { port: o.port }, snap);
  if (busyPort) { freeLock(pl, o.sid); return no("port-locked", busyPort, { suggestions: freePorts([], lockedPorts(o.base)) }); }
  const release = () => { freeLock(pl, o.sid); freeLock(po, o.sid); };
  let pre;
  try { pre = await preflight(o, { herdrPids: herdrPids(o.base) }); } catch (e) { release(); return no("preflight-failed", String(e.message).slice(0, 200)); }
  if (!pre.ok) { release(); return say({ ...pre, plan: show(pre.plan), sid: o.sid }, 1); }
  const dir = jobsDir(o.base);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!privateDirOk(dir)) { release(); return no("jobs-folder", "the jobs folder is not a private folder of yours"); }
  const plist = plistOf(o.base, o.sid), log = errOf(o.base, o.sid);
  const env = jobEnv(process.env, { node: process.execPath });
  const program = [process.execPath, SELF, "--managed", "launchd", "--base", o.base, "--sid", o.sid, "--project", o.project, "--port", String(o.port)];
  try { writeFileSync(plist, plistXml({ label: labelOf(o.sid), program, cwd: o.base, env, log }), { mode: 0o600, flag: "wx" }); }
  catch (e) { release(); return no("job-file", e.code === "EEXIST" ? "this session's job file already exists" : e.message); }
  rmSync(log, { force: true }); writeFileSync(log, "", { mode: 0o600, flag: "wx" });
  const r = launchctl(["bootstrap", domain(), plist]);
  if (r.code !== 0) { rmSync(plist, { force: true }); rmSync(log, { force: true }); release(); return no("launchd-refused", `launchd refused the job (${r.code})`); }
  const until = Date.now() + 8000;
  while (Date.now() < until && !existsSync(`${o.base}/${o.sid}/state.json`) && !ended(jobDetail(o.sid))) execFileSync("/bin/sleep", ["0.1"]);
  if (existsSync(`${o.base}/${o.sid}/state.json`)) return say({ ok: true, sid: o.sid, label: labelOf(o.sid), plan: show(pre.plan) });
  const d = jobDetail(o.sid);
  if (!ended(d)) return say({ ok: true, sid: o.sid, label: labelOf(o.sid), plan: show(pre.plan), slow: true });
  let why = ""; try { why = redactLine(readFileSync(log, "utf8").trim().split("\n").slice(-1)[0] ?? "").slice(0, 300); } catch { /* none */ }
  launchctl(["bootout", `${domain()}/${labelOf(o.sid)}`]);
  rmSync(plist, { force: true }); rmSync(log, { force: true }); release();
  return no("job-ended", `the job ended before the session started${why ? `: ${why}` : ""}`);
}

// --- --list ---------------------------------------------------------------------------------------------
function sessions(base) {
  let names = [];
  try { names = readdirSync(base).filter((n) => SID.test(n)); } catch { /* none */ }
  return names.map((sid) => ({ sid, st: readJson(`${base}/${sid}/state.json`) })).filter((x) => x.st?.sid === x.sid);
}
/** Pids of the verified Metro groups of running sessions: the observer calls these "herdr". */
function herdrPids(base, snap = snapshot()) {
  const out = new Set();
  if (!snap.table) return out;
  for (const { sid, st } of sessions(base)) {
    const c = classify(sid, base, st, snap);
    const m = c.kind === "running" ? metroOf(st, snap.table) : c.kind === "orphan" ? metroOf(st, snap.table, { orphanOk: true }) : null;
    if (m) for (const r of snap.table) if (r.pgid === m.pid) out.add(r.pid);
  }
  return out;
}
function listCmd(o) {
  validate(o, { needSid: false, needProject: false });
  if (!existsSync(o.base)) return say({ ok: true, sessions: [] });
  const snap = snapshot();
  const list = sessions(o.base).map(({ sid, st }) => {
    const c = classify(sid, o.base, st, snap);
    const m = snap.table ? (c.kind === "running" ? metroOf(st, snap.table) : c.kind === "orphan" ? metroOf(st, snap.table, { orphanOk: true }) : null) : null;
    return { sid, kind: c.kind, alive: c.alive, phase: st.phase, project: st.project, port: st.port, host: st.host, strategy: st.strategy, startedAt: st.startedAt, at: st.at, readyAt: st.readyAt ?? null,
      reason: st.reason ?? null, exposure: st.exposure ?? null, forced: st.forced ?? false, seq: st.seq ?? 0, versions: st.versions ?? null,
      metroPids: m ? snap.table.filter((r) => r.pgid === m.pid).map((r) => r.pid) : [] };
  }).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  return say({ ok: true, unknown: !snap.jobs || !snap.table, sessions: list });
}

// --- --stop: a person's Stop, verified ------------------------------------------------------------------
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
const wait = (f, ms) => { const t = Date.now() + ms; while (Date.now() < t) { if (f()) return true; execFileSync("/bin/sleep", ["0.1"]); } return f(); };
function stopCmd(o) {
  validate(o, { needProject: false });
  const run = `${o.base}/${o.sid}`, st = readJson(`${run}/state.json`);
  const no = (reason, detail) => say({ ok: false, sid: o.sid, reason, detail }, 1);
  if (!st || st.sid !== o.sid) return no("unknown-session", "no such session in this folder");
  const snap = snapshot();
  const c = classify(o.sid, o.base, st, snap);
  if (c.kind === "unknown") return no("unverifiable", "launchd or the process table cannot be read: nothing was stopped");
  if (c.kind === "inconsistent") return no("unverifiable", "launchd and the process table disagree about this session (or its pid was reused): nothing was stopped");
  if (c.kind === "orphan") {
    if (!o.orphan) return no("orphan", "its supervisor has stopped but its Metro still runs: confirm Stop of the orphaned Metro");
    const m = metroOf(st, snap.table, { orphanOk: true });
    if (!m) return no("unverifiable", "the Metro process no longer matches this session: nothing was stopped");
    try { process.kill(-m.pid, "SIGTERM"); } catch { /* gone */ }
    let forced = false;
    if (!wait(() => !groupAlive(m.pid), STOP_MS)) {
      const again = ps1(m.pid);
      if (again && again.start === st.metro.start && again.pgid === m.pid) { try { process.kill(-m.pid, "SIGKILL"); forced = true; } catch { /* gone */ } }
    }
    writeJson(`${run}/state.json`, { ...st, phase: "stopped", reason: "Stopped from the React Native panel (its supervisor had stopped)", forced, at: Date.now() });
    freeLock(projectLock(o.base, st.project), o.sid); freeLock(portLock(o.base, st.port), o.sid);
    if (c.registered) launchctl(["bootout", `${domain()}/${labelOf(o.sid)}`]);
    rmSync(plistOf(o.base, o.sid), { force: true }); rmSync(errOf(o.base, o.sid), { force: true });
    return say({ ok: true, sid: o.sid, was: "orphan", forced });
  }
  if (c.kind !== "running") return say({ ok: true, sid: o.sid, was: c.kind, note: "nothing runs this session" });
  // Graceful: the reason, then SIGTERM through launchd to the verified supervisor.
  writeJson(`${run}/stop.json`, { reason: "Stopped from the React Native panel", at: Date.now() });
  launchctl(["kill", "SIGTERM", `${domain()}/${labelOf(o.sid)}`]);
  const gone = () => { const d = jobDetail(o.sid); return d !== null && (!d.loaded || !d.running); };
  if (wait(gone, STOP_MS * 2 + 3000)) return say({ ok: true, sid: o.sid, was: "running", forced: false });
  // Forced: only the Metro group this session verifiably started, then launchd ends the job.
  const now = snapshot();
  const m = now.table ? metroOf(st, now.table) : null;
  let killed = false;
  if (m) { try { process.kill(-m.pid, "SIGKILL"); killed = true; } catch { /* gone */ } }
  launchctl(["bootout", `${domain()}/${labelOf(o.sid)}`], 30000);
  const after = readJson(`${run}/state.json`);
  if (after && !TERMINAL.has(after.phase)) writeJson(`${run}/state.json`, { ...after, phase: "stopped", reason: "Stopped from the React Native panel (forced: the supervisor did not end in time)", forced: true, at: Date.now() });
  freeLock(projectLock(o.base, st.project), o.sid); freeLock(portLock(o.base, st.port), o.sid);
  rmSync(plistOf(o.base, o.sid), { force: true }); rmSync(errOf(o.base, o.sid), { force: true });
  return say({ ok: true, sid: o.sid, was: "running", forced: true, killedMetro: killed });
}

// --- --reconcile ----------------------------------------------------------------------------------------
function reconcileCmd(o) {
  validate(o, { needSid: false, needProject: false });
  if (!existsSync(o.base)) return say({ ok: true, result: { forgotten: [], markedSystem: [] } });
  const snap = snapshot();
  if (!snap.jobs || !snap.table) return say({ ok: false, reason: "unverifiable", detail: "launchd or the process table cannot be read here: nothing was changed" }, 2);
  const res = { forgotten: [], markedSystem: [], freedLocks: [] };
  for (const { sid, st } of sessions(o.base)) {
    const c = classify(sid, o.base, st, snap);
    if (c.kind === "system" && st.endedBy !== "system") {
      writeJson(`${o.base}/${sid}/state.json`, { ...st, phase: TERMINAL.has(st.phase) ? st.phase : "ended", endedBy: "system", reason: SYSTEM_REASON, reasonBefore: st.reason ?? null, at: Date.now() });
      res.markedSystem.push(sid);
    }
    if (["finished", "system"].includes(c.kind)) {
      if (c.registered) { launchctl(["bootout", `${domain()}/${labelOf(sid)}`]); res.forgotten.push(sid); }
      rmSync(plistOf(o.base, sid), { force: true }); rmSync(errOf(o.base, sid), { force: true });
      for (const f of [projectLock(o.base, st.project), portLock(o.base, st.port)]) if (readJson(f)?.sid === sid) { rmSync(f, { force: true }); res.freedLocks.push(path.basename(f)); }
    }
  }
  return say({ ok: true, result: res });
}

// --- the supervisor ---------------------------------------------------------------------------------------
async function supervise(o) {
  validate(o);
  checkBase(o.base);
  const run = `${o.base}/${o.sid}`;
  mkdirSync(run, { mode: 0o700 });
  const me = ps1(process.pid);
  let st = { v: 1, sid: o.sid, phase: "starting", project: o.project, projectName: path.basename(o.project), port: o.port, host: null, strategy: null, versions: null,
    supervisor: { pid: process.pid, start: me?.start ?? null }, metro: null, label: labelOf(o.sid), startedAt: Date.now(), at: Date.now(), readyAt: null, reason: null, exposure: null, forced: false,
    seq: 0, counts: { lines: 0, dropped: 0, stderr: 0 } };
  const save = () => { st.at = Date.now(); writeJson(`${run}/state.json`, st); };
  // Logs: the whole text (2 files of LOG_MAX at most) and a tail for the panel. Every line redacted.
  const tail = [];
  let tailDirty = false, rate = { at: 0, n: 0, dropped: 0 };
  const logFile = `${run}/metro.log`;
  const writeLog = (line) => {
    try { if (statSync(logFile, { throwIfNoEntry: false })?.size > LOG_MAX) renameSync(logFile, `${logFile}.1`); } catch { /* first */ }
    appendFileSync(logFile, line, { mode: 0o600 });
  };
  const entry = (stream, text) => {
    const now = Date.now();
    if (stream !== "herdr") {
      if (now - rate.at >= 1000) { if (rate.dropped) { const d = rate.dropped; rate.dropped = 0; entry("herdr", `${d} lines were not kept (more than ${RATE} a second)`); } rate = { at: now, n: 0, dropped: 0 }; }
      if (++rate.n > RATE) { rate.dropped++; st.counts.dropped++; return; }
    }
    const e = { seq: ++st.seq, t: now, stream, text: redactLine(text) };
    if (stream === "stderr") st.counts.stderr++;
    st.counts.lines++;
    tail.push(e); while (tail.length > TAIL) tail.shift();
    writeLog(`${new Date(now).toISOString()} ${stream.padEnd(6)} ${e.text}\n`);
    tailDirty = true;
  };
  const flushTail = () => {
    if (!tailDirty) return; tailDirty = false;
    let es = tail.slice(); while (es.length > 1 && JSON.stringify(es).length > TAIL_BYTES) es = es.slice(Math.ceil(es.length / 4));
    writeJson(`${run}/tail.json`, { sid: o.sid, seq: st.seq, entries: es });
  };
  const event = (text) => { entry("herdr", text); flushTail(); save(); };
  save();

  const ctx = await resolveRnContext({ home: process.env.HOME ?? "/", space: null, focusedCwd: o.project, terminalCwds: [o.project] }, io).catch(() => null);
  const plan = ctx?.project?.dir === o.project ? await planMetro(ctx.project, { port: o.port }, io) : { ok: false, reason: "not-an-app" };
  let finishing = false;
  const finish = (phase, reason) => {
    if (finishing) return; finishing = true;
    st.phase = phase; st.reason = reason; st.metro = st.metro ? { ...st.metro, ended: true } : null;
    event(`${phase}: ${reason}`);
    freeLock(projectLock(o.base, o.project), o.sid); freeLock(portLock(o.base, o.port), o.sid);
    retireSelf(o);
    setTimeout(() => process.exit(phase === "failed" ? 1 : 0), 50);
  };
  if (!plan.ok) return finish("failed", `${plan.reason}${plan.detail ? `: ${typeof plan.detail === "string" ? plan.detail : JSON.stringify(plan.detail)}` : ""}`);
  st.strategy = plan.strategy; st.host = plan.host; st.versions = plan.versions;
  event(`Starting Metro (${plan.strategy}) on ${plan.host}:${plan.port}: node ${redactArgs([plan.cli, ...plan.args].join(" "), process.env.HOME)}`);

  const child = spawn(process.execPath, [plan.cli, ...plan.args], { cwd: plan.cwd, env: metroEnv(process.env, plan), detached: true, stdio: ["ignore", "pipe", "pipe"] });
  if (!child.pid) return finish("failed", "Metro could not be started");
  const cps = ps1(child.pid);
  st.metro = { pid: child.pid, start: cps?.start ?? null, node: process.execPath, cli: plan.cli };
  save();
  for (const [stream, src] of [["stdout", child.stdout], ["stderr", child.stderr]]) {
    let buf = "";
    src.setEncoding("utf8");
    src.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { entry(stream, buf.slice(0, i)); buf = buf.slice(i + 1); } if (buf.length > TEXT_MAX) { entry(stream, buf); buf = ""; } });
    src.on("end", () => { if (buf) entry(stream, buf); });
  }
  const tailTimer = setInterval(() => { flushTail(); }, 300);

  let stopping = null, misses = 0, forced = false;
  const stopMetro = (why, phase = "stopped") => {
    if (stopping || finishing) return; // finishing: launchd's bootout of this very job sends SIGTERM
    stopping = { why, phase };
    st.phase = "stopping"; event(`Stopping Metro: ${why}`);
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        const now = ps1(child.pid);
        if (now && now.start === st.metro.start && now.pgid === child.pid) { forced = true; st.forced = true; event("Metro did not end within the time limit: forced"); try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }
      }
    }, STOP_MS).unref();
  };
  process.on("SIGTERM", () => { const r = readJson(`${run}/stop.json`); stopMetro(r?.reason ?? "SIGTERM received"); });
  process.on("SIGINT", () => stopMetro("SIGINT received"));

  child.on("exit", (code, signal) => {
    clearInterval(tailTimer);
    // Anything left in its group (workers) goes with it: the group is this session's own.
    if (groupAlive(child.pid)) { try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ } setTimeout(() => { if (groupAlive(child.pid)) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } } }, 2000).unref(); }
    setTimeout(() => {
      flushTail();
      const how = signal ? `signal ${signal}` : `exit code ${code}`;
      if (stopping) finish(stopping.phase, `${stopping.why}${forced ? " (forced)" : ""}`);
      else finish("failed", st.readyAt ? `Metro ended by itself (${how})` : `Metro ended before it was ready (${how})${lastErr()}`);
    }, 100);
  });
  const lastErr = () => { const e = [...tail].reverse().find((x) => x.stream === "stderr" && x.text.trim()); return e ? `: ${e.text.slice(0, 200)}` : ""; };

  // Readiness and health: listening sockets of its own group only on loopback, the port held by that
  // group, /status running with this project's root. Not a node process alone.
  const t0 = Date.now();
  const check = async () => {
    if (stopping || finishing) return;
    const socks = listenersOf(child.pid);
    if (socks === null) { if (st.readyAt) misses++; return; }
    const exposed = socks.filter((s) => s.binding !== "loopback");
    if (exposed.length) {
      st.exposure = exposed.map((s) => `${s.address}:${s.port}`).slice(0, 5);
      return stopMetro(`Metro listened on a non-loopback address (${st.exposure.join(", ")}): not ready, stopped (D-RN10)`, "failed");
    }
    const mine = socks.filter((s) => s.port === o.port);
    if (!mine.length) {
      const foreign = portOwners(o.port).filter((pid) => !groupOf(child.pid).has(pid));
      if (foreign.length && !st.readyAt) return stopMetro(`port ${o.port} is held by another process (pid ${foreign[0]}): port conflict`, "failed");
      if (st.readyAt) { if (++misses >= MISSES && st.phase !== "unresponsive") { st.phase = "unresponsive"; event("Metro no longer listens on its port: unresponsive"); } }
      else if (Date.now() - t0 > READY_MS) stopMetro(`not ready within ${Math.round(READY_MS / 1000)} s`, "failed");
      return;
    }
    const r = await getStatus(mine[0].address === "[::1]" ? "::1" : "127.0.0.1", o.port);
    const root = r.root ? (() => { try { return realpathSync(r.root); } catch { return r.root; } })() : null;
    if (r.ok && root === o.project) {
      misses = 0;
      if (!st.readyAt) { st.readyAt = Date.now(); st.phase = "ready"; event(`Ready: /status answers for this project on ${mine.map((s) => s.address).join(", ")}:${o.port} (${st.readyAt - t0} ms)`); }
      else if (st.phase === "unresponsive") { st.phase = "ready"; event("Metro answers again: ready"); }
      return;
    }
    if (r.ok && r.root && root !== o.project) return stopMetro(`/status names another project root (${r.root}): identity mismatch`, "failed");
    if (st.readyAt) { if (++misses >= MISSES && st.phase !== "unresponsive") { st.phase = "unresponsive"; event(`Metro does not answer /status (${r.error ?? "no project root"}): unresponsive`); } }
    else if (Date.now() - t0 > READY_MS) stopMetro(`not ready within ${Math.round(READY_MS / 1000)} s (${r.error ?? (r.ok ? "no project root in /status" : "not Metro")})`, "failed");
  };
  (async () => {
    while (!finishing) {
      await new Promise((r) => setTimeout(r, st.readyAt ? HEALTH_MS : POLL_MS));
      try { await check(); } catch (e) { entry("herdr", `check failed: ${String(e.message).slice(0, 200)}`); }
    }
  })();
}

function groupOf(pgid) { try { return new Set(parseTable(execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,pgid=,lstart=,command="], { encoding: "utf8", maxBuffer: 32 << 20, env: psEnv() })).filter((r) => r.pgid === pgid).map((r) => r.pid)); } catch { return new Set(); } }
/** Listening TCP sockets of a process group: [{address, port, binding}] or null (unknown). */
function listenersOf(pgid) {
  try {
    const out = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-g", String(pgid), "-iTCP", "-sTCP:LISTEN", "-Fpcn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 });
    return parseListeners(out);
  } catch (e) { return e.status === 1 ? [] : null; }
}
function portOwners(port) {
  try { return [...new Set(parseListeners(execFileSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpcn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 })).map((l) => l.pid))]; }
  catch { return []; }
}
/** GET /status on loopback: bounded time and size; the header is evidence. */
function getStatus(host, port) {
  return new Promise((res) => {
    const req = http.get({ host, port, path: "/status", timeout: 1500, headers: { Accept: "text/plain" }, agent: false }, (r) => {
      let body = "";
      r.setEncoding("utf8");
      r.on("data", (d) => { body += d; if (body.length > 4096) { req.destroy(); res({ ok: false, error: "too-large" }); } });
      r.on("end", () => {
        const h = r.headers["x-react-native-project-root"];
        let root = null;
        if (typeof h === "string" && h.length <= 1024) { try { root = decodeURI(h); } catch { root = null; } if (root && (!root.startsWith("/") || /[\0-\x1f]/.test(root))) root = null; }
        res({ ok: r.statusCode === 200 && body.trim() === "packager-status:running", root: root?.replace(/\/+$/, "") || null });
      });
    });
    req.on("timeout", () => { req.destroy(); res({ ok: false, error: "timeout" }); });
    req.on("error", (e) => res({ ok: false, error: e.code === "ECONNREFUSED" ? "refused" : "failed" }));
  });
}

/** The job's last act: keep what launchd captured, remove the plist, let launchd forget the job. */
function retireSelf(o) {
  if (o.managed !== "launchd") return;
  const log = errOf(o.base, o.sid);
  try { const t = readFileSync(log, "utf8"); if (t.trim()) writeFileSync(`${o.base}/${o.sid}/launchd.err`, redactLine(t.slice(-65536)), { mode: 0o600 }); } catch { /* none */ }
  rmSync(log, { force: true }); rmSync(plistOf(o.base, o.sid), { force: true });
  try { spawn("/bin/launchctl", ["bootout", `${domain()}/${labelOf(o.sid)}`], { detached: true, stdio: "ignore" }).unref(); } catch { /* reconcile forgets it */ }
}

// --- main -----------------------------------------------------------------------------------------------
const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF);
if (isMain) {
  const argv = process.argv.slice(2);
  (async () => {
    let o;
    try { o = args(argv); } catch (e) { return say({ ok: false, reason: "usage", detail: e.message }, 64); }
    try {
      if (o.plan) return await planCmd(o);
      if (o.launch) return await launchCmd(o);
      if (o.list) return listCmd(o);
      if (o.stop) return stopCmd(o);
      if (o.reconcile) return reconcileCmd(o);
      if (o.managed === "launchd") return await supervise(o);
      return say({ ok: false, reason: "usage", detail: "one of --plan, --launch, --list, --stop, --reconcile" }, 64);
    } catch (e) { return say({ ok: false, reason: "error", detail: String(e.message).slice(0, 300) }, 1); }
  })();
}
