#!/usr/bin/env node
// iOS Run Manager (M5.4): the supervisor of native operations and the app on a simulator. One JSON answer
// per call, like metro-supervisor.mjs (which is unchanged). Simulators only.
//
//   --status   --base B --project P [--udid U] [--pod X]      read-only: native state, plans, simulators,
//                                                             operations, the built app, the app on U
//   --start    --op prebuild|pods|build --base B --project P --sid S [--udid U] [--pod X]
//                                                             one launchd job (dev.herdr.ios.<sid>) per operation;
//                                                             one native operation per project at a time
//   --managed  launchd --base B --sid S                       the job itself: runs the operation, logs, result
//   --cancel   --base B --sid S                               a running operation of ours, verified
//   --install  --base B --project P --udid U                  the app this project's build produced
//   --open     --base B --project P --udid U --port N         launch it and point the dev client at Metro [::1]:N
//   --stop-app --base B --project P --udid U                  terminate the app (Metro and the simulator stay)
//
// Never: boot, shut down, erase or create a simulator (Devices does that, when a person asks); act on a
// simulator a live Flutter session uses (checked by UDID through flutterctl list, never by name);
// start Metro; sign code; use a physical device; run anything not built from the fixed plans below.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, lstatSync, accessSync, constants } from "node:fs";
import * as fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { resolveRnContext, nodeIo } from "./discovery.mjs";
import { redactLine } from "./metro-supervisor.mjs";
import { parseSimDevices, parseRuntimes, runtimeLabel } from "./simctl.mjs";
import { SID, UDID, OPS, nativeState, prebuildPlan, podPlan, buildPlan, devClientUrl, o1Verified, appPid, buildDiag, treeDiff, BUNDLE_ID } from "./ios-native.mjs";
import { labelOf, jobsDir, plistOf, errOf, domain, launchctl, listJobs, jobDetail, processTable, parseTable, psEnv, jobEnv, plistXml, privateDirOk, classifyOp, TERMINAL } from "./ios-jobs.mjs";

const SELF = new URL(import.meta.url).pathname;
const knob = (name, dflt, min) => Math.max(min, Number(process.env[`RN_SUPERVISOR_${name}`]) || dflt);
const LOG_MAX = knob("LOG_MAX", 4 << 20, 4096), RATE = knob("RATE", 400, 20), CANCEL_MS = knob("CANCEL_MS", 10000, 200);
const TAIL = 300, TAIL_BYTES = 256 << 10, TEXT_MAX = 4000, DIAG_MAX = 30, LIST_MAX = 60;
const io = nodeIo(fsp);

// --- arguments ---------------------------------------------------------------------------------------
const FLAGS = ["status", "start", "cancel", "install", "open", "stop-app"];
function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!/^--[a-z-]+$/.test(a)) throw new Error(`unexpected argument ${String(a).slice(0, 40)}`);
    const k = a.slice(2);
    if (FLAGS.includes(k)) { o[k] = true; continue; }
    if (!["base", "project", "sid", "udid", "pod", "op", "port", "managed"].includes(k)) throw new Error(`unknown option ${a}`);
    const v = argv[++i];
    if (typeof v !== "string" || v.length > 1024 || /[\0-\x1f]/.test(v)) throw new Error(`bad value for ${a}`);
    o[k] = v;
  }
  return o;
}
const absOk = (p) => typeof p === "string" && p.startsWith("/") && !/(^|\/)\.\.(\/|$)/.test(p);
function validate(o, { sid = false, project = true, udid = false, port = false } = {}) {
  if (!absOk(o.base)) throw new Error("bad --base");
  if (sid && !SID.test(o.sid ?? "")) throw new Error("bad --sid");
  if (project) {
    if (!absOk(o.project)) throw new Error("bad --project");
    let real; try { real = realpathSync(o.project); } catch { throw new Error("the project folder does not exist"); }
    if (real !== o.project) throw new Error("--project must be a canonical path");
  }
  if ((udid || o.udid !== undefined) && !UDID(o.udid)) throw new Error("bad --udid");
  if (port) { o.port = Number(o.port); if (!Number.isInteger(o.port) || o.port < 1024 || o.port > 65535) throw new Error("bad --port"); }
  if (o.op !== undefined && !OPS.includes(o.op)) throw new Error("bad --op");
  if (o.pod !== undefined && !(absOk(o.pod) && path.basename(o.pod) === "pod")) throw new Error("bad --pod");
  return o;
}
function checkBase(base) { mkdirSync(base, { recursive: true, mode: 0o700 }); if (!privateDirOk(base)) throw new Error("the runs folder is not a private folder of yours"); }
const say = (v, code = v.ok ? 0 : 1) => { process.stdout.write(`${JSON.stringify(v)}\n`); process.exitCode = code; return v; };
function readJson(p) { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } }
function writeJson(p, v) { const t = `${p}.tmp`; writeFileSync(t, JSON.stringify(v), { mode: 0o600 }); renameSync(t, p); }
const hash16 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const run1 = (cmd, a, timeout = 15000) => { try { return { code: 0, out: execFileSync(cmd, a, { encoding: "utf8", timeout, maxBuffer: 16 << 20, stdio: ["ignore", "pipe", "pipe"] }) }; } catch (e) { return { code: typeof e.status === "number" ? e.status : -1, out: `${e.stdout ?? ""}`, err: `${e.stderr ?? ""}`.slice(0, 2000) }; } };
const ps1 = (pid) => { try { return parseTable(execFileSync("/bin/ps", ["-ww", "-o", "pid=,ppid=,pgid=,lstart=,command=", "-p", String(pid)], { encoding: "utf8", env: psEnv() }))[0] ?? null; } catch { return null; } };
const firstLine = (r) => redactLine(String(r?.err || r?.out || "").trim().split("\n").find(Boolean) ?? "").slice(0, 240);

