// Phase E (M0/M1): the Devices pane mod (view-only Android mirroring) and its backend.
//   1. pure parts: adb lists, settings, session ids, the pinned scrcpy version, the server's
//      arguments, the stream and JPEG parsers, the frame ring, aspect ratio
//   2. helper.mjs, a real process with the real FFmpeg, against a fake adb and scrcpy (fixtures/
//      devices): no phone, no adb server; synthetic test-pattern video, no screen content
//   3. main.js (the mod) with an isolated host: selection, start/stop/close races, crash recovery
// Run: node --test tests/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import * as mobile from "../mods/devices/mobile.mjs";
import { functionsFrom } from "./mod-view.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const local = (p) => new URL(`../mods/${p}`, import.meta.url);
const core = await import(local("devices/core.mjs"));
const protocol = await import(local("devices/protocol.mjs"));
const input = await import(local("devices/input.mjs"));
const avd = await import(local("devices/avd.mjs"));
const simctl = await import(local("devices/simctl.mjs"));
const providers = await import(local("devices/providers.mjs"));
const axeMod = await import(local("devices/axe.mjs"));
const { parseDevices, SERIAL, settingsFrom, unusable, SID, newSid, FINAL } = core;
const { SUPPORTED, unsupported, parseScrcpyVersion, parseWmSize, maxSizeFor, serverArgs, StreamReader, JpegSplitter, jpegSize } = protocol;
// Short paths: a Unix socket path is at most 104 bytes on macOS, and its temporary folder is long.
const top = realpathSync(mkdtempSync(join(tmpdir().length > 40 ? "/tmp" : tmpdir(), "dv-")));
test.after(() => rmSync(top, { recursive: true, force: true }));

// --- 1. pure parts --------------------------------------------------------------------------------

test("adb device list: several devices, their state and model", () => {
  const list = parseDevices(`List of devices attached
EX4MPLE0001            device usb:0-1 product:exphone1xx model:EX_PHONE1 device:exphone1 transport_id:11
emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:2
0123456789ABCDEF       unauthorized usb:0-2 transport_id:3
ZY22                   offline transport_id:4

`);
  assert.deepEqual(list.map((d) => [d.serial, d.state]), [["EX4MPLE0001", "device"], ["emulator-5554", "device"], ["0123456789ABCDEF", "unauthorized"], ["ZY22", "offline"]]);
  assert.equal(list[0].model, "EX PHONE1");
  assert.equal(list[1].emulator, true);
  assert.equal(unusable(list[0]), null);
  assert.match(unusable(list[2]), /USB debugging/i);
  assert.match(unusable(list[3]), /offline/i);
  assert.ok(unusable(undefined), "nothing chosen: cannot start");
  assert.deepEqual(parseDevices("List of devices attached\n\n"), []);
});

test("serials and session ids are checked before they reach a command line", () => {
  for (const good of ["EX4MPLE0001", "emulator-5554", "192.168.1.5:5555"]) assert.ok(SERIAL(good), good);
  for (const bad of ["", "-s", "a b", "x;rm", "$(id)", "a".repeat(65), null]) assert.ok(!SERIAL(bad), String(bad));
  for (let i = 0; i < 2000; i++) assert.ok(SID(newSid()));
  assert.equal(newSid(() => 0.9999999999), "7fffffff", "31 bits: scrcpy reads it as a Java int");
  assert.equal(newSid(() => 0), "00000000");
  assert.ok(!SID("80000000") && !SID("ABCDEF12") && !SID("1234567"));
  assert.deepEqual([...FINAL].sort(), ["disconnected", "error", "stopped"]);
});

test("settings: only the offered resolutions and frame rates", () => {
  assert.deepEqual(settingsFrom(null), { short: 720, fps: 15 });
  assert.deepEqual(settingsFrom("not json"), { short: 720, fps: 15 });
  assert.deepEqual(settingsFrom(JSON.stringify({ short: 480, fps: 30 })), { short: 480, fps: 30 });
  assert.deepEqual(settingsFrom(JSON.stringify({ short: 4000, fps: 240 })), { short: 720, fps: 15 });
});

test("scrcpy: only the pinned version with its official server", () => {
  const sha = SUPPORTED["3.3.4"].serverSha256;
  assert.equal(parseScrcpyVersion("scrcpy 3.3.4 <https://github.com/Genymobile/scrcpy>\n\nDependencies (compiled / linked):"), "3.3.4");
  assert.equal(unsupported("3.3.4", sha), null);
  assert.match(unsupported("3.3.3", sha), /not supported/);
  assert.match(unsupported("4.0", sha), /not supported/);
  assert.match(unsupported(null, sha), /not found/);
  assert.match(unsupported("3.3.4", "0".repeat(64)), /does not match/);
  assert.match(unsupported("3.3.4", null), /does not match/);
});

test("server arguments: view-only, no audio, the session's own jar and id", () => {
  const a = serverArgs({ version: "3.3.4", jar: "/data/local/tmp/herdr-devices-1a2b3c4d.jar", scid: "1a2b3c4d", maxSize: 1560, maxFps: 15, bitRate: 4000000 });
  const line = a.join(" ");
  assert.equal(a[0], "CLASSPATH=/data/local/tmp/herdr-devices-1a2b3c4d.jar");
  assert.equal(a[a.indexOf("com.genymobile.scrcpy.Server") + 1], "3.3.4", "the version comes first");
  for (const p of ["control=false", "audio=false", "video=true", "tunnel_forward=true", "video_codec=h264", "scid=1a2b3c4d", "max_size=1560", "max_fps=15", "power_on=false", "stay_awake=false", "clipboard_autosync=false", "cleanup=true"]) assert.ok(a.includes(p), p);
  assert.doesNotMatch(line, /control=true|show_touches|turn_screen_off/);
  assert.throws(() => serverArgs({ version: "3.3.3", jar: "/data/local/tmp/herdr-devices-1a2b3c4d.jar", scid: "1a2b3c4d" }), /unsupported/);
  assert.throws(() => serverArgs({ version: "3.3.4", jar: "/data/local/tmp/x.jar; rm -rf /", scid: "1a2b3c4d" }), /server path/);
  assert.throws(() => serverArgs({ version: "3.3.4", jar: "/data/local/tmp/herdr-devices-1a2b3c4d.jar", scid: "9a2b3c4d" }), /31 bits/);
});

test("picture size: the short side asked for, never upscaled, a multiple of 8", () => {
  assert.deepEqual(parseWmSize("Physical size: 1080x2340\n"), { width: 1080, height: 2340 });
  assert.deepEqual(parseWmSize("Physical size: 1080x2340\nOverride size: 720x1560\n"), { width: 720, height: 1560 });
  assert.equal(parseWmSize("error"), null);
  assert.equal(maxSizeFor(1080, 2340, 720), 1560);
  assert.equal(maxSizeFor(1080, 2340, 480), 1040);
  assert.equal(maxSizeFor(2340, 1080, 480), 1040, "landscape: the same long side");
  assert.equal(maxSizeFor(720, 1280, 720), 0, "already that small: native size");
  assert.equal(maxSizeFor(0, 0, 720), 0);
  assert.equal(maxSizeFor(1080, 2400, 720) % 8, 0);
});

const header = (w, h) => { const b = Buffer.alloc(77); b[0] = 0; b.write("Fake Phone", 1); b.writeUInt32BE(0x68323634, 65); b.writeUInt32BE(w, 69); b.writeUInt32BE(h, 73); return b; };
const packet = (data, { config = false, key = false } = {}) => {
  const h = Buffer.alloc(12);
  h.writeBigUInt64BE((config ? 1n << 63n : 0n) | (key ? 1n << 62n : 0n) | 1234n, 0);
  h.writeUInt32BE(data.length, 8);
  return Buffer.concat([h, data]);
};

test("scrcpy video stream: header and packets, however the bytes are split", () => {
  const all = Buffer.concat([header(720, 1560), packet(Buffer.from("SPSPPS"), { config: true }), packet(Buffer.from("frame-1"), { key: true }), packet(Buffer.from("frame-2"))]);
  for (const step of [1, 5, 13, all.length]) {
    const r = new StreamReader(), out = [];
    for (let i = 0; i < all.length; i += step) out.push(...r.feed(all.subarray(i, i + step)));
    assert.deepEqual(out.map((e) => e.type === "meta" ? ["meta", e.name, e.width, e.height] : [e.config, e.key, String(e.data)]),
      [["meta", "Fake Phone", 720, 1560], [true, false, "SPSPPS"], [false, true, "frame-1"], [false, false, "frame-2"]], `chunks of ${step}`);
  }
  const vp8 = header(720, 1560); vp8.writeUInt32BE(0x76703820, 65);
  assert.throws(() => new StreamReader().feed(vp8), /codec/);
  const huge = Buffer.alloc(12); huge.writeUInt32BE(64 * 1024 * 1024, 8);
  assert.throws(() => new StreamReader().feed(Buffer.concat([header(10, 10), huge])), /too large/);
});

