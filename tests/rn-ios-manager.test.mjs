// iOS Run Manager (M5.4): the pure planner, and the supervisor with real launchd (labels dev.herdr.ios.<random>,
// plists in each test's own temporary folder) and fake tools (fixtures/ios). Each test boots out only the
// jobs it registered (exact labels, never a pattern) and checks the user's existing jobs are untouched.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, rmSync, writeFileSync, mkdirSync, cpSync, readdirSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { homedir } from "node:os";
import { iosWorld, CLI, BUSY_UDID, IPHONE17, TWIN17 } from "./ios-fixtures.mjs";
import * as n from "../mods/react-native/ios-native.mjs";
import * as ij from "../mods/react-native/ios-jobs.mjs";
import { freshSid, bootoutOwn } from "./launchd-guard.mjs";
import * as mj from "../mods/react-native/metro-jobs.mjs";

const SUP = new URL("../mods/react-native/ios-supervisor.mjs", import.meta.url).pathname;
const LOCAL = new URL("../mods/", import.meta.url).pathname;
const UID = process.getuid();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(100); } assert.fail(`timed out: ${what}`); };
const newSid = () => freshSid(ij.labelOf); // never the label of a job that existed before the tests
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "::1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const json = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const herdrJobs = () => spawnSync("/bin/launchctl", ["list"], { encoding: "utf8" }).stdout.split("\n").map((l) => l.split("\t")[2]).filter((l) => l?.startsWith("dev.herdr.")).sort();
/** The user's real Herdr jobs (their plist under ~/.config/herdr-app), not other test files' temporary ones. */
const REAL = `${homedir()}/.config/herdr-app/`;
const realJobs = () => herdrJobs().filter((l) => (/\n\tpath = ([^\n]+)/.exec(spawnSync("/bin/launchctl", ["print", `gui/${UID}/${l}`], { encoding: "utf8" }).stdout)?.[1] ?? "").startsWith(REAL));
const fsx = (root) => ({ exists: existsSync, list: (d) => { try { return readdirSync(d); } catch { return null; } }, read: (f) => { try { return readFileSync(f, "utf8"); } catch { return null; } } });

function world(opts) {
  const ios = iosWorld(opts);
  const base = join(ios.t, "runs");
  const sids = new Set();
  const w = {
    ...ios, base, sids,
    sup: (args, more = {}) => new Promise((res) => execFile(process.execPath, [SUP, ...args], { env: { ...process.env, ...ios.env, ...more }, encoding: "utf8", timeout: 60000 }, (err, so) => {
      let j = null; try { j = JSON.parse(String(so).trim().split("\n").pop()); } catch { /* none */ }
      res({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, j });
    })),
    status: async (udid, more) => (await w.sup(["--status", "--base", base, "--project", ios.dir, ...(udid ? ["--udid", udid] : []), "--pod", ios.pod], more)).j,
    start: async (op, { udid, sid = newSid(), more } = {}) => { sids.add(sid); const r = await w.sup(["--start", "--op", op, "--base", base, "--project", ios.dir, "--sid", sid, ...(udid ? ["--udid", udid] : []), "--pod", ios.pod], more); return { ...r, sid }; },
    opState: (sid) => json(join(base, sid, "state.json")),
    done: (sid) => until(`operation ${sid} ends`, () => { const s = w.opState(sid); return s && ij.TERMINAL.has(s.phase) && !ij.jobDetail(sid).loaded ? s : null; }),
    app: (what, udid, more = []) => w.sup([`--${what}`, "--base", base, "--project", ios.dir, "--udid", udid, ...more]),
    cleanup() {
      for (const s of sids) if (ij.jobDetail(s).loaded) bootoutOwn(ij.labelOf(s));
      for (const c of ios.calls()) if (c.tool === "xcodebuild") { try { process.kill(c.pid, 0); const cmd = spawnSync("/bin/ps", ["-o", "command=", "-p", String(c.pid)], { encoding: "utf8" }).stdout; if (cmd.includes(ios.dev)) process.kill(c.pid, "SIGKILL"); } catch { /* gone */ } }
      rmSync(ios.t, { recursive: true, force: true });
    },
  };
  return w;
}
async function inWorld(opts, f) {
  const before = realJobs();
  const w = world(opts);
  try { await f(w); } finally { w.cleanup(); }
  const after = herdrJobs();
  for (const l of before) assert.ok(after.includes(l), `the user's job ${l} is still there`);
  for (const s of w.sids) assert.ok(!after.includes(ij.labelOf(s)), `our job ${s} is gone`);
}
/** A Metro stand-in on [::1] (/status like Metro's), so open can be tested without any real server. */
async function fakeMetro(root) {
  const s = http.createServer((req, res) => { if (req.url === "/status") { res.writeHead(200, { "X-React-Native-Project-Root": encodeURI(root) }); res.end("packager-status:running"); } else { res.writeHead(404); res.end(); } });
  await new Promise((r) => s.listen(0, "::1", r));
  return { port: s.address().port, close: () => new Promise((r) => s.close(r)) };
}