// --- tools (found, never installed) ----------------------------------------------------------------------
function developerDir() {
  const env = process.env.DEVELOPER_DIR;
  if (absOk(env) && existsSync(env)) return env;
  const r = run1("/usr/bin/xcode-select", ["-p"], 5000);
  const d = r.out.trim();
  return r.code === 0 && absOk(d) ? d : null;
}
function tools() {
  const dev = developerDir();
  const exe = (p) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile() ? p : null; } catch { return null; } };
  return { dev, simctl: dev ? exe(`${dev}/usr/bin/simctl`) : null, xcodebuild: dev ? exe(`${dev}/usr/bin/xcodebuild`) : null };
}
/** CocoaPods: the given path, or one on PATH; an executable file named pod that only its owner can change. */
function findPod(given) {
  const ok = (p) => {
    if (!absOk(p) || path.basename(p) !== "pod") return null;
    try {
      const st = statSync(p), dir = statSync(path.dirname(p));
      accessSync(p, constants.X_OK);
      if (!st.isFile() || (st.mode & 0o022) || (dir.mode & 0o002)) return null;
      return p;
    } catch { return null; }
  };
  if (given) return ok(given);
  for (const d of String(process.env.PATH ?? "").split(":").concat(["/opt/homebrew/bin", "/usr/local/bin"])) { const p = ok(`${d}/pod`); if (p) return p; }
  return null;
}

// --- the project, its native side and its plans ------------------------------------------------------------
const fsx = {
  exists: (p) => existsSync(p),
  list: (d) => { try { return readdirSync(d); } catch { return null; } },
  read: (f) => { try { const s = statSync(f); return s.isFile() && s.size <= 8 << 20 ? readFileSync(f, "utf8") : null; } catch { return null; } },
};
async function projectOf(dir) {
  const ctx = await resolveRnContext({ home: process.env.HOME ?? "/", space: null, focusedCwd: dir, terminalCwds: [dir] }, io).catch(() => null);
  return ctx?.project?.dir === dir ? ctx.project : null;
}
function expoPaths(dir) {
  let expo = null; try { expo = realpathSync(`${dir}/node_modules/expo`); } catch { /* none */ }
  if (!expo || !(expo + "/").startsWith(dir + "/")) return null;
  const cli = [`${expo}/node_modules/@expo/cli`, `${dir}/node_modules/@expo/cli`].find((p) => existsSync(`${p}/package.json`)) ?? null;
  return { expo, cli };
}
const derivedOf = (base, project) => `${base}/derived/${hash16(project)}`;
async function plansFor(o, project, nat, t) {
  const node = process.execPath;
  const ep = expoPaths(o.project);
  const prebuild = prebuildPlan(project, nat, { node, expoDir: ep?.expo,
    cliIndex: ep?.cli ? fsx.read(`${ep.cli}/build/src/prebuild/index.js`) : null,
    resolveTemplateJs: ep?.cli ? fsx.read(`${ep.cli}/build/src/prebuild/resolveLocalTemplate.js`) : null,
    localTemplate: ep ? existsSync(`${ep.expo}/template.tgz`) : false });
  const pods = podPlan(nat, findPod(o.pod));
  const build = buildPlan(nat, { xcodebuild: t.xcodebuild, udid: o.udid, derived: derivedOf(o.base, o.project) });
  const o1 = ep?.cli ? o1Verified({ manifestJs: fsx.read(`${ep.cli}/build/src/start/server/middleware/ExpoGoManifestHandlerMiddleware.js`), urlCreatorJs: fsx.read(`${ep.cli}/build/src/start/server/UrlCreator.js`) }) : false;
  return { prebuild, pods, build, o1 };
}
const showPlan = (p) => (p?.ok ? { op: p.op, command: p.program.map((a) => a.replace(process.env.HOME ?? "\0", "~")).join(" "), cwd: p.cwd, env: Object.entries(p.env).map(([k, v]) => `${k}=${v}`), network: p.network, creates: p.creates ?? null } : p);

