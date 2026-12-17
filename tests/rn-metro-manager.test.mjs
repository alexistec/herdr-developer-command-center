// Managed Metro (M5.3): real launchd (the user's gui domain) and a fake Metro (fixtures/metro). Every job
// has a fresh label dev.herdr.metro.<random> and a plist in its own temporary runs folder; each test
// boots out what it registered and ends the fake Metro processes it caused, whatever happens. No real
// Metro, no project of the user, no network, no dependency installation.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import * as fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { project } from "./metro-fixtures.mjs";
import * as mj from "../mods/react-native/metro-jobs.mjs";
import { freshSid, bootoutOwn } from "./launchd-guard.mjs";
import { planMetro, customStart, freePorts, expoArgsProblem, metroEnv } from "../mods/react-native/metro-plan.mjs";
import { resolveRnContext, nodeIo } from "../mods/react-native/discovery.mjs";
import * as fjobs from "../mods/flutter/jobs.mjs";

const SUP = new URL("../mods/react-native/metro-supervisor.mjs", import.meta.url).pathname;
const UID = process.getuid();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(100); } assert.fail(`timed out: ${what}`); };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const newSid = () => freshSid(mj.labelOf); // never the label of a job that existed before the tests
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const json = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const coalition = (pid) => /resource coalition = \{[^}]*?name = ([^\n]+)/.exec(spawnSync("launchctl", ["print", `pid/${pid}`], { encoding: "utf8" }).stdout)?.[1] ?? null;
const agents = () => { try { return readdirSync(join(homedir(), "Library/LaunchAgents")).filter((f) => f.startsWith("dev.herdr.metro")); } catch { return []; } };

/** A temporary world: a project, a runs folder, a record folder, the supervisor with bounds for tests. */
function world(kind = "expo", { fake = "", env = {}, scripts } = {}) {
  const { t, dir } = project(kind, { scripts });
  const base = join(t, "runs"), rec = join(t, "rec");
  mkdirSync(rec);
  const e = { ...process.env, FAKE_METRO: fake, FAKE_METRO_DIR: rec, RN_SUPERVISOR_READY_MS: "4000", RN_SUPERVISOR_STOP_MS: "1000", RN_SUPERVISOR_HEALTH_MS: "300", RN_SUPERVISOR_POLL_MS: "100", ...env };
  const sids = new Set();
  const w = {
    t, dir, base, rec, env: e, sids,
    sup: (args, more = {}) => new Promise((res) => execFile(process.execPath, [SUP, ...args], { env: { ...e, ...more }, encoding: "utf8", timeout: 60000 }, (err, so, se) => {
      let j = null; try { j = JSON.parse(String(so).trim().split("\n").pop()); } catch { /* none */ }
      res({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, j, stderr: se });
    })),
    launch: async (port, sid = newSid(), more = {}) => { sids.add(sid); const r = await w.sup(["--launch", "--base", base, "--sid", sid, "--project", dir, "--port", String(port)], more); return { ...r, sid }; },
    state: (sid) => json(join(base, sid, "state.json")),
    phase: (sid) => w.state(sid)?.phase,
    list: async () => (await w.sup(["--list", "--base", base])).j,
    stop: (sid, orphan = false) => w.sup(["--stop", "--base", base, "--sid", sid, ...(orphan ? ["--orphan"] : [])]),
    fakes: () => readdirSync(rec).filter((f) => f.startsWith("argv-")).map((f) => ({ pid: Number(f.slice(5, -5)), ...json(join(rec, f)) })),
    async cleanup() {
      for (const s of sids) bootoutOwn(mj.labelOf(s));
      // Only the fake Metro processes this world caused (their pid and script path).
      for (const f of w.fakes()) { const c = spawnSync("/bin/ps", ["-o", "command=", "-p", String(f.pid)], { encoding: "utf8" }).stdout; if (c.includes(f.script)) { try { process.kill(-f.pid, "SIGKILL"); } catch { try { process.kill(f.pid, "SIGKILL"); } catch { /* gone */ } } } }
      rmSync(t, { recursive: true, force: true });
    },
  };
  return w;
}
async function inWorld(kind, opts, f) { const w = world(kind, opts); try { await f(w); } finally { await w.cleanup(); } }
const listening = (port) => spawnSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" }).stdout.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));