// --- pure ---------------------------------------------------------------------------------------------------
test("the simulator parser is Devices' own, copied unchanged", () => {
  assert.equal(readFileSync(`${LOCAL}react-native/simctl.mjs`, "utf8"), readFileSync(`${LOCAL}devices/simctl.mjs`, "utf8"));
});

test("native state: absent, pods-needed, ready, unsupported — from files only", () => {
  const w = iosWorld();
  try {
    const f = fsx();
    assert.equal(n.nativeState(w.dir, f).state, "absent");
    spawnSync(process.execPath, [join(w.dir, "node_modules/expo/bin/cli"), "prebuild", "--platform", "ios", "--no-install"], { cwd: w.dir, env: { ...process.env, ...w.env } });
    let s = n.nativeState(w.dir, f);
    assert.equal(s.state, "pods-needed"); assert.equal(s.why, "CocoaPods were never installed");
    assert.equal(s.productName, "lab"); assert.equal(s.scheme, "lab"); assert.equal(s.bundleId, "dev.herdr.testlab"); assert.equal(s.devScheme, "exp+lab");
    spawnSync(w.pod, ["install"], { cwd: join(w.dir, "ios"), env: { ...process.env, ...w.env, LANG: "en_US.UTF-8" } });
    s = n.nativeState(w.dir, f);
    assert.equal(s.state, "ready", JSON.stringify(s)); assert.equal(s.workspace, join(w.dir, "ios/lab.xcworkspace"));
    writeFileSync(join(w.dir, "ios/Podfile.lock"), "changed\n");
    assert.equal(n.nativeState(w.dir, f).why, "Pods are not in sync with Podfile.lock");
    cpSync(join(w.dir, "ios/lab.xcodeproj"), join(w.dir, "ios/other.xcodeproj"), { recursive: true });
    assert.equal(n.nativeState(w.dir, f).state, "unsupported");
  } finally { rmSync(w.t, { recursive: true, force: true }); }
});

test("bundle id: one concrete PRODUCT_BUNDLE_IDENTIFIER, never a variable or several", () => {
  assert.equal(n.bundleIdOf("PRODUCT_BUNDLE_IDENTIFIER = dev.herdr.rnlab;\nPRODUCT_BUNDLE_IDENTIFIER = dev.herdr.rnlab;"), "dev.herdr.rnlab");
  assert.equal(n.bundleIdOf('PRODUCT_BUNDLE_IDENTIFIER = "$(PRODUCT_BUNDLE_IDENTIFIER_BASE)";'), null);
  assert.equal(n.bundleIdOf("PRODUCT_BUNDLE_IDENTIFIER = a.b;\nPRODUCT_BUNDLE_IDENTIFIER = a.c;"), null);
  assert.deepEqual(n.urlSchemes("<key>CFBundleURLSchemes</key><array><string>dev.x</string><string>exp+x</string><string>BAD SCHEME</string></array>"), ["dev.x", "exp+x"]);
});