// --- simulators and who uses them ---------------------------------------------------------------------------
/** UDIDs of live Flutter sessions: {ids:Set} | {unknown: why}. Only `flutterctl list` (read-only). */
function flutterDevices() {
  const env = process.env.RN_SUPERVISOR_FLUTTERCTL;   // tests only: a fake flutterctl
  const ctl = absOk(env) ? env : path.resolve(path.dirname(SELF), "../flutter/flutterctl.mjs");
  if (!existsSync(ctl)) return { ids: new Set() };
  const r = run1(process.execPath, [ctl, "list"], 8000);
  try {
    const j = JSON.parse(r.out.trim().split("\n").pop());
    if (!j.ok) return { unknown: `flutterctl: ${j.error?.code ?? "refused"}` };
    return { ids: new Set((j.result?.sessions ?? []).filter((s) => s.alive === true && UDID(s.device)).map((s) => s.device)) };
  } catch { return { unknown: "flutterctl gave no answer" }; }
}
function simulators(t, base) {
  if (!t.simctl) return { sims: [], error: "Xcode was not found (xcode-select -p)" };
  const d = run1(t.simctl, ["list", "-j", "devices"]), rt = run1(t.simctl, ["list", "-j", "runtimes"]);
  const list = parseSimDevices(d.out), runtimes = parseRuntimes(rt.out) ?? [];
  if (!list) return { sims: [], error: `simctl: ${firstLine(d) || "no list"}` };
  const fl = flutterDevices();
  const sims = list.filter((s) => /iOS/.test(s.runtime) && s.available).map((s) => {
    const inFlutter = fl.ids?.has(s.udid);
    const guard = inFlutter ? "used by a running Flutter session: Herdr does not touch it" : fl.unknown && s.state !== "Shutdown" ? `Flutter sessions cannot be checked (${fl.unknown}): not touched` : null;
    return { udid: s.udid, name: s.name, runtime: runtimeLabel(s.runtime, runtimes), state: s.state, protected: Boolean(guard), why: guard };
  });
  return { sims, error: null };
}
function simOf(t, base, udid) {
  const { sims, error } = simulators(t, base);
  const s = sims.find((x) => x.udid === udid);
  if (error) return { error };
  if (!s) return { error: "that simulator is not an available iOS simulator" };
  if (s.protected) return { error: s.why };
  return { sim: s };
}
function appOnSim(t, udid, bundleId) {
  if (!t.simctl || !BUNDLE_ID.test(bundleId ?? "")) return null;
  const c = run1(t.simctl, ["get_app_container", udid, bundleId], 10000);
  const l = run1(t.simctl, ["spawn", udid, "launchctl", "list"], 10000);
  return { installed: c.code === 0, pid: l.code === 0 ? appPid(l.out, bundleId) : null, known: l.code === 0 };
}

// --- operations on disk -------------------------------------------------------------------------------------
const lockFile = (base, project) => `${base}/locks/project-${hash16(project)}.json`;
function opsOf(base, project = null) {
  let names = []; try { names = readdirSync(base).filter((n) => SID.test(n)); } catch { /* none */ }
  const snap = { jobs: listJobs(), table: processTable() };
  return names.map((sid) => ({ sid, st: readJson(`${base}/${sid}/state.json`), req: readJson(`${base}/${sid}/op.json`) }))
    .filter((x) => x.req && (!project || x.req.project === project))
    .map(({ sid, st, req }) => {
      const c = classifyOp(sid, base, st, snap);
      const phase = st?.phase ?? (c.alive ? "starting" : "lost");
      return { sid, op: req.op, udid: req.udid ?? null, phase: c.kind === "lost" && !TERMINAL.has(phase) ? "lost" : phase, kind: c.kind, alive: c.alive,
        startedAt: st?.startedAt ?? req.at, endedAt: st?.endedAt ?? null, reason: st?.reason ?? null, exit: st?.exit ?? null, step: st?.step ?? null,
        diag: st?.diag ?? [], files: st?.files ?? null, artifact: st?.artifact ?? null, seq: st?.seq ?? 0, counts: st?.counts ?? null };
    }).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}
