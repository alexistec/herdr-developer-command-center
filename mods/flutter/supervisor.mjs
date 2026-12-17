#!/usr/bin/env node
// Flutter session supervisor (M4.1, log model 2 since M4.2a, launchd since M4.3): owns one
// `flutter run --machine`, its stdin and stdout, for as long as the app runs. It belongs to no
// terminal, agent, panel or Herdr itself:
//
//   node supervisor.mjs --launch <run arguments>  (M4.3, the panel's Run) registers the supervisor
//                                                 as a launchd job of the user (jobs.mjs): its own
//                                                 coalition, so even Force Quit of Herdr leaves it.
//                                                 Waits until the session exists; prints one JSON
//   node supervisor.mjs --spawn <run arguments>   (before M4.3; tests) a session of its own (setsid):
//                                                 outlives the panel and agents, NOT Force Quit
//   node supervisor.mjs <run arguments>           the supervisor itself (--managed launchd: as a job)
//   node supervisor.mjs --cleanup --base B --sid S
//                                                 after a supervisor died (launchd and the process
//                                                 table agree that nothing runs it): ends its own
//                                                 orphaned `flutter` process group (checked by its
//                                                 command line and parent) and frees the device
//   node supervisor.mjs --reconcile --base B      (the panel, at start and every 30 s) forgets jobs
//                                                 that have ended, marks sessions a macOS restart
//                                                 ended; starts nothing, ends no process
//   node supervisor.mjs --retire --base B --sid S a job whose session folder is gone: stops it
//                                                 through launchd (its pid checked first)
//
// Run arguments: --base <runs folder> --sid <8 hex> --sdk <SDK folder> --project <app folder>
//   --device <id> [--device-name <text>] --mode debug --target lib/main.dart [--flavor <name>]
//   [--simctl <path>] [--adb <path>]
//
// Its folder <base>/<sid>/ (0700; files 0600):
//   state.json   phase, project, device, appId, pids, last reload… (never the VM service token)
//   tail.json    the last 500 log entries, for the panel ({model: 2, sid, seq, first, entries})
//   run.log      the whole log as text (tokens and obvious credentials removed), 2 × 5 MB at most
//   ctl.sock     requests: status, reload, restart, logs (filters, cursor, bounded wait); stop
//                with the panel's key
// Log entries (protocol.mjs, LOG_MODEL): {seq, t, kind, text, source, stream, level, phase}.
// Plain text from flutter's stdout/stderr is "unattributed": nothing is guessed from words.
// Bounds: 5000 entries and 8 MB of text in memory, lines cut at 4000 characters, tail.json about
// 512 KB, at most 500 plain-text lines a second (the rest are counted; a marker says how many).
//   panel.key    that key (only the panel reads it)
//   vm.json      the VM service address, with its token (for a later attach; never logged)
// Ends: Stop, the app stopping, the device gone, `flutter` ending. Only then the device's lock
// is freed; the folder stays with state.json and the log until the panel removes it.
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { encode, decodeLine, Lines, redact, runArgs, checkRun, describe, SID, lockName, LOG_MODEL, SOURCES, logQuery, pickLogs } from "./protocol.mjs";
import { DEVICE_ID, parsePubspec } from "./discover.mjs";
import { labelOf, plistOf, errOf, jobsDir, domain, launchctl, jobDetail, snapshot, classify, jobEnv, plistXml, supervisorsOf, TERMINAL, SYSTEM_REASON } from "./jobs.mjs";

const SELF = new URL(import.meta.url).pathname;
const TAIL = 500, TEXT_MAX = 4000;
// The bounds; the tests make them small (never below a floor).
const knob = (name, dflt, min) => Math.max(min, Number(process.env[`FLUTTER_SUPERVISOR_${name}`]) || dflt);
const LOG_MAX = knob("LOG_MAX", 5 * 1024 * 1024, 16384), RING = knob("RING", 5000, 50), RATE = knob("RATE", 500, 20);
// And by size: the ring's text at most 8 MB, tail.json's about 512 KB (long lines fill these first).
const RING_BYTES = knob("RING_BYTES", 8 << 20, 65536), TAIL_BYTES = 512 << 10;
const REQ_MAX = 4096, CONN_MAX = 8, PENDING_MAX = 16, WAITERS_MAX = 3, WAIT_MAX = 25000, PAGE_MAX = 1000;
// What this supervisor offers its clients (flutterctl reads it from state.json; sessions started
// before M4.2a have no `caps`, and are served by flutterctl itself from their older answers).
const CAPS = ["logs-v2", "logs-filter", "logs-cursor", "logs-wait"];
const RESTART_MS = 120000, STOP_APP_MS = 10000, SHUTDOWN_MS = 5000, TERM_MS = 3000;
// How long the supervisor lingers after its session reached its terminal state (the tests make it
// longer, never shorter: signals that arrive meanwhile must change nothing).
const EXIT_MS = knob("EXIT_MS", 50, 50);
// How often the device is looked for (the tests make it short).
const DEVICE_EVERY = Math.max(200, Number(process.env.FLUTTER_SUPERVISOR_DEVICE_MS) || 5000);

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) throw new Error(`unexpected ${k}`);
    const name = k.slice(2);
    if (["spawn", "cleanup", "launch", "reconcile", "retire"].includes(name)) { out[name] = true; continue; }
    const v = argv[++i];
    if (v === undefined) throw new Error(`${k} needs a value`);
    out[name] = v;
  }
  return out;
}
const abs = (p) => typeof p === "string" && p.startsWith("/") && !p.includes("\n") && !/(^|\/)\.\.(\/|$)/.test(p);

