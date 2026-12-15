// Devices mirroring backend (Node, one process per session, no UI). View only by default: the scrcpy
// server is started with control=false, so nothing can be injected into the phone. A session the
// person started in Control mode (--control) also opens scrcpy's control socket, and sends it only
// the events input.mjs allows, read from <run>/input/ (written by the mod) and checked again here.
//
//   phone: scrcpy-server (official, pinned version) --H.264--> adb forward to a Unix socket in a
//   private folder --> this helper --> ffmpeg (decode, JPEG) --> a ring of files Herdr's image() shows
//
// Talks to the mod only through private files and a Unix socket, all under <run> (0700):
//   lease       the mod rewrites it every second; older than LEASE_MS and the session ends
//   state.json  what the mod shows (status, size, last frame), replaced atomically
//   ctl.sock    "stop" ends the session now
// Everything this session created is removed when it ends, however it ends (asked, the phone
// unplugged, the mod gone, a crash of ffmpeg or adb, a signal). Nothing it did not start is touched.
//
// --kind (M3), the same lease, socket, lock and cleanup for all three:
//   android   (default) the mirroring above, in the panel
//   external  the official scrcpy window, started by this helper for this serial only, without
//             clipboard sync (and without control unless --control); it ends with the session
//   ios       a view-only preview of a booted iOS simulator: `simctl io <udid> screenshot` about
//             twice a second into the same ring of private files. Not live mirroring, no input.
//   ios --backend axe (M3.4, M3.5)  live: AXe v2.2.0's raw video (5 or 8 fps, half resolution),
//             only after every file of the private AXe folder matched axe-manifest.json and its
//             signature was checked, and always inside axe-nonet.sb (no IP networking). Turned
//             pictures (landscape) are made upright with macOS's sips. With --control, the
//             gestures in axe.mjs, one AXe process at a time, at most GESTURES_PENDING waiting.
import { spawn, execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseScrcpyVersion, unsupported, parseWmSize, maxSizeFor, serverArgs, StreamReader, JpegSplitter, jpegSize, SERIAL } from "./protocol.mjs";
import { SID, lockDir } from "./core.mjs";
import { validEvent, encode, deviceMessagesLength } from "./input.mjs";
import { AXE_VERSION, AXE_TEAM, IOS_RATES, IOS_SCALE, GESTURES_PENDING, TRANSPOSE, NEXT_ORIENTATION, interfaceOrientation, pointsFor, parseDisplays, appIsLandscape, validIosEvent, axeArgs, RawFrames } from "./axe.mjs";

// The mod rewrites the lease every second; this long without it, the mod is gone (Herdr quit or
// crashed). Long enough for a busy window not to end a session that is still being watched.
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
// --lease-ms only for the tests (a lease that runs out in a second, not fifteen).
const LEASE_MS = Math.min(60000, Math.max(500, Number(arg("lease-ms", 15000)) || 15000)), CONNECT_MS = 10000, RING = 12;
const AUD = Buffer.from([0, 0, 0, 1, 0x09, 0xf0]); // H.264 access unit delimiter (any slice type)
const view = arg("view"), serial = arg("serial"), short = Number(arg("short", 720)), fps = Number(arg("fps", 15));
const frames = arg("frames"), run = arg("run"), bitRate = Number(arg("bitrate", 4000000));
// Diagnostics only (M0 measurements): a 48×104 grey thumbnail and the times of each frame, in the
// private session folder, removed with it.
const measure = process.argv.includes("--measure");
const wantControl = process.argv.includes("--control");
const tool = { adb: arg("adb", "adb"), ffmpeg: arg("ffmpeg", "ffmpeg"), scrcpy: arg("scrcpy", "scrcpy"), server: arg("server") };
// Matches this session's server on the phone, and not the shell that runs pkill with it ("[x]"
// matches x; the shell's own text has the brackets). Nothing else may name the jar in that call.
const devicePattern = (id) => `'herdr-devices-[${id[0]}]${id.slice(1)}\\.jar'`;
// The external scrcpy window's title carries the session id: how its process is told from any other.
const windowTitle = (id, s) => `Herdr Devices ${id} - ${s}`;
function externalChild(pid, id, s) {
  try {
    const cmd = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
    return /(^|\/)scrcpy\s/.test(cmd) && cmd.includes(`--window-title=${windowTitle(id, s)}`) && cmd.includes(` -s ${s} `);
  } catch { return false; }
}
// An AXe stream of this simulator, started from the private AXe folder (sandbox-exec runs it in
// place: same pid, AXe's own command line).
function axeChild(pid, udid) {
  try {
    const cmd = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
    return /\/herdr-devices\/axe\/v[0-9.]+\/axe stream-video /.test(cmd) && cmd.includes(` --udid ${udid} `);
  } catch { return false; }
}
const cleanupOnly = process.argv.includes("--cleanup");
const kind = arg("kind", "android");
tool.simctl = arg("simctl");
// Live (AXe): the private AXe folder, the sandbox profile, Apple's devicectl (orientation) and the
// pinned manifest (the one next to this file; another only for the tests' fake AXe).
const backend = kind === "ios" && arg("backend") === "axe" ? "axe" : "shots";
const here = path.dirname(new URL(import.meta.url).pathname);
Object.assign(tool, { axeDir: arg("axe-dir"), sandbox: arg("sandbox", path.join(here, "axe-nonet.sb")), devicectl: arg("devicectl"),
  manifest: arg("manifest", path.join(here, "axe-manifest.json")), codesign: arg("codesign", "/usr/bin/codesign"),
  sandboxExec: arg("sandbox-exec", "/usr/bin/sandbox-exec"), sips: arg("sips", "/usr/bin/sips") });