function takeLock(base, project, sid, op) {
  const file = lockFile(base, project);
  mkdirSync(`${base}/locks`, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try { writeFileSync(file, JSON.stringify({ sid, op, at: Date.now() }), { mode: 0o600, flag: "wx" }); return null; }
    catch (e) { if (e.code !== "EEXIST") return `lock: ${e.message}`; }
    const held = readJson(file);
    if (!held || !SID.test(held.sid ?? "")) return "a lock file is unreadable: nothing was started";
    const st = readJson(`${base}/${held.sid}/state.json`);
    const snap = { jobs: listJobs(), table: processTable() };
    if (!st && (Date.now() - (held.at ?? 0) < 60000 || snap.jobs?.has(labelOf(held.sid)))) return `${held.op ?? "an operation"} ${held.sid} is being started for this project`;
    const c = classifyOp(held.sid, base, st, snap);
    if (c.alive !== false) return `${held.op ?? "an operation"} ${held.sid} is already running for this project${c.alive === null ? " (cannot be verified)" : ""}`;
    rmSync(file, { force: true });
  }
  return "the lock could not be taken";
}
function freeLock(base, project, sid) { const f = lockFile(base, project); if (readJson(f)?.sid === sid) rmSync(f, { force: true }); }
/** The latest successful build of this project for this simulator, its .app verified. */
function builtApp(base, project, udid) {
  const b = opsOf(base, project).find((x) => x.op === "build" && x.udid === udid && x.phase === "succeeded" && x.artifact?.path);
  if (!b) return null;
  const a = b.artifact;
  const r = run1("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", `${a.path}/Info.plist`], 5000);
  return r.code === 0 && r.out.trim() === a.bundleId ? { ...a, sid: b.sid, at: b.endedAt } : null;
}

// --- --status -----------------------------------------------------------------------------------------------
async function statusCmd(o) {
  validate(o);
  const project = await projectOf(o.project);
  if (!project) return say({ ok: false, reason: "not-an-app" });
  const t = tools();
  const nat = nativeState(o.project, fsx);
  const plans = await plansFor(o, project, nat, t);
  const sim = simulators(t, o.base);
  const ops = existsSync(o.base) ? opsOf(o.base, o.project).slice(0, 10) : [];
  const sel = o.udid ? sim.sims.find((s) => s.udid === o.udid) ?? null : null;
  const app = sel && sel.state === "Booted" && !sel.protected && nat.bundleId ? appOnSim(t, o.udid, nat.bundleId) : null;
  const built = o.udid && existsSync(o.base) ? builtApp(o.base, o.project, o.udid) : null;
  return say({ ok: true, project: { dir: project.dir, name: project.name, runtime: project.runtime },
    native: { state: nat.state, why: nat.why ?? null, workspace: nat.workspace ?? null, scheme: nat.scheme ?? null, schemes: nat.schemes ?? [], bundleId: nat.bundleId ?? null, devScheme: nat.devScheme ?? null, productName: nat.productName ?? null },
    plans: { prebuild: showPlan(plans.prebuild), pods: showPlan(plans.pods), build: showPlan(plans.build) }, o1: plans.o1,
    tools: { xcode: Boolean(t.xcodebuild), simctl: Boolean(t.simctl), pod: Boolean(plans.pods.ok || plans.pods.reason !== "pod-not-found") },
    simulators: sim.sims, simError: sim.error, ops, built, app });
}