test("start: a private launchd job (own coalition, plist 0600 in a 0700 folder, never at login, never kept alive); ready only on loopback with this project's root", async () => {
  await inWorld("expo", {}, async (w) => {
    const port = await freePort();
    const r = await w.launch(port);
    assert.equal(r.j?.ok, true, JSON.stringify(r.j));
    await until("ready", () => w.phase(r.sid) === "ready");
    const st = w.state(r.sid);
    assert.equal(st.strategy, "expo-dev-client"); assert.equal(st.host, "localhost"); assert.ok(st.readyAt >= st.startedAt);
    // The job: its plist, private; nothing in LaunchAgents; KeepAlive false; RunAtLoad only at bootstrap.
    const plist = mj.plistOf(w.base, r.sid);
    assert.equal(statSync(plist).mode & 0o777, 0o600); assert.equal(statSync(mj.jobsDir(w.base)).mode & 0o777, 0o700);
    assert.equal(statSync(join(w.base, r.sid)).mode & 0o777, 0o700);
    const x = readFileSync(plist, "utf8");
    assert.match(x, /<key>KeepAlive<\/key><false\/>/); assert.ok(!/TOKEN|SECRET/.test(x));
    assert.deepEqual(agents(), []);
    const d = mj.jobDetail(r.sid);
    assert.equal(d.running, true); assert.equal(d.runs, 1);
    const sup = d.pid, metro = st.metro.pid;
    assert.equal(coalition(sup), mj.labelOf(r.sid), "the job's own coalition");
    // The command that ran: the project's own CLI, fixed flags, CI=1, never npx, never a script.
    const [f] = w.fakes();
    assert.deepEqual(f.argv, ["start", "--port", String(port), "--localhost", "--dev-client"]);
    assert.equal(f.env.CI, undefined, "no CI (M5.3.2)"); assert.equal(f.watch, true); assert.equal(f.env.EXPO_NO_TELEMETRY, "1"); assert.equal(f.env.EXPO_OFFLINE, "1", "offline through the environment (M5.3.1)"); assert.equal(f.cwd, w.dir);
    assert.ok(f.script.startsWith(`${w.dir}/node_modules/expo/bin/cli`));
    assert.ok(listening(port).every((a) => /^(127\.0\.0\.1|\[::1\]):/.test(a)), listening(port).join());
    // --list: running, verified (launchd pid = supervisor by command line and start time); Metro's group.
    const l = await w.list();
    const s = l.sessions.find((x) => x.sid === r.sid);
    assert.equal(s.kind, "running"); assert.ok(s.metroPids.includes(metro));
    assert.ok(alive(sup) && alive(metro));
    // Flutter's jobs never see these labels.
    assert.ok(![...(fjobs.listJobs() ?? new Map()).keys()].some((k) => k.includes("metro")));
    const stop = await w.stop(r.sid);
    assert.equal(stop.j.ok, true); assert.equal(stop.j.forced, false);
  });
});

test("rn-cli: the project's react-native/cli.js start --host 127.0.0.1; ready on 127.0.0.1 only", async () => {
  await inWorld("rn-cli", {}, async (w) => {
    const port = await freePort();
    const r = await w.launch(port);
    assert.equal(r.j?.ok, true, JSON.stringify(r.j));
    await until("ready", () => w.phase(r.sid) === "ready");
    assert.deepEqual(w.fakes()[0].argv, ["start", "--port", String(port), "--host", "127.0.0.1"]);
    assert.deepEqual(listening(port), [`127.0.0.1:${port}`]);
    assert.equal((await w.stop(r.sid)).j.ok, true);
  });
});

test("delayed startup: starting (a running node process is not ready) until /status answers; then ready", async () => {
  await inWorld("expo", { fake: "slow:1500" }, async (w) => {
    const port = await freePort();
    const r = await w.launch(port);
    await until("metro process", () => w.state(r.sid)?.metro?.pid);
    assert.equal(w.phase(r.sid), "starting");
    assert.ok(alive(w.state(r.sid).metro.pid));
    await until("ready", () => w.phase(r.sid) === "ready");
    await w.stop(r.sid);
  });
});

test("startup failure: failed with the diagnostic kept (log, tail, launchd.err), locks freed, the job gone; never restarted", async () => {
  await inWorld("expo", { fake: "fail" }, async (w) => {
    const port = await freePort();
    const r = await w.launch(port);
    await until("failed", () => w.phase(r.sid) === "failed");
    const st = w.state(r.sid);
    assert.match(st.reason, /ended before it was ready \(exit code 1\).*metro-config/);
    assert.match(readFileSync(join(w.base, r.sid, "metro.log"), "utf8"), /Cannot find module 'metro-config'/);
    await until("job gone", () => mj.jobDetail(r.sid)?.loaded === false);
    assert.ok(!existsSync(mj.plistOf(w.base, r.sid)));
    assert.deepEqual(readdirSync(join(w.base, "locks")), []);
    await sleep(1500);
    assert.equal(w.fakes().length, 1, "launchd did not run it again");
    assert.equal((await w.list()).sessions[0].kind, "finished");
  });
});

test("D-RN10: a managed Metro that listens on a non-loopback address is never ready: only its own verified process is stopped, the failure says why", async () => {
  await inWorld("expo", { fake: "lan" }, async (w) => {
    const port = await freePort();
    const r = await w.launch(port);
    await until("failed", () => w.phase(r.sid) === "failed");
    const st = w.state(r.sid);
    assert.equal(st.readyAt, null); assert.deepEqual(st.exposure, [`*:${port}`]); assert.match(st.reason, /non-loopback.*D-RN10/);
    await until("metro gone", () => !alive(st.metro.pid));
    assert.deepEqual(listening(port), []);
  });
});

test("readiness is bounded: a server that never answers /status fails after the limit and is stopped; a wrong project root is an identity mismatch", async () => {
  await inWorld("expo", { fake: "hang" }, async (w) => {
    const r = await w.launch(await freePort());
    await until("failed", () => w.phase(r.sid) === "failed", 20000);
    assert.match(w.state(r.sid).reason, /not ready within 4 s/);
    await until("gone", () => !alive(w.state(r.sid).metro.pid));
  });
  await inWorld("expo", { fake: "wrongroot" }, async (w) => {
    const r = await w.launch(await freePort());
    await until("failed", () => w.phase(r.sid) === "failed");
    assert.match(w.state(r.sid).reason, /another project root.*identity mismatch/);
  });
});