test("prebuild plan: Expo dev builds only, never on an existing ios/, never --clean, local template, verified options", () => {
  const nat = { state: "absent" }, p = { runtime: "expo-dev-client", dir: "/p" };
  const tools = { node: "/n/node", expoDir: "/p/node_modules/expo", cliIndex: CLI.prebuildIndex, resolveTemplateJs: CLI.resolveTemplate, localTemplate: true };
  const ok = n.prebuildPlan(p, nat, tools);
  assert.deepEqual(ok.program, ["/n/node", "/p/node_modules/expo/bin/cli", "prebuild", "--platform", "ios", "--no-install"]);
  assert.deepEqual(ok.env, { CI: "1", EXPO_OFFLINE: "1", EXPO_NO_TELEMETRY: "1" });
  assert.ok(!ok.program.includes("--clean") && !ok.program.some((a) => /npx|npm|yarn|pnpm|bun/.test(a)));
  assert.equal(n.prebuildPlan(p, { state: "pods-needed" }, tools).reason, "native-exists");
  assert.equal(n.prebuildPlan(p, { state: "ready" }, tools).reason, "native-exists");
  assert.equal(n.prebuildPlan({ ...p, runtime: "expo-go" }, nat, tools).reason, "not-expo-dev-client");
  assert.equal(n.prebuildPlan({ ...p, runtime: "rn-cli" }, nat, tools).reason, "not-expo-dev-client");
  assert.equal(n.prebuildPlan(p, nat, { ...tools, cliIndex: "'--platform': String" }).reason, "cli-options-unverified");
  assert.equal(n.prebuildPlan(p, nat, { ...tools, localTemplate: false }).reason, "template-unverified");
  assert.equal(n.prebuildPlan(p, nat, { ...tools, resolveTemplateJs: "downloadTemplate()" }).reason, "template-unverified");
});

test("pod and build plans: only when needed; Debug, the chosen simulator by UDID, unsigned, private derived data", () => {
  const nat = { state: "pods-needed", ios: "/p/ios" };
  const pp = n.podPlan(nat, "/opt/homebrew/bin/pod");
  assert.deepEqual(pp.program, ["/opt/homebrew/bin/pod", "install"]); assert.equal(pp.cwd, "/p/ios"); assert.equal(pp.env.LANG, "en_US.UTF-8"); assert.equal(pp.env.COCOAPODS_DISABLE_STATS, "true");
  assert.equal(n.podPlan(nat, null).reason, "pod-not-found");
  assert.equal(n.podPlan({ state: "absent" }, "/x/pod").reason, "native-absent");
  assert.equal(n.podPlan({ state: "ready" }, "/x/pod").reason, "pods-not-needed");
  const ready = { state: "ready", ios: "/p/ios", workspace: "/p/ios/a.xcworkspace", scheme: "a", productName: "a", bundleId: "dev.a" };
  const b = n.buildPlan(ready, { xcodebuild: "/X/xcodebuild", udid: IPHONE17, derived: "/r/derived/x" });
  assert.deepEqual(b.program, ["/X/xcodebuild", "-workspace", "/p/ios/a.xcworkspace", "-scheme", "a", "-configuration", "Debug", "-sdk", "iphonesimulator", "-destination", `id=${IPHONE17}`, "-derivedDataPath", "/r/derived/x", "CODE_SIGNING_ALLOWED=NO", "build"]);
  assert.equal(b.artifact, "/r/derived/x/Build/Products/Debug-iphonesimulator/a.app");
  assert.equal(n.buildPlan(ready, { xcodebuild: "/X/xcodebuild", udid: "iPhone 17", derived: "/d" }).reason, "no-simulator", "a name is never a destination");
  assert.equal(n.buildPlan({ ...ready, state: "pods-needed" }, { xcodebuild: "/X", udid: IPHONE17, derived: "/d" }).reason, "native-not-ready");
});