/** The runs folder: ours, 0700, no link. */
function checkBase(base) {
  if (!abs(base)) throw new Error("--base must be an absolute folder");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const st = lstatSync(base);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("--base is not a folder");
  if (st.uid !== process.getuid()) throw new Error("--base is not yours");
  if (st.mode & 0o077) chmodSync(base, 0o700);
}

function validate(o) {
  if (!SID.test(o.sid ?? "")) throw new Error("bad --sid");
  checkBase(o.base);
  if (!abs(o.sdk) || !existsSync(`${o.sdk}/bin/flutter`)) throw new Error("bad --sdk");
  if (!abs(o.project) || !existsSync(`${o.project}/pubspec.yaml`)) throw new Error("bad --project");
  const bad = checkRun({ device: o.device, mode: o.mode, target: o.target, flavor: o.flavor });
  if (bad) throw new Error(bad);
  if (!existsSync(path.join(o.project, o.target))) throw new Error("the target file is not in the project");
  for (const k of ["simctl", "adb"]) if (o[k] !== undefined && !abs(o[k])) throw new Error(`bad --${k}`);
  o.project = realpathSync(o.project); o.sdk = realpathSync(o.sdk);
  o.deviceName = String(o["device-name"] ?? o.device).replace(/[\u0000-\u001f]/g, " ").slice(0, 80);
  if (o.managed !== undefined && o.managed !== "launchd") throw new Error("bad --managed");
  return o;
}

/** Why this process may not open the project (macOS privacy: Desktop, Documents, Downloads…), or null. */
function privacyProblem(project) {
  if (!abs(project)) return null;
  try { readdirSync(project); return null; } catch (e) {
    if (e.code !== "EPERM" && e.code !== "EACCES") return null;
    return `macOS did not let ${process.execPath} open ${project}: it is protected by the privacy settings (Desktop, Documents, Downloads or a removable volume). `
      + "Allow it in System Settings > Privacy & Security > Files and Folders (or move the project). Nothing was bypassed. A different Node executable (another nvm version) asks again";
  }
}

/** pid's command line, or null when it is gone. */
function commandOf(pid) {
  if (!(pid > 1)) return null;
  try { return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim() || null; } catch { return null; }
}
const isSupervisor = (pid, sid) => { const c = commandOf(pid) ?? ""; return c.includes(`/${path.basename(SELF)} `) && c.includes(`--sid ${sid} `); };
// The tool as `flutter` leaves it (the Dart VM on flutter_tools.snapshot), or the bin/flutter
// script itself if it has not replaced itself yet.
const RUN = /(?:flutter_tools\.snapshot|\/bin\/flutter) run /;
const isFlutterRun = (pid, device) => { const c = commandOf(pid) ?? ""; return RUN.test(c) && c.includes(` -d ${device} `) && c.includes("--machine"); };
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };

function readJson(p) { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } }
function writeJson(p, v) { const t = `${p}.tmp`; writeFileSync(t, JSON.stringify(v), { mode: 0o600 }); renameSync(t, p); }

/**
 * The device's lock: <base>/locks/dev-<id>/owner.json. Taken only if free or its owner (a
 * supervisor, by command line) is gone. Returns null, or the reason it is busy.
 */
