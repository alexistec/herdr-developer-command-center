// Flutter workspace mode (M4.4.2): the panel with props {workspace: true}. Synthetic Herdr data,
// synthetic projects (a fake $HOME) and simulated sessions: nothing real is started or read.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as discover from "../mods/flutter/discover.mjs";
import * as protocol from "../mods/flutter/protocol.mjs";
import * as context from "../mods/flutter/context.mjs";
import * as mobile from "../mods/flutter/mobile.mjs";
import * as launcher from "../mods/flutter/launcher.mjs";

const L = new URL("../mods/flutter/", import.meta.url).pathname;

// --- a fake UI: every element records its id, children and handlers ---------------------------------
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
      if (k === "on_size_change") return (f) => { n.size = f; return p; };
      return () => p;
    } });
    return p;
  };
  const v_virtual_list = (id, count, _size, _key, render) => { const p = make(); p.id(id); p.node.count = count; p.children(render({ start: Math.max(0, count - 40), end: count }, {})); return p; };
  const handle = { scroll_to_bottom() {}, offset: () => ({ x: 0, y: 0 }), content_size: () => ({ width: 0, height: 0 }), viewport_size: () => ({ width: 0, height: 0 }) };
  return {
    div: make, h_flex: make, v_flex: make, v_virtual_list, theme: () => new Proxy({}, { get: (_t, k) => String(k) }),
    VirtualListScrollHandle: { new: () => handle },
    InputState: { new: () => ({ on() {}, value: () => "" }) }, Input: { new: () => make() },
  };
}
const nodes = (p) => { const out = []; const walk = (x) => { if (x?.node) { out.push(x.node); x.node.kids.forEach(walk); } }; walk(p); return out; };
const byId = (p, id) => nodes(p).find((n) => n.id === id) ?? null;
const textOf = (p) => { const out = []; const walk = (x) => { if (typeof x === "string") out.push(x); else if (x?.node) x.node.kids.forEach(walk); else if (Array.isArray(x?.kids)) x.kids.forEach(walk); }; walk(p); return out.join(" | "); };

// A cx whose spawned work can be awaited.
function makeCx() {
  const jobs = [];
  const cx = { notifies: 0, notify() { cx.notifies++; }, stop_propagation() {}, sleep: () => new Promise(() => {}), spawn(f) { const j = Promise.resolve().then(() => f(cx)); jobs.push(j); return j; },
    async flush() { for (let i = 0; i < 20 && jobs.length; i++) await Promise.all(jobs.splice(0)); } };
  return cx;
}

const ticks = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const SIM = { id: "SIM-1", name: "iPhone 17 Pro", platform: "ios", kind: "simulator" };
const SIM2 = { id: "SIM-2", name: "iPhone Air", platform: "ios", kind: "simulator" };
const EMU = { id: "emulator-5554", name: "Pixel 9", platform: "android", kind: "emulator" };
const SDK = { dir: "/H/develop/flutter", version: "3.41.1", dart: "3.11.0", how: "usual place" };