test("O1: the dev client is pointed at http://[::1]:port; the Expo CLI's URL behaviour is verified first", () => {
  assert.equal(n.devClientUrl("exp+sample-rn-app", 8081), "exp+sample-rn-app://expo-development-client/?url=http%3A%2F%2F%5B%3A%3A1%5D%3A8081");
  assert.equal(decodeURIComponent(new URL(n.devClientUrl("exp+a", 8082).replace(/^exp\+a:/, "http:")).searchParams.get("url")), "http://[::1]:8082");
  assert.equal(n.devClientUrl("exp+a", 80), null); assert.equal(n.devClientUrl("bad scheme", 8081), null); assert.equal(n.devClientUrl("exp+a", "8081"), null);
  assert.equal(n.o1Verified({ manifestJs: CLI.manifest, urlCreatorJs: CLI.urlCreator }), true);
  assert.equal(n.o1Verified({ manifestJs: "hostname: options.hostname", urlCreatorJs: CLI.urlCreator }), false, "a manifest host not taken from the request");
  assert.equal(n.o1Verified({ manifestJs: CLI.manifest, urlCreatorJs: "return options.hostname" }), false);
});

test("app pid from the simulator's launchctl list; build diagnostics; file diffs", () => {
  const out = "PID\tStatus\tLabel\n123\t0\tUIKitApplication:dev.herdr.rnlab[ab12][rb-legacy]\n-\t0\tUIKitApplication:dev.other[x]\n77\t0\tUIKitApplication:dev.herdr.rnlab.extension[x]\n";
  assert.equal(n.appPid(out, "dev.herdr.rnlab"), 123); assert.equal(n.appPid(out, "dev.other"), null); assert.equal(n.appPid("", "a.b"), null);
  assert.equal(n.buildDiag("/x/AppDelegate.swift:12:5: error: cannot find 'Foo' in scope"), "error");
  assert.equal(n.buildDiag("** BUILD FAILED **"), "error"); assert.equal(n.buildDiag("CompileC /x.o /y.m"), "step"); assert.equal(n.buildDiag("note: Using codesigning identity"), null);
  assert.deepEqual(n.treeDiff({ a: "1:1", b: "1:1", c: "1:1" }, { a: "1:1", b: "2:2", d: "1:1" }), { created: ["d"], modified: ["b"], deleted: ["c"] });
});

test("iOS jobs: their own label prefix (never a Metro or Flutter label), private plist, never kept alive", () => {
  const x = ij.plistXml({ label: ij.labelOf("0123abcd"), program: ["/n/node", "/s.mjs"], cwd: "/b", env: { HOME: "/h" }, log: "/b/l" });
  assert.match(x, /<string>dev\.herdr\.ios\.0123abcd<\/string>/); assert.match(x, /<key>KeepAlive<\/key><false\/>/); assert.match(x, /<key>Umask<\/key><integer>63<\/integer>/);
  assert.match(ij.plistXml({ label: ij.labelOf("0123abcd"), program: ["/n"], cwd: "/b", env: {}, log: "/l", umask: 18 }), /<integer>18<\/integer>/);
  assert.throws(() => ij.plistXml({ label: mj.labelOf("0123abcd"), program: ["/n"], cwd: "/b", env: {}, log: "/l" }));
  assert.throws(() => ij.plistXml({ label: "dev.herdr.flutter.0123abcd", program: ["/n"], cwd: "/b", env: {}, log: "/l" }));
  assert.throws(() => ij.plistXml({ label: ij.labelOf("0123abcd"), program: ["/n"], cwd: "/b", env: {}, log: "/l", umask: 0 }));
  assert.equal(ij.classifyOp("0123abcd", "/b", null, { jobs: null, table: [] }).kind, "unknown");
  assert.equal(ij.classifyOp("0123abcd", "/b", { phase: "succeeded" }, { jobs: new Map(), table: [] }).kind, "finished");
  assert.equal(ij.classifyOp("0123abcd", "/b", { phase: "running", supervisor: { pid: 5, start: "x" } }, { jobs: new Map([[ij.labelOf("0123abcd"), { pid: 5 }]]), table: [{ pid: 5, start: "y", command: "node ios-supervisor.mjs --sid 0123abcd" }] }).kind, "lost", "a reused pid is not the supervisor");
});