test("duplicates and races: one managed Metro per project and per port; two Starts at once give one session", async () => {
  await inWorld("expo", {}, async (w) => {
    const port = await freePort(), port2 = await freePort();
    const [a, b] = await Promise.all([w.launch(port), w.launch(port2)]);
    const oks = [a, b].filter((x) => x.j?.ok);
    assert.equal(oks.length, 1, JSON.stringify([a.j, b.j]));
    const no = [a, b].find((x) => !x.j?.ok);
    assert.equal(no.j.reason, "already-managed");
    await until("ready", () => w.phase(oks[0].sid) === "ready");
    const again = await w.launch(port2);
    assert.equal(again.j.reason, "already-managed");
    assert.equal(w.fakes().length, 1, "one Metro");
    await w.stop(oks[0].sid);
    // After Stop the project can start again (the locks went with the session).
    const third = await w.launch(port);
    assert.equal(third.j.ok, true, JSON.stringify(third.j));
    await until("ready", () => w.phase(third.sid) === "ready");
    await w.stop(third.sid);
  });
});

/** A server owned by this test process (never touched by the supervisor). */
const serve = (port, handler, host = "127.0.0.1") => new Promise((r) => { const s = http.createServer(handler); s.listen(port, host, () => r(s)); });

test("port conflicts: a non-Metro process or another project's Metro on the port: refused with free ports offered, nothing stopped; the chosen alternative works", async () => {
  await inWorld("expo", {}, async (w) => {
    const port = await freePort();
    const other = await serve(port, (_q, res) => { res.statusCode = 404; res.end("<html>x</html>"); });
    try {
      const p = await w.sup(["--plan", "--base", w.base, "--project", w.dir, "--port", String(port)]);
      assert.equal(p.j.ok, false); assert.equal(p.j.reason, "port-in-use"); assert.match(p.j.detail, /not Metro/);
      assert.ok(p.j.suggestions.length >= 1 && !p.j.suggestions.includes(port));
      const r = await w.launch(port);
      assert.equal(r.j.reason, "port-in-use"); assert.equal(w.fakes().length, 0, "nothing started");
      assert.ok(other.listening, "the other server is untouched");
      assert.ok(!existsSync(join(w.base, r.sid)));
    } finally { other.close(); }
    const port2 = await freePort();
    const foreign = await serve(port2, (_q, res) => { res.setHeader("X-React-Native-Project-Root", "/tmp/someone-else"); res.end("packager-status:running"); });
    try {
      const p = await w.sup(["--plan", "--base", w.base, "--project", w.dir, "--port", String(port2)]);
      assert.equal(p.j.reason, "port-in-use"); assert.match(p.j.detail, /Metro of another project/);
      assert.ok(foreign.listening);
    } finally { foreign.close(); }
    // The person picked another port: it works there.
    const alt = await freePort();
    const r = await w.launch(alt);
    assert.equal(r.j.ok, true); await until("ready", () => w.phase(r.sid) === "ready"); await w.stop(r.sid);
  });
});

test("an external compatible Metro (started outside Herdr) is used read-only: Start is refused, it is never listed, never stopped", async () => {
  await inWorld("expo", {}, async (w) => {
    const port = await freePort();
    const ext = spawn(process.execPath, [join(w.dir, "node_modules/expo/bin/cli"), "start", "--port", String(port), "--localhost"], { cwd: w.dir, env: { ...w.env, FAKE_METRO_DIR: "" }, stdio: "ignore" });
    try {
      await until("external listening", () => listening(port).length > 0);
      const r = await w.launch(await freePort());
      assert.equal(r.j.ok, false); assert.equal(r.j.reason, "external-compatible"); assert.match(r.j.detail, /never stopped by Herdr/);
      assert.deepEqual((await w.list()).sessions, []);
      const s = await w.stop("abcdef01");
      assert.equal(s.j.reason, "unknown-session");
      assert.ok(alive(ext.pid));
    } finally { ext.kill("SIGKILL"); }
  });
});