const UDID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const abs = (p) => typeof p === "string" && p.startsWith("/") && !p.includes("\0");
const okAxe = backend !== "axe" || cleanupOnly || (abs(tool.axeDir) && abs(tool.sandbox) && abs(tool.manifest) && (!tool.devicectl || abs(tool.devicectl)) && IOS_RATES.includes(fps));
const okKind = kind === "android" || kind === "external" ? true : kind === "ios" ? UDID_RE.test(serial ?? "") && (cleanupOnly || /^\/.*\/simctl$/.test(tool.simctl ?? "")) && okAxe : false;
if (!okKind || !/^v\d{1,3}$/.test(view ?? "") || !SERIAL(serial) || !frames || !run || (!cleanupOnly && kind !== "ios" && (!tool.server || !(fps > 0 && fps <= 60) || !(short >= 240 && short <= 2160)))) {
  console.error("bad arguments"); process.exit(64);
}
process.umask(0o077);
// --cleanup --sid X: what a session left when its helper died without cleaning (killed, crashed).
// The same steps as stop(), for that session id only.
if (cleanupOnly) {
  const old = arg("sid");
  if (!SID(old)) { console.error("bad sid"); process.exit(64); }
  const run1 = (file, args) => new Promise((r) => execFile(file, args, { timeout: 5000 }, () => r()));
  if (kind === "android") {
    await run1("pkill", ["-f", `herdr-devices-${old}\\.jar`]);
    await run1(tool.adb, ["-s", serial, "shell", `pkill -f ${devicePattern(old)}`]);
    await run1(tool.adb, ["-s", serial, "shell", `rm -f /data/local/tmp/herdr-devices-${old}.jar`]);
    await run1(tool.adb, ["-s", serial, "forward", "--remove", `localfilesystem:${path.join(run, "dev.sock")}`]);
  }
  // The scrcpy window this session opened, if its helper died first: that very process only (its
  // pid from the session's state, its command line carrying this session's id and serial).
  if (kind === "external") {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(run, "state.json"), "utf8"));
      if (st.childPid > 1 && externalChild(st.childPid, old, serial)) process.kill(st.childPid, "SIGTERM");
    } catch {}
  }
  // Live (AXe): the stream this session started, if its helper died first: that process only.
  if (kind === "ios") {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(run, "state.json"), "utf8"));
      if (st.childPid > 1 && axeChild(st.childPid, serial)) process.kill(st.childPid, "SIGTERM");
    } catch {}
  }
  for (let i = 0; i < RING; i++) { try { fs.unlinkSync(path.join(frames, `${view}-${i}.jpg`)); } catch {} }
  // Everything but the text files asked to be kept (a log, to see why a session failed).
  const keep = new Set((arg("keep", "") || "").split(",").filter((k) => /^[a-z.]+$/.test(k) && !k.endsWith(".jpg")));
  try { for (const f of fs.readdirSync(run)) if (!keep.has(f)) fs.rmSync(path.join(run, f), { recursive: true, force: true }); } catch {}
  if (!keep.size) { try { fs.rmdirSync(run); } catch {} }
  // The device is free again, if this session had it.
  const lk = lockDir(frames, serial);
  try { if (JSON.parse(fs.readFileSync(path.join(lk, "owner.json"), "utf8")).sid === old) fs.rmSync(lk, { recursive: true, force: true }); } catch {}
  process.exit(0);
}
// The session id comes from the mod (it names the session's folder); scrcpy reads it as a Java
// int: 31 bits, 8 hex digits.
const sid = SID(arg("sid")) ? arg("sid") : (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, "0"), jar = `/data/local/tmp/herdr-devices-${sid}.jar`;
const devSock = path.join(run, "dev.sock"), ctlSock = path.join(run, "ctl.sock"), inputDir = path.join(run, "input");
const lock = lockDir(frames, serial), owner = path.join(lock, "owner.json");

// --- one session per device -----------------------------------------------------------------------
// mkdir is atomic: whoever makes the folder has the device. A folder whose helper is gone (killed,
// crashed) is taken over; one still being written (no owner yet) is given a moment.
function lockOwner() { try { return JSON.parse(fs.readFileSync(owner, "utf8")); } catch { return null; } }
function helperAlive(o) {
  if (!(o?.pid > 1) || !SID(o.sid)) return false;
  try { process.kill(o.pid, 0); } catch { return false; }
  try {
    const cmd = execFileSync("ps", ["-p", String(o.pid), "-o", "command="], { encoding: "utf8" });
    return cmd.includes("helper.mjs --view ") && cmd.includes(` --sid ${o.sid} `);
  } catch { return false; }
}
let locked = false;
function lockDevice() {
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 3; i++) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, sid, view, at: Date.now() }));
      locked = true;
      return null;
    } catch (e) { if (e.code !== "EEXIST") throw e; }
    const o = lockOwner();
    if (o && helperAlive(o)) return o;
    let age = 0;
    try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
    if (!o && age < 2000) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); continue; }
    fs.rmSync(lock, { recursive: true, force: true });
  }
  return lockOwner() ?? { view: null, sid: null };
}
function unlockDevice() {
  if (!locked) return;
  locked = false;
  if (lockOwner()?.sid === sid) { try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} }
}
const t0 = Date.now();
let state = { status: "starting", sid, pid: process.pid, view, serial, kind, short, fps, startedAt: t0, seq: 0 };
// A text log (never pictures), capped: a session of hours must not fill the disk.
let logged = 0;
const log = (...a) => {
  if (logged > 262144) return;
  const line = `${new Date().toISOString()} ${a.join(" ")}\n`;
  logged += line.length;
  try { fs.appendFileSync(path.join(run, "helper.log"), logged > 262144 ? `${new Date().toISOString()} log full: nothing more is written\n` : line); } catch {}
};

function publish(patch) {
  state = { ...state, ...patch, at: Date.now() };
  const tmp = path.join(run, `.state-${process.pid}.tmp`);
  try { fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, path.join(run, "state.json")); } catch (e) { log("state", e.message); }
}
const sh = (file, args, timeout = 15000) => new Promise((resolve) => {
  execFile(file, args, { timeout, encoding: "utf8", maxBuffer: 1 << 20 }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
});
const adb = (args, timeout) => sh(tool.adb, ["-s", serial, ...args], timeout);

const stats = { packets: 0, bytesIn: 0, decoded: 0, written: 0, dropped: 0, since: Date.now(), win: [] };
const istats = { inputs: 0, refused: 0 }; // Control mode: events sent to the phone, events refused
let child = null; // external: the scrcpy window; ios live: the AXe stream
const procs = new Set(); // ios live: AXe gestures, orientation checks, sips: short, killed on stop
let server = null, ffmpeg = null, video = null, ctl = null, ctrl = null, inputTimer = null, inputWatch = null, timer = null, stopping = null, forwarded = false, pushed = false;

function stop(status, reason) {
  if (stopping) return stopping;
  stopping = (async () => {
    log("stop", status, reason);
    clearInterval(timer);
    publish({ status: "stopping", reason });
    try { video?.destroy(); } catch {}
    try { ctl?.close(); } catch {}
    // Control ends first: nothing more reaches the phone once the session is stopping.
    clearInterval(inputTimer); try { inputWatch?.close(); } catch {}
    try { ctrl?.destroy(); } catch {}
    try { fs.rmSync(inputDir, { recursive: true, force: true }); } catch {}
    const kill = (p) => { if (p && p.exitCode === null && p.signalCode === null) { try { p.kill("SIGTERM"); } catch {} setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 1000).unref(); } };
    try { ffmpeg?.stdin.destroy(); } catch {}
    kill(ffmpeg); kill(server); kill(child);
    for (const p of procs) kill(p);
    // The window really gone before the device is free again.
    for (let i = 0; i < 30 && child && child.exitCode === null && child.signalCode === null; i++) await new Promise((r) => setTimeout(r, 50));
    // Only this session's server and jar: their names carry this session's id.
    if (pushed) { await adb(["shell", `pkill -f ${devicePattern(sid)}`], 4000); await adb(["shell", `rm -f ${jar}`], 4000); }
    if (forwarded) await adb(["forward", "--remove", `localfilesystem:${devSock}`], 4000);
    for (const f of [devSock, ctlSock]) { try { fs.unlinkSync(f); } catch {} }
    for (let i = 0; i < RING; i++) { try { fs.unlinkSync(path.join(frames, `${view}-${i}.jpg`)); } catch {} }
    for (const f of fs.readdirSync(run)) if (f.startsWith(".frame-") || f.startsWith(".shot-") || f.startsWith(".rot-")) { try { fs.unlinkSync(path.join(run, f)); } catch {} }
    unlockDevice();
    const leaseGone = reason === "lease" || reason === "closed";
    publish({ status, reason, stoppedAt: Date.now(), stopMs: Date.now() - stopAsked, frame: null });
    // Nobody is left to read the final state: remove the whole session folder.
    if (leaseGone) { try { fs.rmSync(run, { recursive: true, force: true }); } catch {} }
    process.exit(status === "error" ? 1 : 0);
  })();
  return stopping;
}
let stopAsked = 0;
const end = (status, reason) => { stopAsked ||= Date.now(); return stop(status, reason); };