// --- the supervisor -------------------------------------------------------------------------------------------
test("status: simulators by UDID; the one a live Flutter session uses is protected, its namesake is not; read-only", async () => {
  await inWorld({}, async (w) => {
    const s = await w.status();
    assert.equal(s.ok, true, JSON.stringify(s));
    assert.equal(s.native.state, "absent"); assert.equal(s.plans.prebuild.op, "prebuild"); assert.match(s.plans.prebuild.command, /prebuild --platform ios --no-install$/);
    assert.equal(s.plans.pods.reason, "native-absent"); assert.equal(s.o1, true);
    const said = s.simulators.find((x) => x.udid === BUSY_UDID), s17 = s.simulators.find((x) => x.udid === IPHONE17), twin = s.simulators.find((x) => x.udid === TWIN17);
    assert.equal(said.protected, true); assert.match(said.why, /Flutter/);
    assert.equal(s17.protected, false, "an ended Flutter session's device is free"); assert.equal(twin.protected, false); assert.equal(s17.runtime, "iOS 26.2");
    assert.deepEqual(w.state().forbidden, []);
    assert.ok(w.calls("simctl").every((c) => ["list", "get_app_container", "spawn"].includes(c.argv[0])), "status only reads");
    assert.equal(existsSync(join(w.dir, "ios")), false);
  });
  await inWorld({ flutter: "broken" }, async (w) => {
    const s = await w.status();
    assert.equal(s.simulators.find((x) => x.udid === BUSY_UDID).protected, true, "Flutter cannot be checked: a booted simulator is not touched");
    assert.equal(s.simulators.find((x) => x.udid === IPHONE17).protected, false, "a shutdown one can still be chosen");
  });
});

test("prebuild: one launchd job, the exact command (CI=1, offline, no install), files reported, package.json unchanged", async () => {
  await inWorld({}, async (w) => {
    const r = await w.start("prebuild");
    assert.equal(r.j?.ok, true, JSON.stringify(r.j)); assert.match(r.j.label, /^dev\.herdr\.ios\.[0-9a-f]{8}$/);
    const st = await w.done(r.sid);
    assert.equal(st.phase, "succeeded", st.reason);
    const [call] = w.calls("expo");
    assert.deepEqual(call.argv, ["prebuild", "--platform", "ios", "--no-install"]); assert.equal(call.cwd, w.dir);
    assert.equal(call.env.CI, "1"); assert.equal(call.env.EXPO_OFFLINE, "1"); assert.equal(call.env.EXPO_NO_TELEMETRY, "1"); assert.equal(call.stdinTTY, false, "never a terminal");
    assert.ok(st.files.created.list.includes("ios/Podfile") && st.files.created.list.includes("ios/lab.xcodeproj/project.pbxproj"), JSON.stringify(st.files));
    assert.equal(st.files.modified.count, 0); assert.equal(st.files.deleted.count, 0);
    assert.equal(st.files.packageJson, "unchanged"); assert.equal(st.files.appJson, "unchanged");
    assert.equal(statSync(join(w.base, r.sid)).mode & 0o777, 0o700); assert.equal(statSync(join(w.base, r.sid, "op.log")).mode & 0o777, 0o600);
    assert.equal(existsSync(ij.plistOf(w.base, r.sid)), false, "the job retires its plist");
    assert.match(readFileSync(join(w.base, r.sid, "op.log"), "utf8"), /Created native directory/);
    // Never twice: ios/ exists now.
    const again = await w.start("prebuild");
    assert.equal(again.j.ok, false); assert.equal(again.j.reason, "native-exists");
    assert.equal(w.calls("expo").length, 1); assert.deepEqual(w.state().forbidden, []);
  });
});

test("prebuild that changes package.json: still reported, never hidden", async () => {
  await inWorld({}, async (w) => {
    const r = await w.start("prebuild", { more: { RN_SUPERVISOR_FAKE_IOS_MODE: "prebuild-pkg" } });
    const st = await w.done(r.sid);
    assert.equal(st.phase, "succeeded"); assert.equal(st.files.packageJson, "CHANGED");
    assert.match(readFileSync(join(w.base, r.sid, "op.log"), "utf8"), /package\.json, package-lock\.json or app\.json changed/);
  });
});