// A real JPEG from FFmpeg when it is there, else a hand-made minimal one (the size is in SOF0).
function sampleJpeg(w, h) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=gray:size=${w}x${h}`, "-frames:v", "1", "-f", "mjpeg", "pipe:1"], { maxBuffer: 1 << 24 });
  if (r.status === 0 && r.stdout.length) return r.stdout;
  const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}

test("JPEG stream: pictures split at their markers, size and orientation read from them", () => {
  const a = sampleJpeg(64, 128), b = sampleJpeg(128, 64);
  const s = new JpegSplitter(), got = [];
  const all = Buffer.concat([a, b, a]);
  for (let i = 0; i < all.length; i += 7) got.push(...s.feed(all.subarray(i, i + 7)));
  assert.equal(got.length, 3);
  assert.deepEqual(got.map((j) => jpegSize(j)), [{ width: 64, height: 128 }, { width: 128, height: 64 }, { width: 64, height: 128 }]);
  assert.equal(jpegSize(Buffer.from("not a jpeg")), null);
});

const render = functionsFrom(local("devices/render.js"), { image: () => ({}), div: () => ({}) }, ["FileRing", "fit", "RING", "ringFile"]);
const plain = (v) => JSON.parse(JSON.stringify(v)); // from the module's own realm into this one

test("aspect ratio: the frame fits the pane without stretching, either way round", () => {
  assert.deepEqual(plain(render.fit({ width: 400, height: 1000 }, { width: 720, height: 1560 })), { width: 400, height: 866 });
  assert.deepEqual(plain(render.fit({ width: 1000, height: 400 }, { width: 720, height: 1560 })), { width: 184, height: 400 });
  assert.deepEqual(plain(render.fit({ width: 1000, height: 400 }, { width: 1560, height: 720 })), { width: 866, height: 400 });
  assert.equal(render.fit({ width: 0, height: 400 }, { width: 1, height: 1 }), null);
  assert.equal(render.fit({ width: 10, height: 10 }, null), null);
});

test("frame ring: the same files every session; a frame shows once it has had time to load", async () => {
  assert.equal(render.ringFile("v2", 11), "mods/devices-frames/v2-11.jpg");
  const timers = [], cx = { notify() {}, timer: { after(ms, fn) { timers.push({ ms, fn }); } } };
  const ring = new render.FileRing("v1", { reloadMs: 200 });
  ring.frame({ seq: 1, slot: 0 }, cx);
  ring.frame({ seq: 1, slot: 0 }, cx); // the same frame read twice
  ring.frame({ seq: 2, slot: 12 }, cx); // not a slot
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 200);
  assert.deepEqual(plain(ring.stack), []);
  timers[0].fn(cx);
  assert.deepEqual(plain(ring.stack), [0]);
  ring.frame({ seq: 3, slot: 1 }, cx);
  ring.reset(); // stopped before it loaded: it must not come back
  timers[1].fn(cx);
  assert.deepEqual(plain(ring.stack), []);
  assert.equal(ring.total, 0);
});

// --- 2. the helper, against a fake adb ------------------------------------------------------------

const FIX = join(here, "fixtures/devices");
const HELPER = fileURLToPath(local("devices/helper.mjs"));
const OFFICIAL = ["/opt/homebrew/share/scrcpy/scrcpy-server", "/usr/local/share/scrcpy/scrcpy-server"].find((p) => existsSync(p));
const officialOk = OFFICIAL && createHash("sha256").update(readFileSync(OFFICIAL)).digest("hex") === SUPPORTED["3.3.4"].serverSha256;
const FFMPEG = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
const skipHelper = !(officialOk && FFMPEG) && "needs the official scrcpy-server 3.3.4 file (it is only read, never sent anywhere) and ffmpeg";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 10000) {
  const t = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
const aliveProc = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function phone(devices = { FAKE01: "device" }) {
  const dir = mkdtempSync(join(top, "p-"));
  const adbDir = join(dir, "adb"), frames = join(dir, "frames");
  mkdirSync(adbDir); mkdirSync(frames);
  const set = (d) => writeFileSync(join(adbDir, "devices.json"), JSON.stringify(d));
  set(devices);
  return {
    dir, adbDir, frames, set,
    calls: () => { try { return readFileSync(join(adbDir, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } },
    // What a session may leave on the "phone" or in adb: a running server, a forward.
    servers: () => readdirSync(adbDir).filter((f) => f.startsWith("server-")),
    forwards: () => readdirSync(adbDir).filter((f) => f.startsWith("fwd-")).map((f) => Number(readFileSync(join(adbDir, f), "utf8"))).filter(aliveProc),
    frameFiles: () => readdirSync(frames).filter((f) => f.endsWith(".jpg")),
  };
}

function session(ph, { serial = "FAKE01", stream = "portrait.json", env = {}, server = OFFICIAL, leaseMs, view = "v1", control = false, kind = null, scrcpy = join(FIX, "fake-scrcpy"), argv = null } = {}) {
  const sid = newSid(), run = join(ph.frames, ".run", view, sid);
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "lease"), "");
  let leasing = true;
  const lease = setInterval(() => { if (leasing) { try { const t = new Date(); utimesSync(join(run, "lease"), t, t); } catch {} } }, 200);
  const args = [HELPER, "--view", view, "--sid", sid, "--serial", serial, "--short", "720", "--fps", "15", "--frames", ph.frames, "--run", run,
    "--adb", join(FIX, "fake-adb.mjs"), "--ffmpeg", FFMPEG, "--scrcpy", scrcpy, "--server", server, ...(leaseMs ? ["--lease-ms", String(leaseMs)] : []), ...(control ? ["--control"] : []),
    ...(kind ? ["--kind", kind] : [])];
  if (argv) args.splice(0, args.length, HELPER, "--view", view, "--sid", sid, "--frames", ph.frames, "--run", run, ...argv, ...(leaseMs ? ["--lease-ms", String(leaseMs)] : []));
  const child = spawn(process.execPath, args, { stdio: "ignore", env: { ...process.env, FAKE_ADB_DIR: ph.adbDir, FAKE_STREAM: join(FIX, stream), ...env } });
  const exited = new Promise((r) => child.on("exit", (code, signal) => { clearInterval(lease); r({ code, signal }); }));
  const state = () => { try { return JSON.parse(readFileSync(join(run, "state.json"), "utf8")); } catch { return null; } };
  const tell = (what) => new Promise((resolve, reject) => {
    const c = net.connect(join(run, "ctl.sock"));
    c.on("error", reject);
    c.on("data", (d) => { resolve(String(d).trim()); c.destroy(); });
    c.on("connect", () => c.write(what + "\n"));
  });
  const live = () => until("a live picture", () => state()?.status === "live" && state());
  return { sid, run, child, exited, state, tell, live, stopLease: () => { leasing = false; } };
}

/** Nothing of the session left: no frames, no server on the "phone", no forward, no sockets. */
function assertClean(ph, s, { runGone = false } = {}) {
  assert.deepEqual(ph.frameFiles(), [], "frames");
  assert.deepEqual(ph.servers(), [], "a server still on the phone");
  assert.deepEqual(ph.forwards(), [], "an adb forward still open");
  if (runGone) assert.ok(!existsSync(s.run), "the session folder");
  else for (const f of ["dev.sock", "ctl.sock", "lease.tmp"]) assert.ok(!existsSync(join(s.run, f)), f);
  if (existsSync(s.run)) assert.deepEqual(readdirSync(s.run).filter((f) => f.startsWith(".frame-")), []);
  assert.ok(!aliveProc(s.child.pid), "helper still running");
}

test("helper: mirrors the chosen device only, private files, and removes everything on Stop", { skip: skipHelper }, async () => {
  const ph = phone({ FAKE01: "device", FAKE02: "device" });
  const s = session(ph, { serial: "FAKE02" });
  const st = await s.live();
  assert.equal(st.width, 64); assert.equal(st.height, 128); assert.equal(st.orientation, "portrait");
  assert.equal(statSync(s.run).mode & 0o777, 0o700);
  assert.equal(statSync(dirname(s.run)).mode & 0o777, 0o700);
  assert.equal(statSync(ph.frames).mode & 0o777, 0o700);
  await until("frames", () => ph.frameFiles().length);
  for (const f of ph.frameFiles()) assert.equal(statSync(join(ph.frames, f)).mode & 0o777, 0o600, f);
  assert.ok(ph.frameFiles().every((f) => /^v1-([0-9]|1[01])\.jpg$/.test(f)), "only this view's ring");
  assert.equal(await s.tell("stop"), "ok");
  assert.equal((await s.exited).code, 0);
  assert.equal(s.state().status, "stopped");
  assert.equal(s.state().reason, "requested");
  assertClean(ph, s);
  const calls = ph.calls();
  assert.ok(calls.length > 5);
  for (const c of calls) { assert.deepEqual(c.slice(0, 2), ["-s", "FAKE02"], c.join(" ")); assert.ok(!c.includes("FAKE01")); }
  const fwd = calls.find((c) => c[2] === "forward" && c[3] !== "--remove");
  assert.match(fwd[3], /^localfilesystem:\//, "a Unix socket, not a TCP port");
  assert.equal(fwd[4], `localabstract:scrcpy_${s.sid}`);
  const srv = calls.find((c) => c.includes("app_process"));
  assert.ok(srv.includes("control=false") && srv.includes("3.3.4"));
  assert.ok(calls.some((c) => c[3]?.startsWith("pkill -f 'herdr-devices-[")), "the phone's server is ended by its own name");
  assert.ok(calls.some((c) => c[3] === `rm -f /data/local/tmp/herdr-devices-${s.sid}.jar`));
});

test("helper: an unsupported scrcpy, or a server file that is not the official one, is refused before touching the phone", { skip: skipHelper }, async () => {
  const ph = phone();
  const a = session(ph, { env: { FAKE_SCRCPY_VERSION: "3.3.3" } });
  assert.equal((await a.exited).code, 1);
  assert.equal(a.state().status, "error");
  assert.match(a.state().reason, /3\.3\.3 is not supported/);
  const bogus = join(ph.dir, "scrcpy-server"); writeFileSync(bogus, "not the server");
  const b = session(ph, { server: bogus });
  assert.equal((await b.exited).code, 1);
  assert.match(b.state().reason, /does not match the official/);
  assert.deepEqual(ph.calls(), [], "no adb command at all");
  assertClean(ph, a); assertClean(ph, b);
});

test("helper: the cable pulled ends the session as disconnected and cleans; plugged back, a new session works", { skip: skipHelper }, async () => {
  const ph = phone();
  const a = session(ph);
  await a.live();
  ph.set({ FAKE01: "offline" });
  await a.exited;
  assert.equal(a.state().status, "disconnected");
  assert.match(a.state().reason, /disconnected/);
  assertClean(ph, a);
  ph.set({ FAKE01: "device" });
  const b = session(ph);
  await b.live();
  await b.tell("stop");
  await b.exited;
  assertClean(ph, b);
});

test("helper: the phone turned: the new size is shown, not squashed into the old one", { skip: skipHelper }, async () => {
  const ph = phone();
  const s = session(ph, { stream: "rotate.json" });
  const st = await until("landscape", () => s.state()?.orientation === "landscape" && s.state());
  assert.equal(st.width, 128); assert.equal(st.height, 64);
  assert.equal(st.rotations, 1);
  assert.equal(st.decoders, 2);
  await until("every frame", () => s.state()?.decoded === 20);
  await s.tell("stop");
  await s.exited;
  assertClean(ph, s);
});

test("helper: started and stopped again and again, nothing accumulates", { skip: skipHelper }, async () => {
  const ph = phone();
  for (let i = 0; i < 4; i++) {
    const s = session(ph);
    await s.live();
    await s.tell("stop");
    assert.equal((await s.exited).code, 0);
    assertClean(ph, s);
    rmSync(s.run, { recursive: true }); // what the mod does once it has read the final state
  }
  assert.deepEqual(readdirSync(join(ph.frames, ".run", "v1")), []);
});

test("helper: without the mod's lease (Herdr quit or crashed) it ends and removes its folder", { skip: skipHelper }, async () => {
  const ph = phone();
  const s = session(ph, { leaseMs: 1000 });
  await s.live();
  s.stopLease();
  await s.exited;
  assertClean(ph, s, { runGone: true });
});

test("helper: \"close\" (the pane closed) removes everything, its folder included", { skip: skipHelper }, async () => {
  const ph = phone();
  const s = session(ph);
  await s.live();
  assert.equal(await s.tell("close"), "ok");
  await s.exited;
  assertClean(ph, s, { runGone: true });
});

test("helper: the scrcpy server failing on the phone is an error, and cleaned", { skip: skipHelper }, async () => {
  const ph = phone();
  const s = session(ph, { env: { FAKE_SERVER_EXIT: "java.lang.IllegalStateException" } });
  await s.exited;
  assert.equal(s.state().status, "error");
  assert.match(s.state().reason, /server ended|did not start streaming/);
  assertClean(ph, s);
});

test("helper: killed outright, its session is cleaned by --cleanup (the mod's recovery), the log kept", { skip: skipHelper }, async () => {
  const ph = phone();
  const s = session(ph);
  await s.live();
  await until("frames", () => ph.frameFiles().length);
  s.child.kill("SIGKILL");
  await s.exited;
  assert.ok(ph.servers().length && ph.forwards().length, "what a crash leaves");
  const r = spawnSync(process.execPath, [HELPER, "--cleanup", "--view", "v1", "--sid", s.sid, "--serial", "FAKE01", "--frames", ph.frames, "--run", s.run,
    "--adb", join(FIX, "fake-adb.mjs"), "--keep", "helper.log,why.json"], { env: { ...process.env, FAKE_ADB_DIR: ph.adbDir }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  await until("the fake server to end", () => !ph.servers().length);
  assertClean(ph, s);
  assert.deepEqual(readdirSync(s.run), ["helper.log"]);
  assert.ok(ph.calls().filter((c) => c.includes("--cleanup")).length === 0);
});

test("helper: --cleanup refuses an id or serial that is not one", { skip: skipHelper }, () => {
  const ph = phone();
  for (const [sid, serial] of [["../../x", "FAKE01"], ["1a2b3c4d", "-s"], ["1a2b3c4d", "a;b"]]) {
    const r = spawnSync(process.execPath, [HELPER, "--cleanup", "--view", "v1", "--sid", sid, "--serial", serial, "--frames", ph.frames, "--run", join(ph.frames, ".run/v1/x"), "--adb", join(FIX, "fake-adb.mjs")],
      { env: { ...process.env, FAKE_ADB_DIR: ph.adbDir } });
    assert.equal(r.status, 64, `${sid} ${serial}`);
  }
  assert.deepEqual(ph.calls(), []);
});

// --- 3. the mod -----------------------------------------------------------------------------------

// main.js in an isolated host: every command it runs, every file it touches, is recorded here.
function host({ exec, files = {}, ui = {}, zoom = 1 } = {}) {
  const log = { exec: [], writes: [], unlinks: [], rmdirs: [] };
  const store = {};
  const h = {
    View: class {}, div: () => ({}), h_flex: () => ({}), v_flex: () => ({}), theme: () => ({}),
    appHome: () => "/home/app", checking: () => true, nextCommand: () => new Promise(() => {}),
    readTextFile: async (p) => files[p] ?? null,
    exec: async (cmd, args, opts) => { log.exec.push([cmd, ...args]); return (await exec?.(cmd, args, opts)) ?? { code: 0, stdout: "", stderr: "" }; },
    writeFile: async (p, d) => { log.writes.push(p); files[p] = d; },
    unlink: async (p) => { log.unlinks.push(p); delete files[p]; },
    readdir: async (p) => Object.keys(files).filter((f) => f.startsWith(p + "/")).map((f) => f.slice(p.length + 1).split("/")[0]),
    exists: async (p) => Object.keys(files).some((f) => f === p || f.startsWith(p + "/")),
    rmdir: async (p) => { log.rmdirs.push(p); },
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    FileRing: render.FileRing, fit: render.fit, ...core, ...input, ...providers, ...axeMod, settings: () => ({ zoom }),
    props: () => ({}), shared: () => null, setShared: () => null, focused: () => null, panes: () => [], spaces: () => [], run: () => null,
    identifyPane: mobile.identify, CONTEXT: mobile.CONTEXT, REQUEST: mobile.REQUEST, readContext: mobile.readContext, readRequest: mobile.readRequest, ...ui,
  };
  const source = readFileSync(local("devices/main.js"), "utf8").replace(/^import .*;$/gm, "").replace("export default class ", "const Mod = class ").replace(/^export /gm, "");
  const { Mod } = runInNewContext(source + ";\n({ Mod })", h, { filename: "main.js" });
  return { Mod, log, files, store };
}
const focusHandle = () => ({ focused: 0, focus() { this.focused++; }, is_focused() { return false; } });
const cx = { notify() {}, spawn() {}, sleep: () => Promise.resolve(), focus_handle: focusHandle };
const tools = { node: "/n/node", adb: "/n/adb", ffmpeg: "/n/ffmpeg", scrcpy: "/n/scrcpy", server: "/n/scrcpy-server" };
const deferred = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };
function mod(h, { devices = [{ serial: "EX4MPLE0001", state: "device", model: "EX PHONE1" }, { serial: "FAKE02", state: "device", model: "Other" }] } = {}) {
  const m = new h.Mod();
  m.init({}, cx);
  m.tools = tools; m.devices = devices;
  return m;
}
const launches = (log) => log.exec.filter((c) => c[0] === "sh" && c[2]?.includes("nohup"));

test("mod: nothing starts until a device is chosen; a choice cannot change under a session", async () => {
  const h = host();
  const m = mod(h);
  assert.equal(m.selected, null, "never chosen by itself, even with devices connected");
  await m.start(cx);
  assert.equal(m.session, null);
  assert.deepEqual(h.log.exec, []);
  m.choose("FAKE02", cx);
  await m.start(cx);
  const [l] = launches(h.log);
  assert.ok(l, "launched");
  const args = l.slice(4);
  assert.equal(args[args.indexOf("--serial") + 1], "FAKE02");
  assert.equal(args[args.indexOf("--view") + 1], m.view);
  m.choose("EX4MPLE0001", cx); m.set("short", 480, cx);
  assert.equal(m.selected, "FAKE02"); assert.equal(m.short, 720);
});

test("mod: an unauthorized or offline device is not started", async () => {
  const h = host();
  const m = mod(h, { devices: [{ serial: "X1", state: "unauthorized" }, { serial: "X2", state: "offline" }] });
  for (const s of ["X1", "X2", "gone"]) { m.choose(s, cx); await m.start(cx); }
  assert.equal(launches(h.log).length, 0);
});

test("mod: two panes have their own view, frames and session; nothing pending is shared", async () => {
  const gate = deferred();
  let held = true; // the first pgrep (c's Start) waits
  const h = host({ exec: async (cmd) => { if (cmd === "pgrep" && held) { held = false; await gate.p; } } });
  const c = mod(h), d = mod(h);
  assert.deepEqual([c.view, d.view], ["v1", "v2"]);
  assert.notEqual(c.base, d.base);
  assert.notEqual(c.ring, d.ring);
  c.choose("EX4MPLE0001", cx);
  const pending = c.start(cx);
  await sleep(10);
  assert.ok(c.session, "c is starting");
  assert.equal(d.session, null, "d knows nothing of it");
  d.choose("FAKE02", cx);
  await d.start(cx);
  assert.equal(launches(h.log).length, 1, "d started on its own, not held by c");
  gate.resolve();
  await pending;
  const views = launches(h.log).map((l) => l[l.indexOf("--view") + 1]);
  assert.deepEqual(views, [d.view, c.view]);
  await c.close(); await d.close();
  assert.equal(mod(h).view, "v1", "a closed pane's view is free again");
});

test("mod: the pane closed while Start is still waiting: nothing is launched", async () => {
  const gate = deferred();
  const h = host({ exec: async (cmd) => { if (cmd === "pgrep") await gate.p; } });
  const m = mod(h);
  m.choose("EX4MPLE0001", cx);
  const pending = m.start(cx);
  await sleep(10);
  await m.close();
  gate.resolve();
  await pending;
  assert.equal(launches(h.log).length, 0);
  assert.ok(!h.log.exec.some((c) => c[2]?.includes("mkdir")), "no folder made");
  assert.deepEqual(h.log.writes, []);
});

test("mod: the pane closed while the helper is being launched: it is told to close", async () => {
  const gate = deferred();
  const h = host({ exec: async (cmd, args) => { if (cmd === "sh" && args[1]?.includes("nohup")) { await gate.p; return { code: 0, stdout: "4242\n", stderr: "" }; } } });
  const m = mod(h);
  m.choose("EX4MPLE0001", cx);
  const pending = m.start(cx);
  await until("the launch", () => launches(h.log).length);
  const run = m.session.run;
  await m.close();
  gate.resolve();
  await pending;
  const tells = h.log.exec.filter((c) => c[0] === "sh" && c[2]?.includes("nc -U"));
  assert.ok(tells.length >= 1);
  assert.ok(tells.every((c) => c[4] === `${run}/ctl.sock` && c[5] === "close"), JSON.stringify(tells));
  assert.ok(h.log.unlinks.includes(`${run}/lease`));
});

test("mod: Stop while starting: nothing launched, reported as stopped", async () => {
  const gate = deferred();
  const h = host({ exec: async (cmd) => { if (cmd === "pgrep") await gate.p; } });
  const m = mod(h);
  m.choose("EX4MPLE0001", cx);
  const pending = m.start(cx);
  await sleep(10);
  m.stop(cx);
  gate.resolve();
  await pending;
  assert.equal(launches(h.log).length, 0);
  assert.equal(m.session, null);
  assert.equal(m.last.status, "stopped");
  assert.equal(m.status().text, "Stopped");
});

test("mod: a helper that died without a word is noticed, cleaned (log kept) and reported", async () => {
  const files = {};
  const h = host({ files, exec: async (cmd) => (cmd === "ps" ? { code: 1, stdout: "", stderr: "" } : null) });
  const m = mod(h);
  const run = `${m.base}/1a2b3c4d`;
  files[`${run}/state.json`] = JSON.stringify({ sid: "1a2b3c4d", pid: 999999, status: "live", at: Date.now() - 60000, seq: 3, slot: 2 });
  m.session = { sid: "1a2b3c4d", run, serial: "EX4MPLE0001", phase: "live", state: null, startedAt: Date.now() - 70000, launched: Date.now() - 70000, pid: 999999 };
  let turns = 0;
  await m.poll({ notify() {}, sleep: async () => { if (++turns > 50 || !m.session) m.closed = true; }, timer: { after() {} } });
  assert.equal(m.session, null);
  assert.equal(m.last.status, "error");
  assert.match(m.last.reason, /stopped unexpectedly/);
  const cleanup = h.log.exec.find((c) => c.includes("--cleanup"));
  assert.ok(cleanup, "the helper's --cleanup was run");
  assert.equal(cleanup[cleanup.indexOf("--sid") + 1], "1a2b3c4d");
  assert.equal(cleanup[cleanup.indexOf("--serial") + 1], "EX4MPLE0001");
  assert.equal(cleanup[cleanup.indexOf("--keep") + 1], "helper.log,why.json");
  assert.ok(h.log.writes.includes(`${run}/why.json`));
});

test("mod: disconnection and the scrcpy version error reach the status line", async () => {
  const files = {};
  const h = host({ files });
  const m = mod(h);
  for (const [status, reason, text] of [["disconnected", "The device was disconnected", "Disconnected: The device was disconnected"],
    ["error", "scrcpy 3.3.3 is not supported (supported: 3.3.4)", "Error: scrcpy 3.3.3 is not supported (supported: 3.3.4)"]]) {
    const run = `${m.base}/0000000${status.length}`;
    files[`${run}/state.json`] = JSON.stringify({ sid: `0000000${status.length}`, pid: 1, status, reason, at: Date.now() });
    m.session = { sid: `0000000${status.length}`, run, serial: "EX4MPLE0001", phase: "live", state: null, startedAt: Date.now(), launched: Date.now(), pid: 1 };
    m.closed = false;
    await m.poll({ notify() {}, sleep: async () => { m.closed = true; }, timer: { after() {} } });
    assert.equal(m.session, null);
    assert.equal(m.status().text, text);
  }
});

// --- 4. M2: Control mode --------------------------------------------------------------------------

const { keyEvent, cleanText, toFrame, scrollNotches, InputQueue, validEvent, encode, deviceMessagesLength, KEYS } = input;
const mods = (o = {}) => ({ shift: false, control: false, alt: false, platform: false, function: false, ...o });

test("control: keys go to the phone only without Cmd or Ctrl; Herdr keeps every shortcut", () => {
  assert.deepEqual(keyEvent({ key: "a", key_char: "a", modifiers: mods() }), { t: "text", s: "a" });
  assert.deepEqual(keyEvent({ key: "a", key_char: "A", modifiers: mods({ shift: true }) }), { t: "text", s: "A" });
  assert.deepEqual(keyEvent({ key: "n", key_char: "ñ", modifiers: mods() }), { t: "text", s: "ñ" });
  assert.deepEqual(keyEvent({ key: "space", key_char: " ", modifiers: mods() }), { t: "text", s: " " });
  for (const [key, k] of [["enter", "enter"], ["backspace", "del"], ["delete", "fdel"], ["tab", "tab"], ["escape", "esc"], ["up", "up"], ["left", "left"], ["pageup", "pgup"], ["home", "mhome"], ["end", "mend"]])
    assert.deepEqual(keyEvent({ key, modifiers: mods() }), { t: "key", k }, key);
  // Herdr's: every chord with Cmd or Ctrl (ctrl-tab, ctrl-1…9, cmd-…), F2, shift-tab.
  for (const e of [{ key: "t", key_char: "t", modifiers: mods({ platform: true }) }, { key: "tab", modifiers: mods({ control: true }) },
    { key: "1", key_char: "1", modifiers: mods({ control: true }) }, { key: "f2", modifiers: mods() }, { key: "f2", modifiers: mods({ shift: true }) },
    { key: "tab", modifiers: mods({ shift: true }) }, { key: "v", key_char: "v", modifiers: mods({ platform: true }) }, { key: "left", modifiers: mods({ function: true }) }])
    assert.equal(keyEvent(e), null, e.key);
  assert.equal(keyEvent({ key: "shift", modifiers: mods({ shift: true }) }), null, "a modifier alone types nothing");
});

test("control: text has no control characters and at most 300 bytes, cut between characters", () => {
  assert.equal(cleanText("a\u0000b\nc\u007f"), "abc");
  assert.equal(new TextEncoder().encode(cleanText("é".repeat(200))).length, 300);
  assert.equal(new TextEncoder().encode(cleanText("€".repeat(200))).length, 300);
  assert.equal(cleanText("😀".repeat(100)).length, 2 * 75);
});

test("control: a point in the drawn picture lands on the same point of the phone's picture, whatever the pane size", () => {
  const frame = { width: 720, height: 1560 };
  for (const box of [{ width: 360, height: 780 }, { width: 180, height: 390 }, { width: 600, height: 1300 }]) {
    assert.deepEqual(plain(toFrame({ x: 0, y: 0 }, box, frame)), { x: 0, y: 0, w: 720, h: 1560 });
    const c = toFrame({ x: box.width / 2, y: box.height / 2 }, box, frame);
    assert.ok(Math.abs(c.x - 360) <= 1 && Math.abs(c.y - 780) <= 1, JSON.stringify(c));
    const end = toFrame({ x: box.width - 0.01, y: box.height - 0.01 }, box, frame);
    assert.deepEqual([end.x, end.y], [719, 1559]);
    assert.equal(toFrame({ x: box.width, y: 10 }, box, frame), null, "past the right edge");
    assert.equal(toFrame({ x: -1, y: 10 }, box, frame), null);
    assert.deepEqual(plain(toFrame({ x: -50, y: box.height + 50 }, box, frame, true)), { x: 0, y: 1559, w: 720, h: 1560 }, "a drag keeps to the edge");
  }
  // Landscape: the phone's picture is 1560×720 and the mapping follows it.
  const land = toFrame({ x: 390, y: 45 }, { width: 780, height: 360 }, { width: 1560, height: 720 });
  assert.deepEqual(plain(land), { x: 780, y: 90, w: 1560, h: 720 });
  assert.equal(toFrame({ x: 1, y: 1 }, null, frame), null);
  assert.equal(toFrame({ x: NaN, y: 1 }, { width: 10, height: 10 }, frame), null);
});

test("control: wheel and trackpad become Android scroll notches, bounded", () => {
  assert.deepEqual(plain(scrollNotches({ delta: { x: 0, y: 120 }, delta_lines: { x: 0, y: 3 } })), { dx: 0, dy: 3 });
  assert.deepEqual(plain(scrollNotches({ delta: { x: -40, y: 80 } })), { dx: -1, dy: 2 });
  assert.deepEqual(plain(scrollNotches({ delta: { x: 0, y: -100000 } })), { dx: 0, dy: -16 });
});

test("control: the queue merges the moves of a drag and never grows without end", () => {
  const q = new InputQueue(5), at = (x) => ({ x, y: 1, w: 10, h: 10 });
  q.push({ t: "touch", a: "down", ...at(1) });
  for (let i = 2; i < 9; i++) q.push({ t: "touch", a: "move", ...at(i) });
  q.push({ t: "touch", a: "up", ...at(8) });
  assert.deepEqual(q.take().map((e) => `${e.a}${e.x}`), ["down1", "move8", "up8"]);
  q.push({ t: "scroll", ...at(3), dx: 0, dy: 10 }); q.push({ t: "scroll", ...at(3), dx: 0, dy: 10 });
  assert.equal(q.take()[0].dy, 16);
  for (let i = 0; i < 20; i++) q.push({ t: "key", k: "home" });
  assert.equal(q.size, 5);
  q.clear(); assert.equal(q.size, 0);
});

test("control: the helper accepts only the known events, for the picture on show", () => {
  const f = { width: 720, height: 1560 }, p = { x: 10, y: 20, w: 720, h: 1560 };
  assert.ok(validEvent({ t: "touch", a: "down", ...p }, f));
  assert.ok(validEvent({ t: "scroll", ...p, dx: 0, dy: -2.5 }, f));
  assert.ok(validEvent({ t: "key", k: "recents" }, f));
  assert.ok(validEvent({ t: "text", s: "hola" }, f));
  for (const bad of [
    { t: "touch", a: "down", ...p, w: 1560, h: 720 }, // the phone turned meanwhile
    { t: "touch", a: "down", ...p, x: 720 }, { t: "touch", a: "down", ...p, y: -1 }, { t: "touch", a: "down", ...p, x: 1.5 },
    { t: "touch", a: "cancel", ...p }, { t: "touch", a: "down", ...p, pointer: 5 },
    { t: "scroll", ...p, dx: 0, dy: 17 }, { t: "scroll", ...p, dx: "1", dy: 0 },
    { t: "key", k: "power" }, { t: "key", k: "volume_up" }, { t: "key", k: "__proto__" }, { t: "key", k: "toString" }, { t: "key", k: 26 },
    { t: "text", s: "" }, { t: "text", s: "a\nb" }, { t: "text", s: "x".repeat(301) },
    { t: "clipboard", s: "x" }, { t: "raw", bytes: [1] }, null, "touch"])
    assert.equal(validEvent(bad, f), false, JSON.stringify(bad));
  assert.equal(validEvent({ t: "touch", a: "down", ...p }, null), false, "no picture yet: nothing");
  assert.deepEqual(Object.keys(KEYS).filter((k) => [26, 24, 25, 223, 224].includes(KEYS[k])), [], "no power, volume, sleep or wake key");
});

test("control: messages as scrcpy 3.3.4 reads them (byte for byte)", () => {
  const hex = (b) => Buffer.from(b).toString("hex");
  const p = { x: 300, y: 1200, w: 720, h: 1560 };
  // type 2, action down, pointer -2 (finger), x, y, w, h, pressure 1.0, action button 0, buttons 0
  assert.equal(hex(encode({ t: "touch", a: "down", ...p })), "02" + "00" + "fffffffffffffffe" + "0000012c" + "000004b0" + "02d0" + "0618" + "ffff" + "00000000" + "00000000");
  assert.equal(hex(encode({ t: "touch", a: "up", ...p })).slice(0, 4), "0201");
  assert.equal(hex(encode({ t: "touch", a: "up", ...p })).slice(44, 48), "0000", "no pressure when lifted");
  assert.equal(hex(encode({ t: "touch", a: "move", ...p })).slice(0, 4), "0202");
  assert.equal(encode({ t: "touch", a: "move", ...p }).length, 32);
  // type 3, position, hscroll, vscroll (i16 fixed point of value/16), buttons
  assert.equal(hex(encode({ t: "scroll", ...p, dx: 0, dy: 1 })), "03" + "0000012c" + "000004b0" + "02d0" + "0618" + "0000" + "0800" + "00000000");
  assert.equal(hex(encode({ t: "scroll", ...p, dx: -16, dy: 16 })).slice(26, 34), "80007fff");
  // a key: down then up, 14 bytes each (type 0, action, keycode, repeat 0, meta 0)
  assert.equal(hex(encode({ t: "key", k: "back" })), "00" + "00" + "00000004" + "00000000" + "00000000" + "00" + "01" + "00000004" + "00000000" + "00000000");
  assert.equal(hex(encode({ t: "key", k: "recents" })).slice(4, 12), "000000bb");
  // type 1, u32 byte length, UTF-8
  assert.equal(hex(encode({ t: "text", s: "hé" })), "01" + "00000003" + "68c3a9");
});

test("control: what the phone sends back is measured and dropped", () => {
  assert.equal(deviceMessagesLength(Buffer.from([])), 0);
  assert.equal(deviceMessagesLength(Buffer.from("0000000003616263", "hex")), 8, "a clipboard message");
  assert.equal(deviceMessagesLength(Buffer.from("00000000036162", "hex")), 0, "not complete yet");
  assert.equal(deviceMessagesLength(Buffer.from("01000000000000000102000100020aff", "hex")), 16, "ack then uhid output");
  assert.equal(deviceMessagesLength(Buffer.from("07", "hex")), -1);
});

test("server arguments: control only when asked for, exactly", () => {
  const base = { version: "3.3.4", jar: "/data/local/tmp/herdr-devices-1a2b3c4d.jar", scid: "1a2b3c4d", maxSize: 0, maxFps: 15, bitRate: 1 };
  assert.ok(serverArgs(base).includes("control=false"));
  assert.ok(serverArgs({ ...base, control: "yes" }).includes("control=false"));
  const a = serverArgs({ ...base, control: true });
  assert.ok(a.includes("control=true") && a.includes("clipboard_autosync=false") && a.includes("audio=false") && a.includes("power_on=false"));
});

// The helper in Control mode, against the fake adb: what reaches the phone's control socket.
const ctrlBytes = (ph, sid) => { try { return readFileSync(join(ph.adbDir, `ctrl-${sid}.bin`)); } catch { return Buffer.alloc(0); } };
let batchNo = 0;
function sendBatch(s, events, { sid = s.sid, n } = {}) {
  const seq = n ?? (s.seq = (s.seq ?? 0) + 1);
  writeFileSync(join(s.run, "input", `${seq}.json`), JSON.stringify({ sid, events }));
  batchNo++;
}

test("helper (control): checked events reach that session's phone, in order; nothing else does", { skip: skipHelper }, async () => {
  const ph = phone({ FAKE01: "device", FAKE02: "device" });
  const s = session(ph, { serial: "FAKE02", control: true });
  const st = await s.live();
  assert.equal(st.control, true);
  assert.equal(statSync(join(s.run, "input")).mode & 0o777, 0o700);
  const p = { x: 32, y: 64, w: st.width, h: st.height };
  sendBatch(s, [{ t: "touch", a: "down", ...p }, { t: "touch", a: "move", ...p, x: 40 }, { t: "touch", a: "up", ...p, x: 40 }]);
  sendBatch(s, [{ t: "key", k: "power" }, { t: "touch", a: "down", ...p, w: 128, h: 64 }, { t: "key", k: "home" }]); // two refused
  sendBatch(s, [{ t: "text", s: "hola" }], { sid: "7fffffff" }); // another session's: refused whole
  sendBatch(s, [{ t: "scroll", ...p, dx: 0, dy: -1 }]);
  const want = Buffer.concat([{ t: "touch", a: "down", ...p }, { t: "touch", a: "move", ...p, x: 40 }, { t: "touch", a: "up", ...p, x: 40 }, { t: "key", k: "home" }, { t: "scroll", ...p, dx: 0, dy: -1 }].map((e) => Buffer.from(encode(e))));
  await until("the events on the phone", () => ctrlBytes(ph, s.sid).length >= want.length);
  await sleep(150);
  assert.equal(ctrlBytes(ph, s.sid).toString("hex"), want.toString("hex"));
  await until("counts", () => s.state()?.inputs === 5 && s.state()?.refused === 3);
  assert.deepEqual(readdirSync(join(s.run, "input")), [], "read and removed");
  const srv = ph.calls().find((c) => c.includes("app_process"));
  assert.ok(srv.includes("control=true") && srv.includes("clipboard_autosync=false"));
  assert.ok(ph.calls().every((c) => c[1] === "FAKE02"), "only the chosen device");
  await s.tell("stop");
  await s.exited;
  assertClean(ph, s);
  assert.ok(!existsSync(join(s.run, "input")), "the input folder goes with the session");
});

test("helper (view only): no control socket at all, whatever is written", { skip: skipHelper }, async () => {
  const ph = phone();
  const s = session(ph);
  const st = await s.live();
  assert.equal(st.control, false);
  assert.ok(!existsSync(join(s.run, "input")));
  mkdirSync(join(s.run, "input"));
  sendBatch(s, [{ t: "key", k: "home" }]);
  await sleep(300);
  assert.ok(!existsSync(join(ph.adbDir, `control-${s.sid}`)));
  assert.equal(ctrlBytes(ph, s.sid).length, 0);
  assert.ok(ph.calls().find((c) => c.includes("app_process")).includes("control=false"));
  await s.tell("stop");
  await s.exited;
});

test("helper (control): the cable pulled ends control with the session; the phone's control socket closed ends it too", { skip: skipHelper }, async () => {
  const ph = phone();
  const a = session(ph, { control: true });
  await a.live();
  ph.set({ FAKE01: "offline" });
  await a.exited;
  assert.equal(a.state().status, "disconnected");
  assertClean(ph, a);
  ph.set({ FAKE01: "device" });
  const b = session(ph, { control: true });
  await b.live();
  // The server on the phone goes away (it ends when its control socket does, and vice versa).
  process.kill(Number(readFileSync(join(ph.adbDir, `server-${b.sid}`), "utf8")), "SIGTERM");
  await b.exited;
  assert.equal(b.state().status, "error");
  assertClean(ph, b);
});

test("helper: one session per device across panes; a dead owner's claim is taken over", { skip: skipHelper }, async () => {
  const ph = phone({ FAKE01: "device", FAKE02: "device" });
  const a = session(ph, { view: "v1" });
  await a.live();
  const lock = join(ph.frames, ".run", "locks", Buffer.from("FAKE01").toString("hex"));
  assert.equal(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).sid, a.sid);
  const b = session(ph, { view: "v2" });
  assert.equal((await b.exited).code, 1);
  assert.match(b.state().reason, /already shown in another Devices panel/);
  assert.deepEqual(b.state().busy, { view: "v1", sid: a.sid });
  assert.equal(a.state().status, "live", "the first one is untouched");
  const other = session(ph, { view: "v2", serial: "FAKE02" });
  await other.live(); // another device is fine
  await other.tell("stop"); await other.exited;
  // The owner killed outright: its claim is stale, the next session takes the device.
  a.child.kill("SIGKILL");
  await a.exited;
  const c = session(ph, { view: "v2" });
  await c.live();
  assert.equal(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).sid, c.sid);
  await c.tell("stop"); await c.exited;
  assert.ok(!existsSync(lock), "released when the session ends");
  spawnSync(process.execPath, [HELPER, "--cleanup", "--view", "v1", "--sid", a.sid, "--serial", "FAKE01", "--frames", ph.frames, "--run", a.run, "--adb", join(FIX, "fake-adb.mjs")], { env: { ...process.env, FAKE_ADB_DIR: ph.adbDir } });
});

// The mod in Control mode.
function taskCx() {
  const jobs = [];
  const c = { stopped: 0, notify() {}, stop_propagation() { this.stopped++; }, sleep: (ms) => sleep(Math.min(ms ?? 0, 5)), spawn(fn) { jobs.push(fn(c)); }, focus_handle: focusHandle };
  c.settle = async () => { while (jobs.length) await Promise.all(jobs.splice(0)); };
  return c;
}
function liveControl(m, { control = true, width = 720, height = 1560, sid = "1a2b3c4d" } = {}) {
  m.selected = "EX4MPLE0001";
  m.session = { sid, run: `${m.base}/${sid}`, serial: "EX4MPLE0001", phase: "live", launched: Date.now(), pid: 4242, control, inputSeq: 0,
    state: { status: "live", sid, control, width, height } };
  m.mode = control ? "control" : "view";
  m.screen = { width: width / 2, height: height / 2 };
  return m.session;
}
const inputs = (h, run) => Object.entries(h.files).filter(([p]) => p.startsWith(`${run}/input/`)).map(([p, v]) => [p.slice(run.length + 7), JSON.parse(v)]);

test("mod: View only by default; Control only by its button, and only for that session", async () => {
  const h = host(), c = taskCx();
  const m = mod(h);
  assert.equal(m.mode, "view");
  m.choose("EX4MPLE0001", c);
  m.command("control", c); m.command("mode-control", c); // no command can turn it on
  assert.equal(m.mode, "view");
  m.setMode("control", c);
  await m.start(c);
  const [l] = launches(h.log);
  assert.ok(l.includes("--control"));
  // Stopped by the person: the next session is View only again.
  const s = m.session; s.phase = "live";
  m.stop(c);
  await m.finish(s, { status: "stopped", reason: "requested" }, c);
  await c.settle();
  assert.equal(m.mode, "view");
  assert.equal(launches(h.log).length, 1, "not started again");
  await m.start(c);
  assert.ok(!launches(h.log)[1].includes("--control"));
  const fresh = mod(h);
  assert.equal(fresh.mode, "view", "a new pane starts View only");
});

test("mod: switching mode while live restarts the session in the new mode", async () => {
  const h = host(), c = taskCx();
  const m = mod(h);
  m.choose("EX4MPLE0001", c);
  await m.start(c);
  const s = m.session; s.phase = "live";
  m.setMode("control", c);
  assert.equal(s.phase, "stopping");
  assert.ok(h.log.exec.some((x) => x[2]?.includes("nc -U") && x[5] === "stop"));
  assert.match(m.status().text, /Switching to Control/);
  await m.finish(s, { status: "stopped", reason: "requested" }, c);
  await c.settle();
  assert.equal(launches(h.log).length, 2);
  assert.ok(launches(h.log)[1].includes("--control"));
  assert.equal(m.session.control, true);
});

test("mod: the cable pulled or an error ends Control; it doesn't come back by itself", async () => {
  for (const status of ["disconnected", "error"]) {
    const h = host(), c = taskCx();
    const m = mod(h);
    const s = liveControl(m);
    m.restartAfter = false;
    await m.finish(s, { status, reason: "x" }, c);
    await c.settle();
    assert.equal(m.mode, "view");
    assert.equal(launches(h.log).length, 0);
    m.pointerDown({ local_position: { x: 10, y: 10 } }, c);
    await c.settle();
    assert.deepEqual(inputs(h, s.run), []);
  }
});

test("mod: a click becomes a tap at the same point of the phone's screen, in any pane size and orientation", async () => {
  for (const [w, h0, box, at, want] of [[720, 1560, { width: 360, height: 780 }, { x: 180, y: 390 }, { x: 360, y: 780 }],
    [720, 1560, { width: 200, height: 433 }, { x: 50, y: 108.25 }, { x: 180, y: 390 }],
    [1560, 720, { width: 780, height: 360 }, { x: 390, y: 45 }, { x: 780, y: 90 }]]) {
    const h = host(), c = taskCx();
    const m = mod(h);
    const s = liveControl(m, { width: w, height: h0 });
    m.screen = box;
    m.pointerDown({ local_position: at }, c);
    m.pointerUp({ local_position: at }, c);
    await c.settle();
    const all = inputs(h, s.run).flatMap(([, b]) => { assert.equal(b.sid, s.sid); return b.events; });
    assert.deepEqual(all.map((e) => [e.a, e.x, e.y, e.w, e.h]), [["down", want.x, want.y, w, h0], ["up", want.x, want.y, w, h0]]);
    assert.ok(c.stopped >= 1, "the click doesn't also reach Herdr");
    assert.equal(m.focus.focused, 1, "the pane takes the keyboard");
  }
});

test("mod: a drag is a swipe; leaving the picture keeps to its edge; released outside the window lifts the finger", async () => {
  const h = host(), c = taskCx();
  const m = mod(h);
  const s = liveControl(m);
  m.pointerDown({ local_position: { x: 100, y: 700 } }, c);
  for (let y = 650; y >= 100; y -= 50) m.pointerMove({ local_position: { x: 100, y }, pressed_button: "left" }, c);
  m.pointerMove({ local_position: { x: 100, y: -40 }, pressed_button: "left" }, c);
  m.pointerMove({ local_position: { x: 100, y: -60 }, pressed_button: undefined }, c); // button released outside
  m.pointerUp({ local_position: { x: 0, y: 0 } }, c); // nothing more: already lifted
  await c.settle();
  const ev = inputs(h, s.run).flatMap(([, b]) => b.events);
  assert.equal(ev[0].a, "down"); assert.equal(ev[0].y, 1400);
  assert.equal(ev.at(-1).a, "up"); assert.equal(ev.at(-1).y, 0);
  assert.ok(ev.filter((e) => e.a === "move").length >= 1);
  assert.equal(ev.filter((e) => e.a === "up").length, 1);
  assert.ok(ev.every((e, i) => i === 0 || e.a !== "down"));
  const files = inputs(h, s.run).map(([n]) => n);
  assert.deepEqual(files, files.map((_, i) => `${i + 1}.json`), "numbered in order");
});

test("mod: the wheel, the navigation buttons and typing go to the phone; Cmd/Ctrl shortcuts don't", async () => {
  const h = host(), c = taskCx();
  const m = mod(h);
  const s = liveControl(m);
  m.wheel({ local_position: { x: 10, y: 10 }, delta: { x: 0, y: -80 } }, c);
  m.key("back", c); m.key("home", c); m.key("recents", c);
  m.keyDown({ key: "h", key_char: "h", modifiers: mods() }, c);
  m.keyDown({ key: "enter", modifiers: mods() }, c);
  const before = c.stopped;
  m.keyDown({ key: "t", key_char: "t", modifiers: mods({ platform: true }) }, c);
  m.keyDown({ key: "2", key_char: "2", modifiers: mods({ control: true }) }, c);
  assert.equal(c.stopped, before, "left to Herdr");
  await c.settle();
  const ev = inputs(h, s.run).flatMap(([, b]) => b.events);
  assert.deepEqual(ev.map((e) => e.t === "key" ? e.k : e.t === "text" ? `text:${e.s}` : `${e.t}:${e.dy}`), ["scroll:-2", "back", "home", "recents", "text:h", "enter"]);
});

test("mod: nothing is sent in View only, while stopping, or after the pane closed", async () => {
  const h = host(), c = taskCx();
  const m = mod(h);
  let s = liveControl(m, { control: false });
  m.pointerDown({ local_position: { x: 10, y: 10 } }, c); m.key("home", c); m.keyDown({ key: "a", key_char: "a", modifiers: mods() }, c);
  s = liveControl(m, { sid: "2b3c4d5e" }); s.state.control = false; // the helper did not open control
  m.key("home", c);
  s = liveControl(m, { sid: "3c4d5e6f" }); s.phase = "stopping";
  m.key("home", c);
  s = liveControl(m, { sid: "4d5e6f70" });
  await m.close();
  m.key("home", c);
  await c.settle();
  assert.deepEqual(Object.keys(h.files).filter((p) => p.includes("/input/")), []);
});

test("mod: input of one pane goes to its own session only", async () => {
  const h = host(), c = taskCx();
  const a = mod(h), b = mod(h);
  const sa = liveControl(a, { sid: "1a2b3c4d" }), sb = liveControl(b, { sid: "5e6f7081", control: false });
  a.key("home", c); b.key("back", c);
  await c.settle();
  assert.deepEqual(inputs(h, sa.run).map(([, x]) => x.events[0].k), ["home"]);
  assert.deepEqual(inputs(h, sb.run), []);
});

test("mod: a device shown in another pane is moved here only with \"Show here\"", async () => {
  const h = host(), c = taskCx();
  const m = mod(h);
  m.choose("EX4MPLE0001", c);
  const lock = `${m.frames}/.run/locks/${Buffer.from("EX4MPLE0001").toString("hex")}/owner.json`;
  h.files[lock] = "{}";
  m.last = { status: "error", reason: "This device is already shown in another Devices panel", busy: { view: "v9", sid: "0badcafe" } };
  let sleeps = 0;
  c.sleep = async () => { if (++sleeps === 3) delete h.files[lock]; };
  await m.showHere(c);
  const tell = h.log.exec.find((x) => x[2]?.includes("nc -U"));
  assert.equal(tell[4], `${m.frames}/.run/v9/0badcafe/ctl.sock`);
  assert.equal(tell[5], "stop");
  assert.equal(launches(h.log).length, 1, "then started here");
  // A malformed claim is never turned into a path.
  const m2 = mod(h);
  m2.choose("EX4MPLE0001", c);
  m2.last = { status: "error", busy: { view: "../..", sid: "0badcafe" } };
  const n = h.log.exec.length;
  await m2.showHere(c);
  assert.equal(h.log.exec.length, n);
});

test("helper (control): a phone that refuses injected input is reported, not silent", { skip: skipHelper }, async () => {
  const ph = phone();
  const s = session(ph, { control: true, env: { FAKE_INJECT_DENIED: "1" } });
  await s.live();
  await until("the refusal", () => s.state()?.controlRefused === true);
  await s.tell("stop"); await s.exited;
  assertClean(ph, s);
});

test("mod: the phone's refusal shows how to allow input", () => {
  const h = host();
  const m = mod(h);
  const s = liveControl(m);
  s.state.controlRefused = true; s.state.device = "EX4MPLE0002"; s.state.orientation = "portrait";
  assert.match(m.status().text, /^CONTROL REFUSED BY THE PHONE .*USB debugging \(Security settings\)/);
});

// --- 5. M3: device manager (emulators, external window, iOS simulators) ----------------------------

const { AVD_NAME, parseAvdListing, parseEmulatorProcs, parseAvdName, emulatorRows, START_TIMEOUT_MS } = avd;
const { UDID, parseRuntimes, parseSimDevices, simRows } = simctl;
const { EmulatorProvider, SimulatorProvider } = providers;

// The shape of the real files (this Mac's two AVDs), without anything personal.
const LISTING = `@@INI /Users/x/.android/avd/Medium_Phone_API_36.1.ini
avd.ini.encoding=UTF-8
path=/Users/x/.android/avd/Medium_Phone.avd
target=android-36.1

