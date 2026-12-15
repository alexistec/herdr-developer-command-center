// Flutter sessions as launchd jobs (M4.3): real launchd (the user's gui domain), the fake Flutter
// 3.41.1 SDK. Every job these tests create has a fresh label (dev.herdr.flutter.<random>) and a plist
// in its own temporary runs folder; each test boots out what it registered, whatever happens.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as jobs from "../mods/flutter/jobs.mjs";

const L = new URL("../mods/flutter/", import.meta.url).pathname;
const FIX = new URL("./fixtures/flutter/", import.meta.url).pathname;
const SUP = join(L, "supervisor.mjs"), CTL = join(L, "flutterctl.mjs");
const UID = process.getuid();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f, ms = 10000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(50); } assert.fail(`timed out: ${what}`); };
const run = (cmd, args, opts = {}) => new Promise((resolve) => execFile(cmd, args, { encoding: "utf8", maxBuffer: 16 << 20, ...opts }, (e, stdout, stderr) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout, stderr })));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sid = () => Array.from({ length: 8 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
const coalition = (pid) => /resource coalition = \{[^}]*?name = ([^\n]+)/.exec(spawnSync("launchctl", ["print", `pid/${pid}`], { encoding: "utf8" }).stdout)?.[1] ?? null;
const agents = () => { try { return readdirSync(join(homedir(), "Library/LaunchAgents")).filter((f) => f.startsWith("dev.herdr.flutter")); } catch { return []; } };

function world(env = {}) {
  const t = realpathSync(mkdtempSync("/tmp/fll-"));
  cpSync(join(FIX, "fake-sdk"), join(t, "sdk"), { recursive: true });
  cpSync(join(FIX, "app"), join(t, "app"), { recursive: true });
  mkdirSync(join(t, "rec"));
  const base = join(t, "runs");
  const e = { ...process.env, FAKE_FLUTTER: "ok", FAKE_FLUTTER_DIR: join(t, "rec"), ...env };
  const sids = new Set();
  const w = {
    t, base, env: e,
    async launch(s, device = "FAKE-LDV-1", envMore = {}) {
      sids.add(s);
      const r = await run(process.execPath, [SUP, "--launch", "--base", base, "--sid", s, "--sdk", join(t, "sdk"), "--project", join(t, "app"), "--device", device, "--device-name", "Fake phone", "--mode", "debug", "--target", "lib/main.dart"], { env: { ...e, ...envMore } });
      let j = null; try { j = JSON.parse(r.stdout.trim()); } catch { /* none */ }
      return { ...r, j };
    },
    spawnLegacy(s, device = "FAKE-LDV-1") {
      const r = spawnSync(process.execPath, [SUP, "--spawn", "--base", base, "--sid", s, "--sdk", join(t, "sdk"), "--project", join(t, "app"), "--device", device, "--mode", "debug", "--target", "lib/main.dart"], { env: e, encoding: "utf8" });
      w.legacy.push(Number(r.stdout.trim())); return Number(r.stdout.trim());
    },
    legacy: [],
    state: (s) => { try { return JSON.parse(readFileSync(join(base, s, "state.json"), "utf8")); } catch { return null; } },
    ctl: async (...args) => { const r = await run(process.execPath, [CTL, ...args, "--base", base], { env: e }); return { code: r.code, ...JSON.parse(r.stdout.trim()) }; },
    sup: async (...args) => { const r = await run(process.execPath, [SUP, ...args], { env: e }); let j = null; try { j = JSON.parse(r.stdout.trim()); } catch { /* none */ } return { code: r.code, j, stderr: r.stderr }; },
    key: (s) => readFileSync(join(base, s, "panel.key"), "utf8"),
    job: (s) => jobs.jobDetail(s),
    flutterPid: () => Number(readFileSync(join(t, "rec", "pid"), "utf8")),
    async done() {
      for (const s of sids) spawnSync("launchctl", ["bootout", `gui/${UID}/${jobs.labelOf(s)}`], { timeout: 40000 });
      for (const p of w.legacy) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
      let fp = 0; try { fp = w.flutterPid(); process.kill(-fp, "SIGKILL"); } catch { /* gone */ }
      for (let i = 0; i < 40 && fp && alive(fp); i++) await sleep(50); // a dying process may still write here
      rmSync(t, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
  return w;
}
const running = (w, s) => until(`${s} running`, () => w.state(s)?.phase === "running");
const jobGone = (s) => until(`job ${s} gone`, () => jobs.jobDetail(s)?.loaded === false, 30000);

test("launchd: Run registers a private job of its own (own coalition, fixed node, named environment); nothing at login, never restarted", async () => {
  const w = world({ GITHUB_TOKEN: "ghp_secretvalue", MY_API_KEY: "k", DEVELOPER_DIR: "/Applications/Xcode.app/Contents/Developer" });
  const s = sid();
  try {
    const before = agents();
    const r = await w.launch(s);
    assert.equal(r.code, 0, r.stdout + r.stderr); assert.equal(r.j.ok, true); assert.equal(r.j.label, `dev.herdr.flutter.${s}`); assert.equal(r.j.node, process.execPath);
    await running(w, s);
    const plist = join(w.base, "jobs", `dev.herdr.flutter.${s}.plist`);
    assert.equal(statSync(join(w.base, "jobs")).mode & 0o777, 0o700); assert.equal(statSync(plist).mode & 0o777, 0o600);
    assert.equal(statSync(join(w.base, "jobs", `dev.herdr.flutter.${s}.err`)).mode & 0o777, 0o600);
    const x = readFileSync(plist, "utf8");
    assert.match(x, /<key>RunAtLoad<\/key><true\/>/); assert.match(x, /<key>KeepAlive<\/key><false\/>/); assert.match(x, /<key>ExitTimeOut<\/key><integer>20<\/integer>/);
    assert.ok(x.includes(`<array><string>${process.execPath}</string><string>${SUP}</string>`), "this very node, no shell");
    const program = /<key>ProgramArguments<\/key><array>(.*?)<\/array>/.exec(x)[1];
    assert.ok(!/\/bin\/(z|ba)?sh</.test(program) && !program.includes("-c<"), "no shell");
    assert.ok(!x.includes("ghp_secretvalue") && !x.includes("MY_API_KEY"), "no secrets in the job's environment");
    assert.ok(x.includes("<key>DEVELOPER_DIR</key>"), "named variables pass");
    assert.match(x, new RegExp(`<key>PATH</key><string>${process.execPath.replace(/\/node$/, "").replace(/[.]/g, "\\.")}:${w.t}/sdk/bin:`), "node, then the SDK, first on its PATH");
    assert.deepEqual(agents(), before, "nothing in ~/Library/LaunchAgents");
    const j = w.job(s);
    assert.ok(j.running && j.path === plist);
    assert.equal(coalition(j.pid), `dev.herdr.flutter.${s}`, "a coalition of its own");
    assert.notEqual(coalition(j.pid), coalition(process.pid));
    assert.equal(coalition(w.flutterPid()), `dev.herdr.flutter.${s}`, "Flutter inherits it");
    const st = w.state(s);
    assert.equal(st.managedBy, "launchd"); assert.equal(st.label, `dev.herdr.flutter.${s}`); assert.equal(st.node, process.execPath); assert.equal(st.pid, j.pid);
    assert.ok(st.env.includes("PATH") && !st.env.includes("GITHUB_TOKEN") && !st.env.includes("MY_API_KEY"), "names only, never secrets");
    assert.ok(!JSON.stringify(st).includes("ghp_secretvalue"));
    const ss = await w.ctl("status", "--session", s);
    assert.equal(ss.result.alive, true); assert.equal(ss.result.recovery, "running"); assert.equal(ss.result.managedBy, "launchd");
    assert.equal((await w.ctl("reload", "--session", s)).ok, true);
  } finally { await w.done(); }
});

test("launchd: the session outlives whoever started it (an agent's terminal and its whole group); private IPC keeps working", async () => {
  const w = world();
  const s = sid();
  try {
    const parent = spawn(process.execPath, ["-e", `const r=require("child_process").spawnSync(process.execPath, ${JSON.stringify([SUP, "--launch", "--base", w.base, "--sid", s, "--sdk", join(w.t, "sdk"), "--project", join(w.t, "app"), "--device", "FAKE-LDV-1", "--mode", "debug", "--target", "lib/main.dart"])}, {encoding:"utf8"}); console.log(r.stdout.trim()); setInterval(()=>{},1000);`],
      { env: w.env, detached: true, stdio: ["ignore", "pipe", "inherit"] });
    let out = ""; parent.stdout.on("data", (c) => { out += c; });
    await until("launched", () => /"ok":true/.test(out));
    await running(w, s);
    const before = w.job(s).pid, fl = w.flutterPid();
    process.kill(-parent.pid, "SIGKILL");
    await sleep(800);
    assert.equal(w.job(s).pid, before, "same supervisor"); assert.ok(alive(fl), "same Flutter");
    assert.equal(w.state(s).phase, "running");
    assert.equal((await w.ctl("reload", "--session", s)).ok, true);
    assert.equal((await w.ctl("logs", "--session", s, "--grep", "Reloaded")).result.entries.length > 0, true);
    assert.equal(w.job(s).runs, 1, "never restarted");
  } finally { await w.done(); }
});

test("launchd: duplicates are refused (same id, same device, a job file already there); nothing is overwritten", async () => {
  const w = world();
  const a = sid(), b = sid(), c = sid();
  try {
    assert.equal((await w.launch(a)).j.ok, true); await running(w, a);
    const plistA = readFileSync(join(w.base, "jobs", `dev.herdr.flutter.${a}.plist`), "utf8");
    const again = await w.launch(a, "FAKE-LDV-2");
    assert.equal(again.code, 1); assert.match(again.j.error, /already used/);
    assert.equal(readFileSync(join(w.base, "jobs", `dev.herdr.flutter.${a}.plist`), "utf8"), plistA, "its plist untouched");
    const dev = await w.launch(b, "FAKE-LDV-1");
    assert.equal(dev.code, 1); assert.match(dev.j.error, /already used by Flutter session/);
    assert.equal(w.job(b).loaded, false, "no job registered for a refused Run");
    writeFileSync(join(w.base, "jobs", `dev.herdr.flutter.${c}.plist`), "something else", { mode: 0o600 });
    const file = await w.launch(c, "FAKE-LDV-3");
    assert.equal(file.code, 1); assert.match(file.j.error, /job file already exists/);
    assert.equal(readFileSync(join(w.base, "jobs", `dev.herdr.flutter.${c}.plist`), "utf8"), "something else", "never overwritten");
    assert.equal((await w.ctl("list")).result.sessions.filter((x) => x.alive).length, 1, "one live session");
  } finally { await w.done(); }
});

test("launchd: Stop ends the app gracefully, the job retires itself and its plist goes; log and state stay", async () => {
  const w = world();
  const s = sid();
  try {
    await w.launch(s); await running(w, s);
    const j = w.job(s), fl = w.flutterPid();
    assert.equal((await w.ctl("reload", "--session", s)).ok, true);
    assert.equal((await w.ctl("stop", "--session", s, "--key", w.key(s))).ok, true);
    await jobGone(s);
    await until("both gone", () => !alive(j.pid) && !alive(fl));
    assert.equal(w.state(s).phase, "stopped"); assert.equal(w.state(s).reason, "Stopped from the panel");
    assert.deepEqual(readdirSync(join(w.base, "jobs")), [], "no plist, no stdout file");
    assert.deepEqual(readdirSync(join(w.base, s)).sort(), ["run.log", "state.json", "tail.json"]);
    assert.match(readFileSync(join(w.base, s, "run.log"), "utf8"), /Hot reload done/);
    const st = await w.ctl("status", "--session", s);
    assert.equal(st.result.recovery, "finished"); assert.equal(st.result.alive, false);
    assert.equal((await w.ctl("logs", "--session", s, "--grep", "Reloaded")).result.entries.length > 0, true, "history readable");
  } finally { await w.done(); }
});

test("launchd: a killed supervisor is a failure, never restarted; Clean up ends only its own orphaned Flutter and the job", async () => {
  const w = world();
  const s = sid(), other = sid();
  let ext;
  try {
    await w.launch(s); await running(w, s);
    const j = w.job(s), fl = w.flutterPid();
    ext = spawn(join(w.t, "sdk/bin/flutter"), ["run", "--machine", "-d", "FAKE-LDV-9", "--debug"], { env: { ...w.env, FAKE_FLUTTER_DIR: "" }, stdio: ["pipe", "ignore", "ignore"] });
    process.kill(j.pid, "SIGKILL");
    await until("supervisor gone", () => !alive(j.pid));
    await sleep(1500);
    const after = w.job(s);
    assert.equal(after.loaded, true); assert.equal(after.running, false); assert.equal(after.runs, 1, "launchd did not restart it");
    assert.ok(alive(fl), "its Flutter outlives it, as the real tool does");
    const st = await w.ctl("status", "--session", s);
    assert.equal(st.result.alive, false); assert.equal(st.result.phase, "gone"); assert.equal(st.result.recovery, "crashed");
    assert.equal((await w.ctl("reload", "--session", s)).error.code, "stale-session");
    const busy = await w.launch(other, "FAKE-LDV-1");
    assert.match(busy.j.error, /left its Flutter process running/, "its device stays busy until Clean up");
    const c = await w.sup("--cleanup", "--base", w.base, "--sid", s);
    assert.equal(c.code, 0, c.stderr); assert.equal(c.j.result.killedFlutter, true);
    await until("flutter gone", () => !alive(fl));
    assert.ok(alive(ext.pid), "another Flutter is never touched");
    assert.equal(w.job(s).loaded, false, "its job forgotten"); assert.deepEqual(readdirSync(join(w.base, "jobs")), []);
    assert.equal(w.state(s).phase, "ended"); assert.ok(existsSync(join(w.base, s, "run.log")));
  } finally { ext?.kill("SIGKILL"); await w.done(); }
});

test("stale metadata: a foreign pid in state.json is never trusted (neither alive nor dead), and nothing alive is cleaned up", async () => {
  const w = world();
  const s = sid(), l = sid();
  let foreign;
  try {
    await w.launch(s); await running(w, s);
    w.spawnLegacy(l, "FAKE-LDV-2"); await running(w, l);
    foreign = spawn("sleep", ["300"]);
    for (const x of [s, l]) {
      const f = join(w.base, x, "state.json"), st = JSON.parse(readFileSync(f, "utf8"));
      writeFileSync(f, JSON.stringify({ ...st, pid: foreign.pid, flutterPid: foreign.pid }));
    }
    for (const x of [s, l]) {
      const st = await w.ctl("status", "--session", x);
      assert.equal(st.result?.alive, true, `${x} still running: ${JSON.stringify(st)}`); assert.equal(st.result.phase, "running");
      const c = await w.sup("--cleanup", "--base", w.base, "--sid", x);
      assert.equal(c.code, 2, JSON.stringify(c)); assert.match(c.j.error, /running: use Stop/);
      const rl = await w.ctl("reload", "--session", x);
      assert.equal(rl.ok, true, `still controllable: ${JSON.stringify(rl)}`);
    }
    const ls = await w.ctl("status", "--session", l);
    assert.equal(ls.result?.recovery, "legacy", JSON.stringify(ls)); assert.equal(ls.result.managedBy, "process");
    assert.ok(alive(foreign.pid), "the foreign process is never touched");
    // And a dead session whose file names a live, foreign pid: ended, and that process is left alone.
    const sp = await w.ctl("stop", "--session", l, "--key", w.key(l));
    assert.equal(sp.ok, true, JSON.stringify(sp));
    await until("legacy stopped", () => w.state(l)?.phase === "stopped" && !alive(w.legacy[0]));
    const f = join(w.base, l, "state.json");
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), phase: "running", pid: foreign.pid, flutterPid: foreign.pid }));
    const st = await w.ctl("status", "--session", l);
    assert.equal(st.result?.alive, false, JSON.stringify(st)); assert.equal(st.result.phase, "gone");
    const c = await w.sup("--cleanup", "--base", w.base, "--sid", l);
    assert.equal(c.code, 0, JSON.stringify(c)); assert.equal(c.j.result.killedFlutter, false, "the foreign pid is not a flutter run of this device");
    assert.ok(alive(foreign.pid));
  } finally { foreign?.kill("SIGKILL"); await w.done(); }
});

test("unresponsive: a live session that does not answer is reported, never called ended; a forced Stop needs the key and goes through launchd", async () => {
  const w = world();
  const s = sid();
  try {
    await w.launch(s); await running(w, s);
    const j = w.job(s), fl = w.flutterPid();
    process.kill(j.pid, "SIGSTOP");
    const list = await w.ctl("list");
    const me = list.result.sessions.find((x) => x.session === s);
    assert.equal(me.alive, true); assert.equal(me.responsive, false); assert.equal(me.recovery, "running");
    const st = await w.ctl("status", "--session", s);
    assert.equal(st.ok, false); assert.equal(st.error.recovery, "unresponsive");
    assert.equal((await w.ctl("stop", "--session", s, "--force", "--key", "0".repeat(32))).error.code, "not-allowed");
    assert.equal((await w.ctl("stop", "--session", s, "--force")).error.code, "not-allowed");
    const t0 = Date.now();
    const r = await w.ctl("stop", "--session", s, "--force", "--key", w.key(s));
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.result.via, "launchd");
    assert.ok(Date.now() - t0 < 30000);
    await jobGone(s);
    assert.ok(!alive(j.pid), "its supervisor ended (SIGKILL after ExitTimeOut: it was stopped)");
    const after = await w.ctl("status", "--session", s);
    assert.equal(after.result.alive, false); assert.equal(after.result.recovery, "lost", "a failure: Clean up");
    if (alive(fl)) {
      const c = await w.sup("--cleanup", "--base", w.base, "--sid", s);
      assert.equal(c.code, 0); await until("flutter gone", () => !alive(fl));
    }
  } finally { await w.done(); }
});