function takeLock(base, device, sid) {
  const locks = `${base}/locks`;
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  const dir = `${locks}/${lockName(device)}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(dir, { mode: 0o700 });
      writeJson(`${dir}/owner.json`, { sid, pid: process.pid, at: Date.now() });
      return null;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const o = readJson(`${dir}/owner.json`);
      if (o && SID.test(o.sid ?? "") && isSupervisor(o.pid, o.sid)) return `the device is already used by Flutter session ${o.sid}`;
      // An owner gone without freeing it (killed): its own cleanup frees its flutter, if any.
      if (o?.sid && SID.test(o.sid)) { const st = readJson(`${base}/${o.sid}/state.json`); if (st?.flutterPid && groupAlive(st.flutterPid) && isFlutterRun(st.flutterPid, device)) return `session ${o.sid} left its Flutter process running: clean it up first`; }
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return "the device lock could not be taken";
}
/** The same question as takeLock, without taking it: the panel's Run asks first. */
function lockBusy(base, device) {
  const o = readJson(`${base}/locks/${lockName(device)}/owner.json`);
  if (o && SID.test(o.sid ?? "") && isSupervisor(o.pid, o.sid)) return `the device is already used by Flutter session ${o.sid}`;
  if (o?.sid && SID.test(o.sid)) { const st = readJson(`${base}/${o.sid}/state.json`); if (st?.flutterPid && groupAlive(st.flutterPid) && isFlutterRun(st.flutterPid, device)) return `session ${o.sid} left its Flutter process running: clean it up first`; }
  return null;
}
function freeLock(base, device, sid) {
  const dir = `${base}/locks/${lockName(device)}`;
  if (readJson(`${dir}/owner.json`)?.sid === sid) rmSync(dir, { recursive: true, force: true });
}

/** A `flutter run` on the device that is not ours (a terminal, an agent, an IDE). */
function externalOn(device) {
  let out = "";
  try { out = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 8 << 20 }); } catch { return null; }
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m && Number(m[1]) !== process.pid && RUN.test(m[2]) && new RegExp(`(\\s-d|\\s--device-id)(=|\\s+)${device.replace(/[.]/g, "\\.")}(\\s|$)`).test(m[2])) return Number(m[1]);
  }
  return null;
}

// --- --spawn: the supervisor in a session of its own ---------------------------------------------
function launch(argv) {
  const rest = argv.filter((a) => a !== "--spawn");
  const o = validate(args(rest));
  const child = spawn(process.execPath, [SELF, ...rest], { detached: true, stdio: "ignore", cwd: o.project });
  child.unref();
  process.stdout.write(`${child.pid}\n`);
}

// --- --launch: the supervisor as a launchd job of the user (M4.3) ----------------------------------
// A job that has run and exited (launchd is starting it while "spawn scheduled", and says "(never
// exited)" until it does).
const ended = (d) => Boolean(d?.loaded && !d.running && d.runs > 0 && d.lastExit && !/never exited/.test(d.lastExit));
function launchJob(argv) {
  const rest = argv.filter((a) => a !== "--launch");
  if (rest.includes("--managed")) throw new Error("--managed is not an option of --launch");
  const o = validate(args(rest));
  const say = (v, code) => { process.stdout.write(`${JSON.stringify(v)}\n`); process.exitCode = code; };
  const no = (message) => say({ ok: false, sid: o.sid, error: message }, 1);
  if (existsSync(`${o.base}/${o.sid}`)) return no("this session id is already used");
  const j = jobDetail(o.sid);
  if (j === null) return no("launchd could not be asked (launchctl failed): the session was not started");
  if (j.loaded) return no(`the launchd job ${labelOf(o.sid)} already exists`);
  const busy = lockBusy(o.base, o.device);
  if (busy) return no(busy);
  const ext = externalOn(o.device);
  if (ext) return no(`Flutter is already running on this device outside Herdr (pid ${ext}); it is left alone`);
  const dir = jobsDir(o.base);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ls = lstatSync(dir);
  if (!ls.isDirectory() || ls.isSymbolicLink() || ls.uid !== process.getuid()) return no("the jobs folder is not a private folder of yours");
  if (ls.mode & 0o077) chmodSync(dir, 0o700);
  const plist = plistOf(o.base, o.sid), log = errOf(o.base, o.sid);
  // The job's own environment (a named list; never secrets) and this very node, fixed for the session.
  const env = jobEnv(process.env, { node: process.execPath, sdk: o.sdk, tools: [o.adb, o.simctl] });
  const program = [process.execPath, SELF, ...rest, "--managed", "launchd"];
  try { writeFileSync(plist, plistXml({ label: labelOf(o.sid), program, cwd: o.base, env, log }), { mode: 0o600, flag: "wx" }); }
  catch (e) { return no(e.code === "EEXIST" ? "this session's job file already exists" : `the job file could not be written: ${e.message}`); }
  rmSync(log, { force: true }); writeFileSync(log, "", { mode: 0o600, flag: "wx" }); // private before launchd opens it
  const r = launchctl(["bootstrap", domain(), plist]);
  if (r.code !== 0) { rmSync(plist, { force: true }); rmSync(log, { force: true }); return no(`launchd refused the job (${r.code}): ${r.out.trim().split("\n")[0]}`); }
  // Started: wait until the session exists (its state.json), or its job ends without one.
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    if (existsSync(`${o.base}/${o.sid}/state.json`)) return say({ ok: true, sid: o.sid, label: labelOf(o.sid), pid: jobDetail(o.sid)?.pid ?? null, node: process.execPath }, 0);
    if (ended(jobDetail(o.sid))) break;
    execFileSync("sleep", ["0.1"]);
  }
  if (existsSync(`${o.base}/${o.sid}/state.json`)) return say({ ok: true, sid: o.sid, label: labelOf(o.sid), pid: jobDetail(o.sid)?.pid ?? null, node: process.execPath }, 0);
  const d = jobDetail(o.sid);
  let why = "";
  try { why = redact(readFileSync(log, "utf8")).trim().split("\n").slice(-1)[0].slice(0, 300); } catch { /* none */ }
  if (!ended(d)) return say({ ok: true, sid: o.sid, label: labelOf(o.sid), pid: d.pid, node: process.execPath, slow: true }, 0);
  launchctl(["bootout", `${domain()}/${labelOf(o.sid)}`]);
  rmSync(plist, { force: true }); rmSync(log, { force: true });
  return no(`the session's job ended before it started${d?.lastExit ? ` (exit ${d.lastExit})` : ""}${why ? `: ${why}` : ""}`);
}

/**
 * A launchd job's last act: its plist goes, then launchd forgets it (bootout; it may signal this
 * process, which is ending anyway). Anything the job wrote to stdout/stderr is kept in the session.
 */
function retireSelf(o) {
  if (o.managed !== "launchd") return;
  const log = errOf(o.base, o.sid);
  try { const t = readFileSync(log, "utf8"); if (t.trim() && existsSync(`${o.base}/${o.sid}`)) writeFileSync(`${o.base}/${o.sid}/launchd.err`, redact(t.slice(-65536)), { mode: 0o600 }); } catch { /* none */ }
  rmSync(log, { force: true }); rmSync(plistOf(o.base, o.sid), { force: true });
  try { spawn("launchctl", ["bootout", `${domain()}/${labelOf(o.sid)}`], { detached: true, stdio: "ignore" }).unref(); } catch { /* reconcile forgets it */ }
}

