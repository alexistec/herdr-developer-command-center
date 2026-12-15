#!/usr/bin/env node
// Flutter session supervisor (M4.1): owns one `flutter run --machine`, its stdin and stdout, for
// as long as the app runs. It belongs to no terminal, agent, panel or Herdr itself:
//
//   node supervisor.mjs --spawn <run arguments>   starts the supervisor in a session of its own
//                                                 (setsid), prints its pid and returns at once
//   node supervisor.mjs <run arguments>           the supervisor itself
//   node supervisor.mjs --cleanup --base B --sid S
//                                                 after a supervisor died: ends its own `flutter`
//                                                 process group (checked by its command line) and
//                                                 frees the device; nothing else
//
// Run arguments: --base <runs folder> --sid <8 hex> --sdk <SDK folder> --project <app folder>
//   --device <id> [--device-name <text>] --mode debug --target lib/main.dart [--flavor <name>]
//   [--simctl <path>] [--adb <path>]
//
// Its folder <base>/<sid>/ (0700; files 0600):
//   state.json   phase, project, device, appId, pids, last reload… (never the VM service token)
//   tail.json    the last 200 log entries, for the panel
//   run.log      the whole log as text (tokens removed), 2 × 5 MB at most
//   ctl.sock     requests: status, reload, restart, logs; stop with the panel's key
//   panel.key    that key (only the panel reads it)
//   vm.json      the VM service address, with its token (for a later attach; never logged)
// Ends: Stop, the app stopping, the device gone, `flutter` ending. Only then the device's lock
// is freed; the folder stays with state.json and the log until the panel removes it.
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { encode, decodeLine, Lines, redact, runArgs, checkRun, describe, SID, lockName } from "./protocol.mjs";
import { DEVICE_ID, parsePubspec } from "./discover.mjs";

const SELF = new URL(import.meta.url).pathname;
const LOG_MAX = 5 * 1024 * 1024, TAIL = 200, RING = 2000, TEXT_MAX = 4000;
const REQ_MAX = 4096, CONN_MAX = 8, PENDING_MAX = 16;
const RESTART_MS = 120000, STOP_APP_MS = 10000, SHUTDOWN_MS = 5000, TERM_MS = 3000;
// How often the device is looked for (the tests make it short).
const DEVICE_EVERY = Math.max(200, Number(process.env.FLUTTER_SUPERVISOR_DEVICE_MS) || 5000);

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) throw new Error(`unexpected ${k}`);
    const name = k.slice(2);
    if (["spawn", "cleanup"].includes(name)) { out[name] = true; continue; }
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
  return o;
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

// --- --cleanup: what a dead supervisor left -------------------------------------------------------
function cleanup(o) {
  if (!SID.test(o.sid ?? "")) throw new Error("bad --sid");
  checkBase(o.base);
  const run = `${o.base}/${o.sid}`, st = readJson(`${run}/state.json`);
  if (!st || st.sid !== o.sid) { process.stdout.write(`${JSON.stringify({ ok: false, error: "unknown session" })}\n`); return 2; }
  if (isSupervisor(st.pid, o.sid)) { process.stdout.write(`${JSON.stringify({ ok: false, error: "its supervisor is running: use Stop" })}\n`); return 2; }
  let killed = false;
  if (st.flutterPid && DEVICE_ID.test(st.device ?? "") && isFlutterRun(st.flutterPid, st.device)) {
    try { process.kill(-st.flutterPid, "SIGTERM"); killed = true; } catch { /* gone */ }
    const until = Date.now() + TERM_MS;
    while (groupAlive(st.flutterPid) && Date.now() < until) execFileSync("sleep", ["0.1"]);
    if (groupAlive(st.flutterPid) && isFlutterRun(st.flutterPid, st.device)) { try { process.kill(-st.flutterPid, "SIGKILL"); } catch { /* gone */ } }
  }
  if (DEVICE_ID.test(st.device ?? "")) freeLock(o.base, st.device, o.sid);
  for (const f of ["ctl.sock", "panel.key", "vm.json"]) rmSync(`${run}/${f}`, { force: true });
  const end = { ...st, phase: "ended", reason: killed ? "Its supervisor had stopped: its Flutter process was ended" : "Its supervisor had stopped", flutterPid: null, at: Date.now() };
  writeJson(`${run}/state.json`, end);
  process.stdout.write(`${JSON.stringify({ ok: true, result: { killedFlutter: killed } })}\n`);
  return 0;
}