/** The panel as Herdr would load it: `herdr` is a plain object the test changes as it goes. */
function wsPanel({ props = { workspace: true }, store = {}, herdr = {}, files = {} } = {}) {
  const log = { exec: [] };
  const hd = { focused: () => null, panes: () => [], spaces: () => [], settings: () => ({ zoom: 1 }), sharedStore: {}, ...herdr };
  const h = {
    View: class {}, ...fakeUi(), localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    appHome: () => "/H/.config/herdr-app", home: () => "/H", checking: () => true, nextCommand: () => new Promise(() => {}), pickFolder: async () => null,
    readTextFile: async (p) => files[p] ?? null,
    exec: async (cmd, args) => {
      log.exec.push([cmd, ...args]);
      if (args?.[0]?.endsWith("flutterctl.mjs")) return { code: 0, stdout: JSON.stringify({ ok: true, op: args[1], session: args[3], result: { ms: 90, message: "Reloaded 3 of 9 libraries" } }) + "\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    readdir: async () => [], unlink: async () => {}, rmdir: async () => {},
    ...discover, SID: protocol.SID, normalize: protocol.normalize, BUILD_PHASES: protocol.BUILD_PHASES,
    props: () => props, focused: () => hd.focused(), panes: () => hd.panes(), spaces: () => hd.spaces(), settings: () => hd.settings(),
    resolveContext: context.resolveContext, herdrIo: context.herdrIo,
    shared: (k) => hd.sharedStore[k] ?? null, setShared: (k, v) => { hd.sharedStore[k] = v; return null; }, ...mobile, identifyPane: mobile.identify, MOBILE_V: mobile.V, ...launcher, run: () => null, closeOverlay: () => null,
  };
  const src = readFileSync(join(L, "main.js"), "utf8").replace(/^import [\s\S]*?;$/gm, "").replace("export default class ", "const Mod = class ").replace(/^export /gm, "");
  const { Mod } = runInNewContext(`${src};\n({ Mod })`, h, { filename: "main.js" });
  const m = new Mod();
  m.init({}, makeCx());
  // Ready as after discovery: tools, SDK and devices known; no real tool runs.
  m.tools = { node: "/n/node", simctl: "/x/simctl", adb: "/x/adb", uid: 501, shell: "/bin/zsh" };
  m.sdk = SDK; m.sdkBusy = false; m.devices = [SIM, SIM2, EMU];
  m.discoverSdk = async () => {}; // the SDK is not looked for again in these tests
  return { m, log, hd, store };
}

/** A Herdr with one space "s1" (folder), tab "t1" holding this Flutter pane "p1" and terminals. */
function oneSpace(folder, terminals = [], { space = "s1", tab = "t1", pane = "p1", focusTerminal = 0 } = {}) {
  const ps = [{ pane, terminal: null, mod: "flutter", tab, cwd: null }, ...terminals.map((cwd, i) => ({ pane: `${tab}-term${i}`, terminal: `${tab}-t${i}`, tab, cwd }))];
  return {
    spaces: () => [{ id: space, folder, active: true, tabs: [{ id: tab }] }],
    panes: () => ps,
    focused: () => ({ space, tab, pane, terminal: null, cwd: null }),
    focusTerm: () => ({ space, tab, pane: ps[1 + focusTerminal].pane, terminal: ps[1 + focusTerminal].terminal, cwd: ps[1 + focusTerminal].cwd }),
  };
}

// A fake $HOME with Flutter apps, packages and repositories (as in the M4.4.1 tests).
function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "fws-")));
  const p = (r) => join(home, r);
  const put = (r, text) => { mkdirSync(join(p(r), ".."), { recursive: true }); writeFileSync(p(r), text); };
  const app = (r, name) => { put(`${r}/pubspec.yaml`, `name: ${name}\ndependencies:\n  flutter:\n    sdk: flutter\n`); put(`${r}/lib/main.dart`, "void main() {}\n"); mkdirSync(p(`${r}/ios`), { recursive: true }); mkdirSync(p(`${r}/android`), { recursive: true }); return p(r); };
  const git = (r) => { mkdirSync(p(`${r}/.git`), { recursive: true }); return p(r); };
  return { home, p, app, git, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

const ses = (sid, project, dev, { phase = "running", supervisor = true, counts = { errors: 0, warnings: 0 } } = {}) =>
  ({ sid, st: { sid, project, projectName: project.split("/").pop(), device: dev.id, deviceName: dev.name, phase, startedAt: 1, counts }, supervisor, flutter: supervisor, managedBy: "launchd", responsive: true });

/** Sessions known by flutterctl list, then one resolution. */
async function settle(m, cx, sessions) {
  if (sessions) { m.sessions = sessions; m.listedOk = true; m.listError = null; }
  m.render(cx); await cx.flush();
  return m.render(cx);
}

// --- tests ----------------------------------------------------------------------------------------------

test("legacy panel: without the prop nothing of the workspace runs; it shows the newest session and obeys commands", async () => {
  const { m, log } = wsPanel({ props: {} });
  assert.equal(m.ws, false);
  let resolved = 0; m.resolver = async () => { resolved++; return {}; };
  const cx = makeCx();
  m.adopt([ses("aaaa0001", "/P/app", SIM)]);
  assert.equal(m.shown, "aaaa0001", "the classic panel shows the newest running session");
  const view = m.render(cx); await cx.flush();
  assert.ok(byId(view, "flutter-root"), "the classic tree"); assert.equal(byId(view, "flutter-ws"), null);
  assert.equal(resolved, 0, "the resolver is never asked");
  m.command("reload", cx); await cx.flush();
  assert.ok(log.exec.some((c) => c.includes("reload") && c.includes("aaaa0001")), "flutter.reload still acts in the classic panel");
});

test("activation: props {workspace: true} draws the workspace, never the classic root scan", async () => {
  const w = world();
  try {
    const app = w.app("sample-app", "sample_app");
    const sp = oneSpace(app, [join(app, "lib")]);
    const { m } = wsPanel({ herdr: sp });
    let scanned = 0; m.discoverProjects = async () => { scanned++; };
    m.io = context.nodeIo(fsp); m.home = w.home;
    const cx = makeCx();
    const v = await settle(m, cx, []);
    assert.ok(byId(v, "flutter-ws")); assert.equal(byId(v, "flutter-root"), null);
    assert.equal(scanned, 0);
    assert.deepEqual({ ...m.wsId }, { status: "ok", tab: "t1", pane: "p1", space: "s1" });
    assert.equal(m.project.dir, app); assert.equal(m.ctx.reason, "terminals-in-app");
    assert.match(textOf(v), /📱 sample_app/); assert.match(textOf(v), /this space's terminals are in this app/);
    assert.ok(byId(v, "ws-prepare"), "no session: Prepare"); assert.ok(byId(v, "ws-run"));
    assert.equal(byId(v, "ws-apps"), null, "an unambiguous app hides the list");
  } finally { w.cleanup(); }
});

test("context integration: a collection folder is not scanned; an ambiguous repository lists its apps; inaccessible and missing paths are reported", async () => {
  const w = world();
  try {
    mkdirSync(w.p("Desktop/Projects"), { recursive: true });
    const a = w.app("Desktop/Projects/one", "one"); w.app("Desktop/Projects/two", "two");
    // Collection: the space folder holds many projects, no terminal inside one.
    let { m } = wsPanel({ herdr: oneSpace(w.p("Desktop/Projects")) });
    m.io = context.nodeIo(fsp); m.home = w.home;
    let cx = makeCx(); let v = await settle(m, cx, []);
    assert.equal(m.ctx.reason, "collection-not-scanned"); assert.equal(m.ctx.diagnostics.dirs, 0);
    assert.match(textOf(v), /holds many projects/); assert.ok(byId(v, "ws-folder"), "Folder… is offered");
    assert.equal(m.project, null); assert.ok(m.blocked(), "nothing can Run");
    // A repository with two apps: the list, then a person's choice.
    w.git("repo"); const x = w.app("repo/apps/x", "x"), y = w.app("repo/apps/y", "y");
    ({ m } = wsPanel({ herdr: oneSpace(w.p("repo")) })); m.io = context.nodeIo(fsp); m.home = w.home;
    cx = makeCx(); v = await settle(m, cx, []);
    assert.equal(m.ctx.status, "choose"); assert.ok(byId(v, `ws-app-${x}`) && byId(v, `ws-app-${y}`));
    byId(v, `ws-app-${y}`).click(null, cx); v = await settle(m, cx);
    assert.equal(m.project.dir, y); assert.equal(m.ctx.reason, "chosen");
    // Gone and unreadable paths: said, nothing crashes.
    const gone = w.p("repo/apps/old");
    ({ m } = wsPanel({ herdr: oneSpace(a, [gone]) })); m.io = context.nodeIo(fsp); m.home = w.home;
    cx = makeCx(); v = await settle(m, cx, []);
    assert.equal(m.project.dir, a); assert.match(textOf(v), /Gone or moved/);
    const io = { ...context.nodeIo(fsp), list: async (d) => (d === a ? undefined : context.nodeIo(fsp).list(d)), readText: async (f) => (f.startsWith(a) ? undefined : context.nodeIo(fsp).readText(f)) };
    ({ m } = wsPanel({ herdr: oneSpace(a, [join(a, "lib")]) })); m.io = io; m.home = w.home;
    cx = makeCx(); v = await settle(m, cx, []);
    assert.match(textOf(v), /Not readable/); assert.equal(m.project, null);
  } finally { w.cleanup(); }
});

test("automatic association: a live session of this app and device is attached; another app's session never is", async () => {
  const w = world();
  try {
    const app = w.app("sample-app", "sample_app"), other = w.app("other", "other");
    const { m } = wsPanel({ herdr: oneSpace(app, [join(app, "lib")]) });
    m.io = context.nodeIo(fsp); m.home = w.home;
    const cx = makeCx();
    // Only an unrelated session: Prepare, the other session reported, never attached.
    m.adopt([ses("bbbb0002", other, SIM2)]);
    assert.equal(m.shown, null, "the sessions as read: the newest is not shown in a workspace");
    let v = await settle(m, cx, [ses("bbbb0002", other, SIM2)]);
    assert.equal(m.attached, null); assert.equal(m.shown, null, "the newest session is not taken (the classic panel would)");
    assert.ok(byId(v, "ws-prepare")); assert.match(textOf(v), /1 other session\(s\)/);
    // Its session appears: attached, Develop, every control naming it.
    v = await settle(m, cx, [ses("bbbb0002", other, SIM2), ses("aaaa0001", app, SIM)]);
    assert.deepEqual({ ...m.attached }, { sid: "aaaa0001", project: app, device: "SIM-1" });
    assert.equal(m.shown, "aaaa0001"); assert.equal(m.device.id, "SIM-1");
    assert.ok(byId(v, "ws-develop")); assert.equal(byId(v, "ws-apps"), null, "no project list while developing");
    assert.match(textOf(byId(v, "ws-status")), /iPhone 17 Pro · aaaa0001 · supervisor ok · launchd/);
    assert.ok(byId(v, "ws-reload") && byId(v, "ws-restart") && byId(v, "ws-stop"));
    assert.equal(byId(v, "ws-run"), null, "no Run beside an attached session: never a duplicate");
    // Alive unknown (flutterctl list not answered yet): nothing is attached.
    const { m: m2 } = wsPanel({ herdr: oneSpace(app, [join(app, "lib")]) }); m2.io = context.nodeIo(fsp); m2.home = w.home;
    m2.sessions = [ses("aaaa0001", app, SIM)]; m2.listedOk = false;
    const cx2 = makeCx(); m2.render(cx2); await cx2.flush();
    assert.equal(m2.attached, null);
  } finally { w.cleanup(); }
});

test("ambiguous sessions: several devices run the app → a person chooses; the choice attaches that one", async () => {
  const w = world();
  try {
    const app = w.app("sample-app", "sample_app");
    const { m, store } = wsPanel({ herdr: oneSpace(app, [join(app, "lib")]) });
    m.io = context.nodeIo(fsp); m.home = w.home;
    const cx = makeCx();
    let v = await settle(m, cx, [ses("aaaa0001", app, SIM), ses("cccc0003", app, SIM2)]);
    assert.equal(m.attached, null); assert.equal(m.ctx.session.status, "choose");
    assert.ok(byId(v, "ws-session-choice")); assert.ok(byId(v, "ws-ses-cccc0003"));
    byId(v, "ws-ses-cccc0003").click(null, cx); v = await settle(m, cx);
    assert.equal(m.attached.sid, "cccc0003"); assert.equal(m.device.id, "SIM-2");
    assert.equal(JSON.parse(store["flutter.workspace"]).s1.device, "SIM-2", "the explicit device is remembered for this space");
    // Another device chosen while the app runs elsewhere: Prepare, offering both Run here and Attach.
    byId(v, "ws-settings-toggle").click(null, cx); v = m.render(cx);
    m.choose({ device: "emulator-5554" }, cx); v = await settle(m, cx);
    assert.equal(m.attached, null); assert.equal(m.ctx.session.status, "other-device");
    assert.match(textOf(v), /running on another device/);
  } finally { w.cleanup(); }
});

test("stale discovery: a late answer never replaces a newer choice", async () => {
  const { m, hd } = wsPanel({ herdr: oneSpace("/H/repo", ["/H/repo/a"]) });
  const calls = [];
  m.resolver = (input) => new Promise((resolve) => calls.push({ input, resolve }));
  const cx = makeCx();
  m.sessions = []; m.listedOk = true;
  m.render(cx); await Promise.resolve();
  assert.equal(calls.length, 1);
  m.choose({ project: "/H/repo/b" }, cx); await Promise.resolve(); await Promise.resolve();
  assert.equal(calls.length, 2); assert.equal(calls[1].input.project, "/H/repo/b");
  const res = (dir, reason) => ({ status: "selected", reason, project: { dir, name: dir.split("/").pop(), label: dir.split("/").pop(), platforms: ["ios"], targets: ["lib/main.dart"] }, candidates: [], session: { status: "none", options: [] }, device: { id: null }, diagnostics: {} });
  calls[1].resolve(res("/H/repo/b", "chosen")); await ticks();
  assert.equal(m.project.dir, "/H/repo/b");
  calls[0].resolve(res("/H/repo/a", "terminals-in-app")); await cx.flush();
  assert.equal(m.project.dir, "/H/repo/b", "the older answer is dropped"); assert.equal(m.ctx.reason, "chosen");
  // The same question is not asked again on every render.
  m.render(cx); m.render(cx); await Promise.resolve();
  assert.equal(calls.length, 2);
  // A new terminal folder is a new question.
  hd.panes = oneSpace("/H/repo", ["/H/repo/c"]).panes; m.render(cx); await Promise.resolve(); await Promise.resolve();
  assert.equal(calls.length, 3); assert.deepEqual([...calls[2].input.terminalCwds], ["/H/repo/c"]);
});

test("independent workspaces: identity, memory and commands stay per space and per copy", async () => {
  const store = {};
  const a = wsPanel({ store, herdr: oneSpace("/H/a", [], { space: "s1", tab: "t1", pane: "p1" }) });
  const b = wsPanel({ store, herdr: oneSpace("/H/b", [], { space: "s2", tab: "t2", pane: "p2" }) });
  for (const x of [a, b]) x.m.resolver = async () => ({ status: "none", reason: "no-app-found", project: null, candidates: [], session: { status: "none", options: [] }, device: { id: null }, diagnostics: {} });
  const cx = makeCx();
  a.m.render(cx); b.m.render(cx); await cx.flush();
  assert.equal(a.m.wsId.space, "s1"); assert.equal(b.m.wsId.space, "s2");
  a.m.choose({ project: "/H/a/app", device: "SIM-1" }, cx); b.m.choose({ device: "emulator-5554" }, cx); await cx.flush();
  const mem = JSON.parse(store["flutter.workspace"]);
  assert.equal(mem.s1.project, "/H/a/app"); assert.equal(mem.s1.device, "SIM-1");
  assert.equal(mem.s2.device, "emulator-5554"); assert.equal(mem.s2.project, undefined);
  // A copy that cannot tell its space: unlinked, nothing remembered or read, until Link here.
  const lost = wsPanel({ store, herdr: { focused: () => null } });
  let asked = null; lost.m.resolver = async (input) => { asked = input; return { status: "none", reason: "no-sources", project: null, candidates: [], session: { status: "none", options: [] }, device: { id: null }, diagnostics: {} }; };
  const v = lost.m.render(cx); await cx.flush();
  assert.equal(lost.m.wsId.status, "unlinked"); assert.ok(byId(v, "ws-link"));
  assert.equal(asked.space, null); assert.equal(asked.remembered, null);
  lost.m.choose({ device: "SIM-2" }, cx);
  assert.deepEqual(Object.keys(JSON.parse(store["flutter.workspace"])).sort(), ["s1", "s2"], "an unlinked copy writes no memory");
  // Commands by name reach every copy: a workspace never acts on a session through them.
  a.m.sessions = [ses("aaaa0001", "/H/a/app", SIM)]; a.m.attached = { sid: "aaaa0001", project: "/H/a/app", device: "SIM-1" }; a.m.shown = "aaaa0001";
  a.m.command("reload", cx); a.m.command("restart", cx); await cx.flush();
  assert.equal(a.log.exec.filter((c) => c[1]?.endsWith("flutterctl.mjs")).length, 0);
  // Memory is bounded.
  for (let i = 0; i < 70; i++) { a.m.wsId = { status: "ok", space: `x${i}`, tab: "t", pane: "p" }; a.m.remember({ device: "SIM-1" }); }
  assert.ok(Object.keys(JSON.parse(store["flutter.workspace"])).length <= 50);
});

test("responsive: breakpoints use logical px (window px / zoom); short panels show a shorter preview; long names are clipped", async () => {
  const long = "a_really_long_flutter_application_name_for_the_workspace_header_that_will_not_fit";
  const { m, hd } = wsPanel({ herdr: oneSpace("/H/x", []) });
  m.resolver = async () => ({ status: "selected", reason: "single-candidate", project: { dir: `/H/x/${long}`, name: long, label: long, platforms: ["ios"], targets: ["lib/main.dart"] }, candidates: [], session: { status: "attach", match: { session: "aaaa0001", project: `/H/x/${long}`, device: "SIM-1", deviceName: SIM.name } }, device: { id: "SIM-1", source: "session" }, diagnostics: {} });
  m.sessions = [ses("aaaa0001", `/H/x/${long}`, SIM)]; m.listedOk = true;
  for (let i = 1; i <= 12; i++) m.absorb("aaaa0001", { entries: [{ seq: i, t: i, kind: "app", source: "app", text: `line ${i}` }] });
  const cx = makeCx();
  let v = m.render(cx); await cx.flush(); v = m.render(cx);
  assert.ok(byId(v, "ws-develop"));
  const rows = (v) => nodes({ node: byId(v, "ws-preview") }).filter((n) => /^ws-p-/.test(n.id ?? "")).map((n) => n.id);
  assert.deepEqual(rows(v), ["ws-p-7", "ws-p-8", "ws-p-9", "ws-p-10", "ws-p-11", "ws-p-12"], "six newest lines");
  // 700 x 300 window px at zoom 1: short → three lines.
  byId(v, "flutter-ws").size({ width: 700, height: 300 }, cx); v = m.render(cx);
  assert.equal(rows(v).length, 3); assert.equal(m.layoutOf().narrow, false);
  // 700 px at zoom 2 is 350 logical px: narrow.
  hd.settings = () => ({ zoom: 2 }); byId(v, "flutter-ws").size({ width: 700, height: 900 }, cx); v = m.render(cx);
  assert.equal(m.layoutOf().narrow, true); assert.equal(m.layoutOf().short, false); assert.equal(rows(v).length, 6);
  assert.match(textOf(byId(v, "ws-head")), new RegExp(long), "the name is drawn whole and clipped by the element");
  // States: building, stopped (Prepare again), unavailable (its supervisor gone).
  m.sessions[0].st.phase = "building"; m.sessions[0].st.progress = { message: "Xcode build" }; v = m.render(cx);
  assert.match(textOf(byId(v, "ws-status")), /Building · Xcode build/);
  assert.ok(nodes(v).some((n) => n.id === "ws-reload"));
  m.sessions[0].supervisor = false; v = m.render(cx);
  assert.match(textOf(byId(v, "ws-status")), /supervisor gone/);
});

test("logs: the preview expands into the M4.2a log (same buffer, same filters); the counters open it filtered", async () => {
  const { m } = wsPanel({ herdr: oneSpace("/H/x", []) });
  m.resolver = async () => ({ status: "selected", reason: "single-candidate", project: { dir: "/H/x/app", name: "app", label: "app", platforms: ["ios"], targets: ["lib/main.dart"] }, candidates: [], session: { status: "attach", match: { session: "aaaa0001", project: "/H/x/app", device: "SIM-1" } }, device: { id: "SIM-1", source: "session" }, diagnostics: {} });
  m.sessions = [ses("aaaa0001", "/H/x/app", SIM, { counts: { errors: 1, warnings: 2 } })]; m.listedOk = true;
  m.absorb("aaaa0001", { entries: [{ seq: 1, t: 1, kind: "app", source: "app", text: "hello" }, { seq: 2, t: 2, kind: "error", source: "app", level: "error", text: "boom" }, { seq: 3, t: 3, kind: "warning", source: "flutter-tool", level: "warning", text: "careful" }] });
  const cx = makeCx();
  let v = m.render(cx); await cx.flush(); v = m.render(cx);
  assert.match(textOf(byId(v, "ws-errors-n")), /Errors 1/); assert.match(textOf(byId(v, "ws-warnings-n")), /Warnings 2/);
  assert.equal(byId(v, "log-tools"), null, "collapsed: no full log");
  byId(v, "ws-errors-n").click(null, cx); v = m.render(cx);
  assert.ok(byId(v, "ws-logs") && byId(v, "log-tools") && byId(v, "log-list"), "the existing log, not a copy");
  assert.deepEqual([...m.lv.levels], ["error"]); assert.equal(byId(v, "log-list").count, 1);
  byId(v, "log-errors").click(null, cx); v = m.render(cx);
  assert.equal(byId(v, "log-list").count, 3, "its own filters work as in the panel");
  byId(v, "ws-logs-toggle").click(null, cx); v = m.render(cx);
  assert.equal(byId(v, "log-tools"), null); assert.ok(byId(v, "ws-preview"));
});

test("session safety: actions name the attached session and are refused when it changed; closing stops nothing", async () => {
  const files = { "/H/.config/herdr-app/mods/flutter-runs/aaaa0001/panel.key": "0123456789abcdef0123456789abcdef\n" };
  const { m, log } = wsPanel({ herdr: oneSpace("/H/x", []), files });
  m.resolver = async () => ({ status: "selected", reason: "single-candidate", project: { dir: "/H/x/app", name: "app", label: "app", platforms: ["ios"], targets: ["lib/main.dart"] }, candidates: [], session: { status: "attach", match: { session: "aaaa0001", project: "/H/x/app", device: "SIM-1" } }, device: { id: "SIM-1", source: "session" }, diagnostics: {} });
  m.sessions = [ses("aaaa0001", "/H/x/app", SIM), ses("bbbb0002", "/H/other", SIM2)]; m.listedOk = true;
  const cx = makeCx();
  let v = m.render(cx); await cx.flush(); v = m.render(cx);
  byId(v, "ws-reload").click(null, cx); await ticks();
  const ctl = () => log.exec.filter((c) => c[1]?.endsWith("flutterctl.mjs"));
  assert.deepEqual(ctl()[0].slice(2, 4), ["reload", "--session"]); assert.equal(ctl()[0][4], "aaaa0001");
  // A session that is not the attached one: refused, nothing sent.
  await m.wsAct("restart", "bbbb0002", cx);
  assert.equal(ctl().length, 1); assert.match(m.note.text, /no longer the one attached/);
  // The attached session moved to another device (should never happen): refused too.
  m.sessions[0].st.device = "SIM-2"; await m.wsAct("reload", "aaaa0001", cx);
  assert.equal(ctl().length, 1);
  m.sessions[0].st.device = "SIM-1";
  // Stop: the panel's key, for that session only.
  v = m.render(cx); byId(v, "ws-stop").click(null, cx); await ticks();
  assert.deepEqual(ctl()[1].slice(2, 5), ["stop", "--session", "aaaa0001"]); assert.ok(ctl()[1].includes("--key"));
  // Run is impossible while attached.
  m.device = SIM; m.project = { dir: "/H/x/app", name: "app", targets: ["lib/main.dart"], platforms: ["ios"] }; m.target = "lib/main.dart";
  await m.wsRun(cx);
  assert.ok(!log.exec.some((c) => c.includes("--launch")));
  // Closing the panel ends nothing.
  const before = log.exec.length; await m.close(); await cx.flush();
  assert.equal(log.exec.length, before); assert.equal(m.closed, true);
});

test("Run from the workspace: one checked launch for the resolved app and chosen device, remembered for the space", async () => {
  const { m, log, store } = wsPanel({ herdr: oneSpace("/H/x", []) });
  m.resolver = async (input) => ({ status: "selected", reason: "single-candidate", project: { dir: "/H/x/app", name: "app", label: "app", platforms: ["ios", "android"], targets: ["lib/main.dart", "lib/main_dev.dart"] }, candidates: [], session: { status: "none", options: [] }, device: { id: input.device ?? null, source: input.device ? "chosen" : null }, diagnostics: {} });
  m.sessions = []; m.listedOk = true;
  const cx = makeCx();
  let v = m.render(cx); await cx.flush(); v = m.render(cx);
  assert.match(m.blocked(), /Choose a device/);
  assert.ok(byId(v, "ws-target-lib/main_dev.dart"), "entry points offered");
  byId(v, "ws-dev-emulator-5554").click(null, cx); await cx.flush(); v = m.render(cx);
  assert.equal(m.device.id, "emulator-5554"); assert.equal(m.blocked(), null);
  assert.ok(byId(v, "ws-screen"), "the screen option exists"); assert.match(textOf(byId(v, "ws-screen")), /☐/, "off by default");
  byId(v, "ws-run").click(null, cx); await ticks();
  const launches = log.exec.filter((c) => c.includes("--launch"));
  assert.equal(launches.length, 1);
  const a = launches[0];
  assert.equal(a[a.indexOf("--project") + 1], "/H/x/app"); assert.equal(a[a.indexOf("--device") + 1], "emulator-5554"); assert.equal(a[a.indexOf("--mode") + 1], "debug");
  assert.deepEqual({ project: JSON.parse(store["flutter.workspace"]).s1.project, device: JSON.parse(store["flutter.workspace"]).s1.device }, { project: "/H/x/app", device: "emulator-5554" });
  assert.ok(!log.exec.some((c) => /simctl|adb/.test(c[0]) && c.includes("boot")), "no device is started");
});

// --- M4.4 bug (v0.1.1): the remembered device is not ready ------------------------------------------------
const PHONE = { id: "PHONE0001", name: "Test Phone", platform: "android", kind: "phone" };
const memoryOf = (store) => JSON.parse(store["flutter.workspace"] ?? "{}").s1 ?? {};
const noStart = (log) => !log.exec.some((c) => c.includes("--launch") || c.includes("boot") || /scrcpy|emulator$/.test(c[0]) || (c.includes("simctl") && c.includes("launch")));

/** A workspace panel on a real synthetic app, with the given devices and memory for space s1. */
function rememberedPanel(w, app, { remembered, devices, sessions = [] }) {
  const store = { "flutter.workspace": JSON.stringify({ s1: { project: app, device: remembered, at: 1 } }) };
  const r = wsPanel({ herdr: oneSpace(app, [join(app, "lib")]), store });
  r.m.io = context.nodeIo(fsp); r.m.home = w.home; r.m.devices = devices;
  return { ...r, cx: makeCx(), sessions };
}

test("remembered simulator gone, one physical Android phone: proposed automatically, said why, memory kept, nothing started", async () => {
  const w = world();
  try {
    const app = w.app("sample-app", "sample_app");
    const ended = ses("0a1b2c3d", app, SIM, { phase: "stopped", supervisor: false });
    const { m, store, log, hd, cx } = rememberedPanel(w, app, { remembered: SIM.id, devices: [PHONE] });
    const before = store["flutter.workspace"];
    let v = await settle(m, cx, [ended]);
    assert.equal(m.device?.id, PHONE.id, "the only compatible device is proposed"); assert.equal(m.blocked(), null, "Run is enabled");
    assert.deepEqual(m.ctx.device, { id: PHONE.id, source: "only-device", instead: SIM.id });
    assert.match(textOf(byId(v, "ws-device-auto")), /Chosen automatically: iPhone 17 Pro \(remembered\) is not ready, and Test Phone is the only compatible device ready/);
    assert.match(textOf(byId(v, "ws-prepare")), /sample_app on Test Phone · chosen automatically/);
    assert.ok(byId(v, "ws-dev-PHONE0001"), "the phone is listed"); assert.match(textOf(byId(v, "ws-dev-PHONE0001")), /Android phone/);
    // Refresh asks again: same answer, still nothing written.
    byId(v, "ws-refresh").click(null, cx); v = await settle(m, cx);
    assert.equal(m.device?.id, PHONE.id);
    assert.equal(store["flutter.workspace"], before, "the remembered preference is not overwritten by a proposal");
    // Devices in this tab is told the device (it only selects it); no screen request, nothing started.
    assert.equal(hd.sharedStore["mobile.context"]?.t1?.device?.id, PHONE.id);
    assert.equal(hd.sharedStore["mobile.request"] ?? null, null, "no screen request: the mirror is not started");
    assert.ok(noStart(log), "no app, simulator, emulator or mirror is started");
    // Run (a person's click): one launch on the phone; only now is the phone remembered.
    byId(v, "ws-run").click(null, cx); await ticks();
    const launches = log.exec.filter((c) => c.includes("--launch"));
    assert.equal(launches.length, 1); assert.equal(launches[0][launches[0].indexOf("--device") + 1], PHONE.id);
    assert.equal(memoryOf(store).device, PHONE.id, "Run remembers the device it ran on");
    assert.equal(hd.sharedStore["mobile.request"] ?? null, null, "Show device screen is off: still no screen request");
  } finally { w.cleanup(); }
});

test("remembered device gone, several compatible devices: a person chooses; the click enables Run and is remembered", async () => {
  const w = world();
  try {
    const app = w.app("sample-app", "sample_app");
    const ended = ses("0a1b2c3d", app, SIM, { phase: "stopped", supervisor: false });
    const { m, store, log, cx } = rememberedPanel(w, app, { remembered: SIM.id, devices: [PHONE, EMU] });
    let v = await settle(m, cx, [ended]);
    assert.equal(m.device, null, "nothing proposed among several");
    assert.equal(m.blocked(), "iPhone 17 Pro (remembered) is not ready: choose a device");
    assert.match(textOf(byId(v, "ws-device-absent")), /iPhone 17 Pro \(remembered\) is not ready: 2 compatible devices are, choose one/);
    assert.equal(byId(v, "ws-device-auto"), null);
    byId(v, `ws-dev-${PHONE.id}`).click(null, cx); v = await settle(m, cx);
    assert.equal(m.device?.id, PHONE.id); assert.equal(m.ctx.device.source, "chosen"); assert.equal(m.blocked(), null, "the click enables Run");
    assert.equal(byId(v, "ws-device-auto"), null, "a person's choice is not called automatic"); assert.equal(byId(v, "ws-device-absent"), null);
    assert.doesNotMatch(textOf(byId(v, "ws-prepare")), /chosen automatically/);
    assert.equal(memoryOf(store).device, PHONE.id, "an explicit click is remembered");
    assert.ok(noStart(log), "choosing a device starts nothing");
    // Without any session to name it, the remembered device is shown by its id.
    const { m: m2, cx: cx2 } = rememberedPanel(w, app, { remembered: SIM.id, devices: [PHONE, EMU] });
    await settle(m2, cx2, []);
    assert.equal(m2.blocked(), `${SIM.id} (remembered) is not ready: choose a device`);
  } finally { w.cleanup(); }
});

test("iOS ↔ Android and the remembered device coming back: proposals follow what is ready; memory decides when it is back", async () => {
  const w = world();
  try {
    const app = w.app("sample-app", "sample_app");
    // Android → iOS: the remembered phone is unplugged, one simulator is booted.
    let { m, store, cx } = rememberedPanel(w, app, { remembered: PHONE.id, devices: [SIM] });
    let v = await settle(m, cx, []);
    assert.equal(m.device?.id, SIM.id); assert.equal(m.blocked(), null);
    assert.match(textOf(byId(v, "ws-device-auto")), new RegExp(`${PHONE.id} \\(remembered\\) is not ready, and iPhone 17 Pro is the only compatible device ready`));
    assert.equal(memoryOf(store).device, PHONE.id);
    // The phone is plugged back in: the remembered phone is proposed again (not the simulator), no note.
    m.devices = [SIM, PHONE]; v = await settle(m, cx);
    assert.equal(m.device?.id, PHONE.id); assert.equal(m.ctx.device.source, "remembered");
    assert.equal(byId(v, "ws-device-auto"), null); assert.doesNotMatch(textOf(byId(v, "ws-prepare")), /chosen automatically/);
    // iOS → Android, then the simulator is booted again.
    ({ m, store, cx } = rememberedPanel(w, app, { remembered: SIM.id, devices: [PHONE] }));
    await settle(m, cx, []);
    assert.equal(m.device?.id, PHONE.id); assert.equal(m.ctx.device.source, "only-device");
    m.devices = [PHONE, SIM]; await settle(m, cx);
    assert.equal(m.device?.id, SIM.id, "the remembered simulator is back: it is proposed again"); assert.equal(m.ctx.device.source, "remembered");
    // The person clicked the phone meanwhile: that choice is kept when the simulator comes back.
    ({ m, store, cx } = rememberedPanel(w, app, { remembered: SIM.id, devices: [PHONE] }));
    v = await settle(m, cx, []);
    byId(v, `ws-dev-${PHONE.id}`).click(null, cx); await settle(m, cx);
    m.devices = [PHONE, SIM]; await settle(m, cx);
    assert.equal(m.device?.id, PHONE.id, "a person's choice is not undone by the remembered device returning");
    assert.equal(memoryOf(store).device, PHONE.id);
  } finally { w.cleanup(); }
});

test("an active session's device is never swapped: attached on its device even when another is the only one listed", async () => {
  const w = world();
  try {
    const app = w.app("sample-app", "sample_app");
    const live = ses("0a1b2c3d", app, SIM);
    const { m, store, log, cx } = rememberedPanel(w, app, { remembered: PHONE.id, devices: [PHONE] });
    const before = store["flutter.workspace"];
    const v = await settle(m, cx, [live]);
    assert.equal(m.attached?.sid, "0a1b2c3d"); assert.equal(m.device.id, SIM.id, "the session's device, not the only device listed");
    assert.ok(byId(v, "ws-develop")); assert.equal(byId(v, "ws-run"), null); assert.equal(byId(v, "ws-device-auto"), null);
    assert.equal(store["flutter.workspace"], before); assert.ok(noStart(log));
    assert.ok(!log.exec.some((c) => c.includes("stop")), "nothing is stopped");
  } finally { w.cleanup(); }
});