/** A job refused before it supervises (macOS privacy): a failed session that says why. */
function refuseEarly(o, reason) {
  checkBase(o.base);
  const run = `${o.base}/${o.sid}`;
  mkdirSync(run, { mode: 0o700 });
  const now = Date.now();
  const e = { seq: 1, t: now, kind: "error", text: reason, source: "supervisor", stream: "supervisor", level: "error", phase: "failed" };
  writeJson(`${run}/state.json`, { sid: o.sid, pid: process.pid, phase: "failed", project: o.project, projectName: path.basename(o.project), device: o.device, deviceName: String(o["device-name"] ?? o.device).slice(0, 80),
    mode: o.mode, target: o.target, flavor: o.flavor ?? null, appId: null, flutterPid: null, startedAt: now, at: now, progress: null, last: null,
    counts: { logs: 1, errors: 1, warnings: 0, dropped: 0, reloads: 0, restarts: 0 }, reason, exitCode: null, logModel: LOG_MODEL, caps: CAPS, sdk: o.sdk ?? null,
    managedBy: "launchd", label: labelOf(o.sid), node: process.execPath, privacy: true });
  appendFileSync(`${run}/run.log`, `${new Date(now).toISOString()} error   ${reason}\n`, { mode: 0o600 });
  writeJson(`${run}/tail.json`, { model: LOG_MODEL, sid: o.sid, seq: 1, first: 1, entries: [e] });
  retireSelf(o);
  setTimeout(() => process.exit(3), 50);
}

// --- --reconcile: what launchd and the files say, made to agree (never starts or ends a process) ----
function reconcile(o) {
  checkBase(o.base);
  const snap = snapshot();
  const say = (v, code) => { process.stdout.write(`${JSON.stringify(v)}\n`); return code; };
  if (!snap.jobs || !snap.table) return say({ ok: false, error: "launchd or the process table cannot be read here: nothing was changed" }, 2);
  const names = readdirSync(o.base).filter((n) => SID.test(n));
  const res = { forgotten: [], markedSystem: [], orphans: [], files: [] };
  const forget = (sid) => { launchctl(["bootout", `${domain()}/${labelOf(sid)}`]); rmSync(plistOf(o.base, sid), { force: true }); rmSync(errOf(o.base, sid), { force: true }); res.forgotten.push(sid); };
  for (const sid of names) {
    const run = `${o.base}/${sid}`, st = readJson(`${run}/state.json`);
    if (!st || st.sid !== sid) continue;
    const c = classify(sid, o.base, st, snap);
    if (c.kind === "system" && st.endedBy !== "system") {
      // No process survives a restart: its files say so now. Config and log are kept.
      const was = TERMINAL.has(st.phase) ? st.phase : "ended";
      writeJson(`${run}/state.json`, { ...st, phase: was, endedBy: "system", reason: SYSTEM_REASON, reasonBefore: st.reason ?? null, flutterPid: null, progress: null, at: Date.now() });
      for (const f of ["ctl.sock", "panel.key", "vm.json"]) rmSync(`${run}/${f}`, { force: true });
      if (DEVICE_ID.test(st.device ?? "")) freeLock(o.base, st.device, sid);
      res.markedSystem.push(sid);
    }
    if ((c.kind === "finished" || c.kind === "system") && c.registered) forget(sid);
  }
  // Job files with no session folder (or no state): forgotten when nothing runs; reported otherwise.
  let files = [];
  try { files = readdirSync(jobsDir(o.base)); } catch { /* none */ }
  for (const f of files) {
    const m = /^dev\.herdr\.flutter\.([0-9a-f]{8})\.(plist|err)$/.exec(f);
    if (!m) continue;
    const sid = m[1], st = readJson(`${o.base}/${sid}/state.json`), job = snap.jobs.get(labelOf(sid));
    if (st?.sid === sid && (job || !TERMINAL.has(st.phase))) continue;
    if (job?.pid) { if (m[2] === "plist") res.orphans.push({ sid, pid: job.pid }); continue; }
    if (job) { forget(sid); continue; }
    rmSync(`${jobsDir(o.base)}/${f}`, { force: true }); res.files.push(f);
  }
  return say({ ok: true, result: res }, 0);
}

// --- --retire: a running job whose session folder is gone -------------------------------------------
function retire(o) {
  if (!SID.test(o.sid ?? "")) throw new Error("bad --sid");
  checkBase(o.base);
  const say = (v, code) => { process.stdout.write(`${JSON.stringify(v)}\n`); return code; };
  const st = readJson(`${o.base}/${o.sid}/state.json`);
  if (st?.sid === o.sid) return say({ ok: false, error: "the session exists: use Stop or Clean up" }, 2);
  const d = jobDetail(o.sid), snap = snapshot();
  if (d === null || !snap.table) return say({ ok: false, error: "launchd or the process table cannot be read: nothing was changed" }, 2);
  if (!d.loaded) { rmSync(plistOf(o.base, o.sid), { force: true }); rmSync(errOf(o.base, o.sid), { force: true }); return say({ ok: true, result: { was: "not registered" } }, 0); }
  if (d.path && d.path !== plistOf(o.base, o.sid)) return say({ ok: false, error: "that job belongs to another runs folder" }, 2);
  if (d.running && !supervisorsOf(o.sid, o.base, snap.table).includes(d.pid)) return say({ ok: false, error: `the job's process ${d.pid} is not this session's supervisor: nothing was changed` }, 2);
  launchctl(["bootout", `${domain()}/${labelOf(o.sid)}`], 40000);
  rmSync(plistOf(o.base, o.sid), { force: true }); rmSync(errOf(o.base, o.sid), { force: true });
  return say({ ok: true, result: { was: d.running ? "running" : "registered" } }, 0);
}