// --- the supervisor -------------------------------------------------------------------------------
function supervise(o) {
  const run = `${o.base}/${o.sid}`;
  mkdirSync(run, { mode: 0o700 }); // fails if it exists: one supervisor per id
  const key = randomBytes(16).toString("hex");
  writeFileSync(`${run}/panel.key`, key, { mode: 0o600 });
  const started = Date.now();
  const state = {
    sid: o.sid, pid: process.pid, phase: "starting", project: o.project, projectName: parsePubspec(readFileSync(`${o.project}/pubspec.yaml`, "utf8")).name ?? path.basename(o.project), device: o.device, deviceName: o.deviceName,
    mode: o.mode, target: o.target, flavor: o.flavor ?? null, appId: null, flutterPid: null, startedAt: started, at: started,
    progress: null, last: null, counts: { logs: 0, errors: 0, reloads: 0, restarts: 0 }, reason: null, exitCode: null,
  };
  let seq = 0, logBytes = 0, tailDirty = false, ending = false, stopRequested = false, inFlight = null, pending = 0, conns = 0;
  const ring = [];
  const save = () => { state.at = Date.now(); writeJson(`${run}/state.json`, state); };
  const log = (kind, text) => {
    for (const raw of String(text ?? "").split("\n")) {
      const line = redact(raw).slice(0, TEXT_MAX);
      if (!line.trim() && kind !== "app") continue;
      const e = { seq: ++seq, t: Date.now(), kind, text: line };
      ring.push(e); if (ring.length > RING) ring.shift();
      state.counts.logs++; if (kind === "error") state.counts.errors++;
      const row = `${new Date(e.t).toISOString()} ${kind.padEnd(7)} ${line}\n`;
      if (logBytes + row.length > LOG_MAX) { try { renameSync(`${run}/run.log`, `${run}/run.log.1`); } catch { /* first */ } logBytes = 0; }
      appendFileSync(`${run}/run.log`, row, { mode: 0o600 }); logBytes += row.length;
      tailDirty = true;
    }
  };
  setInterval(() => { if (tailDirty) { tailDirty = false; writeJson(`${run}/tail.json`, { sid: o.sid, seq, entries: ring.slice(-TAIL) }); } }, 250).unref();
  save();

  const busy = takeLock(o.base, o.device, o.sid);
  const ext = busy ? null : externalOn(o.device);
  if (busy || ext) {
    log("error", busy ?? `Flutter is already running on this device outside Herdr (pid ${ext}); it is left alone`);
    if (!busy) freeLock(o.base, o.device, o.sid);
    Object.assign(state, { phase: "failed", reason: busy ?? "Flutter is already running on this device outside Herdr" });
    save(); writeJson(`${run}/tail.json`, { sid: o.sid, seq, entries: ring.slice(-TAIL) });
    rmSync(`${run}/panel.key`, { force: true });
    process.exit(3);
  }

  // `flutter` with the SDK's bin first on PATH, for this process only (the shell is not touched).
  const env = { ...process.env, PATH: `${o.sdk}/bin:${process.env.PATH ?? "/usr/bin:/bin"}` };
  const argv = runArgs({ device: o.device, mode: o.mode, target: o.target, flavor: o.flavor });
  log("tool", `flutter ${argv.join(" ")}  (in ${o.project})`);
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
    if (d && d.text) log(d.kind, d.text);
    save();
  };
  const out = new Lines((line) => { const d = decodeLine(line); if (d.messages) d.messages.forEach(onMessage); else if (d.text.trim()) log("output", d.text); });
  const err = new Lines((line) => { if (line.trim()) log("stderr", line); });
  child.stdout.on("data", (c) => out.push(c));
  child.stderr.on("data", (c) => err.push(c));

  // Reload and restart: one at a time; the answer is Flutter's {code, message}.
  const restart = async (full) => {
    if (inFlight) return { ok: false, error: { code: "busy", message: `A ${inFlight} is in progress` } };
    if (state.phase !== "running" || !state.appId) return { ok: false, error: { code: "not-running", message: `The app is not running (${state.phase})` } };
    inFlight = full ? "restart" : "reload";
    state.phase = full ? "restarting" : "reloading"; save();
    log("tool", full ? "Hot restart…" : "Hot reload…");
    const t0 = Date.now();
    const r = await send("app.restart", { appId: state.appId, fullRestart: full, reason: "manual" }, RESTART_MS);
    const ms = Date.now() - t0;
    inFlight = null;
    if (!ending && (state.phase === "reloading" || state.phase === "restarting")) state.phase = "running";
    const code = r.result?.code, message = redact(r.result?.message ?? r.error ?? "").slice(0, 2000);
    const ok = !r.error && code === 0;
    state.last = { what: full ? "restart" : "reload", ok, ms, message, at: Date.now() };
    state.counts[full ? "restarts" : "reloads"]++;
    log(ok ? "tool" : "error", `${full ? "Hot restart" : "Hot reload"} ${ok ? "done" : "failed"} in ${ms} ms${message ? `: ${message}` : ""}`);
    save();
    return ok ? { ok: true, result: { what: full ? "restart" : "reload", ms, message } } : { ok: false, error: { code: r.error ? "no-answer" : "flutter", message: message || `code ${code}` } };
  };

  // Stop: the app first (app.stop), then the tool (daemon.shutdown), then its process group.
  const stop = async (why) => {
    if (ending) return;
    ending = true; stopRequested = true;
    state.phase = "stopping"; state.reason = why; save();
    log("tool", `Stopping: ${why}`);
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
    if (stopRequested) state.phase = "stopped";
    else if (!state.runningAt) { state.phase = "failed"; state.reason = `The build or launch failed (flutter exited with ${code ?? signal})${state.reason ? `: ${state.reason.replace(/^The app stopped: /, "")}` : ""}`; }
    else if (state.appStopped) state.phase = "ended";
    else { state.phase = "failed"; state.reason = `Flutter ended unexpectedly (${code ?? signal})`; }
    log(state.phase === "failed" ? "error" : "tool", state.reason ?? "Stopped");
    // A process the tool started that outlived it (its group), ended too.
    if (groupAlive(child.pid)) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }
    resolveExit();
    finish();
  });
  child.on("error", (e) => { log("error", `flutter could not start: ${e.message}`); state.phase = "failed"; state.reason = "flutter could not start"; resolveExit(); finish(); });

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
      case "logs": {
        const tail = Math.max(1, Math.min(500, Number(req.tail) || 100));
        const since = Number(req.since) || 0;
        const kinds = req.errors ? new Set(["error", "warning", "stderr"]) : null;
        const entries = ring.filter((e) => e.seq > since && (!kinds || kinds.has(e.kind))).slice(-tail);
        return { ok: true, result: { seq, entries, log: `${run}/run.log` } };
      }
      case "stop":
        if (typeof req.key !== "string" || req.key !== key) return { ok: false, error: { code: "not-allowed", message: "Stop is only for the Flutter panel" } };
        stop("Stopped from the panel").catch(() => {});
        return { ok: true, result: { phase: "stopping" } };
      default: return { ok: false, error: { code: "unknown-op", message: "unknown operation" } };
    }
  };
  const sockPath = `${run}/ctl.sock`;
  const old = process.umask(0o177);
  server.listen(sockPath, () => { process.umask(old); try { chmodSync(sockPath, 0o600); } catch { /* */ } });

  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    save();
    writeJson(`${run}/tail.json`, { sid: o.sid, seq, entries: ring.slice(-TAIL) });
    freeLock(o.base, o.device, o.sid);
    for (const f of ["panel.key", "vm.json"]) rmSync(`${run}/${f}`, { force: true });
    server.close(); rmSync(sockPath, { force: true });
    setTimeout(() => process.exit(0), 50);
  }
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { stop(`${s} received`).catch(() => {}); });
  process.on("SIGHUP", () => {}); // no terminal is ours; a hang-up means nothing
}

// --- main -----------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
try {
  if (argv.includes("--spawn")) launch(argv);
  else if (argv.includes("--cleanup")) process.exitCode = cleanup(args(argv));
  else supervise(validate(args(argv)));
} catch (e) {
  process.stderr.write(`${e?.message ?? e}\n`);
  process.exit(64);
}
