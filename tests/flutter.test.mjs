// Flutter (M4.0 + M4.1 + M4.2a): discovery, the --machine protocol, the session supervisor (real
// processes, a fake `flutter` that behaves as Flutter 3.41.1 does), flutterctl, and the panel.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as discover from "../mods/flutter/discover.mjs";
import * as protocol from "../mods/flutter/protocol.mjs";
import * as context from "../mods/flutter/context.mjs";
import * as mobile from "../mods/flutter/mobile.mjs";
import * as launcher from "../mods/flutter/launcher.mjs";

const L = new URL("../mods/flutter/", import.meta.url).pathname;
const FIX = new URL("./fixtures/flutter/", import.meta.url).pathname;
const SUP = join(L, "supervisor.mjs"), CTL = join(L, "flutterctl.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(50); } assert.fail(`timed out: ${what}`); };
const run = (cmd, args, opts = {}) => new Promise((resolve) => execFile(cmd, args, { encoding: "utf8", maxBuffer: 16 << 20, ...opts }, (e, stdout, stderr) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout, stderr })));
const host = { exec: (c, a, o) => run(c, a, { timeout: o?.timeout }), readTextFile: (p) => readFile(p, "utf8").catch(() => null) };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const tmp = () => realpathSync(mkdtempSync("/tmp/flt-")); // short: a Unix socket path is at most 104 bytes

// --- discovery ----------------------------------------------------------------------------------------

test("discover: SDK version from its own files; an SDK others can write to is refused", async () => {
  assert.deepEqual(discover.parseVersion(readFileSync(join(FIX, "fake-sdk/bin/cache/flutter.version.json"), "utf8")), { version: "3.41.1", channel: "stable", dart: "3.11.0", revision: "582a0e7c55" });
  assert.deepEqual(discover.parseVersion(null, "3.24.0\n"), { version: "3.24.0", channel: null, dart: null, revision: null });
  assert.equal(discover.parseVersion("{", "garbage"), null);
  const uid = process.getuid();
  assert.equal(discover.privateEnough(`${uid} 755\n${uid} 755\n${uid} 755\n`, uid), null);
  assert.match(discover.privateEnough(`${uid} 775\n${uid} 755\n${uid} 755\n`, uid), /others can write/);
  assert.match(discover.privateEnough(`4242 755\n${uid} 755\n${uid} 755\n`, uid), /not yours/);
  const t = tmp();
  try {
    cpSync(join(FIX, "fake-sdk"), join(t, "develop/flutter"), { recursive: true });
    const s = await discover.sdkAt(join(t, "develop/flutter"), { ...host, uid });
    assert.equal(s.version, "3.41.1"); assert.equal(s.flutter, join(t, "develop/flutter/bin/flutter"));
    assert.match((await discover.sdkAt(join(t, "nope"), { ...host, uid })).error, /no bin\/flutter/);
    assert.match((await discover.sdkAt("relative/x", { ...host, uid })).error, /absolute/);
    // Order: a chosen folder that is not an SDK, no FVM, no flutter on PATH → the usual place.
    const shell = join(t, "fake-shell"); writeFileSync(shell, "#!/bin/sh\nexit 1\n"); chmodSync(shell, 0o755);
    let r = await discover.findSdk({ chosen: join(t, "nope"), project: null, home: t, ...host, uid, shell });
    assert.equal(r.sdk.dir, join(t, "develop/flutter")); assert.equal(r.sdk.how, "usual place");
    assert.deepEqual(r.tried.map((x) => [x.how, Boolean(x.error)]), [["chosen", true], ["usual place", false]]);
    // The shell's flutter (login shell, PATH) before the usual places.
    cpSync(join(FIX, "fake-sdk"), join(t, "other"), { recursive: true });
    writeFileSync(shell, `#!/bin/sh\necho ${join(t, "other")}\n`);
    r = await discover.findSdk({ chosen: null, project: null, home: t, ...host, uid, shell });
    assert.equal(r.sdk.how, "PATH"); assert.equal(r.sdk.dir, join(t, "other"));
    chmodSync(join(t, "other/bin"), 0o777);
    r = await discover.findSdk({ chosen: null, project: null, home: t, ...host, uid, shell });
    assert.equal(r.sdk.how, "usual place", "a group/world-writable SDK is skipped");
    assert.match(r.tried[0].error, /others can write/);
  } finally { chmodSync(join(t, "other/bin"), 0o755); rmSync(t, { recursive: true, force: true }); }
});

test("discover: pubspec.yaml read without YAML: apps, packages, plugins, workspaces", () => {
  const app = discover.parsePubspec(readFileSync(join(FIX, "app/pubspec.yaml"), "utf8"));
  assert.deepEqual(app, { name: "fake_app", flutter: true, workspace: false, plugin: false });
  assert.equal(discover.parsePubspec("name: server\ndependencies:\n  shelf: ^1.0.0\n").flutter, false);
  assert.equal(discover.parsePubspec("name: 'x_y' # c\ndependencies:\n  flutter: {sdk: flutter}\n").flutter, true);
  assert.equal(discover.parsePubspec("name: x\ndependencies:\n  flutter:\n    sdk: \"flutter\"\n").name, "x");
  assert.equal(discover.parsePubspec("name: p\ndependencies:\n  flutter:\n    sdk: flutter\nflutter:\n  plugin:\n    platforms: {}\n").plugin, true);
  assert.equal(discover.parsePubspec("name: mono\nworkspace:\n  - apps/a\n").workspace, true);
  assert.equal(discover.parsePubspec("name: Bad-Name\n").name, null);
  assert.equal(discover.parsePubspec("dev_dependencies:\n  flutter:\n    sdk: flutter\n").flutter, false, "only dependencies count");
});