// --- --start ------------------------------------------------------------------------------------------------
const ended = (d) => Boolean(d?.loaded && !d.running && d.runs > 0 && d.lastExit && !/never exited/.test(d.lastExit));
async function startCmd(o) {
  validate(o, { sid: true });
  if (!o.op) throw new Error("--op is required");
  checkBase(o.base);
  const no = (reason, detail = null) => say({ ok: false, sid: o.sid, op: o.op, reason, detail }, 1);
  if (existsSync(`${o.base}/${o.sid}`)) return no("sid-used", "this operation id is already used");
  const j = jobDetail(o.sid);
  if (j === null) return no("launchd-unavailable", "launchd could not be asked: nothing was started");
  if (j.loaded) return no("job-exists", `the launchd job ${labelOf(o.sid)} already exists`);
  const project = await projectOf(o.project);
  if (!project) return no("not-an-app");
  const t = tools();
  const nat = nativeState(o.project, fsx);
  if (o.op === "build") { if (!o.udid) return no("no-simulator", "choose a simulator first"); const s = simOf(t, o.base, o.udid); if (s.error) return no("simulator", s.error); }
  const plan = (await plansFor(o, project, nat, t))[o.op];
  if (!plan.ok) return say({ ...plan, sid: o.sid }, 1);
  const busy = takeLock(o.base, o.project, o.sid, o.op);
  if (busy) return no("busy", busy);
  const release = () => freeLock(o.base, o.project, o.sid);
  const run = `${o.base}/${o.sid}`;
  mkdirSync(run, { mode: 0o700 });
  writeJson(`${run}/op.json`, { v: 1, sid: o.sid, op: o.op, project: o.project, udid: o.udid ?? null, pod: o.op === "pods" ? findPod(o.pod) : null, at: Date.now() });
  const dir = jobsDir(o.base);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!privateDirOk(dir)) { release(); return no("jobs-folder", "the jobs folder is not a private folder of yours"); }
  const plist = plistOf(o.base, o.sid), log = errOf(o.base, o.sid);
  const env = jobEnv(process.env, { node: process.execPath });
  const program = [process.execPath, SELF, "--managed", "launchd", "--base", o.base, "--sid", o.sid];
  try { writeFileSync(plist, plistXml({ label: labelOf(o.sid), program, cwd: o.base, env, log, umask: o.op === "build" ? 63 : 18 }), { mode: 0o600, flag: "wx" }); }
  catch (e) { release(); return no("job-file", e.message); }
  rmSync(log, { force: true }); writeFileSync(log, "", { mode: 0o600, flag: "wx" });
  const r = launchctl(["bootstrap", domain(), plist]);
  if (r.code !== 0) { rmSync(plist, { force: true }); rmSync(log, { force: true }); release(); return no("launchd-refused", `launchd refused the job (${r.code})`); }
  const until = Date.now() + 8000;
  while (Date.now() < until && !existsSync(`${run}/state.json`) && !ended(jobDetail(o.sid))) execFileSync("/bin/sleep", ["0.1"]);
  if (existsSync(`${run}/state.json`)) return say({ ok: true, sid: o.sid, op: o.op, label: labelOf(o.sid), plan: showPlan(plan) });
  if (!ended(jobDetail(o.sid))) return say({ ok: true, sid: o.sid, op: o.op, label: labelOf(o.sid), plan: showPlan(plan), slow: true });
  launchctl(["bootout", `${domain()}/${labelOf(o.sid)}`]);
  rmSync(plist, { force: true }); rmSync(log, { force: true }); release();
  return no("job-ended", "the job ended before the operation started");
}