for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => end("stopped", "signal"));
process.on("uncaughtException", (e) => { log("crash", e.stack); end("error", `helper error: ${e.message}`); });
process.on("unhandledRejection", (e) => { log("crash", String(e?.stack ?? e)); end("error", `helper error: ${e?.message ?? e}`); });

function leaseFresh() {
  try { return Date.now() - fs.statSync(path.join(run, "lease")).mtimeMs < LEASE_MS; } catch { return false; }
}

async function main() {
  fs.mkdirSync(run, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(run), 0o700);
  fs.chmodSync(run, 0o700);
  fs.mkdirSync(frames, { recursive: true, mode: 0o700 });
  fs.chmodSync(frames, 0o700);
  publish({ control: wantControl });
  log("start", `serial ${serial}, short side ${short}, ${fps} fps${wantControl ? ", control" : ", view only"}${measure ? ", measuring" : ""}`);
  if (!leaseFresh()) return end("stopped", "lease");
  // Control: a Unix socket in the private folder.
  try { fs.unlinkSync(ctlSock); } catch {}
  ctl = net.createServer((c) => {
    c.setEncoding("utf8");
    // "stop": the mod reads the final state and removes the folder; "close": the mod is going away,
    // so the folder goes too.
    c.on("data", (d) => {
      const what = String(d).trim();
      if (what === "stop" || what === "close") { c.end("ok\n"); end("stopped", what === "stop" ? "requested" : "closed"); } else c.end("?\n");
    });
    c.on("error", () => {});
  });
  ctl.listen(ctlSock);
  // One session per device: another panel showing it already -> say which, touch nothing.
  const other = lockDevice();
  if (other) {
    publish({ busy: { view: /^v\d{1,3}$/.test(other.view ?? "") ? other.view : null, sid: SID(other.sid) ? other.sid : null } });
    return end("error", "This device is already shown in another Devices panel");
  }
  let asked = 0;
  timer = setInterval(async () => {
    if (!leaseFresh()) return end("stopped", "lease");
    // No new picture for a while: the screen is off, or simply not changing (the encoder repeats
    // a still picture only for a moment). Ask the phone which (read-only).
    const quiet = Date.now() - (state.lastFrameAt ?? state.connectedAt ?? Date.now());
    if (kind !== "android") { if (!stopping) publish(kind === "ios" ? { received: stats.packets, written: stats.written, repeats: stats.repeats ?? 0, dropped: stats.dropped, ...(stats.rates?.() ?? {}) } : {}); return; } // a heartbeat: the mod sees it is alive
    if (state.status === "live" || state.status === "connecting") {
      if (quiet > 2000 && Date.now() - asked > 3000) {
        asked = Date.now();
        const w = /mWakefulness=(\w+)/.exec((await adb(["shell", "dumpsys power | grep mWakefulness="], 3000)).stdout)?.[1] ?? null;
        if (!stopping) publish({ screen: w === "Awake" ? "on" : w ? "off" : null });
      } else if (quiet <= 2000 && state.screen !== "on") publish({ screen: "on" });
      else publish({ packets: stats.packets, bytesIn: stats.bytesIn, decoded: stats.decoded, ...istats });
    } else publish({ packets: stats.packets, bytesIn: stats.bytesIn, decoded: stats.decoded, ...istats });
  }, 1000);

  if (kind === "ios") return backend === "axe" ? runAxe() : runIos();
  // The pinned version, and the official server file for it.
  const version = parseScrcpyVersion((await sh(tool.scrcpy, ["--version"])).stdout);
  let digest = null;
  try { digest = createHash("sha256").update(fs.readFileSync(tool.server)).digest("hex"); } catch {}
  const why = unsupported(version, digest);
  if (why) return end("error", why);
  if ((await adb(["get-state"], 5000)).stdout.trim() !== "device") return end("disconnected", "The device is not connected or not authorized");
  if (kind === "external") return runExternal();
  const phys = parseWmSize((await adb(["shell", "wm size"], 5000)).stdout);
  const maxSize = phys ? maxSizeFor(phys.width, phys.height, short) : 0;
  if (stopping) return;
  if ((await adb(["push", tool.server, jar], 15000)).code !== 0) return end("error", "Could not copy the scrcpy server to the device");
  pushed = true;
  try { fs.unlinkSync(devSock); } catch {}
  if ((await adb(["forward", `localfilesystem:${devSock}`, `localabstract:scrcpy_${sid}`], 5000)).code !== 0) return end("error", "Could not open the adb tunnel");
  forwarded = true;
  if (stopping) return;
  server = spawn(tool.adb, ["-s", serial, "shell", ...serverArgs({ version, jar, scid: sid, maxSize, maxFps: fps, bitRate, control: wantControl })], { stdio: ["ignore", "pipe", "pipe"] });
  // The phone may refuse injected input (Xiaomi/Redmi/POCO without "USB debugging (Security
  // settings)"): the server says so on each attempt. Shown in the panel, not left in a log.
  const fromServer = (d) => {
    const text = String(d);
    if (wantControl && !state.controlRefused && /Injecting input events requires|INJECT_EVENTS permission/.test(text)) publish({ controlRefused: true });
    log("server", text.trim());
  };
  server.stdout.on("data", fromServer);
  server.stderr.on("data", fromServer);
  server.on("exit", async (code) => {
    if (stopping) return;
    const st = (await adb(["get-state"], 3000)).stdout.trim();
    end(st === "device" ? "error" : "disconnected", st === "device" ? `The scrcpy server ended (${code})` : "The device was disconnected");
  });

  // The forward accepts at once and drops the connection while the server is not listening yet:
  // connect again until the first byte comes.
  const reader = new StreamReader();
  const deadline = Date.now() + CONNECT_MS;
  let first = null;
  while (!first && !stopping) {
    first = await new Promise((resolve) => {
      const c = net.connect(devSock);
      const fail = () => { c.destroy(); resolve(null); };
      c.once("error", fail);
      c.once("close", fail);
      c.once("data", (d) => { c.removeListener("close", fail); c.removeListener("error", fail); c.pause(); resolve({ c, d }); });
    });
    if (!first) { if (Date.now() > deadline) return end("error", "The device did not start streaming"); await new Promise((r) => setTimeout(r, 100)); }
  }
  if (stopping) { first?.c.destroy(); return; }
  video = first.c;

  // Control mode: the server accepts the control socket right after the video one (and only then
  // sends the device name). Closing it ends the server, so it lives exactly as long as the session.
  if (wantControl) {
    while (!ctrl && !stopping) {
      ctrl = await new Promise((resolve) => {
        const c = net.connect(devSock);
        const fail = () => { c.destroy(); resolve(null); };
        c.once("error", fail);
        c.once("close", fail);
        c.once("connect", () => { c.removeListener("close", fail); c.removeListener("error", fail); resolve(c); });
      });
      if (!ctrl) { if (Date.now() > deadline) return end("error", "The device did not open the control channel"); await new Promise((r) => setTimeout(r, 100)); }
    }
    if (stopping) { ctrl?.destroy(); return; }
    // What the phone sends back (only clipboard replies exist, and none is ever asked for): read
    // and dropped, never logged.
    let back = Buffer.alloc(0);
    ctrl.on("data", (d) => {
      back = Buffer.concat([back, d]);
      const n = deviceMessagesLength(back);
      if (n < 0) { log("control", "unknown message from the device, dropped"); back = Buffer.alloc(0); } else back = back.subarray(n);
    });
    ctrl.on("error", () => {});
    // Closed by the phone's side: the cable pulled (both sockets go), or the server ended.
    ctrl.on("close", async () => {
      if (stopping) return;
      const st = (await adb(["get-state"], 3000)).stdout.trim();
      end(st === "device" ? "error" : "disconnected", st === "device" ? "The control channel closed" : "The device was disconnected");
    });
    fs.mkdirSync(inputDir, { recursive: true, mode: 0o700 });
  }

  const input = ["-hide_banner", "-loglevel", "error", "-threads", "1", "-flags", "low_delay",
    "-probesize", "32", "-analyzeduration", "0", "-f", "h264", "-i", "pipe:0"];
  // One thread for the JPEG encoder too: with frame threads it holds a frame back (~1 frame of delay).
  const jpeg = ["-fps_mode", "passthrough", "-pix_fmt", "yuvj420p", "-c:v", "mjpeg", "-q:v", "5", "-threads", "1", "-f", "image2pipe", "pipe:1"];
  stats.since = Date.now();
  let writing = false, slot = 0, size = null, configs = 0;
  const lat = []; // arrival -> written, ms, the last 100

  // A decoder per picture size. scrcpy restarts its encoder when the picture changes size (the
  // phone turned), and starts with a new config packet; FFmpeg would keep the first size and squash
  // the rest into it, so each config packet after the first gets a new FFmpeg. The old one is
  // retired: what it still had is dropped, and its exit is not an error.
  function startDecoder() {
    const proc = spawn(tool.ffmpeg, measure
      ? [...input, "-filter_complex", "[0:v]split=2[a][b];[b]scale=48:104:flags=area,format=gray[t]", "-map", "[a]", ...jpeg, "-map", "[t]", "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:3"]
      : [...input, ...jpeg], { stdio: ["pipe", "pipe", "pipe", ...(measure ? ["pipe"] : [])] });
    const dec = { proc, retired: false, arrivals: [], thumbs: [] };
    if (measure) {
      let tb = Buffer.alloc(0);
      proc.stdio[3].on("data", (d) => { tb = Buffer.concat([tb, d]); while (tb.length >= 4992) { dec.thumbs.push(tb.subarray(0, 4992).toString("base64")); tb = tb.subarray(4992); } });
    }
    // A retired decoder complains about the delimiter left after its last frame: not news.
    proc.stderr.on("data", (d) => { if (!dec.retired && !stopping) log("ffmpeg", String(d).trim()); });
    proc.stdin.on("error", () => {});
    proc.on("exit", (code) => { if (!stopping && !dec.retired) end("error", `The video decoder stopped (${code})`); });
    const split = new JpegSplitter();
    proc.stdout.on("data", (chunk) => {
      if (dec.retired) return;
      for (const jpeg of split.feed(chunk)) shown(jpeg, dec);
    });
    return dec;
  }
  function retire(dec) {
    if (!dec) return;
    dec.retired = true;
    try { dec.proc.stdin.end(); } catch {}
    const p = dec.proc;
    setTimeout(() => { if (p.exitCode === null && p.signalCode === null) { try { p.kill("SIGKILL"); } catch {} } }, 1000).unref();
  }
  let dec = startDecoder();
  ffmpeg = dec.proc;

  function shown(jpeg, from) {
    stats.decoded++;
    const arrival = from.arrivals.shift() ?? null, decodedAt = Date.now(), thumb = from.thumbs.shift() ?? null;
    if (writing) { stats.dropped++; return; } // the newest wins; never queue stale frames
    writing = true;
    const s = slot; slot = (slot + 1) % RING;
    const dims = jpegSize(jpeg) ?? size;
    const tmp = path.join(run, `.frame-${s}.tmp`), dst = path.join(frames, `${view}-${s}.jpg`);
    fs.writeFile(tmp, jpeg, { mode: 0o600 }, (err) => {
      if (!err && !stopping) { try { fs.renameSync(tmp, dst); } catch (e) { err = e; } }
      writing = false;
      if (err || stopping) return;
      stats.written++;
      const now = Date.now();
      if (arrival) { lat.push(now - arrival); if (lat.length > 100) lat.shift(); }
      if (measure) fs.appendFile(path.join(run, "measure.jsonl"), JSON.stringify({ seq: stats.written, slot: s, arrival, decodedAt, written: now, thumb }) + "\n", () => {});
      stats.win.push(now);
      while (stats.win.length && now - stats.win[0] > 2000) stats.win.shift();
      const rotated = size && dims && (size.width > size.height) !== (dims.width > dims.height);
      size = dims;
      publish({ status: "live", lastFrameAt: now, screen: "on", seq: stats.written, slot: s, frame: `mods/devices-frames/${view}-${s}.jpg`, width: dims?.width, height: dims?.height,
        orientation: dims && dims.width > dims.height ? "landscape" : "portrait", rotations: (state.rotations ?? 0) + (rotated ? 1 : 0),
        decoders: configs, fpsWritten: +(stats.win.length / Math.min(2, (now - stats.since) / 1000 || 1)).toFixed(1), packets: stats.packets, decoded: stats.decoded,
        dropped: stats.dropped, firstFrameMs: state.firstFrameMs ?? now - t0, bytes: jpeg.length,
        pipeMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null });
    });
  }

  // Control mode: the mod writes <run>/input/<n>.json, n = 1, 2, 3…, each {sid, events}. Read in
  // order, every event checked again (input.mjs) against the picture now on show, then removed.
  let inputSeq = 1, waitingSince = 0;
  function pumpInput() {
    if (stopping || !ctrl) return;
    for (let n = 0; n < 50; n++) {
      const f = path.join(inputDir, `${inputSeq}.json`);
      let text = null;
      try { text = fs.readFileSync(f, "utf8"); } catch {}
      let batch = null;
      if (text !== null) { try { batch = JSON.parse(text); } catch {} }
      if (!batch) {
        // Not there yet, or still being written. A later one waiting for a second: this one is lost.
        const later = text !== null || fs.existsSync(path.join(inputDir, `${inputSeq + 1}.json`));
        if (!later) return;
        waitingSince ||= Date.now();
        if (Date.now() - waitingSince < 1000) return;
        try { fs.unlinkSync(f); } catch {}
        inputSeq++; waitingSince = 0; istats.refused++;
        continue;
      }
      waitingSince = 0;
      try { fs.unlinkSync(f); } catch {}
      inputSeq++;
      if (batch.sid !== sid || !Array.isArray(batch.events) || batch.events.length > 500) { istats.refused++; continue; }
      for (const e of batch.events) {
        if (!validEvent(e, size)) { istats.refused++; continue; }
        ctrl.write(Buffer.from(encode(e)));
        istats.inputs++;
      }
    }
  }
  if (ctrl) {
    inputTimer = setInterval(pumpInput, 20);
    try { inputWatch = fs.watch(inputDir, () => pumpInput()); inputWatch.on("error", () => {}); } catch {}
  }

  const feed = (d) => {
    for (const e of reader.feed(d)) {
      if (e.type === "meta") { publish({ status: "connecting", connectedAt: Date.now(), device: e.name, width: e.width, height: e.height }); continue; }
      stats.packets++; stats.bytesIn += e.data.length;
      if (e.config && configs++ > 0) {
        log("decoder", `new picture configuration (${configs}): restarting the decoder`);
        retire(dec);
        dec = startDecoder();
        ffmpeg = dec.proc;
      }
      if (!e.config) { dec.arrivals.push(Date.now()); if (dec.arrivals.length > 300) dec.arrivals.shift(); }
      // FFmpeg's raw H.264 reader hands a frame over only once it sees where the next begins.
      // scrcpy sends whole frames, so an access unit delimiter after each one says "complete"
      // at once, instead of a frame later (100 ms or more on a still screen).
      dec.proc.stdin.write(e.config ? e.data : Buffer.concat([e.data, AUD]));
    }
  };
  video.on("data", (d) => { try { feed(d); } catch (e) { end("error", `Bad stream: ${e.message}`); } });
  video.on("error", () => {});
  video.on("close", async () => {
    if (stopping) return;
    const st = (await adb(["get-state"], 3000)).stdout.trim();
    end(st === "device" ? "error" : "disconnected", st === "device" ? "The video stream ended" : "The device was disconnected");
  });
  feed(first.d);
  video.resume();
}