test("missing session folder: the job is shown as an orphan, its supervisor still ends its app; retire checks the pid", async () => {
  const w = world();
  const s = sid(), fake = sid();
  try {
    await w.launch(s); await running(w, s);
    const j = w.job(s), fl = w.flutterPid();
    renameSync(join(w.base, s), join(w.t, "moved-away"));
    const list = await w.ctl("list");
    assert.deepEqual(list.result.orphanJobs, [{ session: s, label: jobs.labelOf(s), registered: true, running: true, supervisor: true }]);
    // A job of this folder that runs something else: retire refuses it.
    const p = join(w.base, "jobs", `dev.herdr.flutter.${fake}.plist`);
    writeFileSync(p, jobs.plistXml({ label: jobs.labelOf(fake), program: ["/bin/sleep", "300"], cwd: w.base, env: { PATH: "/usr/bin:/bin" }, log: join(w.t, "fake.err") }), { mode: 0o600 });
    spawnSync("launchctl", ["bootstrap", `gui/${UID}`, p]);
    const no = await w.sup("--retire", "--base", w.base, "--sid", fake);
    assert.equal(no.code, 2); assert.match(no.j.error, /not this session's supervisor/);
    assert.equal(w.job(fake).running, true, "left alone");
    spawnSync("launchctl", ["bootout", `gui/${UID}/${jobs.labelOf(fake)}`]); rmSync(p);
    const yes = await w.sup("--retire", "--base", w.base, "--sid", s);
    assert.equal(yes.code, 0, JSON.stringify(yes.j)); assert.equal(yes.j.result.was, "running");
    await jobGone(s);
    await until("supervisor and flutter gone", () => !alive(j.pid) && !alive(fl));
    assert.deepEqual((await w.ctl("list")).result.orphanJobs, []);
  } finally { await w.done(); }
});

test("macOS restart, shutdown or logout: detected from the boot time; marked, history and settings kept; nothing started or ended", async () => {
  const w = world();
  try {
    const boot = jobs.bootMs();
    mkdirSync(w.base, { recursive: true, mode: 0o700 });
    const mk = (s, st) => { mkdirSync(join(w.base, s), { mode: 0o700 }); writeFileSync(join(w.base, s, "state.json"), JSON.stringify({ sid: s, project: join(w.t, "app"), projectName: "fake_app", device: "FAKE-LDV-1", deviceName: "Fake", mode: "debug", target: "lib/main.dart", ...st })); writeFileSync(join(w.base, s, "run.log"), "history\n"); };
    const hard = sid(), soft = sid(), lost = sid(), old = sid(), stray = sid();
    mk(hard, { phase: "running", pid: 99999, flutterPid: 99998, startedAt: boot - 3600e3, at: boot - 60e3, managedBy: "launchd", sdk: join(w.t, "sdk") });
    mk(soft, { phase: "stopped", reason: "SIGTERM received", startedAt: boot - 3600e3, at: boot - 30e3, managedBy: "launchd" });
    mk(lost, { phase: "running", pid: 99997, startedAt: Date.now() - 1000, at: Date.now(), managedBy: "launchd" });
    mk(old, { phase: "stopped", reason: "Stopped from the panel", startedAt: boot - 9e6, at: boot - 8e6 });
    // Started before M4.3 (setsid): its SIGTERM may have been Herdr's quit, not macOS. Left as it was.
    const legacy = "7f7f7f7f"; mk(legacy, { phase: "stopped", reason: "SIGTERM received", startedAt: boot - 3600e3, at: boot - 30e3 });
    mkdirSync(join(w.base, "jobs"), { mode: 0o700 }); writeFileSync(join(w.base, "jobs", `dev.herdr.flutter.${stray}.plist`), "stale", { mode: 0o600 });
    const recovery = async () => Object.fromEntries((await w.ctl("list")).result.sessions.map((x) => [x.session, [x.recovery, x.phase, x.alive]]));
    assert.deepEqual(await recovery(), { [hard]: ["system", "gone", false], [soft]: ["system", "stopped", false], [lost]: ["lost", "gone", false], [old]: ["finished", "stopped", false], [legacy]: ["finished", "stopped", false] });
    const r = await w.sup("--reconcile", "--base", w.base);
    assert.equal(r.code, 0); assert.deepEqual(r.j.result.markedSystem.sort(), [hard, soft].sort()); assert.deepEqual(r.j.result.files, [`dev.herdr.flutter.${stray}.plist`]);
    for (const s of [hard, soft]) {
      const st = w.state(s);
      assert.equal(st.endedBy, "system"); assert.equal(st.reason, jobs.SYSTEM_REASON); assert.ok(["ended", "stopped"].includes(st.phase));
      assert.equal(readFileSync(join(w.base, s, "run.log"), "utf8"), "history\n", "log kept");
    }
    assert.equal(w.state(hard).sdk, join(w.t, "sdk"), "settings kept for Run again");
    assert.equal(w.state(soft).reasonBefore, "SIGTERM received", "the original reason is kept");
    assert.equal(w.state(legacy).reason, "SIGTERM received"); assert.equal(w.state(legacy).endedBy, undefined, "a legacy session is never rewritten");
    assert.equal(w.state(lost).phase, "running", "same boot: not marked (a failure, for Clean up)");
    assert.deepEqual(readdirSync(join(w.base, "jobs")), []);
    assert.deepEqual(readdirSync(join(w.t, "rec")), [], "no Flutter was started");
    assert.equal((await w.sup("--reconcile", "--base", w.base)).j.result.markedSystem.length, 0, "once");
    const agent = await w.ctl("reload", "--session", hard);
    assert.equal(agent.error.code, "stale-session"); assert.match(agent.error.message, /restart, shutdown or logout/);
  } finally { await w.done(); }
});

test("macOS privacy: a project the job may not open becomes a failed session that says why; nothing is bypassed", async () => {
  const w = world();
  const s = sid();
  try {
    mkdirSync(w.base, { recursive: true, mode: 0o700 });
    chmodSync(join(w.t, "app"), 0o000); // stands in for a folder macOS keeps from this Node executable
    const r = await w.sup("--base", w.base, "--sid", s, "--sdk", join(w.t, "sdk"), "--project", join(w.t, "app"), "--device", "FAKE-LDV-1", "--mode", "debug", "--target", "lib/main.dart", "--managed", "launchd");
    assert.equal(r.code, 3);
    const st = w.state(s);
    assert.equal(st.phase, "failed"); assert.equal(st.privacy, true);
    assert.match(st.reason, /Privacy & Security > Files and Folders/); assert.match(st.reason, /Nothing was bypassed/); assert.match(st.reason, /different Node executable/);
    assert.deepEqual(readdirSync(join(w.t, "rec")), [], "no Flutter was started");
    const d = await w.ctl("diagnose", "--session", s);
    assert.ok(d.result.hints.some((h) => /privacy settings/.test(h)));
  } finally { chmodSync(join(w.t, "app"), 0o755); await w.done(); }
});

test("launchd: Run again (same settings, a new session) after Stop; history of both kept; the old one is never resumed", async () => {
  const w = world();
  const a = sid(), b = sid();
  try {
    await w.launch(a); await running(w, a);
    await w.ctl("stop", "--session", a, "--key", w.key(a)); await jobGone(a);
    assert.equal((await w.launch(b)).j.ok, true); await running(w, b);
    const list = (await w.ctl("list")).result.sessions;
    assert.deepEqual(list.map((x) => [x.session, x.alive]).sort(), [[a, false], [b, true]].sort());
    assert.equal(w.state(a).phase, "stopped");
  } finally { await w.done(); }
});