test("PID reuse and stale metadata: a session whose recorded pids now belong to other processes is never 'running' and never stopped", async () => {
  await inWorld("expo", {}, async (w) => {
    // A live process of this test plays the reused pid: its command line and start time do not match.
    const other = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    try {
      const sid = newSid(); w.sids.add(sid);
      mkdirSync(join(w.base, sid), { recursive: true, mode: 0o700 });
      writeFileSync(join(w.base, sid, "state.json"), JSON.stringify({ sid, phase: "ready", project: w.dir, port: 8081, startedAt: Date.now(), supervisor: { pid: other.pid, start: "Mon Jan  1 00:00:00 2024" }, metro: { pid: other.pid, start: "Mon Jan  1 00:00:00 2024", node: process.execPath, cli: join(w.dir, "node_modules/expo/bin/cli") } }));
      const l = await w.list();
      const s = l.sessions.find((x) => x.sid === sid);
      assert.notEqual(s.kind, "running"); assert.notEqual(s.kind, "orphan"); assert.deepEqual(s.metroPids, []);
      const st = await w.stop(sid);
      assert.equal(st.j.ok, true); assert.match(st.j.note, /nothing runs/);
      assert.ok(alive(other.pid), "the unrelated process is untouched");
      // Unit: a start-time mismatch with a live job pid is "inconsistent", never "running".
      const snap = { jobs: new Map([[mj.labelOf(sid), { pid: other.pid }]]), table: [{ pid: other.pid, ppid: 1, pgid: other.pid, start: "Tue Dec  1 00:00:00 2026", command: `${process.execPath} ${SUP} --managed launchd --base ${w.base} --sid ${sid} --project ${w.dir} --port 8081` }], boot: 0 };
      assert.equal(mj.classify(sid, w.base, { ...json(join(w.base, sid, "state.json")) }, snap).kind, "inconsistent");
    } finally { other.kill("SIGKILL"); }
  });
});

test("graceful Stop: SIGTERM through launchd, reason recorded, Metro and the job gone, plist removed, locks freed, logs kept", async () => {
  await inWorld("expo", {}, async (w) => {
    const port = await freePort();
    const r = await w.launch(port);
    await until("ready", () => w.phase(r.sid) === "ready");
    const st = w.state(r.sid), sup = mj.jobDetail(r.sid).pid;
    const s = await w.stop(r.sid);
    assert.deepEqual({ ok: s.j.ok, forced: s.j.forced }, { ok: true, forced: false });
    const end = w.state(r.sid);
    assert.equal(end.phase, "stopped"); assert.equal(end.reason, "Stopped from the React Native panel"); assert.equal(end.forced, false);
    assert.ok(!alive(st.metro.pid)); await until("supervisor gone", () => !alive(sup));
    await until("job gone", () => mj.jobDetail(r.sid)?.loaded === false);
    assert.ok(!existsSync(mj.plistOf(w.base, r.sid))); assert.deepEqual(readdirSync(join(w.base, "locks")), []);
    assert.match(readFileSync(join(w.base, r.sid, "metro.log"), "utf8"), /Stopping Metro: Stopped from the React Native panel/);
  });
});

test("forced shutdown: a Metro that ignores SIGTERM is killed — only its own verified process group — and the stop says so", async () => {
  await inWorld("expo", { fake: "ignoreterm" }, async (w) => {
    const r = await w.launch(await freePort());
    await until("ready", () => w.phase(r.sid) === "ready");
    const metro = w.state(r.sid).metro.pid;
    const s = await w.stop(r.sid);
    assert.equal(s.j.ok, true);
    await until("stopped", () => w.phase(r.sid) === "stopped");
    assert.equal(w.state(r.sid).forced, true); assert.match(w.state(r.sid).reason, /forced/);
    assert.ok(!alive(metro));
  });
});

test("supervisor failure: killed supervisor = orphaned Metro (verified), never restarted or cleaned up automatically; Stop needs the explicit orphan confirmation", async () => {
  await inWorld("expo", {}, async (w) => {
    const r = await w.launch(await freePort());
    await until("ready", () => w.phase(r.sid) === "ready");
    const sup = mj.jobDetail(r.sid).pid, metro = w.state(r.sid).metro.pid;
    process.kill(sup, "SIGKILL"); // this test's own session
    await until("orphan", async () => (await w.list()).sessions[0].kind === "orphan");
    await sleep(800);
    assert.ok(alive(metro), "not cleaned up by itself"); assert.equal(mj.jobDetail(r.sid).runs, 1, "never restarted");
    const rec = await w.sup(["--reconcile", "--base", w.base]);
    assert.equal(rec.j.ok, true); assert.ok(alive(metro), "reconcile ends nothing");
    const plain = await w.stop(r.sid);
    assert.equal(plain.j.reason, "orphan");
    assert.ok(alive(metro));
    const s = await w.stop(r.sid, true);
    assert.equal(s.j.ok, true); assert.equal(s.j.was, "orphan");
    await until("gone", () => !alive(metro));
    assert.equal(w.phase(r.sid), "stopped");
    assert.equal(mj.jobDetail(r.sid)?.loaded, false);
  });
});

test("Metro ends by itself after ready: failed (never restarted); a supervisor's death with Metro gone is 'crashed'", async () => {
  await inWorld("expo", { fake: "dieafter:800" }, async (w) => {
    const r = await w.launch(await freePort());
    await until("failed", () => w.phase(r.sid) === "failed");
    assert.match(w.state(r.sid).reason, /ended by itself \(exit code 3\)/);
  });
  const st = { sid: "0badc0de", phase: "ready", startedAt: Date.now(), metro: { pid: 999999, start: "x" } };
  assert.equal(mj.classify("0badc0de", "/tmp/b", st, { jobs: new Map([[mj.labelOf("0badc0de"), { pid: null }]]), table: [], boot: 0 }).kind, "crashed");
  assert.equal(mj.classify("0badc0de", "/tmp/b", st, { jobs: null, table: [], boot: 0 }).alive, null, "unknown, never ended");
});