// --- --managed launchd: the operation --------------------------------------------------------------------------
const SKIP = new Set(["node_modules", ".git", ".expo", "Pods", "build", "DerivedData"]);
function tree(dir, max = 20000) {
  const out = {};
  const walk = (d, rel) => {
    let names; try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      if (Object.keys(out).length >= max) return;
      if (SKIP.has(n)) continue;
      const p = `${d}/${n}`, r = rel ? `${rel}/${n}` : n;
      let s; try { s = lstatSync(p); } catch { continue; }
      if (s.isDirectory()) walk(p, r); else out[r] = `${s.size}:${Math.round(s.mtimeMs)}`;
    }
  };
  walk(dir, "");
  return out;
}
async function supervise(o) {
  validate(o, { sid: true, project: false });
  const run = `${o.base}/${o.sid}`;
  const req = readJson(`${run}/op.json`);
  const me = ps1(process.pid);
  let st = { v: 1, sid: o.sid, op: req?.op ?? null, project: req?.project ?? null, udid: req?.udid ?? null, phase: "running", supervisor: { pid: process.pid, start: me?.start ?? null },
    child: null, label: labelOf(o.sid), startedAt: Date.now(), at: Date.now(), endedAt: null, reason: null, exit: null, step: null, diag: [], files: null, artifact: null,
    seq: 0, counts: { lines: 0, dropped: 0, stderr: 0 } };
  const save = () => { st.at = Date.now(); writeJson(`${run}/state.json`, st); };
  const tail = []; let tailDirty = false, rate = { at: 0, n: 0, dropped: 0 };
  const logFile = `${run}/op.log`;
  const writeLog = (line) => { try { if (statSync(logFile, { throwIfNoEntry: false })?.size > LOG_MAX) renameSync(logFile, `${logFile}.1`); } catch { /* first */ } appendFileSync(logFile, line, { mode: 0o600 }); };
  const entry = (stream, text) => {
    const now = Date.now(), clean = redactLine(text);
    const kind = st.op === "build" ? buildDiag(clean) : /(^|\s)(error|\[!\])[:\s]/i.test(clean) ? "error" : null;
    if (kind === "error" && st.diag.length < DIAG_MAX) st.diag.push(clean.slice(0, 400));
    if (kind === "step") st.step = clean.replace(/\s\/\S+/g, (m) => ` …/${m.split("/").pop()}`).slice(0, 160);
    writeLog(`${new Date(now).toISOString()} ${stream.padEnd(6)} ${clean}\n`);   // the whole log keeps every line
    st.counts.lines++; if (stream === "stderr") st.counts.stderr++;
    if (stream !== "herdr" && kind !== "error") {
      if (now - rate.at >= 1000) rate = { at: now, n: 0, dropped: rate.dropped };
      if (++rate.n > RATE) { rate.dropped++; st.counts.dropped++; return; }   // the tail only: the log has it
    }
    tail.push({ seq: ++st.seq, t: now, stream, text: clean }); while (tail.length > TAIL) tail.shift();
    tailDirty = true;
  };
  const flushTail = () => { if (!tailDirty) return; tailDirty = false; let es = tail.slice(); while (es.length > 1 && JSON.stringify(es).length > TAIL_BYTES) es = es.slice(Math.ceil(es.length / 4)); writeJson(`${run}/tail.json`, { sid: o.sid, seq: st.seq, entries: es }); };
  const event = (text) => { entry("herdr", text); flushTail(); save(); };
  save();
  let finishing = false;
  const finish = (phase, reason) => {
    if (finishing) return; finishing = true;
    st.phase = phase; st.reason = reason; st.endedAt = Date.now();
    event(`${phase}: ${reason} (${Math.round((st.endedAt - st.startedAt) / 1000)} s)`);
    if (st.project) freeLock(o.base, st.project, o.sid);
    retireSelf(o);
    setTimeout(() => process.exit(phase === "succeeded" ? 0 : 1), 50);
  };
  if (!req || !OPS.includes(req.op) || !absOk(req.project)) return finish("failed", "the operation request is missing or invalid");
  const project = await projectOf(req.project);
  if (!project) return finish("failed", "the project is no longer a React Native app");
  const t = tools();
  const nat = nativeState(req.project, fsx);
  const plan = (await plansFor({ base: o.base, project: req.project, udid: req.udid ?? undefined, pod: req.pod ?? undefined }, project, nat, t))[req.op];
  if (!plan.ok) return finish("failed", `${plan.reason}${plan.detail ? `: ${plan.detail}` : ""}`);
  const before = req.op === "build" ? null : { tree: tree(req.project), pkg: fsx.read(`${req.project}/package.json`), lock: fsx.read(`${req.project}/package-lock.json`), app: fsx.read(`${req.project}/app.json`) };
  event(`${req.op}: ${showPlan(plan).command}  (in ${plan.cwd.replace(process.env.HOME ?? "\0", "~")}${Object.keys(plan.env).length ? `; ${showPlan(plan).env.join(" ")}` : ""})`);
  if (req.op === "build") mkdirSync(path.dirname(plan.artifact.split("/Build/")[0]), { recursive: true, mode: 0o700 });

  // pod is a script that runs its own Ruby, and the Podfile runs node: both on PATH (node's already is).
  const PATH = req.op === "pods" ? `${path.dirname(plan.program[0])}:${process.env.PATH ?? ""}` : process.env.PATH;
  const child = spawn(plan.program[0], plan.program.slice(1), { cwd: plan.cwd, env: { ...process.env, PATH, ...plan.env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  if (!child.pid) return finish("failed", "the operation could not be started");
  st.child = { pid: child.pid, start: ps1(child.pid)?.start ?? null }; save();
  for (const [stream, src] of [["stdout", child.stdout], ["stderr", child.stderr]]) {
    let buf = ""; src.setEncoding("utf8");
    src.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { entry(stream, buf.slice(0, i)); buf = buf.slice(i + 1); } if (buf.length > TEXT_MAX) { entry(stream, buf); buf = ""; } });
    src.on("end", () => { if (buf) entry(stream, buf); });
  }
  const tick = setInterval(() => { flushTail(); save(); }, 500);
  let cancelling = null;
  const cancel = (why) => {
    if (cancelling || finishing) return;
    cancelling = why; st.phase = "cancelling"; event(`Cancelling: ${why}`);
    try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
    setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const now = ps1(child.pid);
      if (now && now.start === st.child.start && now.pgid === child.pid) { event("It did not end within the time limit: forced"); try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }
    }, CANCEL_MS).unref();
  };
  process.on("SIGTERM", () => cancel(readJson(`${run}/cancel.json`)?.reason ?? "SIGTERM received"));
  process.on("SIGINT", () => cancel("SIGINT received"));
  child.on("exit", (code, signal) => {
    clearInterval(tick);
    try { process.kill(-child.pid, 0); process.kill(-child.pid, "SIGTERM"); } catch { /* the group is gone */ }
    setTimeout(() => {
      flushTail();
      st.exit = signal ? `signal ${signal}` : code;
      if (before) {
        const d = treeDiff(before.tree, tree(req.project));
        const cut = (a) => ({ count: a.length, list: a.slice(0, LIST_MAX) });
        st.files = { created: cut(d.created), modified: cut(d.modified), deleted: cut(d.deleted),
          packageJson: fsx.read(`${req.project}/package.json`) === before.pkg ? "unchanged" : "CHANGED", packageLock: fsx.read(`${req.project}/package-lock.json`) === before.lock ? "unchanged" : "CHANGED", appJson: fsx.read(`${req.project}/app.json`) === before.app ? "unchanged" : "CHANGED" };
      }
      if (cancelling) return finish("cancelled", cancelling);
      if (code !== 0) return finish("failed", `${req.op} ended with ${signal ? `signal ${signal}` : `exit code ${code}`}${st.diag.length ? `: ${st.diag[0].slice(0, 200)}` : ""}`);
      if (req.op === "build") {
        const r = run1("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", `${plan.artifact}/Info.plist`], 5000);
        const bid = r.out.trim();
        if (r.code !== 0) return finish("failed", "the build succeeded but its app was not found where Xcode puts it");
        if (bid !== plan.bundleId) return finish("failed", `the built app is ${bid}, not ${plan.bundleId}: not used`);
        st.artifact = { path: plan.artifact, bundleId: bid };
      }
      if (st.files && [st.files.packageJson, st.files.packageLock, st.files.appJson].includes("CHANGED")) entry("herdr", "Note: package.json, package-lock.json or app.json changed during this operation");
      finish("succeeded", req.op === "build" ? `${path.basename(plan.artifact)} built for the simulator` : req.op === "prebuild" ? `ios/ created (${st.files?.created.count ?? "?"} files)` : "CocoaPods installed");
    }, 100);
  });
}
function retireSelf(o) {
  if (o.managed !== "launchd") return;
  const log = errOf(o.base, o.sid);
  try { const t = readFileSync(log, "utf8"); if (t.trim()) writeFileSync(`${o.base}/${o.sid}/launchd.err`, redactLine(t.slice(-65536)), { mode: 0o600 }); } catch { /* none */ }
  rmSync(log, { force: true }); rmSync(plistOf(o.base, o.sid), { force: true });
  try { spawn("/bin/launchctl", ["bootout", `${domain()}/${labelOf(o.sid)}`], { detached: true, stdio: "ignore" }).unref(); } catch { /* gone */ }
}

