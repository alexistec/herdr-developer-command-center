// React Native Metro observer (M5.2): simulated process tables and listeners, mock HTTP answers, and an
// integration test with real local HTTP servers observed through the real lsof, ps and curl
// (restricted to this test's own process). Nothing is started, stopped or signalled.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { observe, herdrSys, portHints, parseListeners, parseHttp, redactArgs, headerRoot, KNOWN_PORTS, LIMITS } from "../mods/react-native/observer.mjs";
import * as observer from "../mods/react-native/observer.mjs";
import * as discovery from "../mods/react-native/discovery.mjs";
import { byId, textOf, ticks } from "./mobile-harness.mjs";

const P = "/Users/me/app", Q = "/Users/me/other";
const START = "Fri Dec 11 15:28:29 2026";
const OK = (root, enc = false) => ({ status: 200, headers: root === undefined ? {} : { "x-react-native-project-root": enc ? encodeURI(root) : root }, body: "packager-status:running" });

/** A simulated machine: listeners [{pid, command, address, port}], procs {pid: {start, args, cwd}}, http {port: answer | fn}. */
function machine({ listeners = [], procs = {}, http: answers = {}, real = {}, after = null } = {}) {
  const calls = { http: [], ps: 0 };
  const sys = {
    home: "/Users/me", now: () => Date.now(),
    listeners: async () => listeners.map((l) => `p${l.pid}\nc${l.command ?? "node"}\nf10\nn${l.address ?? "*"}:${l.port}`).join("\n"),
    ps: async (pids) => { calls.ps++; if (after && calls.ps > 1) after(procs); return pids.filter((p) => procs[p]).map((p) => `${p} 1 ${procs[p].start ?? START} node`).join("\n"); },
    args: async (pids) => pids.filter((p) => procs[p]).map((p) => `${p} ${procs[p].args ?? "node metro"}`).join("\n"),
    cwds: async (pids) => pids.filter((p) => procs[p]?.cwd).map((p) => `p${p}\nfcwd\nn${procs[p].cwd}`).join("\n"),
    realpath: async (p) => (p in real ? real[p] : p.startsWith("/Users/me") ? p : null),
    http: async (host, port) => { calls.http.push(`${host}:${port}`); const a = answers[port]; return typeof a === "function" ? a() : a ?? { error: "refused" }; },
  };
  return { sys, calls };
}
const proj = (dir = P, extra = {}) => ({ dir, bundler: { type: "metro" }, ...extra });

test("1-2. no server; a compatible Metro (header and process folder agree): high confidence, external, read-only", async () => {
  let { sys } = machine();
  let r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "none"); assert.deepEqual([...r.expectedPorts], [8081]);
  ({ sys } = machine({ listeners: [{ pid: 501, port: 8081, address: "[::1]" }], procs: { 501: { cwd: P, args: "node /Users/me/app/node_modules/.bin/expo start --localhost" } }, http: { 8081: OK(P, true) } }));
  r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "compatible"); const s = r.servers[0];
  assert.equal(s.status, "running"); assert.equal(s.compatibility, "match"); assert.equal(s.confidence, "high"); assert.equal(s.ownership, "external");
  assert.equal(s.binding, "loopback"); assert.equal(s.tool, "expo"); assert.equal(s.headerRoot, P, "Expo's URI-encoded header decoded");
  assert.equal(s.args, "node ~/app/node_modules/.bin/expo start --localhost");
});

test("3-5. another project's Metro; a non-Metro HTTP server on 8081; a Metro without the project header (never 'match')", async () => {
  let { sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: Q } }, http: { 8081: OK(Q) } });
  let r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "other-project"); assert.equal(r.servers[0].compatibility, "other"); assert.equal(r.servers[0].confidence, "high");
  ({ sys } = machine({ listeners: [{ pid: 9, port: 8081, command: "com.docker.backend" }], procs: { 9: {} }, http: { 8081: { status: 404, headers: {}, body: "<html>nope</html>" } } }));
  r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "port-occupied"); assert.equal(r.servers[0].status, "not-metro"); assert.equal(r.servers[0].http.body, "html");
  ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P } }, http: { 8081: OK(undefined) } }));
  r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "unknown-identity"); assert.equal(r.servers[0].compatibility, "unknown"); assert.equal(r.servers[0].confidence, "low");
});

test("6-7. conflicting evidence (header vs process folder, both ways); malformed and odd answers", async () => {
  let { sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: Q } }, http: { 8081: OK(P) } });
  let r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "conflict"); assert.equal(r.servers[0].compatibility, "conflict");
  ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P } }, http: { 8081: OK(Q) } }));
  r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "conflict");
  // A header naming a parent or a child folder of the project is another project root, not this one.
  for (const root of ["/Users/me", "/Users/me/app/packages/x"]) {
    ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: root } }, http: { 8081: OK(root) } }));
    r = await observe({ project: proj() }, sys);
    assert.equal(r.servers[0].compatibility, "other", root); assert.equal(r.state, "other-project", root);
  }
  // A monorepo started from its root: related folders, not a conflict.
  ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: "/Users/me" } }, http: { 8081: OK(P) } }));
  r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "compatible"); assert.equal(r.servers[0].confidence, "medium");
  ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P } }, http: { 8081: { error: "malformed" } } }));
  r = await observe({ project: proj() }, sys);
  assert.equal(r.servers[0].status, "malformed"); assert.equal(r.state, "port-occupied");
  ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P } }, http: { 8081: { status: 200, headers: { "x-react-native-project-root": "relative/path\u0007" }, body: "packager-status:running" } } }));
  r = await observe({ project: proj() }, sys);
  assert.equal(r.servers[0].headerRoot, null); assert.equal(r.servers[0].compatibility, "unknown"); assert.ok(r.servers[0].notes.some((n) => /not a valid path/.test(n)));
  assert.equal(parseHttp("garbage").error, "malformed");
  assert.equal(parseHttp("HTTP/1.1 200 OK\r\nX-React-Native-Project-Root: /a\r\n\r\n" + "x".repeat(10000)).truncated, true);
  assert.equal(headerRoot("%E0%A4%A"), null); assert.equal(headerRoot("/a/b%20c"), "/a/b c");
});

test("8. unresponsive server (timeout); not ready (refused while listening) in this project = starting", async () => {
  let { sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: Q } }, http: { 8081: { error: "timeout" } } });
  let r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "unresponsive"); assert.equal(r.servers[0].status, "unresponsive");
  ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P } }, http: { 8081: { error: "refused" } } }));
  r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "starting"); assert.equal(r.servers[0].compatibility, "possible");
});