test("discover: the apps of a folder or a monorepo, nearest first, without build output, caches or deep folders", async () => {
  const t = tmp();
  const app = (dir, { name, platforms = ["ios", "android"], targets = ["main.dart"], flutter = true } = {}) => {
    mkdirSync(join(t, dir, "lib"), { recursive: true });
    writeFileSync(join(t, dir, "pubspec.yaml"), `name: ${name}\ndependencies:\n${flutter ? "  flutter:\n    sdk: flutter\n" : "  shelf: any\n"}`);
    for (const p of platforms) mkdirSync(join(t, dir, p), { recursive: true });
    for (const x of targets) writeFileSync(join(t, dir, "lib", x), "void main() {}");
  };
  try {
    app("apps/shop", { name: "shop", targets: ["main_dev.dart", "main.dart", "util.dart"] });
    app(".", { name: "root_app", platforms: ["ios"] });
    app("packages/ui", { name: "ui", platforms: [] });
    app("server", { name: "server", flutter: false });
    app("build/gen", { name: "built" });
    app("node_modules/x", { name: "nm" });
    app("apps/shop/ios/Pods/y", { name: "pod" });
    app("a/b/c/d/e", { name: "too_deep" });
    const r = await discover.findProjects(t, host);
    assert.equal(r.error, null);
    assert.deepEqual(r.apps.map((a) => a.name), ["root_app", "shop"]);
    assert.deepEqual(r.apps[1].targets, ["lib/main.dart", "lib/main_dev.dart"], "main.dart first, only main*.dart");
    assert.deepEqual(r.apps[1].platforms, ["ios", "android"]);
    assert.deepEqual(r.packages.map((a) => a.name), ["ui"], "a package without platforms is not runnable");
    assert.match((await discover.findProjects("rel", host)).error, /no folder/);
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("discover: devices with the ids Flutter and Devices use; flutter run outside Herdr is seen, never touched", () => {
  const sims = discover.parseSimulators(JSON.stringify({ devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [{ udid: "A0A0A0A0-1111-4222-8333-444444444444", name: "iPhone 17 Pro", state: "Booted" }, { udid: "11111111-2222-3333-4444-555555555555", name: "iPhone 17", state: "Shutdown" }],
    "com.apple.CoreSimulator.SimRuntime.watchOS-12-0": [{ udid: "AAAAAAAA-2222-3333-4444-555555555555", name: "Watch", state: "Booted" }],
  } }));
  assert.deepEqual(sims, [{ id: "A0A0A0A0-1111-4222-8333-444444444444", name: "iPhone 17 Pro", platform: "ios", kind: "simulator", os: "iOS 26.2" }]);
  const adb = discover.parseAdb("List of devices attached\nEX4MPLE0001 device usb:1-1 product:a55 model:EX_PHONE1\nemulator-5554 device product:sdk model:sdk_gphone64_arm64\nX9 unauthorized usb:1\n-rf device\n");
  assert.deepEqual(adb.map((d) => [d.id, d.name, d.kind]), [["EX4MPLE0001", "EX PHONE1", "phone"], ["emulator-5554", "sdk gphone64 arm64", "emulator"]]);
  const ps = [
    "46837 /bin/zsh -c … flutter run -d A0A0A0A0-1111-4222-8333-444444444444 --debug --pid-file /x < /x/flutter.in",
    "46848 /Users/u/develop/flutter/bin/cache/dart-sdk/bin/dartvm --packages=/p /Users/u/develop/flutter/bin/cache/flutter_tools.snapshot run -d A0A0A0A0-1111-4222-8333-444444444444 --debug --pid-file /x",
    "50000 /Users/u/develop/flutter/bin/cache/dart-sdk/bin/dartvm /Users/u/develop/flutter/bin/cache/flutter_tools.snapshot run --machine -d emulator-5554 --debug -t lib/main.dart",
    "50001 /Users/u/develop/flutter/bin/cache/dart-sdk/bin/dartvm /Users/u/develop/flutter/bin/cache/flutter_tools.snapshot devices --machine",
  ].join("\n");
  assert.deepEqual(discover.externalRuns(ps, new Set([50000])), [
    { pid: 46848, device: "A0A0A0A0-1111-4222-8333-444444444444", machine: false, managed: false },
    { pid: 50000, device: "emulator-5554", machine: true, managed: true },
  ]);
});

// --- the protocol --------------------------------------------------------------------------------------

test("protocol: only five methods are ever sent; lines in are protocol or plain text, never both", () => {
  assert.equal(protocol.encode(3, "app.restart", { appId: "a", fullRestart: false }), '[{"id":3,"method":"app.restart","params":{"appId":"a","fullRestart":false}}]\n');
  for (const m of ["app.callServiceExtension", "device.getDevices", "daemon.getSupportedPlatforms", "app.start", ""]) assert.throws(() => protocol.encode(1, m, {}), /not allowed/, m);
  assert.throws(() => protocol.encode(-1, "app.stop", {}), /bad id/);
  assert.deepEqual(protocol.decodeLine('[{"event":"app.started","params":{"appId":"a"}}]'), { messages: [{ event: "app.started", params: { appId: "a" } }] });
  assert.deepEqual(protocol.decodeLine("Running pod install..."), { text: "Running pod install..." });
  assert.deepEqual(protocol.decodeLine("[{not json}]"), { text: "[{not json}]" });
  assert.deepEqual(protocol.decodeLine('[1,2]'), { text: "[1,2]" });
  const got = [];
  const l = new protocol.Lines((x) => got.push(x), 50);
  l.push("ab"); l.push("c\nde\n"); l.push("x".repeat(60)); l.push("yyy\nok\n"); l.push("tail"); l.end();
  assert.deepEqual(got.map((x) => x.slice(0, 12)), ["abc", "de", "xxxxxxxxxxxx", "ok", "tail"]);
  assert.match(got[2], /line cut/);
});

test("protocol: VM service and DevTools tokens never reach a log", () => {
  const r = protocol.redact("ws://127.0.0.1:55555/SECRETTOKEN123=/ws and http://127.0.0.1:63563/AbCdEf12345=/ and devtools?uri=ws%3A%2F%2F127.0.0.1%3A55555%2FSECRETTOKEN123%3D%2Fws");
  assert.doesNotMatch(r, /SECRET|HHibkl/);
  assert.match(r, /ws:\/\/127\.0\.0\.1:55555\/‹token›\/ws/);
  assert.equal(protocol.redact("plain https://pub.dev/packages/x"), "plain https://pub.dev/packages/x");
  for (const ev of [{ event: "app.debugPort", params: { wsUri: "ws://127.0.0.1:1/T0KEN=/ws" } }, { event: "app.devTools", params: { uri: "x" } }, { event: "app.dtd", params: { uri: "x" } }]) assert.equal(protocol.describe(ev), null);
  assert.deepEqual(protocol.describe({ event: "app.log", params: { log: "boom", error: true } }), { kind: "error", text: "boom", source: "app", level: "error" });
});

test("protocol: run arguments are checked and never go through a shell", () => {
  assert.deepEqual(protocol.runArgs({ device: "A0A0A0A0-1111-4222-8333-444444444444", mode: "debug", target: "lib/main.dart" }), ["run", "--machine", "-d", "A0A0A0A0-1111-4222-8333-444444444444", "--debug", "-t", "lib/main.dart"]);
  assert.deepEqual(protocol.runArgs({ device: "192.168.1.5:5555", mode: "debug", target: "lib/main_dev.dart", flavor: "dev" }).slice(-2), ["--flavor", "dev"]);
  for (const device of ["-rf", "--machine", "a b", "", "x;y", "$(id)", undefined]) assert.match(protocol.checkRun({ device, mode: "debug", target: "lib/main.dart" }), /device/, String(device));
  for (const target of ["../x.dart", "lib/../../x.dart", "test/x.dart", "/abs/lib/main.dart", "lib/main.js", "lib/ma in.dart"]) assert.match(protocol.checkRun({ device: "d1", mode: "debug", target }), /target/, target);
  for (const mode of ["release", "profile", "", "--debug"]) assert.match(protocol.checkRun({ device: "d1", mode, target: "lib/main.dart" }), /debug/);
  assert.match(protocol.checkRun({ device: "d1", mode: "debug", target: "lib/main.dart", flavor: "-x" }), /flavor/);
  assert.equal(protocol.lockName("192.168.1.5:5555"), "dev-192.168.1.5_5555");
});

// --- the supervisor and flutterctl (real processes) ----------------------------------------------------

/** A world: a runs folder, a copy of the fake SDK and app, a recorder for the fake flutter. */
function world(mode = "ok", env = {}) {
  const t = tmp();
  cpSync(join(FIX, "fake-sdk"), join(t, "sdk"), { recursive: true });
  cpSync(join(FIX, "app"), join(t, "app"), { recursive: true });
  mkdirSync(join(t, "rec"));
  const base = join(t, "runs");
  const e = { ...process.env, FAKE_FLUTTER: mode, FAKE_FLUTTER_DIR: join(t, "rec"), ...env };
  const started = [];
  const w = {
    t, base, env: e,
    start(sid, device = "FAKE-DEV-1", extra = [], envMore = {}) {
      const r = spawnSync(process.execPath, [SUP, "--spawn", "--base", base, "--sid", sid, "--sdk", join(t, "sdk"), "--project", join(t, "app"), "--device", device, "--device-name", "Fake phone", "--mode", "debug", "--target", "lib/main.dart", ...extra], { env: { ...e, ...envMore }, encoding: "utf8" });
      const pid = Number(r.stdout.trim());
      if (pid > 1) started.push(pid);
      return { ...r, pid };
    },
    state: (sid) => { try { return JSON.parse(readFileSync(join(base, sid, "state.json"), "utf8")); } catch { return null; } },
    ctl: async (...args) => { const r = await run(process.execPath, [CTL, ...args, "--base", base], { env: e }); return { code: r.code, ...JSON.parse(r.stdout.trim()) }; },
    key: (sid) => readFileSync(join(base, sid, "panel.key"), "utf8"),
    rec: (f) => { try { return readFileSync(join(t, "rec", f), "utf8").trim().split("\n").filter(Boolean); } catch { return []; } },
    flutterPid: () => Number(readFileSync(join(t, "rec", "pid"), "utf8")),
    async done() {
      for (const p of started) { try { process.kill(p, "SIGTERM"); } catch { /* gone */ } }
      await sleep(300);
      for (const p of started) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
      try { const fp = w.flutterPid(); process.kill(-fp, "SIGKILL"); } catch { /* gone */ }
      rmSync(t, { recursive: true, force: true });
    },
  };
  return w;
}
const running = (w, sid) => until(`${sid} running`, () => w.state(sid)?.phase === "running");
const gone = (pid) => until(`pid ${pid} gone`, () => !alive(pid));

test("supervisor: Run owns flutter run --machine; private files; no token anywhere; SDK first on PATH only for flutter", async () => {
  const w = world();
  try {
    const s = w.start("1a2b3c4d");
    assert.equal(s.status, 0, s.stderr);
    await running(w, "1a2b3c4d");
    const st = w.state("1a2b3c4d");
    assert.equal(st.projectName, "fake_app"); assert.equal(st.appId, "app-0001"); assert.equal(st.pid, s.pid);
    const [a] = w.rec("argv.jsonl").map((l) => JSON.parse(l));
    assert.deepEqual(a.argv, ["run", "--machine", "-d", "FAKE-DEV-1", "--debug", "-t", "lib/main.dart"]);
    assert.equal(a.cwd, join(w.t, "app")); assert.equal(a.path0, join(w.t, "sdk/bin"));
    // Its own session: not in the group of whoever started it.
    assert.equal(execFileSync("ps", ["-o", "pgid=", "-p", String(s.pid)], { encoding: "utf8" }).trim(), String(s.pid));
    const run1 = join(w.base, "1a2b3c4d");
    assert.equal(statSync(w.base).mode & 0o777, 0o700); assert.equal(statSync(run1).mode & 0o777, 0o700);
    await until("tail", () => existsSync(join(run1, "tail.json")));
    for (const f of readdirSync(run1)) assert.equal(statSync(join(run1, f)).mode & 0o077, 0, f);
    for (const f of ["run.log", "state.json", "tail.json"]) assert.doesNotMatch(readFileSync(join(run1, f), "utf8"), /SECRETTOKEN/, f);
    assert.match(readFileSync(join(run1, "vm.json"), "utf8"), /SECRETTOKEN/, "kept only for a later attach");
    const status = await w.ctl("status", "--session", "1a2b3c4d");
    assert.equal(status.ok, true); assert.equal(status.result.phase, "running"); assert.doesNotMatch(JSON.stringify(status), /SECRET/);
    const logs = await w.ctl("logs", "--session", "1a2b3c4d", "--tail", "50");
    assert.ok(logs.result.entries.some((e) => e.kind === "build" && /Xcode build/.test(e.text)));
    // Flutter 3.41 sends the app's output as plain text: kept, never called the app's.
    await until("stderr line", async () => (await w.ctl("logs", "--session", "1a2b3c4d", "--errors")).result.entries.length);
    const errs = (await w.ctl("logs", "--session", "1a2b3c4d", "--errors")).result.entries;
    assert.deepEqual(errs.map((e) => [e.kind, e.text, e.source, e.level]), [["stderr", "flutter: something bad", "unattributed", null]]);
    assert.doesNotMatch(JSON.stringify(logs), /SECRET/);
    // logs has M4.1's fields (alive, seq, entries, log) running or ended, and more beside them.
    for (const k of ["alive", "entries", "log", "seq"]) assert.ok(k in logs.result, k);
    for (const e of logs.result.entries) for (const k of ["seq", "t", "kind", "text"]) assert.ok(k in e, k);
    assert.equal(logs.result.alive, true); assert.ok(logs.result.seq > 0); assert.equal(logs.result.log, join(run1, "run.log"));
  } finally { await w.done(); }
});

test("supervisor: hot reload and restart are protocol requests with Flutter's answer; one at a time; refused unless running", async () => {
  const w = world("ok", { FAKE_FLUTTER_RELOAD_MS: "400" });
  try {
    w.start("2b3c4d5e"); await running(w, "2b3c4d5e");
    const [a, b] = await Promise.all([w.ctl("reload", "--session", "2b3c4d5e"), (async () => { await sleep(100); return w.ctl("restart", "--session", "2b3c4d5e"); })()]);
    assert.equal(a.ok, true); assert.equal(a.result.message, "Reloaded 1 of 512 libraries");
    assert.equal(b.ok, false); assert.equal(b.error.code, "busy");
    const r = await w.ctl("restart", "--session", "2b3c4d5e");
    assert.equal(r.ok, true); assert.equal(r.result.what, "restart");
    const reqs = w.rec("requests.jsonl").map((l) => JSON.parse(l));
    assert.deepEqual(reqs.map((m) => [m.method, m.params.fullRestart]), [["app.restart", false], ["app.restart", true]]);
    assert.equal(w.state("2b3c4d5e").counts.reloads, 1);
    assert.deepEqual(w.rec("bad.jsonl"), [], "every line sent was protocol");
  } finally { await w.done(); }
  const f = world("reload-fail");
  try {
    f.start("3c4d5e6f"); await running(f, "3c4d5e6f");
    const r = await f.ctl("reload", "--session", "3c4d5e6f");
    assert.equal(r.ok, false); assert.equal(r.error.code, "flutter"); assert.match(r.error.message, /Expected ';'/);
    assert.equal(f.state("3c4d5e6f").phase, "running", "a failed reload keeps the session");
  } finally { await f.done(); }
});

test("flutterctl: the session is always named and checked; no run, no stop for agents; stale ids refused", async () => {
  const w = world();
  try {
    w.start("4d5e6f70"); await running(w, "4d5e6f70");
    let r = await w.ctl("reload");
    assert.equal(r.code, 1); assert.equal(r.error.code, "no-session");
    for (const bad of ["../x", "4D5E6F70", "123", "4d5e6f70;id"]) assert.equal((await w.ctl("status", "--session", bad)).error.code, "invalid-session", bad);
    assert.equal((await w.ctl("status", "--session", "deadbeef")).error.code, "unknown-session");
    assert.equal((await w.ctl("reload", "--session", "4d5e6f70", "--device", "OTHER")).error.code, "mismatch");
    assert.equal((await w.ctl("reload", "--session", "4d5e6f70", "--project", w.t)).error.code, "mismatch");
    assert.equal((await w.ctl("status", "--session", "4d5e6f70", "--project", join(w.t, "app"), "--device", "FAKE-DEV-1")).ok, true);
    r = await run(process.execPath, [CTL, "run", "--session", "4d5e6f70", "--base", w.base]);
    assert.equal(r.code, 64);
    r = await w.ctl("stop", "--session", "4d5e6f70");
    assert.equal(r.code, 1); assert.equal(r.error.code, "not-allowed"); assert.match(r.error.message, /Flutter panel/); assert.equal(w.state("4d5e6f70").phase, "running");
    for (const k of ["", "abc", "A".repeat(32), "../panel.key"]) assert.equal((await w.ctl("stop", "--session", "4d5e6f70", "--key", k)).error.code, "not-allowed", k);
    assert.deepEqual(w.rec("requests.jsonl"), [], "refused before the supervisor is asked");
    // The usage text and the help say what stop is.
    r = await run(process.execPath, [CTL, "help"]);
    assert.equal(r.code, 64); assert.match(JSON.parse(r.stdout).error.message, /stop is the Flutter panel's button/);
    assert.match(readFileSync(CTL, "utf8"), /It is NOT a\n\/\/ security boundary/);
    r = await w.ctl("stop", "--session", "4d5e6f70", "--key", "0".repeat(32));
    assert.equal(r.error.code, "not-allowed");
    const list = await w.ctl("list");
    assert.deepEqual(list.result.sessions.map((x) => [x.session, x.alive, x.phase]), [["4d5e6f70", true, "running"]]);
    // The panel's Stop, then the id is stale for actions; status and logs still answer.
    assert.equal((await w.ctl("stop", "--session", "4d5e6f70", "--key", w.key("4d5e6f70"))).ok, true);
    await until("stopped", () => w.state("4d5e6f70")?.phase === "stopped");
    await until("supervisor gone", async () => !(await w.ctl("list")).result.sessions[0].alive);
    assert.equal((await w.ctl("reload", "--session", "4d5e6f70")).error.code, "stale-session");
    const st = await w.ctl("status", "--session", "4d5e6f70");
    assert.equal(st.ok, true); assert.equal(st.result.alive, false); assert.equal(st.result.phase, "stopped");
    const ended = await w.ctl("logs", "--session", "4d5e6f70");
    assert.ok(ended.result.entries.length > 3);
    for (const k of ["alive", "entries", "log", "seq"]) assert.ok(k in ended.result, k);
    assert.equal(ended.result.alive, false);
    assert.deepEqual(w.rec("requests.jsonl").map((l) => JSON.parse(l).method).slice(0, 1), ["app.stop"]);
    assert.ok(!existsSync(join(w.base, "4d5e6f70", "panel.key")) && !existsSync(join(w.base, "4d5e6f70", "vm.json")) && !existsSync(join(w.base, "4d5e6f70", "ctl.sock")));
    assert.deepEqual(readdirSync(join(w.base, "locks")), [], "the device is free");
  } finally { await w.done(); }
});

test("flutterctl: in a sandbox that forbids ps, a running session is never reported as ended", async () => {
  const w = world();
  try {
    w.start("5f6a7b8c"); await running(w, "5f6a7b8c");
    const bin = join(w.t, "nops"); mkdirSync(bin); writeFileSync(join(bin, "ps"), "not runnable"); chmodSync(join(bin, "ps"), 0o644);
    const sandboxed = async (...args) => { const r = await run(process.execPath, [CTL, ...args, "--base", w.base], { env: { ...w.env, PATH: bin } }); return { code: r.code, ...JSON.parse(r.stdout.trim()) }; };
    for (const args of [["list"], ["status", "--session", "5f6a7b8c"], ["logs", "--session", "5f6a7b8c"], ["reload", "--session", "5f6a7b8c"]]) {
      const r = await sandboxed(...args);
      assert.equal(r.ok, false, args[0]); assert.equal(r.code, 1); assert.equal(r.error.code, "sandboxed", args[0]); assert.match(r.error.message, /outside the sandbox/);
    }
    assert.equal((await sandboxed("status", "--session", "deadbeef")).error.code, "unknown-session", "ids are still checked first");
    assert.equal((await w.ctl("status", "--session", "5f6a7b8c")).result.alive, true, "outside: running");
  } finally { await w.done(); }
});

test("supervisor: the socket refuses other sessions, unknown operations and long requests", async () => {
  const w = world();
  try {
    w.start("5e6f7081"); await running(w, "5e6f7081");
    const ask = (line) => new Promise((resolve) => {
      const net = spawnSync(process.execPath, ["-e", `const s=require("net").createConnection(process.argv[1]);let b="";s.on("connect",()=>s.write(process.argv[2]));s.on("data",c=>b+=c);s.on("end",()=>{process.stdout.write(b)});`, join(w.base, "5e6f7081", "ctl.sock"), line], { encoding: "utf8" });
      resolve(JSON.parse(net.stdout.trim()));
    });
    assert.equal((await ask('{"sid":"00000000","op":"status"}\n')).error.code, "wrong-session");
    assert.equal((await ask('{"sid":"5e6f7081","op":"callServiceExtension"}\n')).error.code, "unknown-op");
    assert.equal((await ask('{"sid":"5e6f7081","op":"run"}\n')).error.code, "unknown-op");
    assert.equal((await ask("not json\n")).error.code, "bad-request");
    assert.equal((await ask(`${"x".repeat(5000)}\n`)).error.code, "bad-request");
    assert.equal(w.state("5e6f7081").phase, "running");
  } finally { await w.done(); }
});

test("supervisor: outlives whoever started it (an agent's terminal, the panel, Herdr)", async () => {
  const w = world();
  try {
    // A parent process (an agent's shell) starts it, then is killed with its whole group.
    const parent = spawn(process.execPath, ["-e", `const r=require("child_process").spawnSync(process.execPath, ${JSON.stringify([SUP, "--spawn", "--base", w.base, "--sid", "6f708192", "--sdk", join(w.t, "sdk"), "--project", join(w.t, "app"), "--device", "FAKE-DEV-1", "--mode", "debug", "--target", "lib/main.dart"])}, {encoding:"utf8"}); console.log(r.stdout.trim()); setInterval(()=>{},1000);`],
      { env: w.env, detached: true, stdio: ["ignore", "pipe", "inherit"] });
    let out = ""; parent.stdout.on("data", (c) => { out += c; });
    await until("printed pid", () => /\d+/.test(out));
    await running(w, "6f708192");
    process.kill(-parent.pid, "SIGKILL"); // the agent's terminal goes, with its process group
    await sleep(800);
    const st = w.state("6f708192");
    assert.equal(st.phase, "running"); assert.ok(alive(st.pid), "supervisor"); assert.ok(alive(st.flutterPid), "flutter");
    assert.equal((await w.ctl("reload", "--session", "6f708192")).ok, true, "still controllable");
    process.kill(st.pid, "SIGHUP"); await sleep(300);
    assert.ok(alive(st.pid), "a hang-up means nothing to it");
    assert.equal((await w.ctl("stop", "--session", "6f708192", "--key", w.key("6f708192"))).ok, true);
    await gone(st.pid); await gone(st.flutterPid);
  } finally { await w.done(); }
});

test("supervisor: build failure, app stopped (device gone), Flutter crash: each ends with its reason, nothing left", async () => {
  for (const [mode, phase, reason] of [["build-fail", "failed", /build or launch failed/], ["app-stop", "ended", /app stopped/i], ["crash", "failed", /ended unexpectedly \(255\)/]]) {
    const w = world(mode);
    try {
      const s = w.start("708192a3");
      await until(`${mode} ends`, () => ["failed", "ended"].includes(w.state("708192a3")?.phase));
      await gone(s.pid);
      const st = w.state("708192a3");
      assert.equal(st.phase, phase, mode); assert.match(st.reason, reason, mode);
      assert.deepEqual(readdirSync(join(w.base, "locks")), [], `${mode}: device free`);
      assert.ok(!alive(w.flutterPid()), `${mode}: flutter gone`);
      if (mode === "build-fail") assert.ok(JSON.parse(readFileSync(join(w.base, "708192a3", "tail.json"), "utf8")).entries.some((e) => e.kind === "error" && /Expected ';'/.test(e.text)));
    } finally { await w.done(); }
  }
});

test("supervisor: a simulator that goes away ends the session even if Flutter does not notice", async () => {
  const w = world("ok", { FLUTTER_SUPERVISOR_DEVICE_MS: "200" });
  const U = "11111111-2222-3333-4444-555555555555";
  const simctl = join(w.t, "simctl");
  writeFileSync(simctl, `#!/bin/sh\nif [ -e "${join(w.t, "off")}" ]; then echo "    Sim (${U}) (Shutdown)"; else echo "    Sim (${U}) (Booted)"; fi\n`);
  chmodSync(simctl, 0o755);
  try {
    const s = w.start("8192a3b4", U, ["--simctl", simctl]);
    await running(w, "8192a3b4");
    await sleep(600);
    assert.equal(w.state("8192a3b4").phase, "running");
    writeFileSync(join(w.t, "off"), "");
    await until("ended", () => ["stopped", "ended"].includes(w.state("8192a3b4")?.phase));
    assert.match(w.state("8192a3b4").reason, /device went away/);
    await gone(s.pid);
  } finally { await w.done(); }
});

test("supervisor: Stop ends Flutter's whole process group even when it does not answer", async () => {
  const w = world("ignore-stop");
  try {
    const s = w.start("92a3b4c5", "FAKE-DEV-1", [], { FAKE_FLUTTER: "child" });
    await running(w, "92a3b4c5");
    const grandchild = Number(readFileSync(join(w.t, "rec", "child"), "utf8"));
    assert.ok(alive(grandchild));
    // child mode answers stop; ignore-stop is set for the second session below
    assert.equal((await w.ctl("stop", "--session", "92a3b4c5", "--key", w.key("92a3b4c5"))).ok, true);
    await gone(s.pid); await gone(grandchild);
    const s2 = w.start("a3b4c5d6");
    await running(w, "a3b4c5d6");
    const t0 = Date.now();
    assert.equal((await w.ctl("stop", "--session", "a3b4c5d6", "--key", w.key("a3b4c5d6"))).ok, true);
    await until("stopped", () => w.state("a3b4c5d6")?.phase === "stopped", 25000);
    await gone(s2.pid);
    assert.ok(!alive(w.flutterPid()), "SIGTERM/SIGKILL to the group");
    assert.ok(Date.now() - t0 < 22000);
  } finally { await w.done(); }
});

test("supervisor: one session per device; a flutter run outside Herdr on it is refused and left running", async () => {
  const w = world();
  let ext;
  try {
    w.start("b4c5d6e7", "FAKE-DEV-1"); await running(w, "b4c5d6e7");
    const s2 = w.start("c5d6e7f8", "FAKE-DEV-1");
    await gone(s2.pid);
    assert.equal(w.state("c5d6e7f8").phase, "failed"); assert.match(w.state("c5d6e7f8").reason, /already used by Flutter session b4c5d6e7/);
    assert.equal(w.state("b4c5d6e7").phase, "running", "the first is untouched");
    // Outside Herdr: a `flutter run -d FAKE-DEV-2` of someone else.
    ext = spawn(join(w.t, "sdk/bin/flutter"), ["run", "--machine", "-d", "FAKE-DEV-2", "--debug"], { env: { ...w.env, FAKE_FLUTTER_DIR: "" }, stdio: ["pipe", "ignore", "ignore"] });
    await sleep(300);
    const s3 = w.start("d6e7f809", "FAKE-DEV-2");
    await gone(s3.pid);
    assert.match(w.state("d6e7f809").reason, /outside Herdr/);
    assert.ok(alive(ext.pid), "never touched");
    assert.deepEqual(readdirSync(join(w.base, "locks")), ["dev-FAKE-DEV-1"]);
  } finally { ext?.kill("SIGKILL"); await w.done(); }
});

test("supervisor: if the supervisor dies, --cleanup ends only its own Flutter process and frees the device", async () => {
  const w = world();
  let ext;
  try {
    const s = w.start("e7f8091a"); await running(w, "e7f8091a");
    const fl = w.state("e7f8091a").flutterPid;
    ext = spawn(join(w.t, "sdk/bin/flutter"), ["run", "--machine", "-d", "FAKE-DEV-9", "--debug"], { env: { ...w.env, FAKE_FLUTTER_DIR: "" }, stdio: ["pipe", "ignore", "ignore"] });
    process.kill(s.pid, "SIGKILL");
    await gone(s.pid);
    await sleep(300);
    assert.ok(alive(fl), "Flutter outlives it (stdin closed), as the real tool does");
    assert.deepEqual(w.rec("stdin-closed"), ["1"]);
    assert.equal((await w.ctl("reload", "--session", "e7f8091a")).error.code, "stale-session");
    // Run on the same device: refused while its Flutter is left.
    const again = w.start("f8091a2b"); await gone(again.pid);
    assert.match(w.state("f8091a2b").reason, /left its Flutter process running/);
    const r = await run(process.execPath, [SUP, "--cleanup", "--base", w.base, "--sid", "e7f8091a"]);
    assert.equal(r.code, 0, r.stdout + r.stderr); assert.equal(JSON.parse(r.stdout).result.killedFlutter, true);
    await gone(fl);
    assert.ok(alive(ext.pid), "another Flutter is never touched");
    assert.deepEqual(readdirSync(join(w.base, "locks")), []);
    assert.equal(w.state("e7f8091a").phase, "ended");
    // A cleanup of a running session, or an unknown one, is refused.
    const s3 = w.start("091a2b3c"); await running(w, "091a2b3c");
    assert.equal((await run(process.execPath, [SUP, "--cleanup", "--base", w.base, "--sid", "091a2b3c"])).code, 2);
    assert.equal((await run(process.execPath, [SUP, "--cleanup", "--base", w.base, "--sid", "../../x"])).code, 64);
    assert.ok(alive(s3.pid));
  } finally { ext?.kill("SIGKILL"); await w.done(); }
});

test("supervisor: Run and Stop again and again on one device leave nothing behind", async () => {
  const w = world();
  try {
    for (let i = 0; i < 5; i++) {
      const sid = `1a2b3c${(i + 16).toString(16)}`;
      const s = w.start(sid); await running(w, sid);
      const fl = w.state(sid).flutterPid;
      assert.equal((await w.ctl("stop", "--session", sid, "--key", w.key(sid))).ok, true);
      await gone(s.pid); await gone(fl);
    }
    assert.deepEqual(readdirSync(join(w.base, "locks")), []);
    for (const sid of readdirSync(w.base).filter((n) => n !== "locks")) assert.deepEqual(readdirSync(join(w.base, sid)).sort(), ["run.log", "state.json", "tail.json"], sid);
  } finally { await w.done(); }
});

test("supervisor: bad arguments are refused before anything runs", async () => {
  const w = world();
  try {
    const bad = [
      ["--sid", "XYZ"], ["--device", "-rf"], ["--device", "a b"], ["--target", "../x.dart"], ["--target", "lib/nope.dart"], ["--mode", "release"],
      ["--project", "relative"], ["--sdk", join(w.t, "app")], ["--base", "rel"], ["--simctl", "simctl"],
    ];
    const good = { "--base": w.base, "--sid": "2b3c4d5f", "--sdk": join(w.t, "sdk"), "--project": join(w.t, "app"), "--device": "FAKE-DEV-1", "--mode": "debug", "--target": "lib/main.dart" };
    for (const [k, v] of bad) {
      const a = { ...good, [k]: v };
      const r = spawnSync(process.execPath, [SUP, "--spawn", ...Object.entries(a).flat()], { env: w.env, encoding: "utf8" });
      assert.equal(r.status, 64, `${k} ${v}: ${r.stderr}`);
    }
    assert.deepEqual(w.rec("argv.jsonl"), [], "flutter never ran");
  } finally { await w.done(); }
});

// --- the panel ---------------------------------------------------------------------------------------

function fakeUi() {
  const make = () => {
    const n = { id: null, kids: [], click: null };
    const p = new Proxy(n, { get(_t, k) {
      if (k === "node") return n;
      if (k === "then") return undefined;
      if (k === "id") return (v) => { n.id = v; return p; };
      if (k === "child") return (c) => { n.kids.push(c); return p; };
      if (k === "children") return (cs) => { n.kids.push(...cs); return p; };
      if (k === "when") return (c, f) => (c ? f(p) : p);
      if (k === "on_click") return (f) => { n.click = f; return p; };
      if (k === "on_item_click") return (f) => { n.itemClick = f; return p; };
      if (k === "on_scroll_wheel") return (f) => { n.wheel = f; return p; };
      if (k === "on_size_change") return (f) => { n.size = f; return p; };
      return () => p;
    } });
    return p;
  };
  // A virtual list draws only its visible range: here the last `shownRows` (what the screen holds).
  const ui = { renders: 0, shownRows: 40, scrolledToBottom: 0, offset: 0, high: 0, view: 0 };
  const v_virtual_list = (id, count, size, key, render) => {
    const p = make(); p.id(id); p.node.count = count; p.node.rowSize = size;
    const range = { start: Math.max(0, count - ui.shownRows), end: count };
    ui.renders += range.end - range.start;
    p.children(render(range, {}));
    return p;
  };
  const handle = { scroll_to_bottom: () => { ui.scrolledToBottom++; }, offset: () => ({ x: 0, y: ui.offset }), content_size: () => ({ width: 0, height: ui.high }), viewport_size: () => ({ width: 0, height: ui.view }) };
  const input = { value: "", handlers: {} };
  return {
    div: make, h_flex: make, v_flex: make, theme: () => new Proxy({}, { get: (_t, k) => String(k) }), v_virtual_list, ui, input,
    VirtualListScrollHandle: { new: () => handle },
    InputState: { new: () => ({ value: () => input.value, on: (ev, f) => { input.handlers[ev] = f; return true; } }) },
    Input: { new: () => make() },
  };
}
const nodes = (p) => { const out = []; const walk = (x) => { if (x?.node) { out.push(x.node); x.node.kids.forEach(walk); } }; walk(p); return out; };
const byId = (p, id) => nodes(p).find((n) => n.id === id) ?? null;
// The text under a view or under a node byId found.
const textOf = (p) => { const out = []; const walk = (x) => { if (typeof x === "string") out.push(x); else if (x?.node) x.node.kids.forEach(walk); else if (Array.isArray(x?.kids)) x.kids.forEach(walk); }; walk(p); return out.join(" | "); };

function panel({ files = {}, ps = "", commands = [] } = {}) {
  const log = { exec: [] };
  const store = {};
  const h = {
    View: class {}, ...fakeUi(), localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    appHome: () => "/H/.config/herdr-app", home: () => "/H", checking: () => true, nextCommand: () => new Promise(() => {}), spaces: () => [], pickFolder: async () => null,
    readTextFile: async (p) => files[p] ?? null,
    exec: async (cmd, args) => { log.exec.push([cmd, ...args]); if (cmd === "ps") return { code: 0, stdout: ps, stderr: "" }; return { code: 0, stdout: "4242\n", stderr: "" }; },
    readdir: async () => [], unlink: async () => {}, rmdir: async () => {},
    ...discover, SID: protocol.SID, normalize: protocol.normalize, BUILD_PHASES: protocol.BUILD_PHASES,
    props: () => ({}), focused: () => null, panes: () => [], settings: () => ({ zoom: 1 }), resolveContext: context.resolveContext, herdrIo: context.herdrIo,
    shared: () => null, setShared: () => null, ...mobile, identifyPane: mobile.identify, MOBILE_V: mobile.V, ...launcher, run: () => null, closeOverlay: () => null,
  };
  const src = readFileSync(join(L, "main.js"), "utf8").replace(/^import [\s\S]*?;$/gm, "").replace("export default class ", "const Mod = class ").replace(/^export /gm, "");
  const { Mod } = runInNewContext(`${src};\n({ Mod })`, h, { filename: "main.js" });
  const m = new Mod();
  m.init({}, { spawn() {}, notify() {} });
  return { m, log, h };
}
const cx = { notify() {}, spawn() {}, stop_propagation() {} };
const SDK = { dir: "/H/develop/flutter", flutter: "/H/develop/flutter/bin/flutter", version: "3.41.1", channel: "stable", dart: "3.11.0", how: "usual place" };
const APP = { dir: "/P/sample-app", name: "sample_app", platforms: ["ios", "android"], targets: ["lib/main.dart"] };
const SIM = { id: "11111111-2222-3333-4444-555555555555", name: "iPhone 17", platform: "ios", kind: "simulator" };

test("panel: nothing runs by itself; Run only with an SDK, an app, a free device; the supervisor gets checked arguments, no shell", async () => {
  const { m, log } = panel();
  m.tools = { node: "/n/node", simctl: "/x/simctl", adb: null, uid: 501, shell: "/bin/zsh" };
  m.sdkBusy = false;
  assert.equal(log.exec.length, 0, "init starts nothing (checking)");
  assert.match(m.blocked(), /No Flutter SDK/);
  m.sdk = SDK; assert.match(m.blocked(), /Choose an app/);
  m.chooseProject(APP, cx); assert.match(m.blocked(), /Choose a device/);
  m.devices = [SIM]; m.device = SIM;
  m.external = [{ pid: 777, device: SIM.id }];
  assert.match(m.blocked(), /outside Herdr \(pid 777\)/);
  m.external = [];
  m.sessions = [{ sid: "1a2b3c4d", st: { device: SIM.id, phase: "running" }, supervisor: true, flutter: true }];
  assert.match(m.blocked(), /In use by Flutter session 1a2b3c4d/);
  m.sessions = [{ sid: "1a2b3c4d", st: { device: SIM.id, phase: "running" }, supervisor: false, flutter: true }];
  assert.match(m.blocked(), /Clean up first/);
  m.sessions = [{ sid: "1a2b3c4d", st: { device: SIM.id, phase: "stopped" }, supervisor: false, flutter: false }];
  assert.equal(m.blocked(), null);
  await m.run(cx);
  const [call] = log.exec.filter((c) => c[0] === "/n/node");
  assert.deepEqual(call.slice(1, 4), ["/H/.config/herdr-app/mods/flutter/supervisor.mjs", "--launch", "--base"]);
  const a = call.slice(1);
  assert.equal(a[a.indexOf("--device") + 1], SIM.id); assert.equal(a[a.indexOf("--project") + 1], "/P/sample-app");
  assert.equal(a[a.indexOf("--mode") + 1], "debug"); assert.equal(a[a.indexOf("--target") + 1], "lib/main.dart");
  assert.match(a[a.indexOf("--sid") + 1], /^[0-9a-f]{8}$/);
  assert.ok(!log.exec.some((c) => c[0] === "sh" || c[0].endsWith("zsh")), "no shell");
  assert.equal(m.shown, a[a.indexOf("--sid") + 1]);
});

test("panel: by-name commands act only on the session shown, and never run or stop", async () => {
  const { m, log } = panel({ files: { "/H/.config/herdr-app/mods/flutter-runs/1a2b3c4d/panel.key": "a".repeat(32) } });
  m.tools = { node: "/n/node" };
  m.sessions = [{ sid: "1a2b3c4d", st: { device: "d", phase: "running", projectName: "a", deviceName: "b" }, supervisor: true }];
  for (const c of ["run", "stop", "start", "devices.stop", "flutter.run"]) m.command(c, cx);
  assert.equal(log.exec.length, 0);
  m.command("reload", cx); assert.equal(log.exec.length, 0, "no session shown: nothing");
  m.shown = "1a2b3c4d";
  m.command("reload", cx);
  await sleep(10);
  assert.deepEqual(log.exec[0].slice(1, 5), ["/H/.config/herdr-app/mods/flutter/flutterctl.mjs", "reload", "--session", "1a2b3c4d"]);
  // Stop from the panel carries its key; an agent's flutterctl does not have it.
  m.acting = null;
  await m.act("stop", "1a2b3c4d", cx);
  const stop = log.exec.find((c) => c[2] === "stop");
  assert.equal(stop[stop.indexOf("--key") + 1], "a".repeat(32));
});

test("panel: draws SDK, apps, devices, sessions and the shown session's log; tokens never reach it", () => {
  const { m } = panel();
  m.tools = { node: "/n/node" }; m.sdkBusy = false; m.sdk = SDK;
  m.root = "/P"; m.projects = { apps: [APP], packages: [{ name: "ui" }], error: null }; m.project = APP; m.target = "lib/main.dart";
  m.devices = [SIM]; m.device = SIM;
  m.sessions = [{ sid: "1a2b3c4d", st: { sid: "1a2b3c4d", device: SIM.id, deviceName: "iPhone 17", projectName: "sample_app", phase: "running", startedAt: 1, counts: { errors: 1 } }, supervisor: true, flutter: true }];
  m.shown = "1a2b3c4d";
  m.absorb("1a2b3c4d", { entries: [{ seq: 1, kind: "build", text: "Running Xcode build..." }, { seq: 2, kind: "error", text: "boom" }, { seq: 3, kind: "app", text: "flutter: hi" }] });
  let v = m.render();
  const txt = textOf(v);
  assert.match(txt, /Flutter 3\.41\.1 · stable · Dart 3\.11\.0 · ~\/develop\/flutter \(usual place\)/);
  assert.match(txt, /sample_app/); assert.match(txt, /iPhone 17/); assert.match(txt, /1 Flutter package/);
  assert.match(txt, /flutter +Running Xcode build/); assert.match(txt, /flutter: hi/);
  assert.match(txt, /flutterctl\.mjs status\|reload\|restart\|logs\|errors\|diagnose\|sdk --session 1a2b3c4d/);
  for (const id of ["run", "reload", "restart", "stop-1a2b3c4d", "log-errors"]) assert.ok(byId(v, id), id);
  assert.equal(byId(v, "run").click, null, "the device is in use: Run disabled");
  assert.ok(byId(v, "reload").click, "reload enabled while running");
  byId(v, "log-errors").click({}, cx);
  v = m.render();
  assert.doesNotMatch(textOf(byId(v, "log")), /flutter: hi/);
  // A supervisor gone with Flutter left: Clean up; ended: Remove.
  m.sessions[0].supervisor = false;
  assert.ok(byId(m.render(), "clean-1a2b3c4d"));
  m.sessions[0].flutter = false; m.sessions[0].st.phase = "stopped";
  assert.ok(byId(m.render(), "remove-1a2b3c4d"));
});

test("panel (M4.3): sessions grouped by what launchd says; recovery actions are clicks; nothing restarts or ends by itself", async () => {
  const { m, log } = panel({ files: { "/H/.config/herdr-app/mods/flutter-runs/5a5a5a5a/panel.key": "b".repeat(32) } });
  m.tools = { node: "/n/node", simctl: "/x/simctl", adb: null }; m.sdkBusy = false; m.sdk = SDK;
  m.project = APP; m.target = "lib/main.dart"; m.devices = [SIM];
  const st = (sid, extra) => ({ sid, device: SIM.id, deviceName: "iPhone 17", projectName: "sample_app", project: APP.dir, target: "lib/main.dart", sdk: SDK.dir, startedAt: m.openedAt - 60000, ...extra });
  m.sessions = [
    { sid: "1a1a1a1a", st: st("1a1a1a1a", { phase: "running", node: "/old/node" }), supervisor: true, responsive: true, recovery: "running", managedBy: "launchd" },
    { sid: "5a5a5a5a", st: st("5a5a5a5a", { phase: "running", device: "OTHER" }), supervisor: true, responsive: false, recovery: "running", managedBy: "launchd" },
    { sid: "2b2b2b2b", st: st("2b2b2b2b", { phase: "running" }), supervisor: false, recovery: "crashed" },
    { sid: "3c3c3c3c", st: st("3c3c3c3c", { phase: "ended", endedBy: "system", reason: "Ended by a macOS restart, shutdown or logout" }), supervisor: false, recovery: "system" },
    { sid: "4d4d4d4d", st: st("4d4d4d4d", { phase: "stopped" }), supervisor: false, recovery: "finished" },
  ];
  m.orphans = [{ session: "6e6e6e6e", label: "dev.herdr.flutter.6e6e6e6e", registered: true, running: true, supervisor: true }];
  let v = m.render();
  for (const g of ["running", "unresponsive", "failed", "system", "history", "orphans"]) assert.ok(byId(v, `group-${g}`), g);
  assert.match(textOf(byId(v, "group-running")), /1a1a1a1a · reconnected/);
  assert.ok(byId(v, "stop-1a1a1a1a") && byId(v, "force-5a5a5a5a") && byId(v, "clean-2b2b2b2b") && byId(v, "again-3c3c3c3c") && byId(v, "again-4d4d4d4d") && byId(v, "retire-6e6e6e6e"));
  assert.ok(!byId(v, "again-1a1a1a1a") && !byId(v, "force-1a1a1a1a"), "no Run again or forced Stop for a healthy running session");
  assert.match(textOf(v), /Node changed since the last session of this app \(\/old\/node → \/n\/node\)/);
  assert.equal(log.exec.length, 0, "drawing runs nothing");
  // Forced Stop: the first click only asks to confirm; the second sends the key with --force.
  byId(v, "force-5a5a5a5a").click({}, cx);
  assert.equal(log.exec.length, 0); assert.match(m.note.text, /click again to confirm/);
  v = m.render(); assert.match(textOf(byId(v, "force-5a5a5a5a")), /Confirm force stop/);
  await m.forceStop("5a5a5a5a", cx);
  const f = log.exec.find((c) => c[2] === "stop");
  assert.deepEqual(f.slice(3), ["--session", "5a5a5a5a", "--base", "/H/.config/herdr-app/mods/flutter-runs", "--key", "b".repeat(32), "--force"]);
  // Run again: the same app, device and entry point, as a launchd job; only when the device is there.
  m.devices = [];
  await m.runAgain("4d4d4d4d", cx);
  assert.match(m.note.text, /not ready: boot it in Devices first/); assert.ok(!log.exec.some((c) => c.includes("--launch")), "nothing booted or started");
  m.devices = [SIM]; m.sessions = m.sessions.filter((s) => s.sid !== "1a1a1a1a");
  await m.runAgain("4d4d4d4d", cx);
  assert.match(m.note.text, /Clean up first/, "a failed session's device stays busy until Clean up");
  m.sessions = m.sessions.filter((s) => s.sid !== "2b2b2b2b");
  await m.runAgain("4d4d4d4d", cx);
  const l = log.exec.find((c) => c.includes("--launch"));
  assert.ok(l, "launched"); const a = l.slice(1);
  assert.equal(a[a.indexOf("--project") + 1], APP.dir); assert.equal(a[a.indexOf("--device") + 1], SIM.id); assert.equal(a[a.indexOf("--sdk") + 1], SDK.dir);
  assert.notEqual(a[a.indexOf("--sid") + 1], "4d4d4d4d", "a new session; the old one stays in History");
  // Retire a job without a session: through the supervisor (which checks its pid).
  await m.retireJob("6e6e6e6e", cx);
  assert.ok(log.exec.some((c) => c[1].endsWith("/supervisor.mjs") && c[2] === "--retire" && c.includes("6e6e6e6e")));
  // If the sessions cannot be checked, that is said; nothing is shown as ended for it.
  m.listError = "sandboxed";
  assert.match(textOf(m.render()), /could not be checked \(sandboxed\): what was known is shown/);
});

// --- M4.2a: the log model, flutterctl's new queries, SDK discovery, the panel's log ----------------------

test("logs model: entries of older sessions get only what their kind proves; filters and cursor in one place", () => {
  const n = protocol.normalize;
  assert.deepEqual(n({ seq: 1, t: 5, kind: "output", text: "Running tests..." }), { seq: 1, t: 5, kind: "output", text: "Running tests...", source: "unattributed", stream: "stdout", level: null, phase: null, legacy: true });
  assert.equal(n({ seq: 2, kind: "app", text: "x" }).source, "app");
  assert.equal(n({ seq: 3, kind: "build", text: "x" }).source, "flutter-tool");
  // "tool" and "error" were written by the supervisor and for protocol events alike: not attributed.
  for (const k of ["tool", "error"]) assert.equal(n({ seq: 4, kind: k, text: "x" }).source, "unattributed", k);
  assert.equal(n({ seq: 5, kind: "error", text: "x" }).level, "error");
  assert.equal(n({ seq: 6, kind: "stderr", text: "x" }).level, null, "stderr mixes errors and warnings: no level");
  const v2 = { seq: 7, t: 1, kind: "output", text: "a", source: "unattributed", stream: "stdout", level: null, phase: "running" };
  assert.equal(n(v2), v2, "model 2 entries are returned as they are");
  assert.equal(n(null), null);
  // Queries: checked, never a regular expression.
  assert.match(protocol.logQuery({ source: ["maestro"] }).error, /source is one of/);
  assert.match(protocol.logQuery({ level: "fatal" }).error, /level is one of/);
  assert.match(protocol.logQuery({ grep: "x".repeat(201) }).error, /grep/);
  assert.match(protocol.logQuery({ cursor: -1 }).error, /whole number/);
  const held = Array.from({ length: 10 }, (_, i) => ({ seq: i + 11, t: i, kind: "output", text: i % 3 ? `line ${i}` : `Boom ${i}`, source: "unattributed", stream: i % 2 ? "stderr" : "stdout", level: i === 9 ? "error" : null, phase: "running" }));
  const q = (r) => protocol.pickLogs(held, 20, protocol.logQuery(r).q, "/r/run.log");
  assert.deepEqual(q({ grep: "boom" }).entries.map((e) => e.seq), [11, 14, 17, 20], "search ignores case");
  assert.deepEqual(q({ grep: "(.*)" }).entries, [], "grep is text, not a pattern");
  assert.deepEqual(q({ level: "problem" }).entries.map((e) => e.seq), [12, 14, 16, 18, 20]);
  assert.deepEqual(q({ cursor: 10, tail: 4 }), { seq: 20, first: 11, next: 14, more: true, gap: null, entries: held.slice(0, 4) });
  assert.deepEqual(q({ cursor: 14, tail: 4 }).entries.map((e) => e.seq), [15, 16, 17, 18]);
  assert.equal(q({ cursor: 18, tail: 4 }).more, false); assert.equal(q({ cursor: 18, tail: 4 }).next, 20);
  // A cursor older than what is held: the missing range is said, with where to find it.
  assert.deepEqual(q({ cursor: 3 }).gap, { from: 4, to: 10, lost: 7, inFile: "/r/run.log" });
  assert.deepEqual(q({ cursor: 0 }).gap, { from: 1, to: 10, lost: 10, inFile: "/r/run.log" });
  assert.equal(q({ since: 0 }).gap, null, "M4.1's plain call (the latest) has no gap to report");
  assert.equal(held.length, 10, "nothing filtered away from what is held");
});

test("logs model: credentials of an unmistakable shape are redacted; ordinary text is left alone", () => {
  const r = protocol.redact;
  const cases = [
    ["Authorization: Bearer abc.def-ghi_jkl123", /Bearer ‹redacted›/],
    ['{"password":"hunter2secret"}', /"password":"‹redacted›"/],
    ["api_key=AKIAXXXXXXXX1234", /api_key=‹redacted›/],
    ["key AIzaSyA1234567890abcdefghijklmnopqrstuv", /key ‹redacted›/],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV", /jwt ‹redacted›/],
    ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789", /token ‹redacted›/],
  ];
  for (const [text, want] of cases) { const out = r(text); assert.match(out, want, text); assert.doesNotMatch(out, /hunter2|AKIAX|AIzaSy|SflKx|ghp_a|abc\.def/, text); }
  for (const plain of ["The password field is empty", "Reloaded 4 of 1807 libraries in 330ms", "flutter: token refreshed", "Running tests...", "key: value"]) assert.equal(r(plain), plain, plain);
});

test("supervisor (Flutter 3.41 output): plain text stays unattributed; protocol events and Herdr's own lines are; phases recorded", async () => {
  const w = world();
  try {
    w.start("6a7b8c9d"); await running(w, "6a7b8c9d");
    assert.equal((await w.ctl("reload", "--session", "6a7b8c9d")).ok, true);
    await until("reload output", async () => (await w.ctl("logs", "--session", "6a7b8c9d", "--grep", "Reloaded 1 of 512 libraries in")).result.entries.length);
    const { result } = await w.ctl("logs", "--session", "6a7b8c9d", "--tail", "500");
    const by = (re) => result.entries.find((e) => re.test(e.text));
    assert.deepEqual(["source", "stream", "level", "phase"].map((k) => by(/^Resolving dependencies/)[k]), ["unattributed", "stdout", null, "starting"]);
    assert.deepEqual(["source", "stream", "level"].map((k) => by(/^Running tests\.\.\.$/)[k]), ["unattributed", "stdout", null], "an XCTest driver's line is not called the app's, nor Maestro's");
    assert.equal(by(/^flutter: hello from the app/).source, "unattributed", "the app's own print: still not certain from the text");
    assert.deepEqual(["source", "stream"].map((k) => by(/^Running Xcode build/)[k]), ["flutter-tool", "protocol"]);
    assert.equal(by(/^Running Xcode build/).phase, "building");
    assert.deepEqual(["source", "stream"].map((k) => by(/^flutter run --machine/)[k]), ["supervisor", "supervisor"]);
    assert.equal(by(/^Reloaded 1 of 512 libraries in/).phase, "reloading");
    assert.equal(by(/^Hot reload done/).source, "supervisor");
    assert.ok(!result.entries.some((e) => e.source === "app"), "no app.log events from Flutter 3.41: nothing is the app's");
    assert.equal(result.model, 2); assert.equal(result.legacy, false);
    const st = w.state("6a7b8c9d");
    assert.equal(st.logModel, 2); assert.deepEqual(st.caps, ["logs-v2", "logs-filter", "logs-cursor", "logs-wait"]); assert.equal(st.sdk, join(w.t, "sdk"));
    const tail = JSON.parse(readFileSync(join(w.base, "6a7b8c9d", "tail.json"), "utf8"));
    assert.equal(tail.model, 2); assert.ok(tail.first >= 1);
  } finally { await w.done(); }
  // The protocol's own app.log, when a tool sends it: then (and only then) the app's.
  const a = world("ok", { FAKE_FLUTTER_APPLOG: "1" });
  try {
    a.start("6a7b8c9e"); await running(a, "6a7b8c9e");
    await until("app entries", async () => (await a.ctl("logs", "--session", "6a7b8c9e", "--source", "app")).result.entries.length === 2);
    const app = (await a.ctl("logs", "--session", "6a7b8c9e", "--source", "app")).result.entries;
    assert.deepEqual(app.map((e) => [e.stream, e.level]), [["protocol", "info"], ["protocol", "error"]]);
  } finally { await a.done(); }
});

test("flutterctl logs: source, level, search and phase filters; errors; filters never change the log", async () => {
  const w = world();
  try {
    w.start("7b8c9d0e"); await running(w, "7b8c9d0e");
    await until("stderr", async () => (await w.ctl("errors", "--session", "7b8c9d0e")).result.count);
    const all = (await w.ctl("logs", "--session", "7b8c9d0e", "--tail", "500")).result;
    const sizeBefore = statSync(join(w.base, "7b8c9d0e", "run.log")).size;
    const q = async (...a) => (await w.ctl("logs", "--session", "7b8c9d0e", "--tail", "500", ...a)).result.entries;
    assert.ok((await q("--source", "supervisor")).every((e) => e.source === "supervisor"));
    assert.ok((await q("--source", "flutter-tool,supervisor")).every((e) => ["flutter-tool", "supervisor"].includes(e.source)));
    assert.deepEqual((await q("--grep", "RUNNING TESTS")).map((e) => e.text), ["Running tests..."]);
    assert.ok((await q("--phase", "build")).every((e) => ["starting", "building"].includes(e.phase)));
    assert.ok((await q("--phase", "build")).some((e) => /Resolving dependencies/.test(e.text)));
    assert.deepEqual(await q("--level", "error"), [], "plain stderr has no level: never called an error");
    assert.equal((await q("--level", "problem")).length, 1);
    const e = await w.ctl("errors", "--session", "7b8c9d0e");
    assert.equal(e.ok, true); assert.deepEqual(e.result.summary, { error: 0, warning: 0, unleveled: 1 }); assert.equal(e.result.count, 1);
    for (const [args, re] of [[["--source", "maestro"], /source is one of/], [["--level", "fatal"], /level is one of/], [["--tail", "-1"], /whole number/], [["--since", "1", "--cursor", "2"], /not both/], [["--wait", "26"], /at most 25/], [["--grep", "x".repeat(201)], /grep/]]) {
      const r = await w.ctl("logs", "--session", "7b8c9d0e", ...args);
      assert.equal(r.code, 64, args.join(" ")); assert.equal(r.error.code, "usage"); assert.match(r.error.message, re);
    }
    const again = (await w.ctl("logs", "--session", "7b8c9d0e", "--tail", "500")).result;
    assert.deepEqual(again.entries, all.entries, "the same entries after every filter");
    assert.equal(statSync(join(w.base, "7b8c9d0e", "run.log")).size, sizeBefore);
  } finally { await w.done(); }
});

test("flutterctl logs: cursor paging reads everything once, in order; a rotated-out range is reported, never skipped", async () => {
  const w = world("flood", { FAKE_FLUTTER_FLOOD: "300", FLUTTER_SUPERVISOR_RING: "120", FLUTTER_SUPERVISOR_RATE: "100000" });
  try {
    w.start("8c9d0e1f"); await running(w, "8c9d0e1f");
    await until("flood in", async () => (await w.ctl("logs", "--session", "8c9d0e1f", "--grep", "flood line 300")).result.entries.length);
    // From the start: the ring holds 120, so the first page says what is gone, and where it is.
    const p1 = (await w.ctl("logs", "--session", "8c9d0e1f", "--cursor", "0", "--tail", "50")).result;
    assert.ok(p1.gap && p1.gap.from === 1 && p1.gap.to === p1.first - 1 && p1.gap.lost === p1.first - 1, JSON.stringify(p1.gap));
    assert.equal(p1.gap.inFile, join(w.base, "8c9d0e1f", "run.log"));
    assert.ok(readFileSync(p1.gap.inFile, "utf8").includes("flood line 1\n"), "the lost range is still in run.log");
    const seen = [...p1.entries.map((e) => e.seq)];
    let cur = p1.next, more = p1.more, pages = 1;
    while (more) { const r = (await w.ctl("logs", "--session", "8c9d0e1f", "--cursor", String(cur), "--tail", "50")).result; assert.equal(r.gap, null); seen.push(...r.entries.map((e) => e.seq)); cur = r.next; more = r.more; pages++; }
    assert.ok(pages >= 3);
    assert.equal(seen[0], p1.first); assert.deepEqual(seen, Array.from({ length: seen.length }, (_, i) => p1.first + i), "every held entry once, in order");
    assert.equal(cur, seen[seen.length - 1], "the last cursor is the last entry read");
    // M4.1's --since keeps its meaning (the latest after it), with a gap when the ring rotated.
    const s = (await w.ctl("logs", "--session", "8c9d0e1f", "--since", "5", "--tail", "3")).result;
    assert.equal(s.entries.length, 3); assert.equal(s.entries[2].seq, s.seq); assert.equal(s.gap.from, 6);
  } finally { await w.done(); }
});

test("storage: lines per second capped with a marker; long lines cut; ring, tail.json and run.log bounded", async () => {
  const w = world("flood", { FAKE_FLUTTER_FLOOD: "3000", FLUTTER_SUPERVISOR_LOG_MAX: "16384", FLUTTER_SUPERVISOR_RING: "200" });
  try {
    w.start("9d0e1f2a"); await running(w, "9d0e1f2a");
    await until("drop marker", async () => (await w.ctl("logs", "--session", "9d0e1f2a", "--grep", "were dropped")).result.entries.length, 6000);
    const st = w.state("9d0e1f2a");
    assert.ok(st.counts.dropped >= 2000, `dropped ${st.counts.dropped}`);
    const marker = (await w.ctl("logs", "--session", "9d0e1f2a", "--grep", "were dropped")).result.entries[0];
    assert.deepEqual([marker.source, marker.level], ["supervisor", "warning"]);
    assert.match(marker.text, new RegExp(`^${st.counts.dropped} lines of Flutter output were dropped`));
    const long = (await w.ctl("logs", "--session", "9d0e1f2a", "--grep", "LLLLLLLLLL", "--cursor", "0", "--tail", "5")).result.entries;
    if (long.length) { assert.ok(long[0].text.length <= 4000 + 10); assert.match(long[0].text, /… \(cut\)$/); }
    else assert.ok(readFileSync(join(w.base, "9d0e1f2a", "run.log.1"), "utf8").includes("… (cut)") || readFileSync(join(w.base, "9d0e1f2a", "run.log"), "utf8").includes("… (cut)"));
    const r = (await w.ctl("logs", "--session", "9d0e1f2a", "--cursor", "0", "--tail", "1000")).result;
    assert.ok(r.seq - r.first + 1 <= 200, "the ring holds 200 at most");
    await sleep(400);
    const tail = JSON.parse(readFileSync(join(w.base, "9d0e1f2a", "tail.json"), "utf8"));
    assert.ok(tail.entries.length <= 500);
    const run1 = join(w.base, "9d0e1f2a");
    assert.ok(existsSync(join(run1, "run.log.1")), "run.log rotated");
    assert.ok(statSync(join(run1, "run.log")).size <= 16384 && statSync(join(run1, "run.log.1")).size <= 16384);
    assert.ok(!existsSync(join(run1, "run.log.2")), "two files at most");
    for (const f of readdirSync(run1)) assert.equal(statSync(join(run1, f)).mode & 0o077, 0, f);
  } finally { await w.done(); }
});

test("flutterctl logs --wait: bounded, answers as soon as something matches, never blocks other requests", async () => {
  const w = world("ok", { FAKE_FLUTTER_RELOAD_MS: "300" });
  try {
    w.start("0e1f2a3b"); await running(w, "0e1f2a3b");
    await sleep(300);
    const seq = (await w.ctl("logs", "--session", "0e1f2a3b", "--tail", "1")).result.seq;
    // Nothing new: it waits, then says so.
    let t0 = Date.now();
    const [timeout, status] = await Promise.all([
      w.ctl("logs", "--session", "0e1f2a3b", "--cursor", String(seq), "--wait", "2"),
      (async () => { await sleep(200); const t = Date.now(); const r = await w.ctl("status", "--session", "0e1f2a3b"); return { r, ms: Date.now() - t }; })(),
    ]);
    const took = Date.now() - t0;
    assert.equal(timeout.ok, true); assert.equal(timeout.result.timedOut, true); assert.deepEqual(timeout.result.entries, []);
    assert.ok(timeout.result.waited >= 1900 && took < 5000, `waited ${timeout.result.waited}, took ${took}`);
    assert.equal(status.r.ok, true); assert.ok(status.ms < 1500, `status while waiting: ${status.ms} ms`);
    // Something matching arrives: it answers then, long before its limit.
    t0 = Date.now();
    const [woke] = await Promise.all([
      w.ctl("logs", "--session", "0e1f2a3b", "--cursor", String(seq), "--grep", "Hot reload done", "--wait", "20"),
      (async () => { await sleep(300); return w.ctl("reload", "--session", "0e1f2a3b"); })(),
    ]);
    assert.equal(woke.result.timedOut, false); assert.match(woke.result.entries[0].text, /^Hot reload done/);
    assert.ok(Date.now() - t0 < 5000);
    // At most three waiting at once: the fourth is told to come back, and status still answers.
    const seq2 = (await w.ctl("logs", "--session", "0e1f2a3b", "--tail", "1")).result.seq;
    const waits = [1, 2, 3, 4].map(async (i) => { await sleep(i * 60); return w.ctl("logs", "--session", "0e1f2a3b", "--cursor", String(seq2), "--grep", "never-there", "--wait", "2"); });
    const rs = await Promise.all([...waits, (async () => { await sleep(500); return w.ctl("status", "--session", "0e1f2a3b"); })()]);
    assert.equal(rs.filter((r) => r.op === "logs" && !r.ok && r.error.code === "busy").length, 1);
    assert.equal(rs[4].ok, true);
  } finally { await w.done(); }
});

/** A session of the M4.1 supervisor (as a real running one): the fixture copy of it. */
function oldWorld() {
  const w = world();
  const old = join(w.t, "m41"); cpSync(join(FIX, "m41-supervisor"), old, { recursive: true });
  w.startOld = (sid) => {
    const r = spawnSync(process.execPath, [join(old, "supervisor.mjs"), "--spawn", "--base", w.base, "--sid", sid, "--sdk", join(w.t, "sdk"), "--project", join(w.t, "app"), "--device", "FAKE-DEV-1", "--device-name", "Fake phone", "--mode", "debug", "--target", "lib/main.dart"], { env: w.env, encoding: "utf8" });
    const pid = Number(r.stdout.trim());
    if (pid > 1) w.oldPids.push(pid);
    return pid;
  };
  w.oldPids = [];
  const done = w.done;
  w.done = async () => { for (const p of w.oldPids) { try { process.kill(p, "SIGTERM"); } catch { /* gone */ } } await sleep(300); await done(); };
  return w;
}

test("older sessions (M4.1 supervisor, like a session running now): read correctly, nothing assumed, new queries served by flutterctl", async () => {
  const w = oldWorld();
  try {
    w.startOld("1f2a3b4c"); await running(w, "1f2a3b4c");
    await sleep(400);
    const st = w.state("1f2a3b4c");
    assert.equal(st.logModel, undefined, "an M4.1 state: no log model, no caps");
    // M4.1's call: same fields as before, its entries normalized.
    const plain = await w.ctl("logs", "--session", "1f2a3b4c", "--tail", "100");
    for (const k of ["alive", "seq", "entries", "log"]) assert.ok(k in plain.result, k);
    assert.equal(plain.result.legacy, true);
    const rt = plain.result.entries.find((e) => e.text === "Running tests...");
    assert.deepEqual([rt.kind, rt.source, rt.stream, rt.level, rt.phase, rt.legacy], ["output", "unattributed", "stdout", null, null, true]);
    assert.ok(plain.result.entries.filter((e) => e.kind === "tool").every((e) => e.source === "unattributed"), "tool lines of an older session: unknown writer");
    assert.equal((await w.ctl("errors", "--session", "1f2a3b4c")).result.count, 1);
    // The new queries, done here from what the old supervisor gives.
    assert.deepEqual((await w.ctl("logs", "--session", "1f2a3b4c", "--grep", "running TESTS")).result.entries.map((e) => e.text), ["Running tests..."]);
    const page = (await w.ctl("logs", "--session", "1f2a3b4c", "--cursor", "0", "--tail", "3")).result;
    assert.deepEqual(page.entries.map((e) => e.seq), [1, 2, 3]); assert.equal(page.more, true); assert.equal(page.next, 3); assert.equal(page.gap, null);
    const t0 = Date.now();
    const waited = (await w.ctl("logs", "--session", "1f2a3b4c", "--cursor", String(plain.result.seq), "--wait", "1")).result;
    assert.equal(waited.timedOut, true); assert.ok(Date.now() - t0 < 4000);
    // diagnose and sdk know it is an older session.
    const d = await w.ctl("diagnose", "--session", "1f2a3b4c");
    assert.equal(d.ok, true); assert.equal(d.result.legacy, true); assert.equal(d.result.logModel, 1); assert.deepEqual(d.result.caps, []);
    assert.match(d.result.hints.join(" "), /started before M4\.2a/);
    const sdk = await w.ctl("sdk", "--session", "1f2a3b4c");
    assert.equal(sdk.result.sdk, join(w.t, "sdk")); assert.equal(sdk.result.how, "session (its supervisor's --sdk)");
    // Reload still works through the old supervisor; nothing was asked of Flutter but that.
    assert.equal((await w.ctl("reload", "--session", "1f2a3b4c")).ok, true);
    assert.deepEqual(w.rec("requests.jsonl").map((l) => JSON.parse(l).method), ["app.restart"]);
    // Ended: its 200-entry tail.json, normalized.
    assert.equal((await w.ctl("stop", "--session", "1f2a3b4c", "--key", w.key("1f2a3b4c"))).ok, true);
    await until("old ended", async () => (await w.ctl("status", "--session", "1f2a3b4c")).result?.alive === false);
    const ended = (await w.ctl("logs", "--session", "1f2a3b4c", "--source", "unattributed")).result;
    assert.equal(ended.alive, false); assert.equal(ended.legacy, true); assert.ok(ended.entries.length > 3);
  } finally { await w.done(); }
});

test("flutterctl diagnose is read-only: no request to Flutter, no file changed", async () => {
  const w = world();
  try {
    w.start("2a3b4c5d"); await running(w, "2a3b4c5d");
    await sleep(500);
    const run1 = join(w.base, "2a3b4c5d");
    const snap = () => Object.fromEntries(readdirSync(run1).filter((f) => f !== "ctl.sock").map((f) => [f, readFileSync(join(run1, f), "utf8")]));
    const before = snap();
    const d = await w.ctl("diagnose", "--session", "2a3b4c5d");
    assert.equal(d.ok, true);
    assert.deepEqual(d.result.processes, { supervisor: true, flutter: true, reachable: true });
    assert.equal(d.result.legacy, false); assert.equal(d.result.logModel, 2);
    assert.ok(d.result.logs.bySource.unattributed > 0 && d.result.logs.bySource.supervisor > 0);
    assert.equal(d.result.logs.recentProblems.length, 1);
    assert.match(d.result.hints.join(" "), /unattributed/);
    assert.doesNotMatch(JSON.stringify(d), /SECRET|panel\.key|[0-9a-f]{32}/);
    assert.deepEqual(w.rec("requests.jsonl"), []);
    assert.deepEqual(snap(), before);
  } finally { await w.done(); }
});

test("flutterctl sdk: the session's SDK first, then the project's; ambiguous and missing reported; flutter and dart never run", async () => {
  const w = world();
  const home = join(w.t, "home"); mkdirSync(home);
  const sdk = async (...a) => { const r = await run(process.execPath, [CTL, "sdk", ...a, "--base", w.base], { env: { ...w.env, HOME: home, PATH: "/usr/bin:/bin" } }); return { code: r.code, ...JSON.parse(r.stdout.trim()) }; };
  try {
    // Nothing anywhere: missing, said so.
    let r = await sdk("--project", join(w.t, "app"));
    assert.equal(r.ok, false); assert.equal(r.error.code, "no-sdk"); assert.match(r.error.message, /ask the person/);
    // A usual place.
    cpSync(join(w.t, "sdk"), join(home, "develop/flutter"), { recursive: true });
    r = await sdk("--project", join(w.t, "app"));
    assert.equal(r.ok, true); assert.equal(r.result.how, "usual place"); assert.equal(r.result.version, "3.41.1");
    assert.equal(r.result.flutter, join(home, "develop/flutter/bin/flutter")); assert.equal(r.result.dart, join(home, "develop/flutter/bin/dart"));
    assert.deepEqual(r.result.commands.test.slice(1), ["test", "--no-pub"]); assert.deepEqual(r.result.commands.analyze.slice(1), ["analyze", "--no-pub"]);
    assert.equal(r.result.commands.cwd, join(w.t, "app"));
    // The project's FVM SDK wins over the usual places.
    const fvmSdk = join(w.t, "fvm-sdk"); cpSync(join(w.t, "sdk"), fvmSdk, { recursive: true });
    writeFileSync(join(fvmSdk, "bin/cache/flutter.version.json"), JSON.stringify({ frameworkVersion: "3.38.0", channel: "stable", dartSdkVersion: "3.10.0" }));
    mkdirSync(join(w.t, "app/.fvm")); execFileSync("ln", ["-s", fvmSdk, join(w.t, "app/.fvm/flutter_sdk")]); writeFileSync(join(w.t, "app/.fvmrc"), '{"flutter":"3.38.0"}');
    r = await sdk("--project", join(w.t, "app"));
    assert.equal(r.result.how, "fvm (.fvm/flutter_sdk)"); assert.equal(r.result.version, "3.38.0"); assert.equal(r.result.sdk, realpathSync(fvmSdk));
    // A running session of the project with another SDK: two project-specific answers, none chosen.
    w.start("3b4c5d6e"); await running(w, "3b4c5d6e");
    r = await sdk("--project", join(w.t, "app"));
    assert.equal(r.ok, false); assert.equal(r.error.code, "ambiguous-sdk"); assert.equal(r.error.candidates.filter((c) => c.ok).length >= 2, true);
    // Naming the session settles it: what runs the app, with the disagreement said.
    r = await sdk("--session", "3b4c5d6e");
    assert.equal(r.ok, true); assert.equal(r.result.how, "session"); assert.equal(r.result.sdk, join(w.t, "sdk")); assert.match(r.result.problems.join(" "), /also set for/);
    assert.equal((await sdk("--session", "3b4c5d6e", "--project", home)).error.code, "mismatch");
    assert.equal((await sdk("--project", join(w.t, "nowhere"))).error.code, "usage");
    // FVM configured but its SDK missing; an SDK others can write to: reported, not used.
    rmSync(join(w.t, "app/.fvm"), { recursive: true });
    chmodSync(join(home, "develop/flutter/bin"), 0o777);
    r = await sdk("--session", "3b4c5d6e");
    assert.match(r.result.problems.join(" "), /\.fvm\/flutter_sdk is missing/);
    assert.equal(r.result.candidates.find((c) => c.dir === join(home, "develop/flutter")).error, "others can write into the SDK");
    chmodSync(join(home, "develop/flutter/bin"), 0o755);
    // Not one flutter or dart was started by any of it (the session's own run is the only one).
    assert.equal(w.rec("argv.jsonl").length, 1); assert.ok(!existsSync(join(w.t, "rec", "dart-ran")));
    assert.equal((await sdk("--session", "BAD")).error.code, "invalid-session");
  } finally { await w.done(); }
});

test("panel log: source tabs, levels, search, times, follow and pause with a new-entries count, clear view; entries untouched", () => {
  const { m, h } = panel();
  const ui = h.ui;
  m.tools = { node: "/n/node" }; m.sdkBusy = false; m.sdk = SDK; m.project = APP; m.devices = [SIM];
  m.sessions = [{ sid: "1a2b3c4d", st: { sid: "1a2b3c4d", device: SIM.id, deviceName: "iPhone 17", projectName: "sample_app", phase: "running", startedAt: 1, counts: { errors: 1, warnings: 1 } }, supervisor: true, flutter: true },
    { sid: "9f9f9f9f", st: { sid: "9f9f9f9f", device: "other", deviceName: "Pixel", projectName: "sample_app", phase: "running", startedAt: 0, counts: {} }, supervisor: true, flutter: true }];
  m.shown = "1a2b3c4d";
  const E = (seq, text, more) => ({ seq, t: 1700000000000 + seq, kind: "output", text, source: "unattributed", stream: "stdout", level: null, phase: "running", ...more });
  const first = [E(1, "Resolving dependencies...", { phase: "starting" }), E(2, "Running Xcode build...", { kind: "build", source: "flutter-tool", stream: "protocol", level: "info", phase: "building" }),
    E(3, "Running tests..."), E(4, "flutter: hello"), E(5, "flutter: Bad state", { kind: "stderr", stream: "stderr" }), E(6, "Hot reload failed in 9 ms", { kind: "error", source: "supervisor", stream: "supervisor", level: "error" }),
    E(7, "Some warning", { kind: "warning", source: "flutter-tool", stream: "protocol", level: "warning" })];
  m.absorb("1a2b3c4d", { model: 2, seq: 7, first: 1, entries: first });
  const shown = () => textOf(byId(m.render(), "log"));
  const click = (id) => byId(m.render(), id).click({}, cx);
  assert.match(shown(), /Running tests\.\.\..*flutter: hello/s);
  click("log-tab-build"); assert.match(shown(), /Resolving dependencies.*Running Xcode build/s); assert.doesNotMatch(shown(), /Running tests/);
  click("log-tab-flutter-tool"); assert.doesNotMatch(shown(), /Resolving/); assert.match(shown(), /Running Xcode build/);
  click("log-tab-app"); assert.match(shown(), /Nothing matches these filters/, "nothing is called the app's from its text");
  click("log-tab-unattributed"); assert.match(shown(), /Running tests/); assert.doesNotMatch(shown(), /Hot reload failed/);
  click("log-tab-supervisor"); assert.match(shown(), /Hot reload failed/);
  click("log-tab-all"); click("log-errors"); assert.match(shown(), /Hot reload failed/); assert.doesNotMatch(shown(), /Some warning|Bad state/);
  click("log-warnings"); assert.match(shown(), /Some warning/);
  click("log-errors"); click("log-warnings"); click("log-stderr"); assert.match(shown(), /Bad state/); assert.doesNotMatch(shown(), /Some warning/);
  click("log-stderr");
  // Search: text, any case; a pattern is just text.
  h.input.value = "RUNNING"; h.input.handlers.change({}, cx);
  assert.match(shown(), /Running tests/); assert.match(shown(), /Running Xcode/); assert.doesNotMatch(shown(), /hello/);
  h.input.value = ".*"; h.input.handlers.change({}, cx); assert.match(shown(), /Nothing matches/);
  h.input.value = ""; h.input.handlers.change({}, cx);
  // Times.
  assert.doesNotMatch(shown(), /\d\d:\d\d:\d\d\.\d{3}/); click("log-times"); assert.match(shown(), /\d\d:\d\d:\d\d\.\d{3}/); click("log-times");
  // A row's detail says what is known, and what is not.
  byId(m.render(), "log-list").itemClick("3", cx);
  assert.match(textOf(byId(m.render(), "log-detail")), /#3 .* source unattributed · stdout · while running · .*origin is unknown/);
  // Follow: new entries scroll to the end; scrolling up pauses and counts the new ones.
  const sb = ui.scrolledToBottom; m.absorb("1a2b3c4d", { entries: [...first, E(8, "eight")] }); m.render();
  assert.ok(ui.scrolledToBottom > sb, "follows the end");
  byId(m.render(), "log").wheel({ delta: { x: 0, y: 30 } }, cx);
  assert.equal(m.lv.follow, false);
  const paused = ui.scrolledToBottom;
  m.absorb("1a2b3c4d", { entries: [E(8, "eight"), E(9, "nine"), E(10, "ten")] });
  m.render(); assert.equal(ui.scrolledToBottom, paused, "paused: stays where you are");
  assert.equal(byId(m.render(), "log-follow").kids[0], "↓ 2 new");
  // Back at the end by scrolling down, it follows again.
  Object.assign(ui, { high: 1000, view: 200, offset: 790 });
  byId(m.render(), "log").wheel({ delta: { x: 0, y: -30 } }, cx);
  assert.equal(m.lv.follow, true); assert.equal(byId(m.render(), "log-follow"), null);
  // Clear view hides what came so far; nothing is deleted; Show all brings it back.
  const kept = m.logs.get("1a2b3c4d").entries.length;
  click("log-clear"); assert.match(shown(), /Nothing new since Clear view/); assert.equal(m.logs.get("1a2b3c4d").entries.length, kept);
  assert.match(textOf(byId(m.render(), "log-foot")), /10 hidden by Clear view/);
  m.absorb("1a2b3c4d", { entries: [E(11, "eleven")] }); assert.match(shown(), /eleven/); assert.doesNotMatch(shown(), /ten/);
  click("log-unclear"); assert.match(shown(), /Running tests/);
  // Entries the panel missed (more than tail.json held between two reads): a gap row says so.
  m.absorb("1a2b3c4d", { entries: [E(20, "twenty")] });
  assert.match(shown(), /8 entries not read here .*flutterctl logs --cursor 11/);
  // Session-specific: another session's log is its own; filters never changed an entry.
  m.absorb("9f9f9f9f", { entries: [E(1, "pixel line")] });
  assert.doesNotMatch(shown(), /pixel line/);
  byId(m.render(), "ses-9f9f9f9f").click({}, cx);
  assert.match(shown(), /pixel line/); assert.doesNotMatch(shown(), /Running tests/);
  assert.equal(JSON.stringify(m.logs.get("1a2b3c4d").entries.filter((e) => !e.gap).slice(0, 7)), JSON.stringify(first));
});

test("panel log: legacy tail.json read as is; at most 5000 entries kept; only the visible rows are drawn", () => {
  const { m, h } = panel();
  m.tools = { node: "/n/node" }; m.sdkBusy = false; m.sdk = SDK;
  m.sessions = [{ sid: "1a2b3c4d", st: { sid: "1a2b3c4d", device: SIM.id, deviceName: "iPhone 17", projectName: "sample_app", phase: "running", startedAt: 1, counts: { errors: 0 } }, supervisor: true, flutter: true }];
  m.shown = "1a2b3c4d";
  m.absorb("1a2b3c4d", { sid: "1a2b3c4d", seq: 2, entries: [{ seq: 1, t: 1, kind: "output", text: "Running tests..." }, { seq: 2, t: 2, kind: "tool", text: "Hot reload done" }] });
  assert.equal(JSON.stringify(m.logs.get("1a2b3c4d").entries.map((e) => [e.source, e.legacy])), JSON.stringify([["unattributed", true], ["unattributed", true]]));
  let seq = 2;
  for (let round = 0; round < 14; round++) { const entries = Array.from({ length: 500 }, () => ({ seq: ++seq, t: seq, kind: "output", text: `line ${seq}`, source: "unattributed", stream: "stdout", level: null, phase: "running" })); m.absorb("1a2b3c4d", { model: 2, seq, entries }); }
  assert.equal(m.logs.get("1a2b3c4d").entries.length, 5000);
  h.ui.renders = 0;
  const v = m.render();
  assert.equal(byId(v, "log-list").count, 5000); assert.ok(h.ui.renders <= h.ui.shownRows, `${h.ui.renders} rows drawn`);
});

test("performance: queries and panel over large synthetic histories", (t) => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ seq: i + 1, t: i, kind: "output", text: `line ${i} ${"x".repeat(i % 7 ? 80 : 400)} ${i % 97 ? "" : "Needle"}`, source: i % 5 ? "unattributed" : "flutter-tool", stream: i % 11 ? "stdout" : "stderr", level: i % 53 ? null : "error", phase: "running" }));
  const ring = mk(5000);
  const time = (f, runs = 20) => { f(); const t0 = process.hrtime.bigint(); for (let i = 0; i < runs; i++) f(); return Number(process.hrtime.bigint() - t0) / 1e6 / runs; };
  const ms = {
    "grep over 5000": time(() => protocol.pickLogs(ring, 5000, protocol.logQuery({ grep: "needle", tail: 500 }).q)),
    "source+level over 5000": time(() => protocol.pickLogs(ring, 5000, protocol.logQuery({ source: ["unattributed"], level: "problem", tail: 500 }).q)),
    "cursor page of 1000": time(() => protocol.pickLogs(ring, 5000, protocol.logQuery({ cursor: 2000, tail: 1000 }, { pageMax: 1000 }).q)),
    "redact a 4000-char line": time(() => protocol.redact(`password=abcdef ${"y".repeat(4000)}`), 200),
  };
  const { m } = panel();
  m.tools = { node: "/n/node" }; m.sdkBusy = false; m.sdk = SDK;
  m.sessions = [{ sid: "1a2b3c4d", st: { sid: "1a2b3c4d", device: SIM.id, deviceName: "iPhone 17", projectName: "sample_app", phase: "running", startedAt: 1, counts: {} }, supervisor: true, flutter: true }];
  m.shown = "1a2b3c4d";
  let seq = 0;
  ms["panel: absorb 10 × 500"] = time(() => { for (let r = 0; r < 10; r++) m.absorb("1a2b3c4d", { model: 2, entries: mk(500).map((e) => ({ ...e, seq: ++seq })) }); }, 3);
  ms["panel: render, filter changed"] = time(() => { m.lv.grep = m.lv.grep === "needle" ? "line" : "needle"; m.render(); }, 20);
  ms["panel: render, nothing changed"] = time(() => m.render(), 50);
  ms["JSON of a 1000-entry page"] = time(() => JSON.stringify(protocol.pickLogs(ring, 5000, protocol.logQuery({ cursor: 0, tail: 1000 }, { pageMax: 1000 }).q)), 20);
  for (const [k, v] of Object.entries(ms)) t.diagnostic(`${k}: ${v.toFixed(2)} ms`);
  writeFileSync(join(tmpdir(), "flutter-m42a-perf.json"), JSON.stringify(ms));
  assert.ok(ms["grep over 5000"] < 50 && ms["panel: render, nothing changed"] < 30 && ms["panel: render, filter changed"] < 80, JSON.stringify(ms));
});

test("flutterctl: a large answer (a 1000-entry page, over 64 KB) reaches a pipe whole", async () => {
  const w = world("flood", { FAKE_FLUTTER_FLOOD: "2000", FLUTTER_SUPERVISOR_RATE: "1000000" });
  try {
    w.start("4c5d6e7f"); await running(w, "4c5d6e7f");
    await until("flood in", async () => (await w.ctl("logs", "--session", "4c5d6e7f", "--grep", "flood line 2000")).result.entries.length);
    const raw = await run(process.execPath, [CTL, "logs", "--session", "4c5d6e7f", "--cursor", "0", "--tail", "1000", "--base", w.base], { env: w.env });
    assert.ok(raw.stdout.length > 128 * 1024, `${raw.stdout.length} bytes`);
    const r = JSON.parse(raw.stdout);
    assert.equal(r.result.entries.length, 1000); assert.equal(raw.code, 0);
  } finally { await w.done(); }
});