test("pods: only after prebuild; pod install in ios/ with UTF-8 and no stats; a failure keeps its first error", async () => {
  await inWorld({}, async (w) => {
    const early = await w.start("pods");
    assert.equal(early.j.reason, "native-absent");
    assert.equal((await w.done((await w.start("prebuild")).sid)).phase, "succeeded");
    const bad = await w.start("pods", { more: { RN_SUPERVISOR_FAKE_IOS_MODE: "pod-fail" } });
    const sb = await w.done(bad.sid);
    assert.equal(sb.phase, "failed"); assert.match(sb.reason, /exit code 1/); assert.match(sb.diag[0], /CDN: trunk URL/);
    const r = await w.start("pods", { more: { LANG: "C", LC_ALL: "C" } });   // a non-UTF-8 parent: the plan's own locale wins
    const st = await w.done(r.sid);
    assert.equal(st.phase, "succeeded", st.reason);
    const c = w.calls("pod").at(-1);
    assert.deepEqual(c.argv, ["install"]); assert.equal(c.cwd, join(w.dir, "ios")); assert.equal(c.env.LANG, "en_US.UTF-8"); assert.equal(c.env.COCOAPODS_DISABLE_STATS, "true");
    assert.ok(st.files.created.list.includes("ios/Podfile.lock")); assert.equal(st.files.packageJson, "unchanged");
    assert.equal((await w.status()).native.state, "ready");
    assert.equal((await w.start("pods")).j.reason, "pods-not-needed");
  });
});

async function ready(w) {
  assert.equal((await w.done((await w.start("prebuild")).sid)).phase, "succeeded");
  assert.equal((await w.done((await w.start("pods")).sid)).phase, "succeeded");
}

test("build: the chosen simulator by UDID, Debug, unsigned, private derived data; the app's bundle id verified", async () => {
  await inWorld({}, async (w) => {
    await ready(w);
    assert.equal((await w.start("build")).j.reason, "no-simulator");
    const prot = await w.start("build", { udid: BUSY_UDID });
    assert.equal(prot.j.reason, "simulator"); assert.match(prot.j.detail, /Flutter/);
    assert.equal(w.calls("xcodebuild").length, 0);
    const r = await w.start("build", { udid: IPHONE17 });
    const st = await w.done(r.sid);
    assert.equal(st.phase, "succeeded", st.reason);
    const c = w.calls("xcodebuild")[0];
    assert.deepEqual(c.argv.slice(0, 12), ["-workspace", join(w.dir, "ios/lab.xcworkspace"), "-scheme", "lab", "-configuration", "Debug", "-sdk", "iphonesimulator", "-destination", `id=${IPHONE17}`, "-derivedDataPath", c.argv[11]]);
    assert.ok(c.argv[11].startsWith(`${w.base}/derived/`)); assert.ok(c.argv.includes("CODE_SIGNING_ALLOWED=NO"));
    assert.equal(statSync(join(w.base, "derived")).mode & 0o777, 0o700);
    assert.equal(st.artifact.bundleId, "dev.herdr.testlab"); assert.ok(st.artifact.path.endsWith("/Debug-iphonesimulator/lab.app"));
    assert.ok(st.step, "the last build step is kept");
    const s = await w.status(IPHONE17);
    assert.equal(s.built.sid, r.sid); assert.equal(s.ops[0].phase, "succeeded");
    assert.equal(w.state().forbidden.length, 0, "a build never boots or changes a simulator");
  });
});