@@CFG
PlayStore.enabled=true
abi.type=arm64-v8a
avd.ini.displayname=Medium Phone API 36.1
hw.lcd.height=2400
hw.lcd.width=1080
tag.id=google_apis_playstore
target=android-36.1

@@INI /Users/x/.android/avd/Pixel_6.ini
path=/Users/x/.android/avd/Pixel_6.avd
target=android-36

@@CFG
PlayStore.enabled=false
avd.ini.displayname=Pixel 6
image.sysdir.1=system-images/android-36/google_apis/arm64-v8a/
target=android-36

@@INI /Users/x/.android/avd/$(id).ini
path=/tmp/x
`;
const PS = `  101 /Users/x/Library/Android/sdk/emulator/emulator -avd Pixel_6 -no-boot-anim
  102 /Users/x/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_6 -no-boot-anim
  103 /Users/x/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless @Medium_Phone_API_36.1
  104 grep -avd Pixel_6
  105 /usr/bin/vim notes -avd Pixel_6
`;

test("emulators: installed AVDs read from their files; running ones from their process", () => {
  const a = parseAvdListing(LISTING);
  assert.deepEqual(a.map((x) => [x.name, x.display, x.api, x.playStore]), [["Medium_Phone_API_36.1", "Medium Phone API 36.1", "36.1", true], ["Pixel_6", "Pixel 6", "36", false]]);
  assert.equal(a[0].width, 1080);
  assert.deepEqual(parseAvdListing(""), []);
  assert.deepEqual(parseEmulatorProcs(PS).map((p) => [p.pid, p.name]).sort(), [[101, "Pixel_6"], [103, "Medium_Phone_API_36.1"]], "the launcher wins; grep or vim naming an AVD is not an emulator");
  assert.equal(parseAvdName("Pixel_6\r\nOK\r\n"), "Pixel_6");
  assert.equal(parseAvdName("KO: bad\n"), null);
  for (const good of ["Pixel_6", "Medium_Phone_API_36.1"]) assert.ok(AVD_NAME(good));
  for (const bad of ["", "-wipe-data", "a b", "$(id)", "x;rm", ".hidden", "a".repeat(101), null]) assert.ok(!AVD_NAME(bad), String(bad));
});

test("emulators: stopped, starting, booting, ready, stopping; who started it; what can be done", () => {
  const avds = parseAvdListing(LISTING), now = 1_000_000;
  const rows = (o) => Object.fromEntries(emulatorRows({ avds, now, ...o }).map((r) => [r.id, r]));
  let r = rows({});
  assert.deepEqual([r.Pixel_6.state, r.Pixel_6.actions, r.Pixel_6.origin], ["stopped", ["start"], null]);
  r = rows({ launched: { Pixel_6: { pid: 101, at: now - 5000 } } });
  assert.deepEqual([r.Pixel_6.state, r.Pixel_6.origin, r.Pixel_6.actions], ["starting", "herdr", []], "just launched: starting, nothing to stop yet without its process");
  r = rows({ procs: [{ pid: 101, name: "Pixel_6" }], launched: { Pixel_6: { pid: 101, at: now - 5000 } } });
  assert.deepEqual([r.Pixel_6.state, r.Pixel_6.actions], ["starting", ["stop"]]);
  const adb = [{ serial: "emulator-5554", state: "device", emulator: true }];
  r = rows({ procs: [{ pid: 101, name: "Pixel_6" }], adb, names: { "emulator-5554": "Pixel_6" } });
  assert.deepEqual([r.Pixel_6.state, r.Pixel_6.serial, r.Pixel_6.origin, r.Pixel_6.actions], ["booting", "emulator-5554", "outside", ["stop"]]);
  r = rows({ procs: [{ pid: 101, name: "Pixel_6" }], adb, names: { "emulator-5554": "Pixel_6" }, booted: { "emulator-5554": true } });
  assert.deepEqual([r.Pixel_6.state, r.Pixel_6.actions], ["ready", ["show", "window", "stop"]]);
  r = rows({ procs: [{ pid: 101, name: "Pixel_6" }], adb, names: { "emulator-5554": "Pixel_6" }, booted: { "emulator-5554": true }, stopping: { Pixel_6: now } });
  assert.deepEqual([r.Pixel_6.state, r.Pixel_6.actions], ["stopping", []]);
  r = rows({ adb: [{ serial: "emulator-5556", state: "offline", emulator: true }] });
  assert.deepEqual([r["emulator-5556"].state, r["emulator-5556"].origin], ["booting", "outside"], "an emulator adb shows before its name is known");
  r = rows({ procs: [{ pid: 101, name: "Pixel_6" }], launched: { Pixel_6: { pid: 101, at: now - START_TIMEOUT_MS - 1 } } });
  assert.equal(r.Pixel_6.timedOut, true);
});

const SIMS = JSON.stringify({ devices: {
  "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [
    { udid: "A0A0A0A0-1111-4222-8333-444444444444", name: "iPhone 17 Pro", state: "Shutdown", isAvailable: true },
    { udid: "C2C2C2C2-1111-4222-8333-666666666666", name: "iPad (A16)", state: "Booted", isAvailable: true },
    { udid: "D3D3D3D3-1111-4222-8333-777777777777", name: "iPhone 16e", state: "Shutdown", isAvailable: false, availabilityError: "runtime profile not found" },
    { udid: "not-a-udid; rm -rf /", name: "evil", state: "Booted", isAvailable: true },
  ] } });
const RUNTIMES = JSON.stringify({ runtimes: [{ identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-2", name: "iOS 26.2", version: "26.2", platform: "iOS", isAvailable: true }] });

test("simulators: simctl's lists read; states, availability and who booted it", () => {
  const sims = parseSimDevices(SIMS), runtimes = parseRuntimes(RUNTIMES);
  assert.equal(sims.length, 3, "an entry without a real UDID is dropped");
  assert.deepEqual(runtimes.map((r) => [r.name, r.available]), [["iOS 26.2", true]]);
  assert.equal(parseSimDevices("not json"), null);
  const rows = simRows({ sims, runtimes, launched: {} });
  assert.deepEqual(rows.map((r) => [r.name, r.state, r.origin, r.actions.join(",")]), [
    ["iPad (A16)", "booted", "outside", "preview,window,shutdown"],
    ["iPhone 16e", "unavailable", null, ""],
    ["iPhone 17 Pro", "shutdown", null, "boot"],
  ]);
  assert.equal(rows[0].detail, "iOS 26.2");
  const mine = simRows({ sims, runtimes, launched: { "C2C2C2C2-1111-4222-8333-666666666666": { at: 1 } }, settling: { "C2C2C2C2-1111-4222-8333-666666666666": true } });
  assert.deepEqual([mine[0].state, mine[0].origin], ["booting", "herdr"], "booted but still settling (bootstatus): booting");
  for (const bad of ["", "A0A0A0A0", "-erase", "A0A0A0A0-1111-4222-8333-44444444444Z", null]) assert.ok(!UDID(bad), String(bad));
});

// A fake exec for the providers: answers by command, records every call.
function fakeExec(answer) {
  const calls = [];
  const exec = async (cmd, args = []) => {
    calls.push([cmd, ...args]);
    const r = await answer(cmd, args);
    if (r instanceof Error) throw r;
    return { code: 0, stdout: "", stderr: "", ...(r ?? {}) };
  };
  return { exec, calls };
}
const EMU = "/sdk/emulator/emulator", ADB = "/sdk/platform-tools/adb";
function emuWorld({ procs = "", names = {}, booted = {} } = {}) {
  return fakeExec((cmd, args) => {
    const line = [cmd, ...args].join(" ");
    if (cmd === "sh" && line.includes("ANDROID_HOME") && line.includes("emulator/emulator")) return { stdout: `${EMU}\n` };
    if (cmd === "sh" && line.includes("@@INI")) return { stdout: LISTING };
    if (cmd === "sh" && line.includes("nohup")) return { stdout: "4242\n" };
    if (cmd === "ps" && args[0] === "-axo") return { stdout: procs };
    if (cmd === "ps" && args[0] === "-p") return { stdout: args[1] === "4242" ? `${EMU} -avd Pixel_6 -no-boot-anim\n` : "/usr/bin/other\n" };
    if (cmd === ADB && args[2] === "emu" && args[3] === "avd") return { stdout: `${names[args[1]] ?? ""}\nOK\n` };
    if (cmd === ADB && args[2] === "shell") return { stdout: booted[args[1]] ? "1\n" : "\n" };
    if (cmd === ADB && args[2] === "emu" && args[3] === "kill") return { stdout: "OK: killing emulator, bye bye\n" };
    return {};
  });
}
const NEVER = /-wipe-data|-no-snapshot-load|avdmanager|delete|create|erase|kill-server/;

test("emulator provider: lists without starting anything; names and boot state from adb", async () => {
  const w = emuWorld({ procs: PS, names: { "emulator-5554": "Pixel_6" }, booted: { "emulator-5554": true } });
  const p = new EmulatorProvider({ exec: w.exec, launched: {} });
  const adb = [{ serial: "emulator-5554", state: "device", emulator: true }];
  await p.refresh(adb, ADB);
  assert.equal(p.error, null);
  const r = Object.fromEntries(p.rows(adb).map((x) => [x.id, x]));
  assert.deepEqual([r.Pixel_6.state, r.Pixel_6.serial, r["Medium_Phone_API_36.1"].state], ["ready", "emulator-5554", "starting"]);
  assert.ok(!w.calls.some((c) => c.join(" ").includes("nohup") || c.join(" ").includes("emu kill")), "a refresh starts and stops nothing");
  assert.ok(w.calls.filter((c) => c[0] === ADB).every((c) => c[1] === "-s" && c[2] === "emulator-5554"), "adb only for that emulator, by serial");
  // A failure of the platform stays in the provider: an error, the last list kept.
  const broken = new EmulatorProvider({ exec: async () => { throw new Error("spawn ENOENT"); }, launched: {} });
  await broken.refresh([], ADB);
  assert.match(broken.error, /^Android emulators: /);
});

test("emulator provider: start only an installed, stopped AVD, as it is; a graceful stop; outside ones only when confirmed", async () => {
  const launched = {};
  const w = emuWorld({});
  const p = new EmulatorProvider({ exec: w.exec, launched });
  await p.refresh([], ADB);
  assert.equal(await p.start("Unknown_AVD"), false);
  assert.equal(await p.start("-wipe-data"), false);
  assert.equal(await p.start("Pixel_6"), true);
  const launch = w.calls.find((c) => c.join(" ").includes("nohup"));
  assert.deepEqual(launch.slice(3), ["sh", EMU, "-avd", "Pixel_6", "-no-boot-anim"]);
  assert.equal(launched.Pixel_6.pid, 4242);
  // Not on adb yet: SIGTERM to the very process it started, after checking its command line.
  const n = w.calls.length;
  let row = p.rows([]).find((x) => x.id === "Pixel_6");
  p.procs = [{ pid: 4242, name: "Pixel_6" }];
  row = p.rows([]).find((x) => x.id === "Pixel_6");
  assert.equal(await p.stop(row, ADB), true);
  assert.deepEqual(w.calls.slice(n).map((c) => c.join(" ")), ["ps -p 4242 -o command=", "kill -TERM 4242"]);
  // Another process under that pid: left alone.
  launched.Pixel_6.pid = 999; p.stopping = {};
  row = p.rows([]).find((x) => x.id === "Pixel_6");
  assert.equal(await p.stop(row, ADB), false);
  assert.ok(!w.calls.some((c) => c.join(" ") === "kill -TERM 999"));
  // On adb and started elsewhere: nothing without the confirmation, then the emulator's own console.
  const adb = [{ serial: "emulator-5554", state: "device", emulator: true }];
  const q = new EmulatorProvider({ exec: w.exec, launched: {} });
  q.emulator = EMU; q.avds = parseAvdListing(LISTING); q.names = { "emulator-5554": "Pixel_6" }; q.booted = { "emulator-5554": true };
  const outside = q.rows(adb).find((x) => x.id === "Pixel_6");
  assert.equal(outside.origin, "outside");
  const m = w.calls.length;
  assert.equal(await q.stop(outside, ADB), false);
  assert.equal(w.calls.length, m, "not confirmed: nothing run");
  assert.equal(await q.stop(outside, ADB, { confirmed: true }), true);
  assert.deepEqual(w.calls.at(-1), [ADB, "-s", "emulator-5554", "emu", "kill"]);
  assert.equal(await q.start("Pixel_6", adb), false, "already running");
  assert.ok(!w.calls.some((c) => NEVER.test(c.join(" "))));
});

function simWorld({ firstLaunch = 0, xcode = true, sims = SIMS } = {}) {
  return fakeExec((cmd, args) => {
    if (cmd === "sh") return { stdout: xcode ? "/X/Developer\n" : "-\n" };
    if (cmd === "/X/Developer/usr/bin/xcodebuild") return { code: firstLaunch };
    if (cmd === "/X/Developer/usr/bin/simctl" && args[2] === "devices") return { stdout: sims };
    if (cmd === "/X/Developer/usr/bin/simctl" && args[2] === "runtimes") return { stdout: RUNTIMES };
    return {};
  });
}

test("simulator provider: no Xcode, or Xcode before its first launch: simctl is never called (nothing installed)", async () => {
  for (const o of [{ xcode: false }, { firstLaunch: 1 }]) {
    const w = simWorld(o);
    const p = new SimulatorProvider({ exec: w.exec, launched: {} });
    await p.refresh(); await p.refresh();
    assert.ok(p.blocked);
    assert.deepEqual(p.rows(), []);
    assert.ok(!w.calls.some((c) => /simctl|xcrun/.test(c[0])), JSON.stringify(w.calls));
    assert.equal(await p.boot("A0A0A0A0-1111-4222-8333-444444444444"), false);
  }
});

test("simulator provider: boot, wait for it, shut down; one booted elsewhere only when confirmed; never erased", async () => {
  const w = simWorld();
  const launched = {};
  const p = new SimulatorProvider({ exec: w.exec, launched });
  await p.refresh();
  assert.equal(p.simctl, "/X/Developer/usr/bin/simctl");
  assert.equal(await p.boot("C2C2C2C2-1111-4222-8333-666666666666"), false, "already booted");
  assert.equal(await p.boot("D3D3D3D3-1111-4222-8333-777777777777"), false, "unavailable");
  assert.equal(await p.boot("A0A0A0A0-1111-4222-8333-444444444444"), true);
  assert.deepEqual(w.calls.slice(-2).map((c) => c.slice(1)), [["boot", "A0A0A0A0-1111-4222-8333-444444444444"], ["bootstatus", "A0A0A0A0-1111-4222-8333-444444444444"]], "bootstatus without -b: it only waits");
  const outside = p.rows().find((r) => r.name === "iPad (A16)");
  const n = w.calls.length;
  assert.equal(await p.shutdown(outside), false);
  assert.equal(w.calls.length, n);
  assert.equal(await p.shutdown(outside, { confirmed: true }), true);
  assert.deepEqual(w.calls.at(-1).slice(1), ["shutdown", "C2C2C2C2-1111-4222-8333-666666666666"]);
  assert.equal(await p.openWindow("C2C2C2C2-1111-4222-8333-666666666666"), true);
  assert.deepEqual(w.calls.at(-1), ["open", "-a", "Simulator", "--args", "-CurrentDeviceUDID", "C2C2C2C2-1111-4222-8333-666666666666"]);
  assert.ok(!w.calls.some((c) => /\b(erase|delete|create|clone|install|-b)\b/.test(c.slice(1).join(" "))));
  const broken = new SimulatorProvider({ exec: simWorld({ sims: "garbage" }).exec, launched: {} });
  await broken.refresh();
  assert.match(broken.error, /^iOS simulators: /);
});

// The mod with its providers in place (no commands run by them here).
function m3(h, o = {}) {
  const m = mod(h, o);
  m.emu.emulator = EMU; m.emu.avds = parseAvdListing(LISTING);
  m.sims.simctl = "/X/Developer/usr/bin/simctl";
  m.sims.sims = parseSimDevices(SIMS); m.sims.runtimes = parseRuntimes(RUNTIMES);
  return m;
}
const emuDevices = [{ serial: "EX4MPLE0001", state: "device", model: "EX PHONE1", usb: true }, { serial: "emulator-5554", state: "device", model: "sdk gphone64 arm64", emulator: true }];

test("mod (M3): an emulator is shown like a phone once it has booted; never before", async () => {
  const h = host();
  const m = m3(h, { devices: emuDevices });
  m.emu.names = { "emulator-5554": "Pixel_6" };
  m.choose("emulator-5554", cx);
  assert.equal(m.startable("android"), null, "still booting");
  await m.start(taskCx());
  assert.equal(launches(h.log).length, 0);
  m.emu.booted = { "emulator-5554": true };
  await m.start(taskCx());
  const l = launches(h.log);
  assert.equal(l.length, 1);
  assert.equal(l[0][l[0].indexOf("--serial") + 1], "emulator-5554");
  assert.ok(!l[0].includes("--kind"), "the M1/M2 helper, unchanged");
});

test("mod (M3): the scrcpy window: that device, View only or Control as chosen, through the helper", async () => {
  for (const mode of ["view", "control"]) {
    const h = host();
    const m = m3(h);
    m.choose("EX4MPLE0001", cx);
    if (mode === "control") m.setMode("control", cx);
    await m.start(taskCx(), { kind: "external" });
    const l = launches(h.log)[0];
    assert.deepEqual([l[l.indexOf("--kind") + 1], l[l.indexOf("--serial") + 1]], ["external", "EX4MPLE0001"]);
    assert.equal(l.includes("--control"), mode === "control");
    assert.equal(m.controlling(), null, "the panel sends no input for a window session");
  }
});

test("mod (M3): an iOS simulator: Preview only once booted, view only, never Control", async () => {
  const h = host();
  const m = m3(h);
  m.tools = { ...tools };
  m.chooseSim("A0A0A0A0-1111-4222-8333-444444444444", cx);
  assert.equal(m.startable("ios"), null, "shut down: nothing to preview");
  m.chooseSim("C2C2C2C2-1111-4222-8333-666666666666", cx);
  assert.equal(m.selected, null, "one choice at a time");
  m.setMode("control", cx);
  assert.equal(m.mode, "view", "no Control for iOS");
  await m.start(taskCx());
  const l = launches(h.log)[0];
  assert.deepEqual([l[l.indexOf("--kind") + 1], l[l.indexOf("--serial") + 1], l[l.indexOf("--simctl") + 1]], ["ios", "C2C2C2C2-1111-4222-8333-666666666666", "/X/Developer/usr/bin/simctl"]);
  assert.ok(!l.includes("--control") && !l.includes("--adb"));
  assert.match(m.status().text, /Starting/);
  m.session.state = { sid: m.session.sid, status: "live", device: "iPad (A16)", fpsWritten: 2 };
  m.session.phase = "live";
  assert.match(m.status().text, /^PREVIEW .*not live mirroring/);
});

test("mod (M3): a platform failing stays in its section; Android still starts", async () => {
  const h = host();
  const m = m3(h);
  m.sims.error = "iOS simulators: simctl timed out"; m.emu.error = "Android emulators: ps failed";
  m.choose("EX4MPLE0001", cx);
  await m.start(taskCx());
  assert.equal(launches(h.log).length, 1);
  const iosOnly = m3(host()); iosOnly.tools = { missing: ["scrcpy", "ffmpeg"], node: "/n/node", adb: "/n/adb" };
  iosOnly.chooseSim("C2C2C2C2-1111-4222-8333-666666666666", cx);
  assert.ok(iosOnly.startable("ios"), "no scrcpy: the iOS preview still works");
  assert.doesNotMatch(iosOnly.status().text, /Missing/);
});

test("mod (M3): stopping what Herdr did not start asks first; this pane's session on it stops before", async () => {
  const h = host();
  const m = m3(h, { devices: emuDevices });
  m.emu.names = { "emulator-5554": "Pixel_6" }; m.emu.booted = { "emulator-5554": true };
  const calls = [];
  m.emu.stop = async (row, adbPath, o) => { calls.push([row.id, adbPath, o.confirmed]); return true; };
  const row = m.emu.rows(m.devices).find((r) => r.id === "Pixel_6");
  assert.equal(row.origin, "outside");
  const c = taskCx();
  m.askStop(row, c);
  await c.settle();
  assert.deepEqual(plain(m.confirm), { kind: "emulator", id: "Pixel_6" });
  assert.deepEqual(calls, [], "only asked");
  m.session = { sid: "1a2b3c4d", run: "/r", serial: "emulator-5554", kind: "android", phase: "live", launched: 1 };
  m.lifecycle(row, true, c);
  await c.settle();
  assert.equal(m.confirm, null);
  assert.equal(m.session.phase, "stopping", "the mirroring of that emulator ends first");
  assert.deepEqual(calls, [["Pixel_6", "/n/adb", true]]);
});

const EXT = join(FIX, "ext/scrcpy"), SIMCTL = join(FIX, "xcode/usr/bin/simctl");
const windows = (ph) => readdirSync(ph.adbDir).filter((f) => f.startsWith("window-")).map((f) => ({ pid: Number(f.slice(7, -5)), args: JSON.parse(readFileSync(join(ph.adbDir, f), "utf8")) }));

test("helper (window): the official scrcpy window for that device only, no clipboard sync, View only unless Control; closed on Stop", { skip: skipHelper }, async () => {
  for (const control of [false, true]) {
    const ph = phone({ FAKE01: "device", FAKE02: "device" });
    const s = session(ph, { serial: "FAKE02", kind: "external", scrcpy: EXT, control });
    const st = await s.live();
    assert.equal(st.external, true);
    const w = await until("the window", () => windows(ph).length === 1 && windows(ph));
    const a = w[0].args;
    assert.deepEqual(a.slice(0, 2), ["-s", "FAKE02"]);
    for (const f of ["--no-audio", "--no-power-on", "--no-clipboard-autosync"]) assert.ok(a.includes(f), f);
    assert.equal(a.includes("--no-control"), !control);
    assert.ok(a.includes(`--window-title=Herdr Devices ${s.sid} - FAKE02`));
    assert.equal(st.childPid, w[0].pid);
    assert.ok(existsSync(core.lockDir(ph.frames, "FAKE02")), "the device is taken while the window is open");
    assert.equal(await s.tell("stop"), "ok");
    await s.exited;
    assert.ok(!aliveProc(w[0].pid), "the window is closed");
    assert.deepEqual(windows(ph), []);
    assert.ok(!existsSync(core.lockDir(ph.frames, "FAKE02")), "the device is free again");
    assert.equal(s.state().status, "stopped");
    assert.ok(!ph.calls().some((c) => c.includes("push") || c.includes("forward")), "scrcpy does its own tunnel; the helper pushes nothing");
  }
});

test("helper (window): closed by the person, or the device gone; the panel and the window never both show one device", { skip: skipHelper }, async () => {
  const ph = phone();
  const a = session(ph, { kind: "external", scrcpy: EXT, env: { FAKE_WINDOW_EXIT_MS: "300", FAKE_WINDOW_CODE: "0" } });
  await a.exited;
  assert.deepEqual([a.state().status, a.state().reason], ["stopped", "The scrcpy window was closed"]);
  const b = session(ph, { kind: "external", scrcpy: EXT });
  await b.live();
  const c = session(ph, { view: "v2" });
  await c.exited;
  assert.equal(c.state().status, "error");
  assert.match(c.state().reason, /already shown/);
  assert.equal(c.state().busy.view, "v1");
  ph.set({});
  await b.tell("stop"); await b.exited;
  const d = session(ph, { kind: "external", scrcpy: EXT, env: { FAKE_WINDOW_EXIT_MS: "300", FAKE_WINDOW_CODE: "1" } });
  await d.exited;
  assert.equal(d.state().status, "disconnected");
});

test("helper (window): its helper killed outright: --cleanup closes that window, and only that one", { skip: skipHelper }, async () => {
  const ph = phone({ FAKE01: "device" });
  const other = spawn(EXT, ["-s", "FAKE01", "--window-title=Something else"], { stdio: "ignore", env: { ...process.env, FAKE_ADB_DIR: ph.adbDir } });
  const s = session(ph, { kind: "external", scrcpy: EXT });
  await s.live();
  const mine = await until("its window", () => windows(ph).find((w) => w.pid !== other.pid));
  s.child.kill("SIGKILL"); await s.exited;
  assert.ok(aliveProc(mine.pid));
  const r = spawnSync(process.execPath, [HELPER, "--cleanup", "--kind", "external", "--view", "v1", "--sid", s.sid, "--serial", "FAKE01", "--frames", ph.frames, "--run", s.run, "--adb", join(FIX, "fake-adb.mjs")],
    { env: { ...process.env, FAKE_ADB_DIR: ph.adbDir } });
  assert.equal(r.status, 0);
  await until("that window closed", () => !aliveProc(mine.pid));
  assert.ok(aliveProc(other.pid), "a scrcpy window the session did not open is left alone");
  other.kill("SIGTERM");
  assert.ok(!existsSync(core.lockDir(ph.frames, "FAKE01")));
});

function simulator(states = { "C2C2C2C2-1111-4222-8333-666666666666": "Booted" }) {
  const ph = phone({});
  const simDir = join(ph.dir, "sim"); mkdirSync(simDir);
  const jpeg = join(ph.dir, "shot.jpg"); writeFileSync(jpeg, sampleJpeg(118, 256));
  const set = (st) => writeFileSync(join(simDir, "sims.json"), JSON.stringify(Object.fromEntries(Object.entries(st).map(([u, state]) => [u, { name: "iPad (A16)", state }]))));
  set(states);
  return { ph, simDir, set, env: { FAKE_SIM_DIR: simDir, FAKE_SIM_JPEG: jpeg },
    calls: () => readFileSync(join(simDir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
}
const iosArgs = (udid = "C2C2C2C2-1111-4222-8333-666666666666") => ["--serial", udid, "--kind", "ios", "--simctl", SIMCTL, "--fps", "2"];

test("helper (iOS preview): screenshots of that simulator into the private ring, about twice a second; all gone on Stop", { skip: skipHelper }, async () => {
  const sim = simulator();
  const s = session(sim.ph, { argv: iosArgs(), env: sim.env });
  const st = await s.live();
  assert.deepEqual([st.width, st.height, st.orientation, st.device], [118, 256, "portrait", "iPad (A16)"]);
  await until("a few pictures", () => s.state()?.seq >= 3);
  for (const f of sim.ph.frameFiles()) assert.equal(statSync(join(sim.ph.frames, f)).mode & 0o777, 0o600, f);
  assert.equal(statSync(s.run).mode & 0o777, 0o700);
  assert.equal(await s.tell("stop"), "ok");
  await s.exited;
  assert.deepEqual(sim.ph.frameFiles(), []);
  assert.deepEqual(readdirSync(s.run).filter((f) => f.endsWith(".jpg")), []);
  assert.ok(!existsSync(core.lockDir(sim.ph.frames, "C2C2C2C2-1111-4222-8333-666666666666")));
  const verbs = new Set(sim.calls().map((c) => c[0] === "io" ? `io ${c[2]}` : c.slice(0, 3).join(" ")));
  assert.deepEqual([...verbs].sort(), ["io screenshot", "list -j devices"], "it only lists and takes screenshots");
  assert.ok(sim.calls().filter((c) => c[0] === "io").every((c) => c[1] === "C2C2C2C2-1111-4222-8333-666666666666"));
});

test("helper (iOS preview): the simulator shut down ends it as disconnected; not booted, it doesn't start; no lease, it cleans", { skip: skipHelper }, async () => {
  const sim = simulator();
  const s = session(sim.ph, { argv: iosArgs(), env: sim.env });
  await s.live();
  sim.set({ "C2C2C2C2-1111-4222-8333-666666666666": "Shutdown" });
  await s.exited;
  assert.deepEqual([s.state().status, s.state().reason], ["disconnected", "The simulator was shut down"]);
  assert.deepEqual(sim.ph.frameFiles(), []);
  const n = session(sim.ph, { argv: iosArgs(), env: sim.env });
  await n.exited;
  assert.equal(n.state().status, "disconnected");
  sim.set({ "C2C2C2C2-1111-4222-8333-666666666666": "Booted" });
  const g = session(sim.ph, { argv: iosArgs(), env: sim.env, leaseMs: 600 });
  await g.live();
  g.stopLease();
  await g.exited;
  assert.ok(!existsSync(g.run), "Herdr gone: the whole session folder removed");
  assert.deepEqual(sim.ph.frameFiles(), []);
  const bad = spawnSync(process.execPath, [HELPER, "--view", "v1", "--sid", "1a2b3c4d", "--frames", sim.ph.frames, "--run", join(sim.ph.dir, "x"), ...iosArgs("not-a-udid")]);
  assert.equal(bad.status, 64);
});

// --- M3.4 / M3.5: iOS Live (AXe) and iOS control ------------------------------------------------------
const { interfaceOrientation, pointsFor, parseDisplays, appIsLandscape, gestureFrom, validIosEvent, axeArgs, RawFrames, IOS_RATES, GESTURES_PENDING, AXE_SUBDIR } = axeMod;
const U1 = "C2C2C2C2-1111-4222-8333-666666666666";

test("axe: AXe's screen size and the app's orientation read; how the picture turns", () => {
  assert.deepEqual(plain(parseDisplays("iPhone 17 Pro  9F5A…\n\nActive  main   402×874 pt @3x  portrait")), { width: 402, height: 874, scale: 3 });
  assert.equal(parseDisplays("nothing"), null);
  assert.equal(appIsLandscape(JSON.stringify([{ type: "Application", frame: { width: 874, height: 402 } }])), true);
  assert.equal(appIsLandscape(JSON.stringify({ type: "Application", frame: { width: 402, height: 874 } })), false);
  assert.equal(appIsLandscape("not json"), null);
  assert.equal(interfaceOrientation("landscapeLeft", false), "portrait", "the Home Screen does not turn");
  assert.equal(interfaceOrientation("landscapeRight", true), "landscapeRight");
  assert.equal(interfaceOrientation("portrait", true, "landscapeRight"), "landscapeRight", "the app has yet to turn back");
  assert.equal(interfaceOrientation("portrait", true, "portrait"), "landscapeLeft", "a landscape-only app");
  assert.deepEqual(plain(pointsFor("landscapeLeft", { width: 402, height: 874 })), { width: 874, height: 402 });
});

test("axe: a click is a tap, holding a long press, a drag a swipe; positions in points of the picture on show", () => {
  const frame = { width: 603, height: 1311 }, pts = { width: 402, height: 874 };
  const tap = gestureFrom({ x: 300, y: 600 }, { x: 305, y: 604 }, 120, frame, pts, 3);
  assert.deepEqual(plain(tap), { t: "tap", x: 300, y: 600, w: 603, h: 1311, g: 3 });
  assert.equal(gestureFrom({ x: 300, y: 600 }, { x: 302, y: 600 }, 900, frame, pts, 3).t, "press");
  assert.equal(gestureFrom({ x: 300, y: 600 }, { x: 302, y: 600 }, 9000, frame, pts, 3).ms, 5000, "at most 5 s");
  const sw = gestureFrom({ x: 300, y: 1000 }, { x: 300, y: 300 }, 50, frame, pts, 3);
  assert.deepEqual([sw.t, sw.x2, sw.y2, sw.ms], ["swipe", 300, 300, 100]);
  // The Settings icon of the proof of concept: (509, 651) px of 603×1311 -> about (339.8, 434.3) pt.
  assert.deepEqual(plain(axeArgs({ t: "tap", x: 509, y: 651, w: 603, h: 1311, g: 1 }, frame, pts, U1)), ["tap", "-x", "339.67", "-y", "434.33", "--udid", U1]);
  // Landscape: the upright picture is 1311×603 and the screen 874×402 points.
  const land = { width: 1311, height: 603 }, lp = { width: 874, height: 402 };
  assert.deepEqual(plain(axeArgs({ t: "tap", x: 1310, y: 0, w: 1311, h: 603, g: 2 }, land, lp, U1)).slice(0, 5), ["tap", "-x", "873.67", "-y", "0.33"]);
  assert.deepEqual(plain(axeArgs({ t: "press", x: 0, y: 0, w: 603, h: 1311, g: 1, ms: 1200 }, frame, pts, U1)), ["touch", "-x", "0.33", "-y", "0.33", "--down", "--up", "--delay", "1.2", "--udid", U1]);
  assert.deepEqual(plain(axeArgs({ t: "swipe", x: 0, y: 0, x2: 2, y2: 2, w: 603, h: 1311, g: 1, ms: 300 }, frame, pts, U1)).slice(0, 1).concat(axeArgs({ t: "swipe", x: 0, y: 0, x2: 2, y2: 2, w: 603, h: 1311, g: 1, ms: 300 }, frame, pts, U1).slice(9, 11)), ["swipe", "--duration", "0.3"]);
  assert.deepEqual(plain(axeArgs({ t: "button", b: "home", g: 1 }, frame, pts, U1)), ["button", "home", "--udid", U1]);
});

test("axe: the helper accepts only the five gestures, for the picture and orientation on show", () => {
  const f = { width: 603, height: 1311 };
  const ok = [{ t: "tap", x: 1, y: 2, w: 603, h: 1311, g: 4 }, { t: "press", x: 1, y: 2, w: 603, h: 1311, g: 4, ms: 800 },
    { t: "swipe", x: 1, y: 2, x2: 600, y2: 1300, w: 603, h: 1311, g: 4, ms: 300 }, { t: "button", b: "home", g: 4 }, { t: "rotate", g: 4 }];
  for (const e of ok) assert.ok(validIosEvent(e, f, 4), JSON.stringify(e));
  const bad = [{ ...ok[0], g: 3 }, { ...ok[0], w: 1311, h: 603 }, { ...ok[0], x: 603 }, { ...ok[0], extra: 1 }, { ...ok[1], ms: 9000 }, { ...ok[2], ms: 10 },
    { t: "button", b: "lock", g: 4 }, { t: "text", s: "hi", g: 4 }, { t: "key", k: "home", g: 4 }, { t: "touch", a: "down", x: 1, y: 2, w: 603, h: 1311, g: 4 },
    { t: "clipboard", g: 4 }, null, "tap"];
  for (const e of bad) assert.ok(!validIosEvent(e, f, 4), JSON.stringify(e));
  assert.ok(!validIosEvent(ok[0], null, 4), "no picture yet");
});

test("axe: raw video split into JPEGs however the bytes come; anything else is refused", () => {
  const j1 = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]), j2 = Buffer.from([0xff, 0xd8, 9, 0xff, 0xd9]);
  const pre = (j) => { const h = Buffer.alloc(4); h.writeUInt32BE(j.length); return Buffer.concat([h, j]); };
  const all = Buffer.concat([pre(j1), pre(j2)]);
  for (const cut of [1, 3, 5, 11, all.length - 1]) {
    const r = new RawFrames();
    const out = [...r.feed(all.subarray(0, cut)), ...r.feed(all.subarray(cut))];
    assert.deepEqual(out.map((x) => Buffer.from(x).toString("hex")), [j1.toString("hex"), j2.toString("hex")], `cut at ${cut}`);
  }
  assert.throws(() => new RawFrames().feed(pre(Buffer.from([1, 2, 3, 4, 5]))), /not a JPEG/);
  assert.throws(() => new RawFrames(1000).feed(Buffer.from([0, 1, 0, 0])), /bad frame length/);
});

const AXE_FIX = join(FIX, "axe");
function walkManifest(dir) {
  const files = {}, links = {};
  const walk = (rel) => { for (const n of readdirSync(join(dir, rel))) { const r = rel ? `${rel}/${n}` : n, p = join(dir, r), st = lstatSync(p);
    if (st.isSymbolicLink()) links[r] = readlinkSync(p); else if (st.isDirectory()) walk(r); else files[r] = createHash("sha256").update(readFileSync(p)).digest("hex"); } };
  walk("");
  return { version: "v2.2.0", team: "BR6WD3M6ZD", files, links };
}
/** A booted fake simulator, a fake AXe in a private folder like the real one, and its manifest. */
function axeWorld(states) {
  const sim = simulator(states);
  const dir = join(sim.ph.dir, "home", AXE_SUBDIR);
  for (const fw of ["FBControlCore", "FBSimulatorControl"]) {
    mkdirSync(join(dir, `Frameworks/${fw}.framework/Versions/A`), { recursive: true });
    writeFileSync(join(dir, `Frameworks/${fw}.framework/Versions/A/${fw}`), `fake ${fw}`);
    symlinkSync("A", join(dir, `Frameworks/${fw}.framework/Versions/Current`));
  }
  copyFileSync(join(AXE_FIX, "fake-axe"), join(dir, "axe")); chmodSync(join(dir, "axe"), 0o755);
  chmodSync(dir, 0o700);
  const manifest = join(sim.ph.dir, "axe-manifest.json");
  writeFileSync(manifest, JSON.stringify(walkManifest(dir)));
  const state = join(sim.ph.dir, "axe-state"); mkdirSync(state);
  const jpeg2 = join(sim.ph.dir, "shot2.jpg");
  const w = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=white:size=118x256", "-frames:v", "1", "-f", "mjpeg", "pipe:1"], { maxBuffer: 1 << 24 });
  writeFileSync(jpeg2, w.stdout);
  const env = { ...sim.env, FAKE_AXE_DIR: state, FAKE_SIM_JPEG2: jpeg2 };
  const argv = (extra = [], udid = U1) => ["--serial", udid, "--kind", "ios", "--backend", "axe", "--simctl", SIMCTL, "--axe-dir", dir,
    "--devicectl", join(AXE_FIX, "fake-devicectl"), "--codesign", join(AXE_FIX, "fake-codesign"), "--manifest", manifest, "--fps", "5", ...extra];
  const calls = () => { try { return readFileSync(join(state, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const streams = () => spawnSync("pgrep", ["-f", `${dir}/axe stream-video`], { encoding: "utf8" }).stdout.split("\n").map(Number).filter((p) => p > 1);
  return { ...sim, dir, manifest, state, env, argv, calls, streams };
}
const sendIos = (s, events, n) => { mkdirSync(join(s.run, "input"), { recursive: true }); writeFileSync(join(s.run, "input", `.${n}.tmp`), JSON.stringify({ sid: s.sid, events })); require_rename(join(s.run, "input", `.${n}.tmp`), join(s.run, "input", `${n}.json`)); };
import { renameSync as require_rename } from "node:fs";

test("helper (iOS live): the pinned AXe, checked file by file, runs only in the no-network sandbox; raw video into the private ring; Stop cleans", { skip: skipHelper }, async () => {
  const w = axeWorld();
  const s = session(w.ph, { argv: w.argv(), env: { ...w.env, FAKE_AXE_CHANGE: "1" } });
  const st = await s.live();
  assert.deepEqual([st.width, st.height, st.orientation, st.backend, st.ptWidth, st.ptHeight], [118, 256, "portrait", "axe", 402, 874]);
  await until("changing pictures written", () => s.state()?.seq >= 4);
  for (const f of w.ph.frameFiles()) assert.equal(statSync(join(w.ph.frames, f)).mode & 0o777, 0o600, f);
  const stream = w.calls().find((c) => c.args[0] === "stream-video");
  assert.deepEqual(stream.args, ["stream-video", "--udid", U1, "--format", "raw", "--fps", "5", "--scale", "0.5"]);
  assert.equal(stream.network, "EPERM", "inside the sandbox, nothing can listen on an IP address");
  assert.ok(!existsSync(join(s.run, "input")), "View only: no input folder at all");
  assert.equal(await s.tell("stop"), "ok");
  await s.exited;
  assert.deepEqual(w.ph.frameFiles(), []);
  assert.deepEqual(readdirSync(s.run).filter((f) => /\.(jpg|tmp)$/.test(f)), []);
  assert.deepEqual(w.streams(), [], "AXe's stream ended with the session");
  assert.ok(!existsSync(core.lockDir(w.ph.frames, U1)));
  assert.deepEqual([...new Set(w.calls().map((c) => c.args[0]))].sort(), ["describe-ui", "displays", "stream-video"], "only reading commands in View only");
});

test("helper (iOS live): an AXe folder that differs in any way is refused before AXe runs; Preview is suggested", { skip: skipHelper }, async () => {
  const cases = [
    ["a changed file", (w) => writeFileSync(join(w.dir, "Frameworks/FBControlCore.framework/Versions/A/FBControlCore"), "changed"), /does not match the pinned AXe v2\.2\.0/],
    ["an extra file", (w) => writeFileSync(join(w.dir, "Frameworks/evil.dylib"), "x"), /unexpected file/],
    ["a missing file", (w) => rmSync(join(w.dir, "Frameworks/FBSimulatorControl.framework/Versions/A/FBSimulatorControl")), /missing/],
    ["a changed link", (w) => { rmSync(join(w.dir, "Frameworks/FBControlCore.framework/Versions/Current")); symlinkSync("/tmp", join(w.dir, "Frameworks/FBControlCore.framework/Versions/Current")); }, /link differs/],
    ["a folder others can write", (w) => chmodSync(w.dir, 0o777), /not private/],
    ["not installed", (w) => rmSync(w.dir, { recursive: true }), /not installed: run .*install-axe\.sh/],
    ["an invalid signature", () => {}, /signature .* not valid/, { FAKE_CODESIGN_BAD: "1" }],
    ["another team", () => {}, /team BR6WD3M6ZD/, { FAKE_CODESIGN_TEAM: "XXXXXXXXXX" }],
    ["no sandbox profile", () => {}, /sandbox profile is missing/, {}, ["--sandbox", "/nonexistent/axe-nonet.sb"]],
  ];
  for (const [what, change, reason, env = {}, extra = []] of cases) {
    const w = axeWorld();
    change(w);
    const s = session(w.ph, { argv: w.argv(extra), env: { ...w.env, ...env } });
    await s.exited;
    assert.equal(s.state().status, "error", what);
    assert.match(s.state().reason, /^Live \(AXe\) refused: .*Preview still works/, what);
    assert.match(s.state().reason, reason, what);
    assert.deepEqual(w.calls(), [], `${what}: AXe never ran`);
    assert.deepEqual(w.ph.frameFiles(), []);
  }
});

test("helper (iOS control): checked gestures become AXe taps, long presses, swipes and Home in points, one at a time, at most 8 waiting", { skip: skipHelper }, async () => {
  const w = axeWorld();
  const s = session(w.ph, { argv: w.argv(["--control"]), env: { ...w.env, FAKE_AXE_SLOW_MS: "250" } });
  const st = await s.live();
  assert.equal(st.control, true);
  const g = st.geo;
  sendIos(s, [{ t: "tap", x: 59, y: 128, w: 118, h: 256, g }], 1);
  sendIos(s, [{ t: "press", x: 0, y: 0, w: 118, h: 256, g, ms: 700 }], 2);
  sendIos(s, [{ t: "swipe", x: 59, y: 200, x2: 59, y2: 20, w: 118, h: 256, g, ms: 300 }], 3);
  sendIos(s, [{ t: "button", b: "home", g }], 4);
  // Refused: another picture size, an old orientation, typing, another session.
  sendIos(s, [{ t: "tap", x: 1, y: 1, w: 256, h: 118, g }, { t: "tap", x: 1, y: 1, w: 118, h: 256, g: g - 1 }, { t: "text", s: "secret", g }], 5);
  writeFileSync(join(s.run, "input", "6.json"), JSON.stringify({ sid: "0aaaaaaa", events: [{ t: "button", b: "home", g }] }));
  await until("4 gestures run", () => s.state()?.inputs === 4, 15000);
  const gest = w.calls().filter((c) => ["tap", "touch", "swipe", "button"].includes(c.args[0]));
  assert.deepEqual(gest.map((c) => c.args), [
    ["tap", "-x", "202.7", "-y", "437.77", "--udid", U1],
    ["touch", "-x", "1.7", "-y", "1.7", "--down", "--up", "--delay", "0.7", "--udid", U1],
    ["swipe", "--start-x", "202.7", "--start-y", "683.06", "--end-x", "202.7", "--end-y", "69.84", "--duration", "0.3", "--udid", U1],
    ["button", "home", "--udid", U1]]);
  await until("the refusals counted", () => s.state()?.refused === 4);
  // Twelve at once: eight wait, four are refused; never two AXe gestures at the same time.
  // Written last to first, so the helper finds all twelve at once.
  for (let i = 11; i >= 0; i--) sendIos(s, [{ t: "tap", x: 10, y: 10, w: 118, h: 256, g }], 7 + i);
  await until("the queue drained", () => s.state()?.inputs === 12 && s.state()?.pending === 0, 20000);
  assert.equal(s.state().refused, 8);
  const runs = w.calls().filter((c) => c.args[0] === "tap").map((c) => [c.t0, c.t1]).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < runs.length; i++) assert.ok(runs[i][0] >= runs[i - 1][1] - 5, "gestures overlapped");
  assert.equal(await s.tell("stop"), "ok");
  await s.exited;
  assert.ok(!existsSync(join(s.run, "input")));
  assert.deepEqual(w.streams(), []);
});

test("helper (iOS control): turned, the picture is made upright and gestures for the old one are refused", { skip: skipHelper }, async () => {
  const w = axeWorld();
  const s = session(w.ph, { argv: w.argv(["--control"]), env: w.env });
  const st = await s.live();
  const g = st.geo;
  sendIos(s, [{ t: "rotate", g }], 1);
  const l = await until("a landscape picture", () => s.state()?.width === 256 && s.state());
  assert.deepEqual([l.height, l.orientation, l.interface, l.ptWidth, l.ptHeight], [118, "landscape", "landscapeLeft", 874, 402]);
  assert.ok(l.geo > g);
  assert.deepEqual(readFileSync(join(w.state, "orient"), "utf8"), "landscapeLeft");
  sendIos(s, [{ t: "tap", x: 59, y: 128, w: 118, h: 256, g }], 2);
  sendIos(s, [{ t: "tap", x: 255, y: 0, w: 256, h: 118, g: l.geo }], 3);
  await until("the landscape tap", () => w.calls().some((c) => c.args[0] === "tap"));
  assert.deepEqual(w.calls().filter((c) => c.args[0] === "tap").map((c) => c.args.slice(0, 5)), [["tap", "-x", "872.29", "-y", "1.71"]]);
  await until("the old one refused", () => s.state()?.refused >= 1);
  // The Home Screen never turns: the device stays landscape, the picture is portrait again.
  const s2 = session(w.ph, { argv: w.argv([], "C2C2C2C2-1111-4222-8333-666666666666"), env: { ...w.env, FAKE_AXE_APP_PORTRAIT: "1" }, view: "v2" });
  await s2.exited; // the device is this session's: refused, nothing touched
  assert.match(s2.state().reason, /already shown in another Devices panel/);
  assert.equal(await s.tell("stop"), "ok");
  await s.exited;
  const s3 = session(w.ph, { argv: w.argv(), env: { ...w.env, FAKE_AXE_APP_PORTRAIT: "1" } });
  const p = await s3.live();
  await sleep(1800);
  assert.deepEqual([s3.state().width, s3.state().interface], [118, "portrait"], "device turned, app upright: shown upright");
  assert.equal(p.width, 118);
  await s3.tell("stop"); await s3.exited;
  assert.deepEqual(readdirSync(s.run).filter((f) => f.startsWith(".rot-")), []);
  assert.deepEqual(w.ph.frameFiles(), []);
});

test("helper (iOS live): AXe ending, the simulator shut down, Herdr gone, or the helper killed: always cleaned", { skip: skipHelper }, async () => {
  const w = axeWorld();
  const a = session(w.ph, { argv: w.argv(), env: { ...w.env, FAKE_AXE_EXIT_MS: "800" } });
  await a.exited;
  assert.deepEqual([a.state().status], ["error"]);
  assert.match(a.state().reason, /AXe stopped streaming \(3\)\. Press Preview/);
  const b = session(w.ph, { argv: w.argv(), env: w.env });
  await b.live();
  w.set({ [U1]: "Shutdown" });
  await b.exited;
  assert.deepEqual([b.state().status, b.state().reason], ["disconnected", "The simulator was shut down"]);
  assert.deepEqual(w.streams(), []);
  w.set({ [U1]: "Booted" });
  const c = session(w.ph, { argv: w.argv(), env: w.env, leaseMs: 600 });
  await c.live();
  c.stopLease();
  await c.exited;
  assert.ok(!existsSync(c.run));
  assert.deepEqual(w.streams(), []);
  // Killed outright: its AXe stream outlives it until --cleanup ends that process, and only it.
  const d = session(w.ph, { argv: w.argv(), env: w.env });
  const ds = await d.live();
  const other = spawn(join(w.dir, "axe"), ["stream-video", "--udid", "A0A0A0A0-1111-4222-8333-444444444444", "--format", "raw", "--fps", "5"], { env: { ...process.env, ...w.env }, stdio: ["ignore", "ignore", "ignore"] });
  await until("the other stream", () => w.streams().length === 2);
  process.kill(d.child.pid, "SIGKILL");
  await d.exited;
  const r = spawnSync(process.execPath, [HELPER, "--cleanup", "--kind", "ios", "--view", "v1", "--sid", d.sid, "--serial", U1, "--frames", w.ph.frames, "--run", d.run], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  await until("its stream gone", () => !aliveProc(ds.childPid));
  assert.ok(aliveProc(other.pid), "another stream is not touched");
  other.kill("SIGTERM");
  assert.deepEqual(w.ph.frameFiles(), []);
  assert.ok(!existsSync(core.lockDir(w.ph.frames, U1)));
});

function liveIos(m, { control = true, width = 603, height = 1311, geo = 1, sid = "1a2b3c4d" } = {}) {
  m.simSelected = U1; m.selected = null;
  m.session = { sid, run: `${m.base}/${sid}`, serial: U1, kind: "ios", backend: "axe", fps: 5, phase: "live", launched: Date.now(), pid: 4242, control, inputSeq: 0,
    state: { status: "live", sid, control, width, height, geo, ptWidth: width < height ? 402 : 874, ptHeight: width < height ? 874 : 402, device: "iPad (A16)", orientation: width < height ? "portrait" : "landscape", fpsIn: 4.8 } };
  m.mode = control ? "control" : "view";
  m.screen = { width: width / 3, height: height / 3 };
  m.queue.limit = GESTURES_PENDING;
  return m.session;
}
async function axeMod3(h) {
  const m = m3(h);
  m.tools = { ...tools };
  m.axeDir = `/Users/t/${AXE_SUBDIR}`;
  h.files[`${m.axeDir}/axe`] = "x";
  h.files["/X/Developer/usr/bin/devicectl"] = "x";
  await m.checkAxe();
  return m;
}

test("mod (M3.4): Preview stays the default; Live (AXe) only from its button, pinned folder, 5 fps unless 8, never by itself", async () => {
  const h = host(), c = taskCx();
  const m = m3(h);
  m.tools = { ...tools };
  m.chooseSim(U1, c);
  assert.equal(m.startable("ios-live"), null, "not installed: no Live");
  assert.match(m.status().text, /Live \(AXe\) is not installed/);
  const n = await axeMod3(h);
  assert.equal(n.axeReady, true);
  n.chooseSim(U1, c);
  await n.start(c);
  let l = launches(h.log).at(-1);
  assert.ok(!l.includes("--backend") && l.includes("--simctl"), "Start/Preview = screenshots");
  const s0 = n.session; s0.phase = "live"; n.stop(c); await n.finish(s0, { status: "stopped" }, c);
  await n.start(c, { kind: "ios", backend: "axe" });
  l = launches(h.log).at(-1);
  const arg = (k) => l[l.indexOf(k) + 1];
  assert.deepEqual([arg("--backend"), arg("--axe-dir"), arg("--devicectl"), arg("--fps"), arg("--serial")], ["axe", `/Users/t/${AXE_SUBDIR}`, "/X/Developer/usr/bin/devicectl", "5", U1]);
  assert.ok(!l.includes("--control"), "View only by default");
  const s1 = n.session; s1.phase = "live"; n.stop(c); await n.finish(s1, { status: "error", reason: "AXe stopped streaming (3). Press Preview to use screenshots instead." }, c);
  await c.settle();
  assert.equal(launches(h.log).length, 2, "an error never restarts anything by itself");
  assert.match(n.status().text, /Error: AXe stopped streaming .*Press Preview/);
  n.iosFps = 8;
  await n.start(c, { kind: "ios", backend: "axe" });
  l = launches(h.log).at(-1);
  assert.equal(l[l.indexOf("--fps") + 1], "8");
  assert.equal(IOS_RATES.join(","), "5,8");
  // Periodic refreshes start nothing.
  const before = launches(h.log).length;
  const fresh = await axeMod3(h);
  fresh.chooseSim(U1, c);
  await fresh.sims.refresh(); await fresh.checkAxe();
  assert.equal(launches(h.log).length, before);
});

test("mod (M3.5): iOS Control only with Live and only by its button; Preview never takes input", async () => {
  const h = host(), c = taskCx();
  const m = await axeMod3(h);
  m.chooseSim(U1, c);
  m.command("control", c);
  assert.equal(m.mode, "view");
  m.setMode("control", c);
  assert.equal(m.mode, "control");
  await m.start(c, { kind: "ios", backend: "axe" });
  assert.ok(launches(h.log).at(-1).includes("--control"));
  const s = m.session; s.phase = "live"; m.stop(c); await m.finish(s, { status: "stopped" }, c); await c.settle();
  assert.equal(m.mode, "view", "the next session is View only again");
  m.setMode("control", c);
  await m.start(c, { kind: "ios", backend: "shots" });
  assert.equal(m.mode, "view", "Preview puts the panel back in View only");
  assert.ok(!launches(h.log).at(-1).includes("--control"));
  const p = m.session; p.phase = "live"; p.state = { sid: p.sid, status: "live", control: false, width: 603, height: 1311 };
  m.setMode("control", c);
  assert.equal(m.mode, "view", "no Control for the screenshot preview");
  assert.equal(m.controlling(), null);
});

test("mod (M3.5): a click is a tap, holding a long press, a drag a swipe, mapped in any pane size; Home and Rotate; nothing else", async () => {
  const h = host(), c = taskCx();
  const m = await axeMod3(h);
  const s = liveIos(m);
  const at = (x, y) => ({ local_position: { x, y }, pressed_button: "left" });
  m.pointerDown(at(100, 200), c); m.pointerUp(at(101, 201), c);
  m.pointerDown(at(100, 200), c); m.drag.at -= 900; m.pointerUp(at(100, 200), c);
  m.pointerDown(at(100, 400), c); m.pointerMove(at(100, 300), c); m.pointerMove(at(100, 100), c); m.pointerUp(at(100, 100), c);
  m.iosButton("home", c); m.iosButton("rotate", c);
  m.keyDown({ key: "a", key_char: "a", modifiers: {} }, c);
  m.wheel({ local_position: { x: 10, y: 10 }, delta: { x: 0, y: 40 } }, c);
  await c.settle();
  const ev = inputs(h, s.run).flatMap(([, b]) => { assert.equal(b.sid, s.sid); return b.events; });
  assert.deepEqual(ev.map((e) => e.t), ["tap", "press", "swipe", "button", "rotate"], "no typing, no wheel");
  assert.deepEqual([ev[0].x, ev[0].y, ev[0].w, ev[0].h, ev[0].g], [300, 600, 603, 1311, 1]);
  assert.ok(ev[1].ms >= 900);
  assert.deepEqual([ev[2].x, ev[2].y, ev[2].x2, ev[2].y2], [300, 1200, 300, 300]);
  assert.ok(ev.every((e) => e.g === 1));
  // A resized pane maps to the same point of the simulator.
  const h2 = host(), c2 = taskCx(), m2 = await axeMod3(h2), s2 = liveIos(m2);
  m2.screen = { width: 120.6, height: 262.2 };
  m2.pointerDown(at(60, 120), c2); m2.pointerUp(at(60, 120), c2);
  await c2.settle();
  const [[, b2]] = inputs(h2, s2.run);
  assert.deepEqual([b2.events[0].x, b2.events[0].y], [300, 600]);
  // Landscape: the upright picture, the same mapping.
  const h3 = host(), c3 = taskCx(), m3_ = await axeMod3(h3), s3 = liveIos(m3_, { width: 1311, height: 603, geo: 2 });
  m3_.pointerDown(at(436.9, 0), c3); m3_.pointerUp(at(436.9, 0), c3);
  m3_.pointerDown(at(437, 0), c3); m3_.pointerUp(at(437, 0), c3); // the edge itself: outside the picture
  await c3.settle();
  const [[, b3]] = inputs(h3, s3.run);
  assert.deepEqual([b3.events[0].x, b3.events[0].y, b3.events[0].w, b3.events[0].h, b3.events[0].g], [1310, 0, 1311, 603, 2]);
  assert.equal(inputs(h3, s3.run).length, 1);
});

test("mod (M3.5): a gesture held across a turn is dropped; a stuck queue keeps at most 8; nothing after Stop", async () => {
  const h = host(), c = taskCx();
  const m = await axeMod3(h);
  const s = liveIos(m);
  const at = (x, y) => ({ local_position: { x, y }, pressed_button: "left" });
  m.pointerDown(at(100, 200), c);
  s.state = { ...s.state, geo: 2, width: 1311, height: 603 };
  m.screen = { width: 437, height: 201 };
  m.pointerUp(at(100, 100), c);
  await c.settle();
  assert.deepEqual(inputs(h, s.run), [], "aimed at the picture before it turned");
  m.writing = true; // the helper's folder not answering: the queue must stay bounded
  for (let i = 0; i < 20; i++) m.iosButton("home", c);
  assert.equal(m.queue.size, GESTURES_PENDING);
  m.writing = false; m.queue.clear();
  m.stop(c);
  m.iosButton("home", c);
  m.pointerDown(at(10, 10), c); m.pointerUp(at(10, 10), c);
  await c.settle();
  assert.deepEqual(inputs(h, s.run), []);
});

test("mod (M3.4): the status line says what is shown, live or control, and that Android is untouched", async () => {
  const h = host();
  const m = await axeMod3(h);
  liveIos(m, { control: false });
  assert.match(m.status().text, /^LIVE \(AXe\) · iPad \(A16\) · 603×1311 · portrait · .* fps shown \(4\.8 received, 5 asked\) · view only$/);
  liveIos(m, { control: true });
  assert.match(m.status().text, /^CONTROL · .*click = tap, hold = long press, drag = swipe .*no typing, no clipboard/);
  // Android keeps its own controls and settings.
  const a = mod(host());
  a.choose("EX4MPLE0001", cx);
  assert.equal(a.startable("android").kind, "android");
});

test("mod (M3.4): commands by name do what the buttons do; none turns Control on", async () => {
  const h = host(), c = taskCx();
  const m = await axeMod3(h);
  m.command("next-simulator", c);
  assert.equal(m.simSelected, U1, "the booted simulator, not the shut-down one");
  m.command("ios-fps-8", c);
  m.command("control", c); m.command("mode-control", c);
  m.command("live", c); await until("launched", () => launches(h.log).length === 1);
  const l = launches(h.log).at(-1);
  assert.deepEqual([l[l.indexOf("--backend") + 1], l[l.indexOf("--fps") + 1], l.includes("--control")], ["axe", "8", false]);
  m.command("live", c); await sleep(50);
  assert.equal(launches(h.log).length, 1, "one session at a time");
});

// --- M3.6: the two views, drawn with a fake element builder ------------------------------------------
// Each element records its id, children, click and size handlers and a few sizes/colours; everything
// else (styles) just chains. Enough to see what each view shows at a given pane size.
function fakeUi() {
  const make = (kind) => {
    const n = { kind, id: null, kids: [], click: null, size: null, w: null, h: null, color: null, border: null };
    const p = new Proxy(n, { get(_t, k) {
      if (k === "node") return n;
      if (k === "then") return undefined;
      if (k === "id") return (v) => { n.id = v; return p; };
      if (k === "child") return (c) => { n.kids.push(c); return p; };
      if (k === "children") return (cs) => { n.kids.push(...cs); return p; };
      if (k === "when") return (c, f) => (c ? f(p) : p);
      if (k === "on_click") return (f) => { n.click = f; return p; };
      if (k === "on_size_change") return (f) => { n.size = f; return p; };
      if (k === "w" || k === "h") return (v) => { n[k] = v; return p; };
      if (k === "text_color") return (v) => { n.color = v; return p; };
      if (k === "border_color") return (v) => { n.border = v; return p; };
      return () => p;
    } });
    return p;
  };
  const theme = { foreground: "fg", dim: "dim", accent: "accent", blocked: "red", done: "green", working: "amber", border: "border", surface: "surface", selected: "sel", hover: "hover", background: "bg" };
  return { div: () => make("div"), h_flex: () => make("h"), v_flex: () => make("v"), theme: () => theme };
}
const nodes = (p) => { const out = []; const walk = (x) => { if (x && typeof x === "object" && x.node) { out.push(x.node); x.node.kids.forEach(walk); } }; walk(p); return out; };
const byId = (p, id) => nodes(p).find((n) => n.id === id) ?? null;
const textOf = (n) => { const out = []; const walk = (x) => { if (typeof x === "string") out.push(x); else if (x?.node) x.node.kids.forEach(walk); else if (x?.kids) x.kids.forEach(walk); }; walk(n); return out.join(" | "); };
function viewHost(zoom = 1) { return host({ ui: fakeUi(), zoom }); }
const fakeRing = (m, shown = 4.2) => { m.ring = { stack: [1], total: 1, shown, element: (w, hh) => fakeUi().div().id("picture").w(w).h(hh), frame() {}, reset() {} }; };
const click = (p, id, c = cx) => { const n = byId(p, id); assert.ok(n, `${id} shown`); assert.ok(n.click, `${id} clickable`); n.click({}, c); };
function liveAndroid(m, { control = false, refused = false, width = 1080, height = 2340 } = {}) {
  const sid = "2b3c4d5e";
  m.selected = "EX4MPLE0001"; m.simSelected = null; m.mode = control ? "control" : "view";
  m.session = { sid, run: `${m.base}/${sid}`, serial: "EX4MPLE0001", kind: "android", phase: "live", launched: Date.now(), pid: 4243, control, inputSeq: 0,
    state: { status: "live", sid, control, width, height, device: "EX PHONE1", orientation: "portrait", fpsWritten: 15, controlRefused: refused } };
  return m.session;
}

test("mod (M3.6): without a session the manager shows the three sections and the start actions, and no picture", async () => {
  const h = viewHost(), m = mod(h);
  m.choose("EX4MPLE0001", cx);
  const v = m.render();
  for (const id of ["sec-phones", "sec-emulators", "sec-ios", "dev-EX4MPLE0001", "dev-FAKE02", "start", "window", "mode-view", "mode-control", "res-720", "fps-15"]) assert.ok(byId(v, id), id);
  for (const id of ["back", "devices-screen", "running", "stop", "details"]) assert.equal(byId(v, id), null, id);
  assert.equal(m.screen, null);
  assert.match(textOf(byId(v, "security")), /^view only$/);
  click(v, "sec-phones"); assert.equal(m.open.phones, false, "a section folds");
  assert.equal(byId(m.render(), "dev-EX4MPLE0001"), null, "folded: its rows hidden");
});

test("mod (M3.6): a session shows only the device: name, short status, compact toolbar, picture fitted at any pane size", async () => {
  const h = viewHost(), m = await axeMod3(h);
  liveIos(m, { control: true }); fakeRing(m);
  let v = m.render();
  for (const id of ["sec-phones", "sec-emulators", "sec-ios", "start", "ios-live", "res-720"]) assert.equal(byId(v, id), null, `${id} hidden`);
  for (const id of ["back", "mode-view", "mode-control", "ios-home", "ios-rotate", "sim-window", "stop", "details", "devices-screen"]) assert.ok(byId(v, id), id);
  const head = textOf(v);
  assert.match(head, /iPad \(A16\)/); assert.match(head, /Live · 4\.2 fps/);
  assert.equal(textOf(byId(v, "security")), "● CONTROL"); assert.equal(byId(v, "security").color, "red");
  assert.equal(byId(v, "details-body"), null, "technical details folded by default");
  assert.doesNotMatch(head, /UDID|sandbox/);
  // Several pane sizes, portrait and landscape: always the whole picture, its proportions, inside the red frame.
  for (const [w, hh, fw, fh] of [[300, 300, 603, 1311], [1200, 800, 603, 1311], [200, 1000, 603, 1311], [900, 500, 1311, 603], [320, 900, 1311, 603], [2400, 1600, 603, 1311]]) {
    m.session.state.width = fw; m.session.state.height = fh;
    byId(v, "devices-screen").size({ width: w, height: hh }, cx);
    v = m.render();
    const pic = byId(v, "picture"), touch = byId(v, "devices-touch");
    assert.ok(pic && touch, `${w}×${hh}`);
    assert.ok(pic.w <= w - 4 && pic.h <= hh - 4, `fits ${w}×${hh}: ${pic.w}×${pic.h}`);
    assert.ok(pic.w === Math.floor(w - 4) || pic.h === Math.floor(hh - 4), `fills one side ${w}×${hh}`);
    assert.ok(Math.abs(pic.w / pic.h - fw / fh) < 0.02, `aspect ${w}×${hh}`);
    assert.deepEqual({ ...m.screen }, { width: pic.w, height: pic.h }, "clicks are mapped onto what is drawn");
    assert.ok(nodes(v).some((n) => n.border === "red" && n.kids.some((k) => k.node === touch)), "the Control frame");
  }
  click(v, "details"); v = m.render();
  assert.match(textOf(byId(v, "details-body")), /UDID .* · picture 603×1311 · drawn/);
  assert.match(textOf(byId(v, "details-body")), /5 fps asked · half resolution · sandbox without network/);
});

test("mod (M3.6): View only shows the navigation buttons but they do nothing; Preview has none", async () => {
  const h = viewHost(), m = await axeMod3(h);
  liveIos(m, { control: false }); fakeRing(m);
  m.box = { width: 400, height: 800 };
  let v = m.render();
  assert.equal(textOf(byId(v, "security")), "view only");
  for (const id of ["ios-home", "ios-rotate"]) assert.equal(byId(v, id).click, null, `${id} disabled`);
  assert.equal(byId(v, "devices-touch"), null, "no touch area");
  m.session.backend = "shots"; m.session.control = false;
  v = m.render();
  assert.equal(byId(v, "ios-home"), null); assert.match(textOf(v), /Preview · /);
  assert.equal(byId(v, "mode-control").click, null, "no Control for the preview");
});

test("mod (M3.6): ← Devices shows the manager with the session still running; nothing is sent while it is hidden", async () => {
  const h = viewHost(), m = mod(h);
  liveAndroid(m, { control: true }); fakeRing(m);
  m.box = { width: 500, height: 900 };
  let v = m.render();
  assert.ok(m.target(), "Control on the device view");
  click(v, "back");
  v = m.render();
  assert.ok(byId(v, "sec-phones") && byId(v, "running") && byId(v, "show-device") && byId(v, "stop"));
  assert.equal(byId(v, "devices-screen"), null, "no picture");
  assert.equal(byId(v, "start"), null, "nothing else starts meanwhile");
  assert.match(textOf(byId(v, "running")), /EX PHONE1 .*Control paused while hidden/);
  assert.equal(m.target(), null);
  const writes = h.log.writes.length;
  m.keyDown({ keystroke: { key: "a", modifiers: {} } }, cx); m.key("home", cx);
  m.pointerDown({ local_position: { x: 10, y: 10 } }, cx);
  await sleep(20);
  assert.equal(h.log.writes.length, writes, "no input written");
  assert.equal(m.queue.items.length, 0, "nothing queued");
  m.choose("FAKE02", cx); assert.equal(m.selected, "EX4MPLE0001", "the choice is still locked");
  click(v, "show-device");
  v = m.render();
  assert.ok(byId(v, "devices-screen") && byId(v, "back"));
  m.command("manager", cx); assert.equal(m.managing, true); m.command("device", cx); assert.equal(m.managing, false);
});

test("mod (M3.6): warnings stay in sight in the device view; Android toolbar; the session's end goes back to the manager", async () => {
  const h = viewHost(), m = mod(h);
  liveAndroid(m, { control: true, refused: true }); fakeRing(m);
  let v = m.render();
  assert.match(textOf(byId(v, "alert")), /CONTROL REFUSED BY THE PHONE/);
  for (const id of ["key-back", "key-home", "key-recents", "switch-place", "stop"]) assert.ok(byId(v, id), id);
  m.session.state.controlRefused = false;
  v = m.render();
  assert.equal(byId(v, "alert"), null, "plain Control: the frame and ● CONTROL, no warning line");
  m.session.state.screen = "off"; m.session.state.status = "connecting";
  assert.match(textOf(byId(m.render(), "alert")), /screen is off/);
  // Window (scrcpy): the restart that changing mode uses, always View only.
  m.session.state = { ...m.session.state, status: "live", screen: "on" };
  m.mode = "control";
  const stops = [];
  m.stop = (c) => stops.push(m.restartHow);
  m.switchPlace(cx);
  assert.deepEqual(JSON.parse(JSON.stringify(stops)), [{ kind: "external" }]); assert.equal(m.mode, "view"); assert.equal(m.restartAfter, true);
  // The end of the session: the manager again.
  m.managing = true; m.restartAfter = false;
  await m.finish(m.session, { status: "stopped" }, cx);
  v = m.render();
  assert.equal(m.managing, false);
  assert.ok(byId(v, "sec-phones") && byId(v, "start")); assert.equal(byId(v, "running"), null);
});

test("helper (iOS live): a still screen is written again only 0.7 s later and then every 1.5 s", { skip: skipHelper }, async () => {
  const w = axeWorld();
  const s = session(w.ph, { argv: w.argv(), env: w.env });
  const l = await s.live();
  await sleep(4000);
  const st = s.state();
  const secs = (st.at - l.lastFrameAt) / 1000;
  assert.ok(st.written >= 3 && st.written <= 2 + Math.ceil(secs / 1.5) + 1, `written ${st.written} in ${secs} s`);
  assert.ok(st.repeats >= 10, `repeats ${st.repeats}`);
  assert.equal(await s.tell("stop"), "ok");
  await s.exited;
  assert.deepEqual(w.ph.frameFiles(), []);
});

test("mod (M3.6): at any Herdr zoom the picture fits the pane and a click lands on the same spot of the device", async () => {
  for (const zoom of [0.7, 1, 1.3]) {
    const h = viewHost(zoom), m = await axeMod3(h);
    liveIos(m, { control: true }); fakeRing(m);
    m.box = { width: 900, height: 1300 }; // window px, as on_size_change reports them
    const v = m.render(), pic = byId(v, "picture");
    assert.ok(pic.w * zoom <= 900 - 4 * zoom + 1 && pic.h * zoom <= 1300 - 4 * zoom + 1, `zoom ${zoom}: fits (${pic.w}×${pic.h})`);
    assert.ok(Math.abs(pic.h - Math.floor(1300 / zoom - 4)) <= 1, `zoom ${zoom}: fills the height`);
    assert.ok(Math.abs(m.screen.width - pic.w * zoom) < 1e-6, "mapped in window px");
    // A click in the middle of what is drawn (window px, as GPUI reports it) is the middle of the screen.
    m.pointerDown({ local_position: { x: m.screen.width / 2, y: m.screen.height / 2 } }, { ...cx, stop_propagation() {} });
    assert.ok(Math.abs(m.drag.down.x - 603 / 2) < 3 && Math.abs(m.drag.down.y - 1311 / 2) < 3, `zoom ${zoom}: ${JSON.stringify(m.drag.down)}`);
  }
});