// --- external: the official scrcpy window -----------------------------------------------------------
// For this serial only, without audio, never turning the screen on, without clipboard sync, and
// with --no-control unless the session was started in Control. scrcpy runs its own server and
// tunnel (and removes them when it quits); this helper holds the device's lock while the window is
// open and closes the window when the session ends.
async function runExternal() {
  const args = ["-s", serial, "--no-audio", "--no-power-on", "--no-clipboard-autosync", `--window-title=${windowTitle(sid, serial)}`,
    ...(wantControl ? [] : ["--no-control"])];
  if (stopping) return;
  child = spawn(tool.scrcpy, args, { stdio: ["ignore", "pipe", "pipe"] });
  publish({ status: "connecting", external: true, childPid: child.pid, device: serial, connectedAt: Date.now() });
  log("external", `scrcpy window for ${serial}${wantControl ? ", control" : ", view only"}`);
  const fromScrcpy = (d) => {
    const text = String(d);
    if (wantControl && !state.controlRefused && /Injecting input events requires|INJECT_EVENTS permission/.test(text)) publish({ controlRefused: true });
    // scrcpy's log has the device and renderer, never screen content; the clipboard is never synced.
    log("scrcpy", text.trim().slice(0, 500));
    if (state.status === "connecting" && /Texture:|Renderer:|INFO: Device:/.test(text)) publish({ status: "live", lastFrameAt: Date.now() });
  };
  child.stdout.on("data", fromScrcpy);
  child.stderr.on("data", fromScrcpy);
  child.on("error", (e) => { if (!stopping) end("error", `Could not run scrcpy: ${e.message}`); });
  child.on("exit", async (code) => {
    if (stopping) return;
    if (code === 0) return end("stopped", "The scrcpy window was closed");
    const st = (await adb(["get-state"], 3000)).stdout.trim();
    end(st === "device" ? "error" : "disconnected", st === "device" ? `scrcpy ended (${code})` : "The device was disconnected");
  });
  // No line to go by (an older log format): a window still open after 3 s is shown as live.
  setTimeout(() => { if (!stopping && state.status === "connecting" && child.exitCode === null) publish({ status: "live", lastFrameAt: Date.now() }); }, 3000).unref();
}