test("build: one native operation per project at a time; cancel ends its whole process group; a stubborn one is forced", async () => {
  await inWorld({}, async (w) => {
    await ready(w);
    const slow = { RN_SUPERVISOR_FAKE_IOS_MODE: "xcb-slow,slow-ms=20000" };
    const a = await w.start("build", { udid: IPHONE17, more: slow });
    assert.equal(a.j.ok, true);
    await until("xcodebuild runs", () => w.calls("xcodebuild").length === 1 && w.opState(a.sid)?.child);
    const b = await w.start("build", { udid: IPHONE17 });
    assert.equal(b.j.ok, false); assert.equal(b.j.reason, "busy"); assert.match(b.j.detail, /already running/);
    assert.equal((await w.start("build", { udid: TWIN17 })).j.reason, "busy", "one per project, whatever the destination");
    const pid = w.opState(a.sid).child.pid;
    const c = await w.sup(["--cancel", "--base", w.base, "--sid", a.sid]);
    assert.equal(c.j.ok, true);
    const st = await w.done(a.sid);
    assert.equal(st.phase, "cancelled"); assert.match(st.reason, /Cancelled from the React Native panel/);
    assert.throws(() => process.kill(pid, 0), "xcodebuild is gone");
    assert.equal((await w.sup(["--cancel", "--base", w.base, "--sid", a.sid])).j.reason, "not-running");
    const s = await w.start("build", { udid: IPHONE17, more: { RN_SUPERVISOR_FAKE_IOS_MODE: "xcb-stubborn,slow-ms=20000" } });
    await until("stubborn runs", () => w.opState(s.sid)?.child);
    await w.sup(["--cancel", "--base", w.base, "--sid", s.sid]);
    const ss = await w.done(s.sid);
    assert.equal(ss.phase, "cancelled"); assert.match(readFileSync(join(w.base, s.sid, "op.log"), "utf8"), /forced/);
  });
});

test("build failures: the first errors are kept and shown; a wrong app is not used", async () => {
  await inWorld({}, async (w) => {
    await ready(w);
    const f = await w.done((await w.start("build", { udid: IPHONE17, more: { RN_SUPERVISOR_FAKE_IOS_MODE: "xcb-fail" } })).sid);
    assert.equal(f.phase, "failed"); assert.match(f.diag[0], /error: cannot find 'Foo' in scope/); assert.match(f.reason, /exit code 65/);
    const g = await w.done((await w.start("build", { udid: IPHONE17, more: { RN_SUPERVISOR_FAKE_IOS_MODE: "xcb-wrongid" } })).sid);
    assert.equal(g.phase, "failed"); assert.match(g.reason, /com\.other\.app, not dev\.herdr\.testlab/);
    assert.equal((await w.status(IPHONE17)).built, null);
    assert.equal((await w.app("install", IPHONE17)).j.reason, "not-booted");
  });
});

test("install, open, stop: booted simulator only (never booted by Herdr); open needs this project's Metro on [::1] and starts none", async () => {
  await inWorld({}, async (w) => {
    await ready(w);
    assert.equal((await w.done((await w.start("build", { udid: IPHONE17 })).sid)).phase, "succeeded");
    assert.equal((await w.app("install", IPHONE17)).j.reason, "not-booted");
    assert.ok(!w.calls("simctl").some((c) => c.argv[0] === "boot"));
    w.setSim(IPHONE17, "Booted");
    assert.equal((await w.app("open", IPHONE17, ["--port", "8081"])).j.reason, "not-installed");
    assert.equal((await w.sup(["--install", "--base", w.base, "--project", w.dir, "--udid", IPHONE17], { RN_SUPERVISOR_FAKE_IOS_MODE: "install-noop" })).j.reason, "install-unverified", "an answer is not proof");
    const i = await w.app("install", IPHONE17);
    assert.equal(i.j.ok, true, JSON.stringify(i.j));
    assert.equal((await w.app("install", TWIN17)).j.reason, "not-booted", "the namesake is another simulator");
    const none = await w.app("open", IPHONE17, ["--port", String(await freePort())]);
    assert.equal(none.j.reason, "metro-not-ready"); assert.match(none.j.detail, /never starts a second one/);
    assert.equal(w.calls("expo").filter((c) => c.argv[0] === "start").length, 0);
    const other = await fakeMetro("/some/other/project");
    try { assert.match((await w.app("open", IPHONE17, ["--port", String(other.port)])).j.detail, /another project/); } finally { await other.close(); }
    const m = await fakeMetro(w.dir);
    try {
      const o = await w.app("open", IPHONE17, ["--port", String(m.port)]);
      assert.equal(o.j.ok, true, JSON.stringify(o.j));
      assert.equal(o.j.url, n.devClientUrl("exp+lab", m.port));
      assert.deepEqual(w.state().urls, [{ udid: IPHONE17, url: n.devClientUrl("exp+lab", m.port) }]);
      const s = await w.status(IPHONE17);
      assert.equal(s.app.installed, true); assert.equal(s.app.pid, o.j.pid);
      const stop = await w.app("stop-app", IPHONE17);
      assert.equal(stop.j.ok, true); assert.equal(stop.j.pid, o.j.pid);
      assert.equal((await w.status(IPHONE17)).app.pid, null);
      assert.deepEqual((await w.app("stop-app", IPHONE17)).j, { ok: true, wasRunning: false });
      assert.equal(w.state().devices.find((d) => d.udid === IPHONE17).state, "Booted", "the simulator stays");
    } finally { await m.close(); }
    for (const what of ["install", "stop-app"]) assert.match((await w.app(what, BUSY_UDID)).j.detail, /Flutter/);
    assert.match((await w.app("open", BUSY_UDID, ["--port", "8081"])).j.detail, /Flutter/);
    assert.ok(!w.calls("simctl").some((c) => c.argv.includes(BUSY_UDID) && c.argv[0] !== "list"), "nothing at all on the protected simulator");
    assert.deepEqual(w.state().forbidden, []);
  });
});