// --- --cleanup: what a dead supervisor left -------------------------------------------------------
function cleanup(o) {
  if (!SID.test(o.sid ?? "")) throw new Error("bad --sid");
  checkBase(o.base);
  const run = `${o.base}/${o.sid}`, st = readJson(`${run}/state.json`);
  if (!st || st.sid !== o.sid) { process.stdout.write(`${JSON.stringify({ ok: false, error: "unknown session" })}\n`); return 2; }
  // launchd and the process table, never state.json's pid alone: nothing alive (or unknown) is touched.
  const snap = snapshot(), c = classify(o.sid, o.base, st, snap);
  if (c.alive !== false) { process.stdout.write(`${JSON.stringify({ ok: false, error: c.alive === null ? "its state cannot be verified here (launchd or ps unavailable): nothing was changed" : "its supervisor is running: use Stop", kind: c.kind })}\n`); return 2; }
  let killed = false;
  // Its Flutter: by pid AND command line (flutter run --machine -d <its device>) AND orphaned (its
  // parent is launchd: no live supervisor, terminal or agent owns it).
  const orphan = (pid) => snap.table.find((p) => p.pid === pid)?.ppid === 1;
  if (st.flutterPid && DEVICE_ID.test(st.device ?? "") && isFlutterRun(st.flutterPid, st.device) && orphan(st.flutterPid)) {
    try { process.kill(-st.flutterPid, "SIGTERM"); killed = true; } catch { /* gone */ }
    const until = Date.now() + TERM_MS;
    while (groupAlive(st.flutterPid) && Date.now() < until) execFileSync("sleep", ["0.1"]);
    if (groupAlive(st.flutterPid) && isFlutterRun(st.flutterPid, st.device)) { try { process.kill(-st.flutterPid, "SIGKILL"); } catch { /* gone */ } }
  }
  if (DEVICE_ID.test(st.device ?? "")) freeLock(o.base, st.device, o.sid);
  for (const f of ["ctl.sock", "panel.key", "vm.json"]) rmSync(`${run}/${f}`, { force: true });
  const end = { ...st, phase: "ended", reason: killed ? "Its supervisor had stopped: its Flutter process was ended" : "Its supervisor had stopped", flutterPid: null, at: Date.now() };
  writeJson(`${run}/state.json`, end);
  if (c.registered) launchctl(["bootout", `${domain()}/${labelOf(o.sid)}`]);
  rmSync(plistOf(o.base, o.sid), { force: true }); rmSync(errOf(o.base, o.sid), { force: true });
  process.stdout.write(`${JSON.stringify({ ok: true, result: { killedFlutter: killed } })}\n`);
  return 0;
}