test("logs: continuous sequence across rotation, bounded files, secrets redacted; a new panel (another process) reconnects to the live session", async () => {
  await inWorld("expo", { fake: "spam:400,secret", env: { RN_SUPERVISOR_LOG_MAX: "8192" } }, async (w) => {
    const r = await w.launch(await freePort());
    await until("ready", () => w.phase(r.sid) === "ready");
    await until("tail", () => (json(join(w.base, r.sid, "tail.json"))?.seq ?? 0) >= 403);
    const dir = join(w.base, r.sid);
    assert.ok(existsSync(join(dir, "metro.log.1")), "rotated");
    assert.ok(statSync(join(dir, "metro.log")).size <= 8192 + 4200 && statSync(join(dir, "metro.log.1")).size <= 8192 + 4200);
    const tail = json(join(dir, "tail.json"));
    const seqs = tail.entries.map((e) => e.seq);
    assert.deepEqual(seqs, seqs.map((_, i) => seqs[0] + i), "contiguous");
    assert.equal(tail.entries.length, 300);
    const all = readFileSync(join(dir, "metro.log.1"), "utf8") + readFileSync(join(dir, "metro.log"), "utf8");
    for (const s of ["abc123secret", "pa55", "eyJhbGciOiJIUzI1NiJ9", "hunter2pw", "s3cretpw"]) assert.ok(!all.includes(s) && !JSON.stringify(tail).includes(s), s);
    assert.match(JSON.stringify(tail), /password=‹redacted›.*bob:‹redacted›@|https:\/\/‹redacted›@/, "the late secret line is there, redacted");
    for (const f of readdirSync(dir)) assert.equal(statSync(join(dir, f)).mode & 0o077, 0, f);
    // Reconnection: nothing in memory is needed, the files and launchd say it all.
    const l = await w.list();
    assert.equal(l.sessions[0].kind, "running"); assert.ok(l.sessions[0].seq >= 403);
    await w.stop(r.sid);
    const after = json(join(dir, "tail.json"));
    assert.ok(after.seq > tail.seq, "the stop continues the same sequence");
  });
});