// --- ios: a view-only preview from screenshots ----------------------------------------------------
// Apple's public simctl only. Each picture is written in the private session folder (umask 077),
// then moved into this view's ring of files, like the Android frames, and removed the same way.
async function runIos() {
  const udid = serial;
  const listed = async () => {
    const r = await sh(tool.simctl, ["list", "-j", "devices"], 15000);
    try { for (const l of Object.values(JSON.parse(r.stdout).devices)) for (const d of l) if (d.udid === udid) return d; } catch {}
    return null;
  };
  const d0 = await listed();
  if (stopping) return;
  if (!d0 || d0.state !== "Booted") return end("disconnected", "The simulator is not booted");
  publish({ status: "connecting", ios: true, device: String(d0.name ?? udid).slice(0, 60), connectedAt: Date.now() });
  const period = Math.max(400, Math.round(1000 / Math.min(fps || 2, 2)));
  let slot = 0, fails = 0;
  while (!stopping) {
    const t = Date.now();
    const tmp = path.join(run, `.shot-${slot}.jpg`);
    const r = await sh(tool.simctl, ["io", udid, "screenshot", "--type=jpeg", tmp], 15000);
    if (stopping) { try { fs.unlinkSync(tmp); } catch {} return; }
    let jpeg = null;
    if (r.code === 0) { try { fs.chmodSync(tmp, 0o600); jpeg = fs.readFileSync(tmp); } catch {} }
    const dims = jpeg && jpegSize(jpeg);
    if (!dims) {
      try { fs.unlinkSync(tmp); } catch {}
      const d = await listed();
      if (stopping) return;
      if (!d || d.state !== "Booted") return end("disconnected", "The simulator was shut down");
      if (++fails >= 4) return end("error", `simctl could not take a screenshot: ${String(r.stderr || r.stdout).trim().split("\n")[0].slice(0, 160)}`);
      await new Promise((res) => setTimeout(res, 500));
      continue;
    }
    fails = 0;
    const dst = path.join(frames, `${view}-${slot}.jpg`);
    try { fs.renameSync(tmp, dst); } catch (e) { log("ios", e.message); continue; }
    stats.written++;
    const now = Date.now();
    stats.win.push(now);
    while (stats.win.length && now - stats.win[0] > 4000) stats.win.shift();
    publish({ status: "live", lastFrameAt: now, seq: stats.written, slot, frame: `mods/devices-frames/${view}-${slot}.jpg`, width: dims.width, height: dims.height,
      orientation: dims.width > dims.height ? "landscape" : "portrait", fpsWritten: +(stats.win.length / Math.min(4, (now - t0) / 1000 || 1)).toFixed(1),
      firstFrameMs: state.firstFrameMs ?? now - t0, shotMs: now - t });
    slot = (slot + 1) % RING;
    const wait = period - (Date.now() - t);
    if (wait > 0) await new Promise((res) => setTimeout(res, wait));
  }
}