test("9-10. several Metro servers (other projects, two naming this one); a non-default port from a static hint", async () => {
  let { sys } = machine({ listeners: [{ pid: 1, port: 8081 }, { pid: 2, port: 8082 }, { pid: 3, port: 8090 }], procs: { 1: { cwd: Q }, 2: { cwd: P }, 3: { cwd: P } }, http: { 8081: OK(Q), 8082: OK(P), 8090: OK(P) } });
  let r = await observe({ project: proj() }, sys);
  assert.equal(r.state, "multiple-compatible"); assert.deepEqual(r.servers.filter((s) => s.compatibility === "match").map((s) => s.port).sort(), [8082, 8090]);
  ({ sys } = machine({ listeners: [{ pid: 3, port: 9091, command: "nodejs" }], procs: { 3: { cwd: P } }, http: { 9091: OK(P) } }));
  r = await observe({ project: proj(), hints: [{ port: 9091, source: "package.json scripts.start" }] }, sys);
  assert.equal(r.state, "compatible"); assert.deepEqual([...r.expectedPorts], [9091, 8081]);
  const dir = mkdtempSync(join(tmpdir(), "rnh-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { start: "expo start --port 9091", ios: "RCT_METRO_PORT=8095 react-native run-ios", evil: "x".repeat(3000) + " --port 1234" } }));
    writeFileSync(join(dir, "metro.config.json"), JSON.stringify({ server: { port: 8099 } }));
    const hints = await portHints(dir, (f) => Promise.resolve(readFileSyncSafe(f)));
    assert.deepEqual(hints.map((h) => h.port).sort(), [8095, 8099, 9091]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
function readFileSyncSafe(f) { try { return readFileSync(f, "utf8"); } catch { return null; } }

test("11-12. the process ends during observation; its pid is reused by another process: never attributed", async () => {
  let { sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P } }, http: { 8081: OK(P) }, after: (procs) => { delete procs[7]; } });
  let r = await observe({ project: proj() }, sys);
  assert.equal(r.servers[0].status, "gone"); assert.notEqual(r.state, "compatible");
  ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P } }, http: { 8081: OK(P) }, after: (procs) => { procs[7] = { ...procs[7], start: "Sat Dec 12 09:00:00 2026" }; } }));
  r = await observe({ project: proj() }, sys);
  assert.equal(r.servers[0].status, "gone"); assert.ok(r.servers[0].notes.some((n) => /reused/.test(n))); assert.notEqual(r.state, "compatible");
});

test("13-14. React Native CLI vs Expo (tool, header encoding); a Re.Pack project: a Metro-compatible status is not taken as its bundler", async () => {
  let { sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P, args: "node /Users/me/app/node_modules/@react-native-community/cli/build/bin.js start" } }, http: { 8081: OK(P) } });
  let r = await observe({ project: proj() }, sys);
  assert.equal(r.servers[0].tool, "react-native-cli");
  ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: "/Users/me/a b", args: "node expo start" } }, http: { 8081: OK("/Users/me/a b", true) } }));
  r = await observe({ project: proj("/Users/me/a b") }, sys);
  assert.equal(r.state, "compatible"); assert.equal(r.servers[0].tool, "expo");
  ({ sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P, args: "node rspack serve" } }, http: { 8081: OK(P) } }));
  r = await observe({ project: proj(P, { bundler: { type: "repack" } }) }, sys);
  assert.equal(r.servers[0].tool, "repack"); assert.ok(r.servers[0].notes.some((n) => /Re\.Pack/.test(n)));
});

test("17. secrets in arguments are never shown; process environments are never read; bodies are classified, not kept", async () => {
  const a = redactArgs("node expo start --token abcd SECRET_KEY=xyz API_TOKEN=1 --password=hunter2 https://user:pass@host/x Bearer eyJhbGciOiJIUzI1NiJ9xxxxxxxxxxxxxxxxxxxxxxxxxxxx /Users/me/app", "/Users/me");
  for (const s of ["abcd", "xyz", "hunter2", "user:pass", "eyJhbGci"]) assert.ok(!a.includes(s), s);
  assert.match(a, /~\/app/);
  const { sys } = machine({ listeners: [{ pid: 7, port: 8081 }], procs: { 7: { cwd: P } }, http: { 8081: { status: 200, headers: {}, body: "token=supersecret" } } });
  const r = await observe({ project: proj() }, sys);
  assert.ok(!JSON.stringify(r).includes("supersecret")); assert.equal(r.servers[0].http.body, "other-text");
  assert.equal(r.servers[0].status, "not-metro", "a 200 that is not Metro's status is not Metro"); assert.equal(r.state, "port-occupied");
  assert.ok(!("env" in sys));
});

test("18. bounded: only JavaScript runtimes, known ports and hints are probed, at most 12, with bounded concurrency", async () => {
  const listeners = [];
  for (let i = 0; i < 40; i++) listeners.push({ pid: 100 + i, port: 30000 + i, command: "node" });
  listeners.push({ pid: 900, port: 11434, command: "ollama" }, { pid: 901, port: 5037, command: "adb" });
  const procs = Object.fromEntries(listeners.map((l) => [l.pid, { cwd: Q }]));
  let inflight = 0, peak = 0;
  const answers = Object.fromEntries(listeners.map((l) => [l.port, async () => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 2)); inflight--; return { error: "refused" }; }]));
  const { sys, calls } = machine({ listeners, procs, http: answers });
  const r = await observe({ project: proj() }, sys);
  assert.equal(calls.http.length, LIMITS.maxProbes); assert.equal(r.diagnostics.truncated, true);
  assert.ok(!calls.http.some((h) => /:(11434|5037)$/.test(h)), "non-JavaScript services are not probed");
  assert.ok(peak <= LIMITS.concurrency);
  assert.ok(calls.http.every((h) => h.startsWith("127.0.0.1:") || h.startsWith("[::1]:")));
  const big = "p1\ncnode\n" + Array.from({ length: 10000 }, (_, i) => `n*:${1000 + i}`).join("\n");
  assert.ok(parseListeners(big).length < LIMITS.maxListeners);
  // A server bound only to a LAN address is not probed (loopback only).
  const m2 = machine({ listeners: [{ pid: 7, port: 8081, address: "192.168.1.5" }], procs: { 7: { cwd: P } }, http: { 8081: OK(P) } });
  const r2 = await observe({ project: proj() }, m2.sys);
  assert.equal(r2.servers[0].status, "not-probed"); assert.equal(m2.calls.http.length, 0);
  assert.ok(KNOWN_PORTS.includes(8081));
});