test("arguments: every value validated; unknown options refused; nothing runs on bad input", async () => {
  await inWorld({}, async (w) => {
    for (const bad of [["--status", "--base", "rel"], ["--start", "--op", "clean", "--base", w.base, "--project", w.dir, "--sid", newSid()], ["--start", "--op", "build", "--base", w.base, "--project", w.dir, "--sid", "XYZ"],
      ["--install", "--base", w.base, "--project", w.dir, "--udid", "iPhone 17"], ["--open", "--base", w.base, "--project", w.dir, "--udid", IPHONE17, "--port", "80"],
      ["--status", "--base", w.base, "--project", `${w.dir}/../lab`], ["--status", "--shell", "x"], ["--status", "--base", w.base, "--project", w.dir, "--pod", "/bin/sh"]]) {
      const n0 = w.calls().length;
      const r = await w.sup(bad);
      assert.equal(r.j?.ok, false, bad.join(" "));
      assert.ok(r.j.reason === "usage" || /^(bad --|--project must be canonical)/.test(r.j.detail ?? ""), `refused as invalid input, not later: ${JSON.stringify(r.j)}`);
      assert.equal(w.calls().length, n0, `nothing was run for: ${bad.join(" ")}`);
    }
    assert.equal(w.calls().filter((c) => c.tool !== "simctl").length, 0);
  });
});

// v0.1.1: under a day-first locale the supervisor could not verify its own build's process group
// (lstart "Wed 16 Dec …"), so cancelling could not end it. Only LANG chooses here, as on a Mac set to such a region.
for (const LANG of ["en_NZ.UTF-8", "es_AR.UTF-8"]) {
  test(`v0.1.1: under ${LANG} (day-first dates), a build is one per project and cancel ends its whole process group`, async () => {
    await inWorld({}, async (w) => {
      await ready(w);
      const loc = { LANG, LC_ALL: "", LC_TIME: "" };
      const a = await w.start("build", { udid: IPHONE17, more: { ...loc, RN_SUPERVISOR_FAKE_IOS_MODE: "xcb-slow,slow-ms=20000" } });
      assert.equal(a.j.ok, true, JSON.stringify(a.j));
      await until("xcodebuild runs", () => w.calls("xcodebuild").length === 1 && w.opState(a.sid)?.child);
      assert.equal((await w.start("build", { udid: IPHONE17, more: loc })).j.reason, "busy");
      const pid = w.opState(a.sid).child.pid;
      assert.equal((await w.sup(["--cancel", "--base", w.base, "--sid", a.sid], loc)).j.ok, true);
      const st = await w.done(a.sid);
      assert.equal(st.phase, "cancelled");
      assert.throws(() => process.kill(pid, 0), "xcodebuild is gone");
    });
  });
}