// --- ios, Live (AXe) --------------------------------------------------------------------------------
// The pinned AXe, checked before every session: the folder is private, holds exactly the files and
// links of axe-manifest.json with the same SHA-256, and the binary and its two frameworks carry a
// valid signature of the pinned team. Nothing is fixed, unquarantined or re-signed: any difference
// refuses the session (Preview still works).
async function verifyAxe() {
  let m = null;
  try { m = JSON.parse(fs.readFileSync(tool.manifest, "utf8")); } catch { return "its manifest (axe-manifest.json) is missing"; }
  if (m?.version !== AXE_VERSION || m?.team !== AXE_TEAM || !m.files || !m.links) return "the manifest is not the one for AXe " + AXE_VERSION;
  const dir = tool.axeDir;
  let st = null;
  try { st = fs.lstatSync(dir); } catch { return `AXe ${AXE_VERSION} is not installed: run ~/.config/herdr-app/mods/devices/install-axe.sh once`; }
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o022)) return "its folder is not private to you";
  const files = {}, links = {};
  const walk = (rel) => {
    for (const n of fs.readdirSync(path.join(dir, rel))) {
      const r = rel ? `${rel}/${n}` : n, p = path.join(dir, r), s = fs.lstatSync(p);
      if (s.isSymbolicLink()) links[r] = fs.readlinkSync(p);
      else if (s.isDirectory()) walk(r);
      else files[r] = s.isFile() ? p : null;
    }
  };
  try { walk(""); } catch (e) { return `its folder could not be read (${e.code ?? e.message})`; }
  const want = Object.keys(m.files), have = Object.keys(files);
  const extra = have.find((r) => !(r in m.files)), missing = want.find((r) => !(r in files));
  if (extra) return `an unexpected file is in its folder: ${extra.slice(0, 80)}`;
  if (missing) return `a file is missing: ${missing.slice(0, 80)}`;
  for (const [r, t] of Object.entries(m.links)) if (links[r] !== t) return `a link differs: ${r.slice(0, 80)}`;
  const xl = Object.keys(links).find((r) => !(r in m.links));
  if (xl) return `an unexpected link is in its folder: ${xl.slice(0, 80)}`;
  for (const r of want) {
    if (!files[r]) return `not a plain file: ${r.slice(0, 80)}`;
    const h = createHash("sha256");
    await new Promise((res, rej) => fs.createReadStream(files[r]).on("data", (d) => h.update(d)).on("end", res).on("error", rej)).catch(() => null);
    if (h.digest("hex") !== m.files[r]) return `${r.slice(0, 80)} does not match the pinned AXe ${AXE_VERSION}`;
  }
  for (const r of ["axe", "Frameworks/FBControlCore.framework", "Frameworks/FBSimulatorControl.framework"]) {
    const p = path.join(dir, r);
    if ((await sh(tool.codesign, ["--verify", "--strict", "--deep", p], 20000)).code !== 0) return `the code signature of ${r} is not valid`;
    const d = await sh(tool.codesign, ["-dvv", p], 20000);
    const lines = String(d.stderr).split("\n");
    if (!lines.includes(`TeamIdentifier=${AXE_TEAM}`) || !lines.some((l) => l.startsWith("Authority=Developer ID Application:"))) return `${r} is not signed with Developer ID, team ${AXE_TEAM}`;
  }
  let prof = "";
  try { prof = fs.readFileSync(tool.sandbox, "utf8"); } catch {}
  if (!/\(deny network-outbound \(remote ip\)\)/.test(prof) || !/\(deny network-bind \(local ip\)\)/.test(prof)) return "its network-restricted sandbox profile is missing";
  if (!fs.existsSync(tool.sandboxExec)) return "macOS's sandbox-exec is not available, so AXe can't be kept off the network";
  return null;
}