// --- real lsof, ps and curl against local mock servers (this process only) ----------------------------
const realExec = (cmd, args, opts) => new Promise((res) => execFile(cmd, args, { timeout: opts?.timeout ?? 3000, maxBuffer: 8 << 20 }, (e, stdout, stderr) => res({ code: e ? (typeof e.code === "number" ? e.code : -1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") })));
const listen = (handler) => new Promise((res) => { const s = handler instanceof net.Server ? handler : http.createServer(handler); s.listen(0, "127.0.0.1", () => res(s)); });

test("integration: real lsof/ps/curl see this process's mock servers: compatible, other project, non-Metro, malformed, timeout, oversized", { timeout: 30000 }, async () => {
  const me = realpathSync(process.cwd());
  const servers = [
    await listen((_q, r) => { r.setHeader("X-React-Native-Project-Root", encodeURI(me)); r.end("packager-status:running"); }),
    await listen((_q, r) => { r.setHeader("X-React-Native-Project-Root", "/tmp/other-project"); r.end("packager-status:running"); }),
    await listen((_q, r) => { r.statusCode = 404; r.end("<html>not metro</html>"); }),
    await listen(net.createServer((sock) => { sock.end("this is not http\r\n\r\n"); })),
    await listen(() => { /* never answers */ }),
    await listen((_q, r) => { r.end("x".repeat(1 << 20)); }),
  ];
  const ports = servers.map((s) => s.address().port);
  try {
    const base = herdrSys({ exec: realExec, readTextFile: async (f) => readFileSyncSafe(f), home: process.env.HOME });
    const sys = { ...base, listeners: async () => { const t = await base.listeners(); const keep = []; let on = false; for (const l of String(t).split("\n")) { if (l[0] === "p") on = l === `p${process.pid}`; if (on) keep.push(l); } return keep.join("\n"); } };
    const r = await observe({ project: { dir: me, bundler: { type: "metro" } }, hints: ports.map((port) => ({ port, source: "test" })) }, sys);
    const by = Object.fromEntries(r.servers.map((s) => [s.port, s]));
    assert.equal(by[ports[0]].status, "running"); assert.equal(by[ports[0]].compatibility, "match"); assert.equal(by[ports[0]].confidence, "high"); assert.equal(by[ports[0]].binding, "loopback");
    assert.equal(by[ports[1]].compatibility, "conflict", "same process folder as this project, header names another: contradictory");
    assert.equal(by[ports[2]].status, "not-metro");
    assert.ok(["malformed", "not-metro"].includes(by[ports[3]].status));
    assert.equal(by[ports[4]].status, "unresponsive");
    assert.equal(by[ports[5]].status, "not-metro");
    assert.equal(r.state, "compatible");
    assert.equal(by[ports[0]].start !== null, true, "process start time from ps");
  } finally { for (const s of servers) { s.closeAllConnections?.(); s.close(); } }
});

// --- the panel, loaded as Herdr loads it -----------------------------------------------------------------
const NODE = "/usr/local/bin/node";
/** supImpl(args) answers the supervisor (metro-supervisor.mjs) as JSON; files: readTextFile contents. */
function panel({ checkingNow = false, execImpl = null, ctxImpl = null, supImpl = null, iosImpl = null, files = {}, panesImpl = null } = {}) {
  const runs = [], commands = [];
  const make = () => { const n = { id: null, kids: [], click: null }; const p = new Proxy(n, { get(_t, k) { if (k === "node") return n; if (k === "then") return undefined; if (k === "id") return (v) => { n.id = v; return p; }; if (k === "child") return (c) => { n.kids.push(c); return p; }; if (k === "children") return (cs) => { n.kids.push(...cs); return p; }; if (k === "when") return (c, f) => (c ? f(p) : p); if (k === "on_click") return (f) => { n.click = f; return p; }; return () => p; } }); return p; };
  const exec = async (cmd, args, o) => {
    runs.push([cmd, ...args]);
    if (supImpl && cmd === "/bin/sh" && args[1]?.includes("command -v node")) return { code: 0, stdout: `${NODE}\n`, stderr: "" };
    if (supImpl && cmd === NODE && String(args[0]).endsWith("/metro-supervisor.mjs")) return { code: 0, stdout: `${JSON.stringify(await supImpl(args.slice(1)))}\n`, stderr: "" };
    // M5.4: the iOS supervisor (its --status is read-only) and CocoaPods' path.
    if (supImpl && cmd === "/bin/sh" && args[1]?.includes("command -v pod")) return { code: 0, stdout: "/opt/homebrew/bin/pod\n", stderr: "" };
    if (supImpl && cmd === NODE && String(args[0]).endsWith("/ios-supervisor.mjs")) return { code: 0, stdout: `${JSON.stringify(iosImpl ? await iosImpl(args.slice(1)) : { ok: false, reason: "not-in-this-test" })}\n`, stderr: "" };
    return execImpl ? execImpl(cmd, args, o) : { code: 0, stdout: "", stderr: "" };
  };
  const h = {
    View: class {}, div: make, h_flex: make, v_flex: make, theme: () => new Proxy({}, { get: (_t, k) => String(k) }),
    exec, home: () => "/Users/me", appHome: () => "/Users/me/.config/herdr-app", readTextFile: async (f) => { if (f in files) return files[f]; throw new Error("ENOENT"); }, checking: () => checkingNow, focused: () => ({ space: "s1", tab: "t1", pane: "p1", terminal: "x1", cwd: P }),
    spaces: () => [{ id: "s1", folder: "/Users/me", tabs: [{ id: "t1" }] }], panes: panesImpl ?? (() => [{ pane: "p1", terminal: "x1", tab: "t1", cwd: P, mod: "react-native" }]), window: () => ({ visible: true }), run: (cmd, a) => { commands.push([cmd, a]); },
    resolveRnContext: ctxImpl ?? (async () => ({ v: 1, status: "selected", reason: "focused-terminal-in-app", project: { dir: P, name: "app", label: "app", framework: "expo", runtime: "expo-dev-client", devClient: { declared: true, installed: true }, versions: {}, packageManager: { name: "npm" }, bundler: { type: "metro" }, platforms: { ios: { status: "native" }, android: { status: "native" } }, diagnostics: [], ambiguities: [] }, candidates: [], diagnostics: {} })),
    herdrIo: discovery.herdrIo, observe: observer.observe, herdrSys: observer.herdrSys, portHints: async () => [],
  };
  const strip = (f) => readFileSync(new URL(`../mods/react-native/${f}`, import.meta.url), "utf8").replace(/^import [\s\S]*?;$/gm, "");
  const src = (strip("ios-panel.mjs") + "\n" + strip("main.js")).replace("export default class ", "const Mod = class ").replace(/^export /gm, "");
  const { Mod } = runInNewContext(`${src};\n({ Mod })`, h, { filename: "rn-main.js" });
  // The poll timer is driven by the test: each step() ends one wait.
  const waits = [];
  // Herdr's context lifecycle (gpui-kit.d.ts, M5.3.3): a Context is valid only during the call that handed it
  // over (render, one click); notify() during render throws; spawn() calls its body at once with an
  // AsyncContext valid across awaits, and reports a rejection instead of swallowing it.
  const errors = [];
  const stale = (kind) => new Error(`stale context: a ${kind} cx used after its call returned`);
  const actx = () => {
    const a = { kind: "async", failNotify: 0, notify() { if (a.failNotify > 0) { a.failNotify--; throw new Error("simulated notify failure"); } },
      stop_propagation() {}, sleep: () => new Promise((r) => waits.push(r)), spawn: (f) => spawnWith(f) };
    return a;
  };
  let nextAsync = null; // a test may hand the next task a prepared AsyncContext
  const spawnWith = (f) => { const a = nextAsync ?? actx(); nextAsync = null; let p; try { p = Promise.resolve(f(a)); } catch (e) { p = Promise.reject(e); } p.catch((e) => errors.push(e)); return p; };
  const call = (kind) => {
    let live = true;
    const check = () => { if (!live) throw stale(kind); };
    return { kind, expire: () => { live = false; },
      notify() { check(); if (kind === "render") throw new Error("notify() during render"); },
      stop_propagation() { check(); }, sleep() { check(); return new Promise((r) => waits.push(r)); }, spawn(f) { check(); return spawnWith(f); } };
  };
  const cx = actx(); // what init receives
  const m = new Mod();
  const render = () => { const r = call("render"); try { return m.render(r); } finally { r.expire(); } };
  const clickNode = (node) => { const c = call("click"); try { node.click({}, c); } finally { c.expire(); } };
  return { m, cx, runs, commands, errors, render, clickNode, prepare: (a) => { nextAsync = a; }, actx,
    step: async () => { const w = waits.shift(); w?.(); await ticks(20); return Boolean(w); }, waiting: () => waits.length };
}

test("15-16. panel: overlapping refreshes run one at a time (merged); closing stops polling; no process while Herdr checks the mod", async () => {
  let release, lsofCalls = 0;
  const gate = () => new Promise((r) => { release = r; });
  const { m, cx, runs, step, waiting } = panel({ execImpl: async (cmd) => { if (cmd === "/usr/sbin/lsof") { lsofCalls++; if (lsofCalls === 1) await gate(); } return { code: 0, stdout: "", stderr: "" }; } });
  m.init({}, cx); await ticks(5);
  m.refresh(cx); m.refresh(cx); m.refresh(cx);
  assert.equal(lsofCalls, 1, "one observation at a time");
  release(); await ticks(40);
  assert.equal(lsofCalls, 2, "the three requests made during it merged into one more");
  assert.equal(waiting(), 1, "one poll timer");
  await step(); assert.equal(lsofCalls, 3, "a poll after the interval");
  await step(); assert.equal(lsofCalls, 4);
  m.close();
  const n = runs.length;
  await step(); await step();
  assert.equal(runs.length, n, "no polling after close"); assert.equal(waiting(), 0, "the poll loop ended");
  const c = panel({ checkingNow: true }); c.m.init({}, c.cx); await ticks(20);
  assert.equal(c.runs.length, 0, "herdr-app check runs nothing");
});

test("panel: observing is read-only — lsof, ps, realpath, curl GET /status on loopback, and the supervisor's --list/--plan only; an external server gets no Start or Stop; no Reload or Build", async () => {
  const { m, cx, runs, render } = panel({ supImpl: (a) => (a[0] === "--list" ? { ok: true, sessions: [] } : a[0] === "--plan" ? { ok: false, reason: "external-compatible", detail: "x" } : { ok: false }), execImpl: async (cmd, args) => {
    if (cmd === "/usr/sbin/lsof" && args.includes("-sTCP:LISTEN")) return { code: 0, stdout: "p4242\ncnode\nf10\nn[::1]:8081", stderr: "" };
    if (cmd === "/usr/bin/env" && args[0] === "LC_ALL=C" && args[1] === "/bin/ps" && args.includes("pid=,ppid=,lstart=,comm=")) return { code: 0, stdout: `4242 1 ${START} node`, stderr: "" };
    if (cmd === "/bin/ps") return { code: 0, stdout: "4242 node expo start SECRET_TOKEN=abc", stderr: "" };
    if (cmd === "/usr/sbin/lsof") return { code: 0, stdout: `p4242\nfcwd\nn${P}`, stderr: "" };
    if (cmd === "/bin/realpath") return { code: 0, stdout: `${args[0]}\n`, stderr: "" };
    if (cmd === "/usr/bin/curl") return { code: 0, stdout: `HTTP/1.1 200 OK\r\nX-React-Native-Project-Root: ${P}\r\n\r\npackager-status:running`, stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  } });
  m.init({}, cx); await ticks(40); m.close();
  assert.equal(m.obs?.state, "compatible");
  const allowed = new Set(["/usr/sbin/lsof", "/bin/ps", "/usr/bin/env", "/bin/realpath", "/usr/bin/curl", "/bin/sh", NODE]);
  for (const [cmd, ...args] of runs) {
    assert.ok(allowed.has(cmd), cmd);
    if (cmd === "/bin/sh") assert.match(args[1], /^p=\$\(command -v (node|pod)\)/);
    // env only as the C locale for ps's start times: never another variable, never another program.
    if (cmd === "/usr/bin/env") assert.deepEqual(args.slice(0, 4), ["LC_ALL=C", "/bin/ps", "-o", "pid=,ppid=,lstart=,comm="]);
    if (cmd === NODE) assert.ok(String(args[0]).endsWith("/ios-supervisor.mjs") ? args[1] === "--status" : ["--list", "--plan"].includes(args[1]), `passive: ${args[1]}`);
    if (cmd === "/usr/bin/curl") { assert.match(args.at(-1), /^http:\/\/(127\.0\.0\.1|\[::1\]):\d+\/status$/); assert.ok(args.includes("-q") && args.includes("--noproxy") && !args.includes("-X") && !args.includes("-L")); }
  }
  const v = render();
  for (const id of ["rn-start", "rn-stop", "rn-stop-orphan", "rn-reload", "rn-build", "rn-run"]) assert.equal(byId(v, id), null);
  assert.equal(textOf(byId(v, "rn-managed-state")), "External server");
  assert.ok(byId(v, "rn-refresh")); assert.ok(byId(v, "rn-server-8081"));
  const text = textOf(v);
  assert.match(text, /Metro running for this app/); assert.ok(!text.includes("abc"), "redacted"); assert.match(text, /external \(read-only\)/);
  const mod = JSON.parse(readFileSync(new URL("../mods/react-native/mod.json", import.meta.url), "utf8"));
  assert.ok(!JSON.stringify(mod).includes("\"key\"")); assert.ok(mod.palette.every((e) => e.args.mod === "react-native"));
});

// --- M5.3: Start and Stop of a managed Metro, from the panel ----------------------------------------------
const BASE = "/Users/me/.config/herdr-app/mods/react-native-runs";
const running = (extra = {}) => ({ sid: "a1b2c3d4", kind: "running", alive: true, phase: "ready", project: P, port: 8081, host: "localhost", strategy: "expo-dev-client", seq: 3, metroPids: [5151], reason: null, ...extra });
function managed({ stop = () => ({ ok: true }), launch = null, list = () => ({ ok: true, sessions: [] }), plan = () => ({ ok: true, plan: { command: "node /Users/me/app/node_modules/expo/bin/cli start --port 8081 --localhost --dev-client --offline", cwd: P, host: "localhost", port: 8081, checks: ["ok"] } }), files = {} } = {}) {
  const calls = [];
  const h = panel({ files, supImpl: (a) => { calls.push(a); return a[0] === "--list" ? list() : a[0] === "--plan" ? plan(a) : a[0] === "--launch" ? (launch ? launch(a) : { ok: true, sid: a[a.indexOf("--sid") + 1] }) : a[0] === "--stop" ? stop(a) : { ok: false }; },
    execImpl: async (cmd) => (cmd === "/usr/sbin/lsof" ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" }) });
  clickWith = h;
  return { ...h, calls };
}
let clickWith = null; // the current panel's strict click (set by managed())
const click = async (v, id, h = clickWith) => { const n = byId(v, id); assert.ok(n, `no ${id}`); (h.clickNode ?? h)(n); await ticks(40); };
const count = (v, id) => { let n = 0; const walk = (x) => { if (x?.node) { if (x.node.id === id) n++; x.node.kids.forEach(walk); } }; walk(v); return n; };

test("panel Start: shown only when the supervisor's plan allows it; one click = one --launch with validated arguments; what it runs is shown first", async () => {
  const { m, cx, calls, render, clickNode, errors } = managed();
  m.init({}, cx); await ticks(40);
  let v = render();
  assert.match(textOf(v), /Start runs: node ~\/app\/node_modules\/expo\/bin\/cli start --port 8081 --localhost/);
  assert.equal(calls.filter((c) => c[0] === "--launch").length, 0, "nothing starts by itself");
  const n = byId(v, "rn-start"); clickNode(n); clickNode(n); await ticks(60);
  const l = calls.filter((c) => c[0] === "--launch");
  assert.equal(l.length, 1, "one Start");
  assert.equal(JSON.stringify(l[0].filter((_, i) => i !== 4)), JSON.stringify(["--launch", "--base", BASE, "--sid", "--project", P, "--port", "8081"]));
  assert.match(l[0][4], /^[0-9a-f]{8}$/);
  m.close();
});

test("panel Stop (UX5): visually distinct, asks first and says what it does; Cancel does nothing; confirming sends one --stop for that session", async () => {
  const { m, cx, calls, render, clickNode, errors } = managed({ list: () => ({ ok: true, sessions: [running()] }) });
  m.init({}, cx); await ticks(40);
  let v = render();
  assert.equal(textOf(byId(v, "rn-managed-state")), "Ready"); assert.equal(byId(v, "rn-start"), null);
  assert.equal(calls.filter((c) => c[0] === "--plan").length, 0, "no plan while it runs");
  await click(v, "rn-stop");
  assert.equal(calls.filter((c) => c[0] === "--stop").length, 0, "not yet");
  v = render();
  assert.match(textOf(byId(v, "rn-confirm")), /lose their development server/);
  assert.equal(byId(v, "rn-stop"), null, "the confirmation replaces the button");
  await click(v, "rn-stop-cancel");
  v = render(); assert.equal(byId(v, "rn-confirm"), null); assert.equal(calls.filter((c) => c[0] === "--stop").length, 0);
  await click(v, "rn-stop"); v = render();
  await click(v, "rn-stop-confirm");
  const s = calls.filter((c) => c[0] === "--stop");
  assert.equal(JSON.stringify(s), JSON.stringify([["--stop", "--base", BASE, "--sid", "a1b2c3d4"]]));
  m.close();
});

test("panel logs (UX6): expanding them repeats no action; the note says Metro logs are not all JavaScript logs; failures show their diagnostic", async () => {
  const tail = JSON.stringify({ sid: "a1b2c3d4", seq: 3, entries: [{ seq: 1, t: 1, stream: "herdr", text: "Starting Metro" }, { seq: 2, t: 2, stream: "stdout", text: "Metro waiting" }, { seq: 3, t: 3, stream: "stderr", text: "warn something" }] });
  const { m, cx, render, clickNode, errors } = managed({ list: () => ({ ok: true, sessions: [running()] }), files: { [`${BASE}/a1b2c3d4/tail.json`]: tail } });
  m.init({}, cx); await ticks(40);
  let v = render();
  await click(v, "rn-logs"); v = render();
  assert.equal(count(v, "rn-stop"), 1); assert.equal(count(v, "rn-start"), 0); assert.equal(count(v, "rn-logs"), 1);
  assert.match(textOf(byId(v, "rn-log-lines")), /Metro waiting/);
  assert.match(textOf(v), /JavaScript logs in React Native DevTools, not here/);
  m.close();
  const f = managed({ list: () => ({ ok: true, sessions: [running({ alive: false, kind: "finished", phase: "failed", reason: "Metro ended before it was ready (exit code 1)", metroPids: [] })] }),
    files: { [`${BASE}/a1b2c3d4/tail.json`]: JSON.stringify({ sid: "a1b2c3d4", seq: 2, entries: [{ seq: 2, t: 2, stream: "stderr", text: "error: Cannot find module 'metro-config'" }] }) } });
  f.m.init({}, f.cx); await ticks(40);
  v = f.render();
  assert.equal(textOf(byId(v, "rn-managed-state")), "Failed");
  assert.match(textOf(v), /Failed: Metro ended before it was ready/); assert.match(textOf(byId(v, "rn-failure")), /metro-config/);
  assert.ok(byId(v, "rn-start"), "Start again is offered");
  f.m.close();
});

test("panel ports: a conflict offers free ports; nothing switches or starts until a person picks one; the non-default port is explained", async () => {
  const { m, cx, calls, render, clickNode, errors } = managed({ plan: (a) => (a.includes("8081") ? { ok: false, reason: "port-in-use", detail: "port 8081 is used by a process that is not Metro (python)", suggestions: [8082, 8083] } : { ok: true, plan: { command: "node cli start --port 8082", cwd: P, host: "localhost", port: 8082, checks: [] } }) });
  m.init({}, cx); await ticks(40);
  let v = render();
  assert.equal(textOf(byId(v, "rn-managed-state")), "Port conflict"); assert.equal(byId(v, "rn-start"), null);
  await click(v, "rn-port-8082");
  v = render();
  assert.ok(calls.some((c) => c[0] === "--plan" && c.includes("8082")));
  assert.equal(calls.filter((c) => c[0] === "--launch").length, 0, "picking a port starts nothing");
  assert.match(textOf(byId(v, "rn-start")), /:8082/); assert.match(textOf(v), /adb reverse tcp:8082/);
  m.close();
});

test("panel orphan and unknown ownership: an orphaned managed Metro is stopped only after a confirmation (--orphan); unverifiable sessions get no Stop", async () => {
  const { m, cx, calls, render, clickNode, errors } = managed({ list: () => ({ ok: true, sessions: [running({ kind: "orphan" })] }) });
  m.init({}, cx); await ticks(40);
  let v = render();
  assert.match(textOf(byId(v, "rn-managed-state")), /Orphaned/); assert.equal(byId(v, "rn-stop"), null);
  await click(v, "rn-stop-orphan"); v = render();
  await click(v, "rn-stop-confirm");
  assert.equal(JSON.stringify(calls.filter((c) => c[0] === "--stop")), JSON.stringify([["--stop", "--base", BASE, "--sid", "a1b2c3d4", "--orphan"]]));
  m.close();
  const u = managed({ list: () => ({ ok: true, sessions: [running({ kind: "inconsistent" })] }) });
  u.m.init({}, u.cx); await ticks(40);
  v = u.render();
  assert.equal(textOf(byId(v, "rn-managed-state")), "Unknown ownership");
  for (const id of ["rn-stop", "rn-stop-orphan", "rn-start"]) assert.equal(byId(v, id), null, id);
  u.m.close();
});

// --- M5.3.3: Herdr's context lifecycle in the panel (real failure A7, session 6e7f8a9b) --------------------
const stopped = () => running({ alive: false, kind: "finished", phase: "stopped", reason: "Stopped from the React Native panel", metroPids: [] });

test("M5.3.3 A7: confirming Stop with expired render and click contexts sends one --stop, never sticks in 'stopping…', and shows the result", async () => {
  let state = "ready";
  const h = managed({ list: () => ({ ok: true, sessions: [state === "ready" ? running() : stopped()] }), stop: () => { state = "stopped"; return { ok: true }; } });
  h.m.init({}, h.cx); await ticks(40);
  let v = h.render();
  await click(v, "rn-stop", h); v = h.render();
  assert.ok(byId(v, "rn-confirm"), "the confirmation shows (the click's own context, not the render's)");
  await click(v, "rn-stop-confirm", h); await ticks(40);
  assert.equal(h.calls.filter((c) => c[0] === "--stop").length, 1, "the supervisor was asked once");
  v = h.render();
  assert.equal(h.m.acting, null); assert.doesNotMatch(textOf(v), /stopping…/);
  assert.equal(textOf(byId(v, "rn-managed-state")), "Stopped"); assert.equal(byId(v, "rn-stop"), null);
  assert.deepEqual(h.errors.map(String), [], "no context error reported");
  h.m.close();
});

test("M5.3.3: an exception before the supervisor is called clears the busy state and shows an actionable error; Stop is offered again", async () => {
  const h = managed({ list: () => ({ ok: true, sessions: [running()] }) });
  h.m.init({}, h.cx); await ticks(40);
  let v = h.render();
  await click(v, "rn-stop", h); v = h.render();
  const a = h.actx(); a.failNotify = 1; h.prepare(a); // the task's first notify throws
  await click(v, "rn-stop-confirm", h); await ticks(40);
  assert.equal(h.calls.filter((c) => c[0] === "--stop").length, 0, "nothing was sent");
  assert.equal(h.m.acting, null, "never stuck");
  v = h.render();
  assert.match(textOf(v), /The panel could not complete this action: Stop was not sent \(simulated notify failure\)\. Press ⟳ Refresh and try again\./);
  assert.ok(byId(v, "rn-stop"), "Stop offered again"); assert.deepEqual(h.errors.map(String), []);
  h.m.close();
});

test("M5.3.3: supervisor failures (a refusal, no answer) clear the busy state and are shown; Start likewise", async () => {
  for (const [stop, re] of [[() => ({ ok: false, reason: "unverifiable", detail: "launchd cannot be read here: nothing was changed" }), /launchd cannot be read here/],
    [() => { throw new Error("supervisor crashed"); }, /no answer from the supervisor/]]) {
    const h = managed({ list: () => ({ ok: true, sessions: [running()] }), stop });
    h.m.init({}, h.cx); await ticks(40);
    let v = h.render();
    await click(v, "rn-stop", h); v = h.render(); await click(v, "rn-stop-confirm", h); await ticks(40);
    v = h.render();
    assert.equal(h.m.acting, null); assert.match(textOf(v), re); assert.ok(byId(v, "rn-stop"), "Stop again");
    assert.deepEqual(h.errors.map(String), []); h.m.close();
  }
  const s = managed({ launch: () => ({ ok: false, reason: "port-in-use", detail: "port 8081 is used by python" }) });
  s.m.init({}, s.cx); await ticks(40);
  let v = s.render();
  await click(v, "rn-start", s); await ticks(40); v = s.render();
  assert.equal(s.calls.filter((c) => c[0] === "--launch").length, 1); assert.equal(s.m.acting, null);
  assert.match(textOf(v), /port 8081 is used by python/); assert.ok(byId(v, "rn-start"), "Start again");
  assert.deepEqual(s.errors.map(String), []); s.m.close();
});

test("M5.3.3: Start, Cancel, Server logs (open and close), Refresh, port choice and orphan Stop all work with expiring contexts", async () => {
  const st = managed();
  st.m.init({}, st.cx); await ticks(40);
  await click(st.render(), "rn-start", st); await ticks(40);
  assert.equal(st.calls.filter((c) => c[0] === "--launch").length, 1); assert.equal(st.m.acting, null);
  await click(st.render(), "rn-refresh", st);
  assert.deepEqual(st.errors.map(String), []); st.m.close();
  const tail = JSON.stringify({ sid: "a1b2c3d4", seq: 1, entries: [{ seq: 1, t: 1, stream: "stdout", text: "Metro waiting" }] });
  const h = managed({ list: () => ({ ok: true, sessions: [running()] }), files: { [`${BASE}/a1b2c3d4/tail.json`]: tail } });
  h.m.init({}, h.cx); await ticks(40);
  let v = h.render();
  await click(v, "rn-logs", h); v = h.render(); assert.ok(byId(v, "rn-log-lines"), "open");
  await click(v, "rn-logs", h); v = h.render(); assert.equal(byId(v, "rn-log-lines"), null, "closed");
  await click(v, "rn-stop", h); v = h.render(); await click(v, "rn-stop-cancel", h); v = h.render();
  assert.equal(byId(v, "rn-confirm"), null); assert.ok(byId(v, "rn-stop")); assert.equal(h.calls.filter((c) => c[0] === "--stop").length, 0);
  assert.deepEqual(h.errors.map(String), []); h.m.close();
  const o = managed({ list: () => ({ ok: true, sessions: [running({ kind: "orphan" })] }) });
  o.m.init({}, o.cx); await ticks(40);
  v = o.render(); await click(v, "rn-stop-orphan", o); v = o.render(); await click(v, "rn-stop-confirm", o); await ticks(40);
  assert.deepEqual(o.calls.filter((c) => c[0] === "--stop").at(-1).at(-1), "--orphan"); assert.equal(o.m.acting, null);
  assert.deepEqual(o.errors.map(String), []); o.m.close();
});

test("M5.3.3: two panels on the same session: each has its own action state; a Stop in one shows as Stopped in the other, which never sends one", async () => {
  let state = "ready";
  const list = () => ({ ok: true, sessions: [state === "ready" ? running() : stopped()] });
  const a = managed({ list, stop: () => { state = "stopped"; return { ok: true }; } });
  const b = managed({ list, stop: () => { state = "stopped"; return { ok: true }; } });
  a.m.init({}, a.cx); b.m.init({}, b.cx); await ticks(40);
  assert.ok(byId(a.render(), "rn-stop")); assert.ok(byId(b.render(), "rn-stop"));
  let v = a.render(); await click(v, "rn-stop", a); v = a.render(); await click(v, "rn-stop-confirm", a); await ticks(40);
  assert.equal(b.m.acting, null, "the other panel is not busy");
  await b.step(); // the other panel's next poll
  const w = b.render();
  assert.equal(textOf(byId(w, "rn-managed-state")), "Stopped"); assert.equal(byId(w, "rn-stop"), null);
  assert.equal(b.calls.filter((c) => c[0] === "--stop").length, 0); assert.equal(a.calls.filter((c) => c[0] === "--stop").length, 1);
  assert.deepEqual([...a.errors, ...b.errors].map(String), []); a.m.close(); b.m.close();
});

// --- M5.4: the iOS section of the panel ------------------------------------------------------------------
const IOS17 = "B1B1B1B1-1111-4222-8333-555555555555", BUSYU = "A0A0A0A0-1111-4222-8333-444444444444";
const IOSBASE = "/Users/me/.config/herdr-app/mods/react-native-runs/ios";
function iosStatus(args, { native = "ready", ops = [], built = null, app = null } = {}) {
  const udid = args.includes("--udid") ? args[args.indexOf("--udid") + 1] : null;
  return { ok: true, project: { dir: P, name: "app", runtime: "expo-dev-client" },
    native: { state: native, why: native === "pods-needed" ? "CocoaPods were never installed" : null, workspace: native === "ready" ? `${P}/ios/app.xcworkspace` : null, scheme: "app", bundleId: "dev.x.app", devScheme: "exp+app" },
    plans: {
      prebuild: native === "absent" ? { op: "prebuild", command: "/usr/local/bin/node /Users/me/app/node_modules/expo/bin/cli prebuild --platform ios --no-install", cwd: P, env: ["CI=1", "EXPO_OFFLINE=1", "EXPO_NO_TELEMETRY=1"], network: [] } : { ok: false, reason: "native-exists" },
      pods: native === "pods-needed" ? { op: "pods", command: "/opt/homebrew/bin/pod install", cwd: `${P}/ios`, env: ["LANG=en_US.UTF-8"], network: ["cdn.cocoapods.org (CocoaPods specs)"] } : { ok: false, reason: "pods-not-needed" },
      build: native === "ready" && udid ? { op: "build", command: `xcodebuild -workspace ${P}/ios/app.xcworkspace -scheme app -configuration Debug -sdk iphonesimulator -destination id=${udid} CODE_SIGNING_ALLOWED=NO build`, cwd: `${P}/ios`, env: [], network: [] } : { ok: false, reason: "no-simulator" },
    }, o1: true, simError: null, ops, built: udid ? built : null, app: udid ? app : null,
    simulators: [{ udid: BUSYU, name: "iPhone 17 Pro", runtime: "iOS 26.2", state: "Booted", protected: true, why: "used by a running Flutter session: Herdr does not touch it" },
      { udid: IOS17, name: "iPhone 17", runtime: "iOS 26.2", state: "Booted", protected: false, why: null }] };
}
const READY_METRO = { sid: "a1b2c3d4", project: P, alive: true, kind: "running", phase: "ready", host: "localhost", port: 8082, metroPids: [11] };
function iosPanel({ ios = (a) => (a[0] === "--status" ? iosStatus(a) : { ok: true }), list = () => ({ ok: true, sessions: [] }), panesImpl = null, files = {} } = {}) {
  const calls = [], icalls = [];
  const h = panel({ files, panesImpl, supImpl: (a) => { calls.push(a); return a[0] === "--list" ? list() : a[0] === "--plan" ? { ok: false, reason: "external-compatible" } : { ok: false }; },
    iosImpl: (a) => { icalls.push(a); return ios(a); }, execImpl: async (cmd) => (cmd === "/usr/sbin/lsof" ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" }) });
  clickWith = h;
  return { ...h, calls, icalls, starts: () => icalls.filter((a) => a[0] !== "--status") };
}

test("panel iOS (M5.4): simulators by UDID; the protected one cannot be chosen; Build only after a choice, confirmed, one --start for that UDID", async () => {
  const { m, cx, icalls, starts, render, errors } = iosPanel();
  m.init({}, cx); await ticks(60);
  let v = render();
  assert.ok(byId(v, `rn-sim-pick-${IOS17}`).click, "iPhone 17 can be chosen");
  assert.equal(byId(v, `rn-sim-pick-${BUSYU}`).click, null, "the protected simulator has no action");
  assert.match(textOf(v), /used by a running Flutter session/); assert.match(textOf(v), /never chooses one by its name/);
  assert.equal(byId(v, "rn-ios-build"), null, "no Build before a simulator is chosen");
  await click(v, `rn-sim-pick-${IOS17}`);
  assert.deepEqual(JSON.parse(JSON.stringify(icalls.at(-1).slice(0, 7))), ["--status", "--base", IOSBASE, "--project", P, "--udid", IOS17]);
  v = render();
  await click(v, "rn-ios-build");
  assert.equal(starts().length, 0, "Build asks first");
  v = render();
  assert.match(textOf(byId(v, "rn-ios-confirm")), /xcodebuild .* -destination id=B1B1B1B1-1111-4222-8333-555555555555/);
  assert.match(textOf(byId(v, "rn-ios-confirm")), /Runs the project's build scripts/);
  assert.equal(count(v, "rn-ios-build"), 0, "no second Build while it asks");
  await click(v, "rn-ios-confirm-go"); await ticks(40);
  const s = starts();
  assert.equal(s.length, 1);
  assert.deepEqual([s[0][0], s[0][1], s[0][2], s[0][3], s[0][4], s[0][5], s[0][6]], ["--start", "--op", "build", "--base", IOSBASE, "--project", P]);
  assert.equal(s[0][s[0].indexOf("--udid") + 1], IOS17); assert.match(s[0][s[0].indexOf("--sid") + 1], /^[0-9a-f]{8}$/);
  assert.equal(m.iosActing, null); assert.deepEqual(errors, []);
  m.close();
});

test("panel iOS: Prebuild and Install Pods say what they run first; Cancel sends nothing", async () => {
  let native = "absent";
  const { m, cx, starts, render, errors } = iosPanel({ ios: (a) => (a[0] === "--status" ? iosStatus(a, { native }) : { ok: true }) });
  m.init({}, cx); await ticks(60);
  let v = render();
  assert.equal(byId(v, "rn-ios-pods"), null);
  await click(v, "rn-ios-prebuild"); v = render();
  const c = textOf(byId(v, "rn-ios-confirm"));
  assert.match(c, /prebuild --platform ios --no-install/); assert.match(c, /CI=1 EXPO_OFFLINE=1/); assert.match(c, /never --clean/);
  await click(v, "rn-ios-confirm-cancel"); v = render();
  assert.equal(byId(v, "rn-ios-confirm"), null); assert.equal(starts().length, 0);
  await click(v, "rn-ios-prebuild"); await click(render(), "rn-ios-confirm-go");
  assert.deepEqual(starts().map((a) => a[2]).join(), "prebuild");
  native = "pods-needed"; m.iosAt = 0; await m.refresh(m.cx ?? cx); await ticks(20);
  v = render();
  assert.equal(byId(v, "rn-ios-prebuild"), null);
  await click(v, "rn-ios-pods"); v = render();
  assert.match(textOf(byId(v, "rn-ios-confirm")), /pod install.*cdn\.cocoapods\.org/s);
  await click(v, "rn-ios-confirm-go");
  assert.deepEqual(starts().map((a) => a[2]).join(), "prebuild,pods");
  assert.ok(starts().every((a) => a.includes("--pod") && a[a.indexOf("--pod") + 1] === "/opt/homebrew/bin/pod"));
  assert.deepEqual(errors, []);
  m.close();
});

test("panel iOS: while an operation runs only its Cancel is offered (once); status is polled every cycle then, and not when idle", async () => {
  let running = true;
  const op = () => ({ sid: "0a0b0c0d", op: "build", udid: IOS17, phase: running ? "running" : "succeeded", kind: running ? "running" : "finished", alive: running, startedAt: 1, endedAt: running ? null : 2, step: "CompileC x.o", diag: [], seq: 4 });
  const { m, cx, icalls, starts, render, step } = iosPanel({ ios: (a) => (a[0] === "--status" ? iosStatus(a, { ops: [op()] }) : { ok: true }) });
  m.init({}, cx); await ticks(60);
  await click(render(), `rn-sim-pick-${IOS17}`);
  let v = render();
  for (const id of ["rn-ios-prebuild", "rn-ios-pods", "rn-ios-build", "rn-ios-run"]) assert.equal(byId(v, id), null, id);
  assert.equal(count(v, "rn-ios-cancel"), 1);
  assert.match(textOf(v), /Build running…/); assert.match(textOf(v), /CompileC x\.o/);
  const n0 = icalls.filter((a) => a[0] === "--status").length;
  await step(); await step();
  assert.equal(icalls.filter((a) => a[0] === "--status").length, n0 + 2, "every cycle while it runs");
  await click(render(), "rn-ios-cancel");
  assert.deepEqual(JSON.parse(JSON.stringify(starts().at(-1))), ["--cancel", "--base", IOSBASE, "--sid", "0a0b0c0d"]);
  running = false; m.iosAt = 0; await step();
  const n1 = icalls.filter((a) => a[0] === "--status").length;
  await step(); await step(); await step();
  assert.equal(icalls.filter((a) => a[0] === "--status").length, n1, "idle: not every cycle (bounded)");
  v = render();
  assert.match(textOf(v), /Last operation.*Build · succeeded/);
  m.close();
});

test("panel iOS: Install and Run needs the built app, a booted simulator and the managed Metro ready; it never starts Metro; Stop App is confirmed and stops only the app", async () => {
  let metro = [], app = { installed: true, pid: null, known: true };
  const built = { path: "/x/app.app", bundleId: "dev.x.app", sid: "0a0b0c0d", at: 1 };
  const { m, cx, calls, starts, render, errors } = iosPanel({ list: () => ({ ok: true, sessions: metro }), ios: (a) => (a[0] === "--status" ? iosStatus(a, { built, app }) : a[0] === "--open" ? { ok: true, pid: 4321, url: "exp+app://x", metro: "[::1]:8082" } : { ok: true }) });
  m.init({}, cx); await ticks(60);
  await click(render(), `rn-sim-pick-${IOS17}`);
  let v = render();
  assert.equal(byId(v, "rn-ios-run"), null, "no managed Metro: no Install and Run");
  assert.match(textOf(v), /Install and Run never starts one/);
  metro = [READY_METRO]; await m.refresh(cx); await ticks(20);
  v = render();
  await click(v, "rn-ios-run"); await ticks(40);
  const s = starts();
  assert.equal(s.map((a) => a[0]).join(), "--install,--open");
  assert.equal(s[1][s[1].indexOf("--port") + 1], "8082", "the managed Metro's port"); assert.equal(s[1][s[1].indexOf("--udid") + 1], IOS17);
  assert.equal(calls.filter((c) => c[0] === "--launch").length, 0, "no Metro started");
  assert.match(textOf(render()), /Opened on iPhone 17 \(pid 4321\), pointed at Metro \[::1\]:8082/);
  app = { installed: true, pid: 4321, known: true }; m.iosAt = 0; await m.refresh(cx); await ticks(20);
  v = render();
  assert.match(textOf(v), /running · pid 4321/);
  await click(v, "rn-ios-stop");
  assert.equal(starts().length, 2, "Stop App asks first");
  v = render();
  assert.match(textOf(byId(v, "rn-ios-confirm")), /Metro, the simulator and its screen in Devices keep running/);
  await click(v, "rn-ios-confirm-go");
  assert.equal(starts().at(-1)[0], "--stop-app"); assert.equal(starts().at(-1)[starts().at(-1).indexOf("--udid") + 1], IOS17);
  assert.equal(calls.filter((c) => c[0] === "--stop").length, 0, "Metro is not stopped");
  assert.deepEqual(errors, []);
  m.close();
});

test("panel iOS: a failure or an exception is shown and the busy state always clears; expiring contexts are never used late", async () => {
  let mode = "refuse";
  const { m, cx, render, errors, prepare, actx } = iosPanel({ ios: (a) => { if (a[0] === "--status") return iosStatus(a); if (mode === "throw") throw new Error("exec broke"); return { ok: false, reason: "busy", detail: "build 0a0b0c0d is already running for this project" }; } });
  m.init({}, cx); await ticks(60);
  await click(render(), `rn-sim-pick-${IOS17}`);
  await click(render(), "rn-ios-build"); await click(render(), "rn-ios-confirm-go");
  assert.equal(m.iosActing, null);
  assert.match(textOf(render()), /Build: Not started: build 0a0b0c0d is already running/);
  mode = "throw";
  await click(render(), "rn-ios-build"); await click(render(), "rn-ios-confirm-go");
  assert.equal(m.iosActing, null); assert.ok(byId(render(), "rn-ios-build"), "Build is offered again");
  const a = actx(); a.failNotify = 1; prepare(a);
  await click(render(), "rn-ios-build"); await click(render(), "rn-ios-confirm-go");
  assert.equal(m.iosActing, null);
  assert.match(textOf(render()), /The panel could not complete this action: Build was not sent/);
  assert.ok(errors.every((e) => !/stale context/.test(e.message)), errors.map((e) => e.message).join());
  m.close();
});

test("panel iOS: Show screen opens a plain Devices beside this panel (never follow mode), or focuses the one this tab has", async () => {
  const a = iosPanel();
  a.m.init({}, a.cx); await ticks(60);
  await click(a.render(), "rn-ios-screen");
  assert.deepEqual(JSON.parse(JSON.stringify(a.commands)), [["pane.split", { direction: "right", pane: "p1", mod: "devices", props: {} }]]);
  a.m.close();
  const b = iosPanel({ panesImpl: () => [{ pane: "p1", terminal: "x1", tab: "t1", cwd: P, mod: "react-native" }, { pane: "d9", tab: "t1", mod: "devices" }] });
  b.m.init({}, b.cx); await ticks(60);
  await click(b.render(), "rn-ios-screen");
  assert.deepEqual(JSON.parse(JSON.stringify(b.commands)), [["pane.focus", { pane: "d9" }]]);
  b.m.close();
});