test("planner: only the approved strategies, the project's own CLI, never npx or a project script; refusals say why", async () => {
  const io = nodeIo(fsp);
  const plan = async (kind, opts = {}) => {
    const { t, dir } = project(kind, opts);
    try { const ctx = await resolveRnContext({ home: homedir(), space: null, focusedCwd: dir, terminalCwds: [dir] }, io); return await planMetro(ctx.project, { port: 8081 }, io); }
    finally { rmSync(t, { recursive: true, force: true }); }
  };
  assert.equal((await plan("expo54")).reason, "loopback-not-supported");
  assert.equal((await plan("expo-go")).reason, "expo-go-not-managed");
  assert.equal((await plan("repack")).reason, "bundler-repack");
  assert.equal((await plan("rn-cli-nohost")).reason, "loopback-not-supported");
  assert.equal((await plan("expo", { scripts: { start: "touch EXECUTED && expo start" } })).reason, "custom-start-script");
  assert.equal((await plan("expo", { scripts: { start: "expo start --tunnel" } })).reason, "custom-start-script");
  assert.equal((await plan("expo", { scripts: { start: "expo start --dev-client --port 8090" } })).ok, true);
  const ok = await plan("expo");
  assert.equal(ok.ok, true); assert.ok(!ok.cli.includes("npx") && !ok.args.some((a) => /npx|install|run-/.test(a)));
  assert.equal(customStart("npx expo start", "expo-dev-client") !== null, true);
  assert.equal(customStart("react-native start --reset-cache", "rn-cli"), null);
  assert.deepEqual(freePorts([8082, 8083], [8084], { n: 2 }), [8085, 8086]);
  // Dependencies missing: refused (never installed).
  const { t, dir } = project("expo");
  try {
    rmSync(join(dir, "node_modules"), { recursive: true });
    const ctx = await resolveRnContext({ home: homedir(), space: null, focusedCwd: dir, terminalCwds: [dir] }, io);
    assert.equal((await planMetro(ctx.project, { port: 8081 }, io)).reason, "dependencies-not-installed");
    assert.ok(!existsSync(join(dir, "node_modules")), "nothing installed");
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("a custom start script is never executed, even through Start; usage errors and non-canonical paths are refused", async () => {
  await inWorld("expo", { scripts: { start: "touch EXECUTED && expo start", prestart: "touch EXECUTED" } }, async (w) => {
    const r = await w.launch(await freePort());
    assert.equal(r.j.ok, false); assert.equal(r.j.reason, "custom-start-script");
    assert.ok(!existsSync(join(w.dir, "EXECUTED")) && !existsSync(join(process.cwd(), "EXECUTED")));
    assert.equal(w.fakes().length, 0);
    const bad = await w.sup(["--launch", "--base", w.base, "--sid", "ZZZ", "--project", w.dir]);
    assert.equal(bad.j.ok, false);
    const rel = await w.sup(["--launch", "--base", w.base, "--sid", newSid(), "--project", `${w.dir}/../lab`]);
    assert.equal(rel.j.ok, false);
    const extra = await w.sup(["--launch", "--base", w.base, "--sid", newSid(), "--project", w.dir, "--port", "8081", "--exec", "/bin/sh"]);
    assert.equal(extra.j.ok, false);
    const port = await w.sup(["--plan", "--base", w.base, "--project", w.dir, "--port", "80"]);
    assert.equal(port.j.ok, false);
  });
});

test("macOS restart: a session ended by the system is marked from the boot time, never relaunched; reconcile changes files only", async () => {
  await inWorld("expo", {}, async (w) => {
    const sid = newSid(); w.sids.add(sid);
    mkdirSync(join(w.base, sid), { recursive: true, mode: 0o700 });
    writeFileSync(join(w.base, sid, "state.json"), JSON.stringify({ sid, phase: "ready", project: w.dir, port: 8081, startedAt: 1000, at: 1000, supervisor: { pid: 1, start: "x" }, metro: { pid: 999998, start: "x", node: process.execPath, cli: "/x" } }));
    const rec = await w.sup(["--reconcile", "--base", w.base]);
    assert.deepEqual(rec.j.result.markedSystem, [sid]);
    const st = w.state(sid);
    assert.equal(st.phase, "ended"); assert.equal(st.endedBy, "system");
    assert.equal(mj.jobDetail(sid)?.loaded, false); assert.equal(w.fakes().length, 0);
  });
});

test("redaction and the job's environment: named variables only, never secrets", () => {
  const env = mj.jobEnv({ HOME: "/Users/x", PATH: "/usr/bin:relative:/bin", GITHUB_TOKEN: "t", API_KEY: "k", LANG: "C", NODE_OPTIONS: "--require /evil.js", FAKE_METRO: "ok", FAKE_METRO_TOKEN: "t2", RN_SUPERVISOR_SECRET: "s", LC_AUTH: "a" }, { node: process.execPath });
  assert.ok(!("GITHUB_TOKEN" in env) && !("API_KEY" in env) && !("NODE_OPTIONS" in env));
  assert.ok(!("FAKE_METRO_TOKEN" in env) && !("RN_SUPERVISOR_SECRET" in env) && !("LC_AUTH" in env), "a secret-looking name is never passed, even under an allowed prefix");
  assert.equal(env.FAKE_METRO, "ok"); assert.equal(env.LANG, "C");
  assert.ok(!env.PATH.split(":").includes("relative"));
  assert.throws(() => mj.plistXml({ label: "dev.herdr.flutter.12345678", program: ["/x"], cwd: "/", env: {}, log: "/l" }));
  assert.throws(() => mj.plistXml({ label: "dev.herdr.metro.12345678", program: ["x"], cwd: "/", env: {}, log: "/l" }));
});

test("Metro identity: pid, start time, own group, command (its node, its CLI, start) and parent must all match; otherwise it is not this session's", () => {
  const st = { supervisor: { pid: 100, start: "A" }, metro: { pid: 200, start: "Fri Dec 11 18:00:00 2026", node: "/n/node", cli: "/p/node_modules/expo/bin/cli" } };
  const row = (o = {}) => ({ pid: 200, ppid: 100, pgid: 200, start: "Fri Dec 11 18:00:00 2026", command: "/n/node /p/node_modules/expo/bin/cli start --port 8081 --localhost", ...o });
  assert.ok(mj.metroOf(st, [row()]));
  assert.equal(mj.metroOf(st, [row({ start: "Sat Dec 12 09:00:00 2026" })]), null, "pid reused: another start time");
  assert.equal(mj.metroOf(st, [row({ command: "/usr/bin/python3 -m http.server 8081" })]), null, "another program");
  assert.equal(mj.metroOf(st, [row({ command: "/n/node /other/cli start" })]), null, "another CLI");
  assert.equal(mj.metroOf(st, [row({ pgid: 999 })]), null, "not its own group");
  assert.equal(mj.metroOf(st, [row({ ppid: 1 })]), null, "orphaned: only with orphanOk");
  assert.ok(mj.metroOf(st, [row({ ppid: 1 })], { orphanOk: true }));
  assert.equal(mj.metroOf(st, [row({ ppid: 555 })], { orphanOk: true }), null, "someone else's child");
  // An orphan whose recorded facts no longer hold is not an orphan of this session.
  const snap = (r) => ({ jobs: new Map(), table: [r], boot: 0 });
  assert.equal(mj.classify("0a0a0a0a", "/b", { ...st, sid: "0a0a0a0a", phase: "ready", startedAt: Date.now() }, snap(row({ ppid: 1 }))).kind, "orphan");
  assert.notEqual(mj.classify("0a0a0a0a", "/b", { ...st, sid: "0a0a0a0a", phase: "ready", startedAt: Date.now() }, snap(row({ ppid: 1, start: "Sat Dec 12 09:00:00 2026" }))).kind, "orphan");
  assert.notEqual(mj.classify("0a0a0a0a", "/b", { ...st, sid: "0a0a0a0a", phase: "ready", startedAt: Date.now() }, snap(row({ ppid: 1, command: "/bin/sleep 30" }))).kind, "orphan");
});

test("Stop refuses when launchd and the process table disagree (recorded supervisor start time no longer matches): nothing is signalled", async () => {
  await inWorld("expo", {}, async (w) => {
    const r = await w.launch(await freePort());
    await until("ready", () => w.phase(r.sid) === "ready");
    const f = join(w.base, r.sid, "state.json"), st = json(f), metro = st.metro.pid, sup = mj.jobDetail(r.sid).pid;
    writeFileSync(f, JSON.stringify({ ...st, supervisor: { ...st.supervisor, start: "Mon Jan  1 00:00:00 2024" } }));
    assert.equal((await w.list()).sessions[0].kind, "inconsistent");
    const s = await w.stop(r.sid);
    assert.equal(s.j.ok, false); assert.equal(s.j.reason, "unverifiable");
    await sleep(500);
    assert.ok(alive(metro) && alive(sup), "nothing was signalled");
    assert.ok(!existsSync(join(w.base, r.sid, "stop.json")));
    writeFileSync(f, JSON.stringify(st));
    assert.equal((await w.stop(r.sid)).j.ok, true);
  });
});

// --- M5.3.1: Expo's host options (real failure A2, session 8c9d0e1f) ----------------------------------------
test("M5.3.1: Expo gets exactly one host option (--localhost), never --offline; offline goes through EXPO_OFFLINE=1, verified in the installed CLI", async () => {
  // The rule, as @expo/cli 55 enforces it.
  assert.equal(expoArgsProblem(["start", "--port", "8081", "--localhost", "--dev-client"]), null);
  assert.match(expoArgsProblem(["start", "--port", "8081", "--localhost", "--dev-client", "--offline"]), /exactly --localhost/, "the A2 arguments");
  assert.match(expoArgsProblem(["start", "--offline"]), /exactly --localhost/, "--offline alone forces lan");
  assert.match(expoArgsProblem(["start", "--lan"]), /exactly/); assert.match(expoArgsProblem(["start"]), /none/);
  const io = nodeIo(fsp);
  const plan = async (opts = {}) => { const { t, dir } = project("expo", opts); try { const ctx = await resolveRnContext({ home: homedir(), space: null, focusedCwd: dir, terminalCwds: [dir] }, io); return await planMetro(ctx.project, { port: 8081 }, io); } finally { rmSync(t, { recursive: true, force: true }); } };
  const p = await plan();
  assert.equal(p.ok, true);
  assert.ok(!p.args.includes("--offline")); assert.equal(p.args.filter((a) => ["--offline", "--host", "--lan", "--localhost", "--tunnel"].includes(a)).length, 1);
  assert.deepEqual(p.env, { EXPO_NO_TELEMETRY: "1", EXPO_OFFLINE: "1" });
  assert.ok(p.checks.some((c) => /EXPO_OFFLINE=1 disables/.test(c)));
  // A CLI whose offline switch cannot be verified is not started (never with network access).
  const q = await plan({ offlineMarkers: false });
  assert.equal(q.ok, false); assert.equal(q.reason, "cli-options-unverified");
});

test("M5.3.1: the fake Expo CLI rejects the old A2 arguments like the real one, and --offline would listen on every interface", async () => {
  const { t, dir } = project("expo");
  const cli = join(dir, "node_modules/expo/bin/cli");
  try {
    const old = spawnSync(process.execPath, [cli, "start", "--port", "1", "--localhost", "--dev-client", "--offline"], { cwd: dir, encoding: "utf8", timeout: 5000 });
    assert.equal(old.status, 1); assert.match(old.stderr, /Specify at most one of: --offline, --host, --tunnel, --lan, --localhost/);
  } finally { rmSync(t, { recursive: true, force: true }); }
  // Through Herdr, an --offline-like exposure would never be ready (D-RN10), as the lan test shows; and the
  // supervisor passes the plan's environment to Metro.
  await inWorld("expo", {}, async (w) => {
    const r = await w.launch(await freePort());
    await until("ready", () => w.phase(r.sid) === "ready");
    assert.equal(w.fakes()[0].env.EXPO_OFFLINE, "1");
    assert.match(readFileSync(join(w.base, r.sid, "metro.log"), "utf8"), /start --port \d+ --localhost --dev-client\n/);
    const plan = await w.sup(["--plan", "--base", w.base, "--project", w.dir, "--port", "8099"]);
    await w.stop(r.sid);
    assert.ok(plan.j.reason === "already-managed" || plan.j.ok === false || plan.j.plan, "plan answered");
  });
});

// --- M5.3.2: development watch mode (real finding in A3, session 2a3b4c5d) ----------------------------------
const planFor = async (kind, opts = {}) => { const { t, dir } = project(kind, opts); try { const io = nodeIo(fsp); const ctx = await resolveRnContext({ home: homedir(), space: null, focusedCwd: dir, terminalCwds: [dir] }, io); return await planMetro(ctx.project, { port: 8081 }, io); } finally { rmSync(t, { recursive: true, force: true }); } };

test("M5.3.2: the Expo plan has no CI and removes an inherited one; offline and telemetry switches stay; RN CLI unchanged", async () => {
  const p = await planFor("expo");
  assert.equal(p.ok, true);
  assert.deepEqual(p.env, { EXPO_NO_TELEMETRY: "1", EXPO_OFFLINE: "1" }); assert.deepEqual(p.unset, ["CI"]);
  assert.ok(p.checks.some((c) => /without CI Metro watches files; with no terminal it never prompts/.test(c)));
  assert.ok(p.args.includes("--localhost") && p.host === "localhost", "loopback unchanged");
  // Inherited CI (any spelling of its value) is removed; the plan's values win over inherited ones.
  for (const ci of ["1", "true", "0", ""]) {
    const e = metroEnv({ HOME: "/h", CI: ci, EXPO_OFFLINE: "0", EXPO_NO_TELEMETRY: "0" }, p);
    assert.ok(!("CI" in e), `CI=${ci} removed`); assert.equal(e.EXPO_OFFLINE, "1"); assert.equal(e.EXPO_NO_TELEMETRY, "1"); assert.equal(e.HOME, "/h");
  }
  // The launchd job never receives CI in the first place.
  assert.ok(!("CI" in mj.jobEnv({ CI: "1", HOME: "/h", PATH: "/usr/bin" }, { node: process.execPath })));
  // React Native Community CLI keeps its behaviour.
  const r = await planFor("rn-cli");
  assert.equal(r.ok, true); assert.deepEqual(r.env, { CI: "1" }); assert.equal(r.unset, undefined);
  assert.equal(metroEnv({ CI: "x" }, r).CI, "1");
});

test("M5.3.2: an Expo CLI whose watch mode or non-interactive mode cannot be verified is not started", async () => {
  for (const opts of [{ devMarkers: false }, { watchMarker: false }, { ttyMarker: false }]) {
    const q = await planFor("expo", opts);
    assert.equal(q.ok, false, JSON.stringify(opts)); assert.equal(q.reason, "cli-options-unverified"); assert.match(q.detail, /file watching without CI|non-interactive/);
  }
});

test("M5.3.2: the fake Expo reproduces CI mode (watch off, the real message), and without CI watches files", () => {
  const { t, dir } = project("expo");
  const cli = join(dir, "node_modules/expo/bin/cli");
  try {
    for (const [ci, watch] of [["1", false], [undefined, true]]) {
      const env = { ...process.env, FAKE_METRO: "fail" }; delete env.CI; if (ci) env.CI = ci;
      const r = spawnSync(process.execPath, [cli, "start", "--port", "1", "--localhost", "--dev-client"], { cwd: dir, env, encoding: "utf8", timeout: 5000 });
      assert.equal(/Metro is running in CI mode, reloads are disabled/.test(r.stdout), !watch, `CI=${ci}`);
    }
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("M5.3.2: through launchd, Expo Metro runs without CI, watching, with no terminal, offline, no telemetry, loopback only", async () => {
  await inWorld("expo", {}, async (w) => {
    const r = await w.launch(await freePort(), undefined, { CI: "1" }); // a CI in the caller's environment
    await until("ready", () => w.phase(r.sid) === "ready");
    const f = w.fakes()[0];
    assert.equal(f.hasCI, false, "no CI reached Metro"); assert.equal(f.watch, true, "file watching on");
    assert.equal(f.stdoutTTY, false); assert.equal(f.stdinTTY, false, "non-interactive: no terminal"); assert.equal(f.stdinKind, "chardev", "stdin is /dev/null: Metro can never be given input");
    assert.equal(f.env.EXPO_OFFLINE, "1"); assert.equal(f.env.EXPO_NO_TELEMETRY, "1");
    assert.equal(w.state(r.sid).exposure, null, "loopback only (readiness verified the listening addresses)");
    assert.doesNotMatch(readFileSync(join(w.base, r.sid, "metro.log"), "utf8"), /CI mode/);
    const plan = await w.sup(["--plan", "--base", w.base, "--project", w.dir, "--port", String(await freePort())]);
    await w.stop(r.sid);
    if (plan.j?.plan) assert.deepEqual(plan.j.plan.env, ["EXPO_NO_TELEMETRY=1", "EXPO_OFFLINE=1", "(no CI)"]);
  });
});

// v0.1.1: a day-first locale (lstart "Wed 16 Dec …" / "mié. 16 dic. …") made the supervisor unable
// to recognise its own processes ("inconsistent", never ready). The runner's LC_ALL is cleared here so
// that only LANG chooses, as on a Mac set to such a region.
for (const LANG of ["en_NZ.UTF-8", "es_AR.UTF-8"]) {
  test(`v0.1.1: under ${LANG} (day-first dates), Metro starts, is listed as running with its verified pids, and stops gracefully`, async () => {
    await inWorld("expo", { env: { LANG, LC_ALL: "", LC_TIME: "" } }, async (w) => {
      assert.doesNotMatch(spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], { env: w.env, encoding: "utf8" }).stdout, /^[A-Z][a-z]{2} [A-Z][a-z]{2} /, "the locale really is day-first here");
      const port = await freePort();
      const r = await w.launch(port);
      assert.equal(r.j?.ok, true, JSON.stringify(r.j));
      await until("ready", () => w.phase(r.sid) === "ready");
      const s = (await w.list()).sessions.find((x) => x.sid === r.sid);
      assert.equal(s.kind, "running"); assert.ok(s.metroPids.includes(w.state(r.sid).metro.pid));
      const stop = await w.stop(r.sid);
      assert.equal(stop.j.ok, true); assert.equal(stop.j.forced, false);
      await until("stopped", () => w.phase(r.sid) === "stopped");
    });
  });
}