// --- --cancel -----------------------------------------------------------------------------------------------
function cancelCmd(o) {
  validate(o, { sid: true, project: false });
  const st = readJson(`${o.base}/${o.sid}/state.json`);
  const c = classifyOp(o.sid, o.base, st, { jobs: listJobs(), table: processTable() });
  if (c.kind === "unknown") return say({ ok: false, reason: "unverifiable", detail: "launchd or the process table cannot be read: nothing was changed" }, 2);
  if (c.kind !== "running") return say({ ok: false, reason: "not-running", detail: `operation ${o.sid} is ${st?.phase ?? c.kind}: nothing to cancel` });
  writeJson(`${o.base}/${o.sid}/cancel.json`, { reason: "Cancelled from the React Native panel", at: Date.now() });
  const r = launchctl(["kill", "SIGTERM", `${domain()}/${labelOf(o.sid)}`]);
  return r.code === 0 ? say({ ok: true, sid: o.sid }) : say({ ok: false, reason: "launchd-refused", detail: `launchctl kill failed (${r.code})` });
}

// --- the app on a simulator ---------------------------------------------------------------------------------
async function appCmd(o, what) {
  validate(o, { udid: true, port: what === "open" });
  const no = (reason, detail = null) => say({ ok: false, reason, detail });
  const t = tools();
  if (!t.simctl) return no("xcode-not-found", "Xcode was not found");
  const s = simOf(t, o.base, o.udid);
  if (s.error) return no("simulator", s.error);
  if (s.sim.state !== "Booted") return no("not-booted", `${s.sim.name} is not booted: boot it in Devices (Herdr's React Native panel never boots simulators)`);
  const nat = nativeState(o.project, fsx);
  if (!nat.bundleId) return no("native-not-ready", nat.why ?? "the bundle identifier is not known");
  if (what === "install") {
    const app = builtApp(o.base, o.project, o.udid);
    if (!app) return no("not-built", "no verified build of this project for this simulator: Build first");
    const r = run1(t.simctl, ["install", o.udid, app.path], 180000);
    if (r.code !== 0) return no("install-failed", firstLine(r) || `simctl install failed (${r.code})`);
    const a = appOnSim(t, o.udid, nat.bundleId);
    return a?.installed ? say({ ok: true, installed: nat.bundleId, from: app.sid }) : no("install-unverified", "simctl install answered, but the app is not on the simulator");
  }
  const a = appOnSim(t, o.udid, nat.bundleId);
  if (what === "stop-app") {
    if (!a?.known) return no("unverifiable", "the simulator's processes cannot be listed: nothing was changed");
    if (!a.pid) return say({ ok: true, wasRunning: false });
    const r = run1(t.simctl, ["terminate", o.udid, nat.bundleId], 15000);
    const after = appOnSim(t, o.udid, nat.bundleId);
    return r.code === 0 && !after?.pid ? say({ ok: true, stopped: nat.bundleId, pid: a.pid }) : no("stop-failed", firstLine(r) || "the app is still running");
  }
  // open: the app connects to this project's Metro on [::1] (O1); Herdr starts no Metro here.
  if (!a?.installed) return no("not-installed", "install the app first");
  const ep = expoPaths(o.project);
  if (!nat.devScheme) return no("no-dev-client-scheme", "the app has no exp+ URL scheme: it is not an Expo development build");
  if (!ep?.cli || !o1Verified({ manifestJs: fsx.read(`${ep.cli}/build/src/start/server/middleware/ExpoGoManifestHandlerMiddleware.js`), urlCreatorJs: fsx.read(`${ep.cli}/build/src/start/server/UrlCreator.js`) }))
    return no("o1-unverified", "how this Expo CLI builds Metro URLs could not be verified: the app is not pointed at Metro");
  const m = await metroStatus(o.port);
  if (!m.ok || m.root !== o.project) return no("metro-not-ready", m.ok ? `Metro on [::1]:${o.port} serves another project` : `no Metro of this project answers on [::1]:${o.port}: start Metro first (Herdr never starts a second one)`);
  const url = devClientUrl(nat.devScheme, o.port);
  const l = run1(t.simctl, ["launch", o.udid, nat.bundleId], 30000);
  const pid = Number(/:\s*(\d+)\s*$/.exec(l.out.trim())?.[1]) || null;
  if (l.code !== 0 || !pid) return no("launch-failed", firstLine(l) || "simctl launch failed");
  const u = run1(t.simctl, ["openurl", o.udid, url], 30000);
  if (u.code !== 0) return no("openurl-failed", firstLine(u) || "simctl openurl failed");
  return say({ ok: true, pid, url, metro: `[::1]:${o.port}` });
}
function metroStatus(port) {
  return new Promise((res) => {
    const req = http.get({ host: "::1", port, path: "/status", timeout: 1500, agent: false }, (r) => {
      let body = ""; r.setEncoding("utf8");
      r.on("data", (d) => { body += d; if (body.length > 4096) req.destroy(); });
      r.on("end", () => {
        let root = null; const h = r.headers["x-react-native-project-root"];
        if (typeof h === "string" && h.length <= 1024) { try { root = decodeURI(h).replace(/\/+$/, ""); root = realpathSync(root); } catch { /* keep */ } }
        res({ ok: r.statusCode === 200 && body.trim() === "packager-status:running", root });
      });
    });
    req.on("timeout", () => { req.destroy(); res({ ok: false }); });
    req.on("error", () => res({ ok: false }));
  });
}

// --- main -----------------------------------------------------------------------------------------------
const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF);
if (isMain) {
  (async () => {
    let o;
    try { o = args(process.argv.slice(2)); } catch (e) { return say({ ok: false, reason: "usage", detail: e.message }, 64); }
    try {
      if (o.status) return await statusCmd(o);
      if (o.start) return await startCmd(o);
      if (o.cancel) return cancelCmd(o);
      if (o.install) return await appCmd(o, "install");
      if (o.open) return await appCmd(o, "open");
      if (o["stop-app"]) return await appCmd(o, "stop-app");
      if (o.managed === "launchd") return await supervise(o);
      return say({ ok: false, reason: "usage", detail: "one of --status, --start, --cancel, --install, --open, --stop-app" }, 64);
    } catch (e) { return say({ ok: false, reason: "error", detail: redactLine(String(e?.message ?? e)).slice(0, 300) }, 1); }
  })();
}