async function runAxe() {
  const udid = serial, axe = path.join(tool.axeDir, "axe");
  const listed = async () => {
    const r = await sh(tool.simctl, ["list", "-j", "devices"], 15000);
    try { for (const l of Object.values(JSON.parse(r.stdout).devices)) for (const d of l) if (d.udid === udid) return d; } catch {}
    return null;
  };
  // Only a simulator: a booted one in simctl's list (AXe would also take a physical device's id).
  const d0 = await listed();
  if (stopping) return;
  if (!d0 || d0.state !== "Booted") return end("disconnected", "The simulator is not booted");
  publish({ status: "connecting", ios: true, backend: "axe", device: String(d0.name ?? udid).slice(0, 60), connectedAt: Date.now(), control: wantControl });
  const tv = Date.now();
  const why = await verifyAxe();
  if (stopping) return;
  if (why) return end("error", `Live (AXe) refused: ${why}. Preview still works.`);
  publish({ verifyMs: Date.now() - tv });
  // Every AXe or devicectl run: inside the sandbox, tracked, killed if the session ends first.
  const boxed = (file, args, timeout) => new Promise((resolve) => {
    const p = execFile(tool.sandboxExec, ["-f", tool.sandbox, file, ...args], { timeout, encoding: "utf8", maxBuffer: 32 << 20 }, (error, stdout, stderr) => {
      procs.delete(p); resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
    procs.add(p);
  });
  const shown = parseDisplays((await boxed(axe, ["displays", "--udid", udid], 20000)).stdout);
  if (stopping) return;
  if (!shown) return end("error", "Live (AXe) could not read the simulator's screen size. Preview still works.");
  const portrait = { width: shown.width, height: shown.height };

  // The picture: one AXe process for the whole session.
  child = spawn(tool.sandboxExec, ["-f", tool.sandbox, axe, "stream-video", "--udid", udid, "--format", "raw", "--fps", String(fps), "--scale", String(IOS_SCALE)],
    { stdio: ["ignore", "pipe", "pipe"] });
  publish({ childPid: child.pid, ptWidth: portrait.width, ptHeight: portrait.height });
  log("axe", `stream for ${udid} at ${fps} fps, scale ${IOS_SCALE}${wantControl ? ", control" : ", view only"}`);
  // AXe's messages, without its once-a-second "Captured N frames" progress; no picture is ever written there.
  child.stderr.on("data", (d) => {
    const text = String(d).split("\n").filter((l) => l.trim() && !/^Captured \d+ frames/.test(l.trim())).join("\n").trim();
    if (text) log("axe", text.slice(0, 300));
  });
  child.on("error", (e) => { if (!stopping) end("error", `Could not run AXe: ${e.message}`); });
  child.on("exit", async (code) => {
    if (stopping) return;
    const d = await listed();
    if (stopping) return;
    if (!d || d.state !== "Booted") return end("disconnected", "The simulator was shut down");
    end("error", `AXe stopped streaming (${code}). Press Preview to use screenshots instead.`);
  });

  let orient = "portrait", geo = 1, slot = 0, size = null, writing = false, last = null, lastAt = Date.now();
  const queue = []; // gestures checked and waiting, run one at a time
  let gesturing = false, inputSeq = 1, waitingSince = 0;
  const inWin = [];
  stats.since = Date.now();
  // Pictures a second over the last two seconds: received from AXe, and written (changed ones).
  stats.rates = () => {
    const now = Date.now(), span = Math.min(2, (now - stats.since) / 1000 || 1);
    for (const w of [inWin, stats.win]) while (w.length && now - w[0] > 2000) w.shift();
    return { fpsIn: +(inWin.length / span).toFixed(1), fpsWritten: +(stats.win.length / span).toFixed(1) };
  };
  function write(jpeg, o) {
    if (stopping || o !== orient) return;
    if (writing) { stats.dropped++; return; } // the newest wins
    const dims = jpegSize(jpeg);
    if (!dims) { stats.dropped++; return; }
    writing = true;
    const s = slot; slot = (slot + 1) % RING;
    const tmp = path.join(run, `.frame-${s}.tmp`), dst = path.join(frames, `${view}-${s}.jpg`);
    fs.writeFile(tmp, jpeg, { mode: 0o600 }, (err) => {
      if (!err && !stopping) { try { fs.renameSync(tmp, dst); } catch (e) { err = e; } }
      writing = false;
      if (err || stopping) return;
      stats.written++;
      const now = Date.now();
      stats.win.push(now);
      while (stats.win.length && now - stats.win[0] > 2000) stats.win.shift();
      size = dims;
      const pts = pointsFor(orient, portrait);
      publish({ status: "live", lastFrameAt: now, seq: stats.written, slot: s, frame: `mods/devices-frames/${view}-${s}.jpg`, width: dims.width, height: dims.height,
        orientation: orient === "portrait" ? "portrait" : "landscape", interface: orient, geo, ptWidth: pts.width, ptHeight: pts.height,
        ...stats.rates(), received: stats.packets, repeats: stats.repeats ?? 0, dropped: stats.dropped, firstFrameMs: state.firstFrameMs ?? now - t0, bytes: jpeg.length, ...istats });
    });
  }
  // Landscape: AXe sends the screen as it is built (portrait), turned. sips makes it upright, one
  // picture at a time; a newer one waiting replaces the older.
  let turning = false, nextTurn = null;
  function turn(jpeg, o) {
    if (turning) { if (nextTurn) stats.dropped++; nextTurn = { jpeg, o }; return; }
    turning = true;
    const a = path.join(run, ".rot-in.jpg"), b = path.join(run, ".rot-out.jpg");
    try { fs.writeFileSync(a, jpeg, { mode: 0o600 }); } catch { turning = false; return; }
    const p = execFile(tool.sips, ["-r", TRANSPOSE[o] === 2 ? "270" : "90", a, "--out", b], { timeout: 5000 }, (err) => {
      procs.delete(p);
      turning = false;
      let out = null;
      if (!err && !stopping) { try { out = fs.readFileSync(b); } catch {} }
      for (const f of [a, b]) { try { fs.unlinkSync(f); } catch {} }
      if (out) write(out, o);
      if (nextTurn && !stopping) { const n = nextTurn; nextTurn = null; turn(n.jpeg, n.o); }
    });
    procs.add(p);
  }
  const frames$ = new RawFrames();
  let still = 0, stillAt = 0;
  child.stdout.on("data", (d) => {
    let list;
    try { list = frames$.feed(d); } catch (e) { return end("error", `AXe sent a bad picture (${e.message})`); }
    for (const j of list) {
      const now = Date.now();
      stats.packets++; lastAt = now;
      inWin.push(now);
      while (inWin.length && now - inWin[0] > 2000) inWin.shift();
      // AXe sends the same picture again while nothing moves: a change is written at once (and
      // reloaded by Herdr); a still picture again 0.7 s later, then every 1.5 s, because Herdr
      // sometimes misses the first reload of a ring file (after the picture changed size, or
      // a file of an earlier session): the screen on show always settles within 1.5 s.
      const same = last && last.length === j.length && Buffer.compare(last, j) === 0;
      if (same && now - stillAt < (still ? 1500 : 700)) { stats.repeats = (stats.repeats ?? 0) + 1; continue; }
      if (same) still++; else { still = 0; last = Buffer.from(j); }
      stillAt = now;
      if (TRANSPOSE[orient]) turn(last, orient); else write(last, orient);
    }
  });

  // Orientation: Apple's devicectl says which way the device is held; whether the app on show
  // turned with it (the Home Screen of an iPhone never does) only AXe's describe-ui can tell.
  let devOrient = "portrait", appLand = false, probing = false, tick = 0;
  const setOrientation = (o) => {
    if (o === orient) return;
    log("orientation", `${orient} -> ${o}`);
    orient = o; geo++; last = null; nextTurn = null;
    if (queue.length) { istats.refused += queue.length; queue.length = 0; } // aimed at the old picture
    publish({ interface: o, orientation: o === "portrait" ? "portrait" : "landscape", geo, rotations: (state.rotations ?? 0) + 1 });
  };
  async function probe(force = false) {
    if (probing || stopping) return;
    probing = true;
    try {
      if (tool.devicectl) {
        const r = await boxed(tool.devicectl, ["device", "orientation", "get", "--device", udid, "-q", "-j", "-"], 10000);
        try {
          const o = JSON.parse(r.stdout).result;
          const v = /^landscape|^portrait/.test(o?.deviceOrientation ?? "") ? o.deviceOrientation : o?.deviceOrientationNonFlat;
          if (typeof v === "string") devOrient = v;
        } catch {}
      }
      const land = devOrient.startsWith("landscape");
      // Upright device: looked at now and then (a landscape-only app); turned device, or the
      // picture still landscape (turning back): at every check.
      if (force || land || orient !== "portrait" || tick % 5 === 0) {
        const a = appIsLandscape((await boxed(axe, ["describe-ui", "--udid", udid], 10000)).stdout);
        if (a !== null) appLand = a;
      }
      tick++;
      if (!stopping) setOrientation(interfaceOrientation(devOrient, appLand, orient));
    } finally { probing = false; }
  }
  const orientTimer = setInterval(() => { if (!gesturing) probe(); }, 1500);
  probe(true);

  // Control (M3.5): the mod writes <run>/input/<n>.json, {sid, events}; each event checked here
  // again, queued (at most GESTURES_PENDING), and run one at a time.
  async function runGestures() {
    if (gesturing) return;
    gesturing = true;
    try {
      while (queue.length && !stopping) {
        const e = queue.shift();
        if (e.g !== geo || !size) { istats.refused++; continue; } // the picture turned meanwhile
        if (e.t === "rotate") {
          if (!tool.devicectl) { istats.refused++; continue; }
          const next = NEXT_ORIENTATION[orient] ?? "portrait";
          const r = await boxed(tool.devicectl, ["device", "orientation", "set", "--device", udid, next, "-q"], 10000);
          if (r.code === 0) { istats.inputs++; devOrient = next; await new Promise((res) => setTimeout(res, 700)); await probe(true); }
          else { istats.failed = (istats.failed ?? 0) + 1; log("rotate", String(r.stderr).trim().split("\n")[0].slice(0, 200)); }
          continue;
        }
        const args = axeArgs(e, size, pointsFor(orient, portrait), udid);
        if (!args) { istats.refused++; continue; }
        const r = await boxed(axe, args, 15000);
        if (r.code === 0) istats.inputs++;
        else { istats.failed = (istats.failed ?? 0) + 1; log("gesture", e.t, String(r.stderr || r.stdout).trim().split("\n")[0].slice(0, 200)); }
        publish({ ...istats, pending: queue.length });
      }
    } finally { gesturing = false; }
  }
  function pumpInput() {
    if (stopping) return;
    for (let n = 0; n < 50; n++) {
      const f = path.join(inputDir, `${inputSeq}.json`);
      let text = null;
      try { text = fs.readFileSync(f, "utf8"); } catch {}
      let batch = null;
      if (text !== null) { try { batch = JSON.parse(text); } catch {} }
      if (!batch) {
        const later = text !== null || fs.existsSync(path.join(inputDir, `${inputSeq + 1}.json`));
        if (!later) break;
        waitingSince ||= Date.now();
        if (Date.now() - waitingSince < 1000) break;
        try { fs.unlinkSync(f); } catch {}
        inputSeq++; waitingSince = 0; istats.refused++;
        continue;
      }
      waitingSince = 0;
      try { fs.unlinkSync(f); } catch {}
      inputSeq++;
      if (batch.sid !== sid || !Array.isArray(batch.events) || batch.events.length > GESTURES_PENDING) { istats.refused++; continue; }
      for (const e of batch.events) {
        if (!validIosEvent(e, size, geo) || queue.length >= GESTURES_PENDING) { istats.refused++; continue; }
        queue.push(e);
      }
    }
    if (queue.length) runGestures();
  }
  if (wantControl) {
    fs.mkdirSync(inputDir, { recursive: true, mode: 0o700 });
    inputTimer = setInterval(pumpInput, 30);
    try { inputWatch = fs.watch(inputDir, () => pumpInput()); inputWatch.on("error", () => {}); } catch {}
  }

  // No first picture, or none for a long while (AXe sends one even when nothing moves): a failure.
  let checkedAt = Date.now();
  const watch = setInterval(async () => {
    if (stopping) { clearInterval(watch); clearInterval(orientTimer); return; }
    // Shut down meanwhile (Xcode, the Simulator app, the panel): the session ends as disconnected.
    if (Date.now() - checkedAt >= 5000) {
      checkedAt = Date.now();
      const d = await listed();
      if (stopping) return;
      if (d && d.state !== "Booted") return end("disconnected", "The simulator was shut down");
    }
    const quiet = Date.now() - lastAt;
    if (stats.packets === 0 && Date.now() - tv > 20000) return end("error", "AXe sent no picture. Press Preview to use screenshots instead.");
    if (stats.packets > 0 && quiet > 10000) {
      const d = await listed();
      if (stopping) return;
      if (!d || d.state !== "Booted") return end("disconnected", "The simulator was shut down");
      end("error", "AXe stopped sending pictures. Press Preview to use screenshots instead.");
    }
  }, 1000);
}

main().catch((e) => { log("main", e.stack); end("error", e.message); });