// --- the supervisor -------------------------------------------------------------------------------
function supervise(o) {
  const run = `${o.base}/${o.sid}`;
  // A job's stdout/stderr file (normally empty) is bounded too.
  if (o.managed === "launchd") { try { if (statSync(errOf(o.base, o.sid)).size > 262144) truncateSync(errOf(o.base, o.sid), 0); } catch { /* none */ } }
  mkdirSync(run, { mode: 0o700 }); // fails if it exists: one supervisor per id
  const key = randomBytes(16).toString("hex");
  writeFileSync(`${run}/panel.key`, key, { mode: 0o600 });
  const started = Date.now();
  const state = {
    sid: o.sid, pid: process.pid, phase: "starting", project: o.project, projectName: parsePubspec(readFileSync(`${o.project}/pubspec.yaml`, "utf8")).name ?? path.basename(o.project), device: o.device, deviceName: o.deviceName,
    mode: o.mode, target: o.target, flavor: o.flavor ?? null, appId: null, flutterPid: null, startedAt: started, at: started,
    progress: null, last: null, counts: { logs: 0, errors: 0, warnings: 0, dropped: 0, reloads: 0, restarts: 0 }, reason: null, exitCode: null,
    logModel: LOG_MODEL, caps: CAPS, sdk: o.sdk,
    managedBy: o.managed === "launchd" ? "launchd" : "process", label: o.managed === "launchd" ? labelOf(o.sid) : null, node: process.execPath,
    env: Object.keys(process.env).filter((k) => /^[A-Z_][A-Z0-9_]*$/.test(k)).sort(), // names only, never values
  };
  let seq = 0, logBytes = 0, tailDirty = false, ending = false, stopRequested = false, inFlight = null, pending = 0, conns = 0;
  const ring = [];
  const waiters = new Set(); // {match, wake}: logs --wait requests, woken by a matching entry
  // Its folder may vanish under it (removed by hand): writes then fail quietly, so Stop still ends
  // the app and its Flutter process instead of the supervisor crashing and leaving them behind.
  const save = () => { state.at = Date.now(); try { writeJson(`${run}/state.json`, state); } catch { /* folder gone */ } };
  let ringBytes = 0;
  const tailFile = () => {
    let n = 0, bytes = 0;
    while (n < TAIL && n < ring.length && bytes + ring[ring.length - 1 - n].text.length < TAIL_BYTES) bytes += ring[ring.length - 1 - n++].text.length;
    return { model: LOG_MODEL, sid: o.sid, seq, first: ring[0]?.seq ?? seq + 1, entries: ring.slice(ring.length - Math.max(1, n)) };
  };
  // meta: {source, stream, level}; the phase is the session's at that moment.
  const log = (kind, text, meta = {}) => {
    for (const raw of String(text ?? "").split("\n")) {
      const cut = raw.length > TEXT_MAX;
      // A copy of its own: a slice would keep the whole chunk it came from alive (V8).
      const line = Buffer.from(redact(raw).slice(0, TEXT_MAX) + (cut ? " … (cut)" : ""), "utf8").toString("utf8");
      if (!line.trim() && kind !== "app") continue;
      const e = { seq: ++seq, t: Date.now(), kind, text: line, source: SOURCES.has(meta.source) ? meta.source : "unattributed", stream: meta.stream ?? "supervisor", level: meta.level ?? null, phase: state.phase };
      ring.push(e); ringBytes += e.text.length;
      while (ring.length > RING || (ringBytes > RING_BYTES && ring.length > 1)) ringBytes -= ring.shift().text.length;
      state.counts.logs++; if (e.level === "error") state.counts.errors++; if (e.level === "warning") state.counts.warnings++;
      const row = `${new Date(e.t).toISOString()} ${kind.padEnd(7)} ${line}\n`;
      const rowBytes = Buffer.byteLength(row); // bytes, not characters: "…" and "‹token›" are several
      if (logBytes + rowBytes > LOG_MAX) { try { renameSync(`${run}/run.log`, `${run}/run.log.1`); } catch { /* first */ } logBytes = 0; }
      try { appendFileSync(`${run}/run.log`, row, { mode: 0o600 }); } catch { /* folder gone */ } logBytes += rowBytes;
      tailDirty = true;
      for (const w of waiters) if (w.match(e)) w.wake();
    }
  };
  const said = (kind, text, level = kind === "error" ? "error" : "info") => log(kind, text, { source: "supervisor", stream: "supervisor", level });
  // Plain text from flutter: at most RATE lines a second; the rest are counted, then reported.
  let windowAt = 0, inWindow = 0, dropped = 0;
  const plain = (stream, line) => {
    const now = Date.now();
    if (now - windowAt >= 1000) {
      windowAt = now; inWindow = 0;
      if (dropped) { said("warning", `${dropped} lines of Flutter output were dropped (more than ${RATE} a second)`, "warning"); dropped = 0; save(); }
    }
    if (++inWindow > RATE) { dropped++; state.counts.dropped++; return; }
    log(stream === "stdout" ? "output" : "stderr", line, { source: "unattributed", stream, level: null });
  };
  setInterval(() => {
    if (dropped && Date.now() - windowAt >= 1000) { windowAt = Date.now(); inWindow = 0; said("warning", `${dropped} lines of Flutter output were dropped (more than ${RATE} a second)`, "warning"); dropped = 0; save(); }
    if (tailDirty) { tailDirty = false; try { writeJson(`${run}/tail.json`, tailFile()); } catch { /* folder gone */ } }
  }, 250).unref();
  save();

  const busy = takeLock(o.base, o.device, o.sid);
  const ext = busy ? null : externalOn(o.device);
  if (busy || ext) {
    said("error", busy ?? `Flutter is already running on this device outside Herdr (pid ${ext}); it is left alone`);
    if (!busy) freeLock(o.base, o.device, o.sid);
    Object.assign(state, { phase: "failed", reason: busy ?? "Flutter is already running on this device outside Herdr" });
    save(); writeJson(`${run}/tail.json`, tailFile());
    rmSync(`${run}/panel.key`, { force: true });
    retireSelf(o);
    setTimeout(() => process.exit(3), 50);
    return;
  }

  // `flutter` with the SDK's bin first on PATH, for this process only (the shell is not touched).
  const env = { ...process.env, PATH: `${o.sdk}/bin:${process.env.PATH ?? "/usr/bin:/bin"}` };
  const argv = runArgs({ device: o.device, mode: o.mode, target: o.target, flavor: o.flavor });
  said("tool", `flutter ${argv.join(" ")}  (in ${o.project})`);
  const child = spawn(`${o.sdk}/bin/flutter`, argv, { cwd: o.project, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  state.flutterPid = child.pid; save();
  child.stdin.on("error", () => {});

  let nextId = 1;
  const waiting = new Map(); // id -> {resolve, timer}
  const send = (method, params, ms) => new Promise((resolve) => {
    if (ending && method === "app.restart") return resolve({ error: "the session is ending" });
    const id = nextId++;
    const timer = setTimeout(() => { waiting.delete(id); resolve({ error: `no answer in ${Math.round(ms / 1000)} s` }); }, ms);
    waiting.set(id, { resolve, timer });
    try { child.stdin.write(encode(id, method, params)); } catch (e) { clearTimeout(timer); waiting.delete(id); resolve({ error: String(e?.message ?? e) }); }
  });

  const onMessage = (m) => {
    if (m.id !== undefined && ("result" in m || "error" in m)) {
      const w = waiting.get(m.id);
      if (w) { clearTimeout(w.timer); waiting.delete(m.id); w.resolve(m.error !== undefined ? { error: redact(typeof m.error === "string" ? m.error : JSON.stringify(m.error)) } : { result: m.result }); }
      return;
    }
    if (typeof m.event !== "string") return;
    const p = m.params ?? {};
    switch (m.event) {
      case "app.start": state.appId = typeof p.appId === "string" ? p.appId : null; if (state.phase === "starting") state.phase = "building"; break;
      case "app.progress":
        if (p.finished) { if (state.progress?.id === p.id) state.progress = null; }
        else { state.progress = { id: p.id, message: redact(p.message ?? "").slice(0, 200), since: Date.now() }; if (state.phase === "starting") state.phase = "building"; }
        break;
      case "app.debugPort":
        if (typeof p.wsUri === "string") writeJson(`${run}/vm.json`, { wsUri: p.wsUri, port: p.port ?? null });
        state.vmPort = Number.isInteger(p.port) ? p.port : null;
        break;
      case "app.started": state.phase = "running"; state.progress = null; state.runningAt = Date.now(); break;
      case "app.stop": state.appStopped = true; if (!stopRequested) { state.reason = p.error ? `The app stopped: ${redact(p.error)}` : "The app stopped (closed, or its device went away)"; } break;
      default: break;
    }
    const d = describe(m);
    if (d && d.text) log(d.kind, d.text, { source: d.source, stream: "protocol", level: d.level });
    save();
  };
  const out = new Lines((line) => { const d = decodeLine(line); if (d.messages) d.messages.forEach(onMessage); else if (d.text.trim()) plain("stdout", d.text); });
  const err = new Lines((line) => { if (line.trim()) plain("stderr", line); });
  child.stdout.on("data", (c) => out.push(c));
  child.stderr.on("data", (c) => err.push(c));

  // Reload and restart: one at a time; the answer is Flutter's {code, message}.
  const restart = async (full) => {
    if (inFlight) return { ok: false, error: { code: "busy", message: `A ${inFlight} is in progress` } };
    if (state.phase !== "running" || !state.appId) return { ok: false, error: { code: "not-running", message: `The app is not running (${state.phase})` } };
    inFlight = full ? "restart" : "reload";
    state.phase = full ? "restarting" : "reloading"; save();
    said("tool", full ? "Hot restart…" : "Hot reload…");
    const t0 = Date.now();
    const r = await send("app.restart", { appId: state.appId, fullRestart: full, reason: "manual" }, RESTART_MS);
    const ms = Date.now() - t0;
    inFlight = null;
    if (!ending && (state.phase === "reloading" || state.phase === "restarting")) state.phase = "running";
    const code = r.result?.code, message = redact(r.result?.message ?? r.error ?? "").slice(0, 2000);
    const ok = !r.error && code === 0;
    state.last = { what: full ? "restart" : "reload", ok, ms, message, at: Date.now() };
    state.counts[full ? "restarts" : "reloads"]++;
    said(ok ? "tool" : "error", `${full ? "Hot restart" : "Hot reload"} ${ok ? "done" : "failed"} in ${ms} ms${message ? `: ${message}` : ""}`);
    save();
    return ok ? { ok: true, result: { what: full ? "restart" : "reload", ms, message } } : { ok: false, error: { code: r.error ? "no-answer" : "flutter", message: message || `code ${code}` } };
  };

  // Stop: the app first (app.stop), then the tool (daemon.shutdown), then its process group.
  // Never once the session has ended (finished): its phase, reason and time are final. If the app
  // had already stopped by itself (closed, device lost), that stays the reason and the phase "ended".
  let appEndedFirst = false;
  const stop = async (why) => {
    if (ending || finished) return;
    ending = true; stopRequested = true;
    appEndedFirst = state.appStopped === true;
    state.phase = "stopping"; if (!appEndedFirst) state.reason = why; save();
    said("tool", `Stopping: ${why}`);
    if (state.appId && !state.appStopped) await send("app.stop", { appId: state.appId }, STOP_APP_MS);
    if (child.exitCode === null) await Promise.race([send("daemon.shutdown", undefined, SHUTDOWN_MS), exited]);
    if (child.exitCode === null && groupAlive(child.pid)) { try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ } }
    await Promise.race([exited, new Promise((r) => setTimeout(r, TERM_MS))]);
    if (groupAlive(child.pid)) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }
  };

  let resolveExit;
  const exited = new Promise((r) => { resolveExit = r; });
  child.on("exit", (code, signal) => {
    out.end(); err.end();
    for (const [, w] of waiting) { clearTimeout(w.timer); w.resolve({ error: "Flutter ended" }); }
    waiting.clear();
    state.exitCode = code; state.exitSignal = signal ?? null; state.flutterPid = null; state.progress = null;
    if (stopRequested && !appEndedFirst) state.phase = "stopped";
    else if (!state.runningAt) { state.phase = "failed"; state.reason = `The build or launch failed (flutter exited with ${code ?? signal})${state.reason ? `: ${state.reason.replace(/^The app stopped: /, "")}` : ""}`; }
    else if (state.appStopped) state.phase = "ended";
    else { state.phase = "failed"; state.reason = `Flutter ended unexpectedly (${code ?? signal})`; }
    said(state.phase === "failed" ? "error" : "tool", state.reason ?? "Stopped");
    // A process the tool started that outlived it (its group), ended too.
    if (groupAlive(child.pid)) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }
    resolveExit();
    finish();
  });
  child.on("error", (e) => { said("error", `flutter could not start: ${e.message}`); state.phase = "failed"; state.reason = "flutter could not start"; resolveExit(); finish(); });

  // The device: if it goes away (simulator shut down, cable pulled) and Flutter has not noticed.
  let gone = 0;
  const deviceThere = () => {
    try {
      if (o.adb && !/^[0-9A-F-]{36}$/.test(o.device)) return execFileSync(o.adb, ["-s", o.device, "get-state"], { encoding: "utf8", timeout: 4000 }).trim() === "device";
      if (o.simctl && /^[0-9A-F-]{36}$/.test(o.device)) return execFileSync(o.simctl, ["list", "devices", o.device], { encoding: "utf8", timeout: 8000 }).includes("(Booted)");
    } catch { return false; }
    return true;
  };
  setInterval(() => {
    if (ending) return;
    if (deviceThere()) { gone = 0; return; }
    if (++gone >= 2) { state.reason = "The device went away"; stop("The device went away").catch(() => {}); }
  }, DEVICE_EVERY).unref();

  // Requests: one JSON line in, one JSON line out, then the connection closes.
  const server = net.createServer({ allowHalfOpen: false }, (sock) => {
    if (conns >= CONN_MAX) { sock.end(`${JSON.stringify({ ok: false, error: { code: "busy", message: "too many requests" } })}\n`); return; }
    conns++;
    let buf = "", done = false;
    sock.setTimeout(30000, () => sock.destroy());
    sock.on("close", () => { conns--; });
    sock.on("error", () => {});
    const reply = (v) => { if (!done) { done = true; sock.end(`${JSON.stringify(v)}\n`); } };
    sock.on("data", async (c) => {
      if (done) return;
      buf += c;
      if (buf.length > REQ_MAX) return reply({ ok: false, error: { code: "bad-request", message: "request too long" } });
      const i = buf.indexOf("\n");
      if (i < 0) return;
      let req;
      try { req = JSON.parse(buf.slice(0, i)); } catch { return reply({ ok: false, error: { code: "bad-request", message: "not JSON" } }); }
      if (req?.sid !== o.sid) return reply({ ok: false, error: { code: "wrong-session", message: "this is another session" } });
      if (pending >= PENDING_MAX) return reply({ ok: false, error: { code: "busy", message: "too many requests" } });
      pending++;
      try { reply(await handle(req)); } catch (e) { reply({ ok: false, error: { code: "internal", message: String(e?.message ?? e) } }); } finally { pending--; }
    });
  });
  const pub = () => ({ ...state, alive: true });
  const handle = async (req) => {
    switch (req.op) {
      case "status": return { ok: true, result: pub() };
      case "reload": return restart(false);
      case "restart": return restart(true);
      case "logs": return logs(req);
      case "stop":
        if (typeof req.key !== "string" || req.key !== key) return { ok: false, error: { code: "not-allowed", message: "Stop is only for the Flutter panel" } };
        stop("Stopped from the panel").catch(() => {});
        return { ok: true, result: { phase: "stopping" } };
      default: return { ok: false, error: { code: "unknown-op", message: "unknown operation" } };
    }
  };
  // logs: M4.1's request ({tail, since, errors}) answers as before (the last `tail` entries after
  // `since`), with more fields. M4.2a adds: source (list), level, grep, phase, cursor (oldest
  // first from there: paging), wait (ms, bounded: answers as soon as something matches).
  const logs = async (req) => {
    const { q, error } = logQuery(req, { pageMax: PAGE_MAX });
    if (error) return { ok: false, error: { code: "bad-request", message: error } };
    const pick = () => pickLogs(ring, seq, q, `${run}/run.log`);
    let r = pick();
    const wait = Math.max(0, Math.min(WAIT_MAX, Number(req.wait) || 0));
    if (wait && !r.entries.length && !r.gap) {
      if (waiters.size >= WAITERS_MAX) return { ok: false, error: { code: "busy", message: `too many waiting requests (${WAITERS_MAX})` } };
      const t0 = Date.now();
      let w;
      const timedOut = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(true), wait);
        w = { match: (e) => e.seq > q.from && q.match(e), wake: () => { clearTimeout(timer); resolve(false); } };
        waiters.add(w);
      });
      waiters.delete(w);
      r = { ...pick(), waited: Date.now() - t0, timedOut };
    }
    return { ok: true, result: { ...r, model: LOG_MODEL, log: `${run}/run.log` } };
  };
  const sockPath = `${run}/ctl.sock`;
  const old = process.umask(0o177);
  server.listen(sockPath, () => { process.umask(old); try { chmodSync(sockPath, 0o600); } catch { /* */ } });

  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    save();
    try { writeJson(`${run}/tail.json`, tailFile()); } catch { /* folder gone */ }
    freeLock(o.base, o.device, o.sid);
    for (const f of ["panel.key", "vm.json"]) rmSync(`${run}/${f}`, { force: true });
    for (const w of waiters) w.wake();
    server.close(); rmSync(sockPath, { force: true });
    // Its launchd job goes now; launchd answers with SIGTERM, which must not reopen the session.
    retireSelf(o);
    setTimeout(() => process.exit(0), EXIT_MS);
  }
  // A signal while the session is alive stops it (once); after it ended, stop() does nothing (the
  // SIGTERM of its own bootout above, a repeated one, or the device check).
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { stop(`${s} received`).catch(() => {}); });
  process.on("SIGHUP", () => {}); // no terminal is ours; a hang-up means nothing
}

// --- main -----------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
try {
  if (argv.includes("--launch")) launchJob(argv);
  else if (argv.includes("--spawn")) launch(argv);
  else if (argv.includes("--cleanup")) process.exitCode = cleanup(args(argv));
  else if (argv.includes("--reconcile")) process.exitCode = reconcile(args(argv));
  else if (argv.includes("--retire")) process.exitCode = retire(args(argv));
  else {
    const o = args(argv);
    // As a launchd job, the project may be out of reach (macOS privacy): say so in a session.
    const denied = o.managed === "launchd" && SID.test(o.sid ?? "") && abs(o.base) && privacyProblem(o.project);
    if (denied) refuseEarly(o, denied);
    else supervise(validate(o));
  }
} catch (e) {
  process.stderr.write(`${e?.message ?? e}\n`);
  process.exit(64);
}
