// Shared by the Mobile Workspace tests (M4.4.3, M4.4.4): a simulated Herdr (spaces, tabs, panes, focus,
// shared(), run() that really creates tabs and panes), and the Flutter and Devices panels loaded as Herdr
// loads them. Not a test file. Nothing real runs: every command is recorded.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { functionsFrom } from "./mod-view.mjs";
import * as discover from "../mods/flutter/discover.mjs";
import * as fprotocol from "../mods/flutter/protocol.mjs";
import * as context from "../mods/flutter/context.mjs";
import * as mobile from "../mods/flutter/mobile.mjs";
import * as launcher from "../mods/flutter/launcher.mjs";

export const local = (p) => new URL(`../mods/${p}`, import.meta.url);
const core = await import(local("devices/core.mjs"));
const input = await import(local("devices/input.mjs"));
const providers = await import(local("devices/providers.mjs"));
const axeMod = await import(local("devices/axe.mjs"));
const dmobile = await import(local("devices/mobile.mjs"));
const render = functionsFrom(local("devices/render.js"), { image: () => ({}), div: () => ({}) }, ["FileRing", "fit", "RING", "ringFile"]);

// --- a fake UI that records ids, children and click handlers -----------------------------------------
export function fakeUi() {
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
      return () => p;
    } });
    return p;
  };
  const handle = { scroll_to_bottom() {}, offset: () => ({ x: 0, y: 0 }), content_size: () => ({ width: 0, height: 0 }), viewport_size: () => ({ width: 0, height: 0 }) };
  return {
    div: make, h_flex: make, v_flex: make, theme: () => new Proxy({}, { get: (_t, k) => String(k) }),
    v_virtual_list: (id, count) => { const p = make(); p.id(id); p.node.count = count; return p; },
    VirtualListScrollHandle: { new: () => handle }, InputState: { new: () => ({ on() {}, value: () => "" }) }, Input: { new: () => make() },
  };
}
export const nodes = (p) => { const out = []; const walk = (x) => { if (x?.node) { out.push(x.node); x.node.kids.forEach(walk); } }; walk(p); return out; };
export const byId = (p, id) => nodes(p).find((n) => n.id === id) ?? null;
export const textOf = (p) => { const out = []; const walk = (x) => { if (typeof x === "string") out.push(x); else if (x?.node) x.node.kids.forEach(walk); else if (Array.isArray(x?.kids)) x.kids.forEach(walk); }; walk(p); return out.join(" | "); };
export const ticks = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

export function makeCx() {
  const jobs = [];
  const cx = { notifies: 0, notify() { cx.notifies++; }, stop_propagation() {}, sleep: () => Promise.resolve(), focus_handle: () => ({ focus() {} }),
    spawn(f) { const j = Promise.resolve().then(() => f(cx)); jobs.push(j); return j; } };
  return cx;
}

/** One Herdr: spaces, tabs and panes the test changes; one shared() for every panel; every command run. */
export function herdr() {
  const H = {
    spacesList: [], paneList: [], focus: null, store: {}, runs: [], exec: [],
    spaces: () => H.spacesList, panes: () => H.paneList, focused: () => H.focus,
    shared: (k) => H.store[k] ?? null, setShared: (k, v) => { H.store[k] = JSON.parse(JSON.stringify(v)); return null; },
    run: (name, args) => { H.runs.push([name, JSON.parse(JSON.stringify(args ?? {}))]); H.apply(name, args ?? {}); return null; },
    overlaysClosed: [], fail: {}, seq: 0,
  };
  const spaceOfTab = (tab) => H.spacesList.find((s) => (s.tabs ?? []).some((t) => t.id === tab));
  /** What Herdr does with the commands the launcher uses (M4.4.4); H.fail.<command> makes one do nothing. */
  H.apply = (name, a) => {
    if (H.fail[name]) return;
    if (name === "tab.new") {
      const sp = H.spacesList.find((s) => s.id === a.space) ?? H.spacesList.find((s) => s.id === H.focus?.space);
      if (!sp) return;
      const tab = `n${++H.seq}`;
      sp.tabs.push({ id: tab, name: a.name ?? null });
      if (a.mod && !H.fail.paneOfTab) H.paneList.push({ pane: `${tab}-p1`, terminal: null, mod: a.mod, tab, props: a.props ?? {} });
      if (H.fail.extraTerminal) H.paneList.push({ pane: `${tab}-term`, terminal: `${tab}-x`, tab, cwd: "/H" });
      if (a.focus !== false) H.focus = { space: sp.id, tab, pane: `${tab}-p1`, terminal: null, cwd: null };
    } else if (name === "tab.select") {
      const sp = spaceOfTab(a.id); if (!sp) return;
      const first = H.paneList.find((p) => p.tab === a.id);
      H.focus = { space: sp.id, tab: a.id, pane: first?.pane ?? null, terminal: first?.terminal ?? null, cwd: first?.cwd ?? null };
    } else if (name === "tab.close") {
      for (const sp of H.spacesList) sp.tabs = sp.tabs.filter((t) => t.id !== a.id);
      H.paneList = H.paneList.filter((p) => p.tab !== a.id);
    } else if (name === "pane.split") {
      const from = H.paneList.find((p) => p.pane === a.pane); if (!from) return;
      const pane = `${from.tab}-s${++H.seq}`;
      const i = H.paneList.indexOf(from);
      H.paneList.splice(i + 1, 0, { pane, terminal: null, mod: a.mod ?? null, tab: from.tab, props: a.props ?? {}, split: a.direction });
      H.focus = { space: spaceOfTab(from.tab)?.id, tab: from.tab, pane, terminal: null, cwd: null };
    } else if (name === "pane.swap") {
      const i = H.paneList.findIndex((p) => p.pane === a.pane); const tab = H.paneList[i]?.tab;
      const j = H.paneList.findIndex((p, k) => k < i && p.tab === tab);
      if (i > 0 && j >= 0 && a.direction === "left") { const x = H.paneList[i]; H.paneList[i] = H.paneList[j]; H.paneList[j] = x; }
    } else if (name === "pane.focus") {
      const p = H.paneList.find((x) => x.pane === a.pane); if (p) H.focus = { space: spaceOfTab(p.tab)?.id, tab: p.tab, pane: p.pane, terminal: p.terminal, cwd: p.cwd ?? null };
    }
  };
  /** A space with terminals (their folders). */
  H.space = (space, folder, cwds = []) => {
    const sp = { id: space, folder, tabs: [{ id: `${space}-t0`, name: "zsh" }] }; H.spacesList.push(sp);
    cwds.forEach((cwd, i) => H.paneList.push({ pane: `${space}-term${i}`, terminal: `${space}-x${i}`, tab: `${space}-t0`, cwd }));
    return sp;
  };
  H.focusTerminal = (space, i = 0) => { const p = H.paneList.find((x) => x.pane === `${space}-term${i}`); H.focus = { space, tab: p.tab, pane: p.pane, terminal: p.terminal, cwd: p.cwd }; };
  /** A tab with a Flutter workspace pane and a Devices pane. */
  H.tab = (space, tab) => {
    let sp = H.spacesList.find((s) => s.id === space);
    if (!sp) { sp = { id: space, folder: `/H/${space}`, tabs: [] }; H.spacesList.push(sp); }
    sp.tabs.push({ id: tab });
    H.paneList.push({ pane: `${tab}-f`, terminal: null, mod: "flutter", tab }, { pane: `${tab}-d`, terminal: null, mod: "devices", tab });
    return { space, tab, flutter: `${tab}-f`, devices: `${tab}-d` };
  };
  H.focusOn = (t, which) => { H.focus = { space: t.space, tab: t.tab, pane: which === "flutter" ? t.flutter : t.devices, terminal: null, cwd: null }; };
  return H;
}

export const SIM1 = { id: "SIM-1", name: "iPhone 17 Pro", platform: "ios", kind: "simulator" };
export const SIM2 = { id: "SIM-2", name: "iPhone Air", platform: "ios", kind: "simulator" };
export const EMU = { id: "emulator-5554", name: "Pixel 9", platform: "android", kind: "emulator" };
export const PHONE = { id: "EX4MPLE0001", name: "EX PHONE1", platform: "android", kind: "phone" };

/** Devices as Herdr loads it, with simulators and emulators faked (as their providers would list them). */
export function devicesPanel(H, { props = { follow: true }, store = {}, sims = [{ udid: "SIM-1", name: "iPhone 17 Pro", state: "booted" }, { udid: "SIM-2", name: "iPhone Air", state: "booted" }], adb = [{ serial: "emulator-5554", state: "device", model: "Pixel 9", emulator: true }, { serial: "EX4MPLE0001", state: "device", model: "EX PHONE1" }] } = {}) {
  const files = {};
  const log = { exec: [] };
  const h = {
    View: class {}, ...fakeUi(),
    appHome: () => "/home/app", checking: () => true, nextCommand: () => new Promise(() => {}),
    readTextFile: async (p) => files[p] ?? null,
    exec: async (cmd, args) => { log.exec.push([cmd, ...args]); H.exec.push(["devices", cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; },
    writeFile: async (p, d) => { files[p] = d; }, unlink: async (p) => { delete files[p]; },
    readdir: async (p) => Object.keys(files).filter((f) => f.startsWith(p + "/")).map((f) => f.slice(p.length + 1).split("/")[0]),
    exists: async () => false, rmdir: async () => {},
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    FileRing: render.FileRing, fit: render.fit, ...core, ...input, ...providers, ...axeMod, settings: () => ({ zoom: 1 }),
    props: () => props, shared: H.shared, setShared: H.setShared, focused: () => H.focused(), panes: () => H.panes(), spaces: () => H.spaces(), run: H.run,
    identifyPane: dmobile.identify, CONTEXT: dmobile.CONTEXT, REQUEST: dmobile.REQUEST, readContext: dmobile.readContext, readRequest: dmobile.readRequest,
  };
  const src = readFileSync(local("devices/main.js"), "utf8").replace(/^import .*;$/gm, "").replace("export default class ", "const Mod = class ").replace(/^export /gm, "");
  const { Mod } = runInNewContext(`${src};\n({ Mod })`, h, { filename: "devices-main.js" });
  const m = new Mod();
  m.init(props, makeCx());
  m.tools = { node: "/n/node", adb: "/n/adb", ffmpeg: "/n/ffmpeg", scrcpy: "/n/scrcpy", server: "/n/scrcpy-server" };
  m.devices = adb;
  m.sims = { simctl: "/x/simctl", runtimes: [], rows: () => sims.map((s) => ({ ...s, id: s.udid, kind: "simulator", detail: "", actions: [], origin: "herdr" })), refresh: async () => {}, openWindow: async () => {} };
  m.emu = { booted: { "emulator-5554": true }, rows: () => [], refresh: async () => {} };
  m.axeDir = "/H/.local/axe"; m.axeReady = true;
  return { m, log, store, files, sims, adb };
}
export const launches = (log) => log.exec.filter((c) => c[0] === "sh" && c[2]?.includes("nohup")).map((c) => c.slice(5));
export const arg = (a, k) => a[a.indexOf(k) + 1];

/** The Flutter workspace of a tab, with its resolver faked: it answers what the test says. */
export function flutterPanel(H, { store = {}, files = {}, props = { workspace: true }, real = null } = {}) {
  const log = { exec: [] };
  const h = {
    View: class {}, ...fakeUi(), localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    appHome: () => "/H/.config/herdr-app", home: () => "/H", checking: () => true, nextCommand: () => new Promise(() => {}), pickFolder: async () => null,
    readTextFile: async (p) => files[p] ?? null,
    exec: async (cmd, args) => {
      log.exec.push([cmd, ...args]); H.exec.push(["flutter", cmd, ...args]);
      if (args?.includes("--launch")) return { code: 0, stdout: JSON.stringify({ ok: true }) + "\n", stderr: "" };
      return { code: 0, stdout: JSON.stringify({ ok: true, result: {} }) + "\n", stderr: "" };
    },
    readdir: async () => [], unlink: async () => {}, rmdir: async () => {},
    ...discover, SID: fprotocol.SID, normalize: fprotocol.normalize, BUILD_PHASES: fprotocol.BUILD_PHASES,
    props: () => props, focused: () => H.focused(), panes: () => H.panes(), spaces: () => H.spaces(), settings: () => ({ zoom: 1 }),
    resolveContext: context.resolveContext, herdrIo: context.herdrIo,
    shared: H.shared, setShared: H.setShared, ...mobile, identifyPane: mobile.identify, MOBILE_V: mobile.V, ...launcher, run: H.run, closeOverlay: (id) => { H.overlaysClosed.push(id); return null; },
  };
  const src = readFileSync(local("flutter/main.js"), "utf8").replace(/^import [\s\S]*?;$/gm, "").replace("export default class ", "const Mod = class ").replace(/^export /gm, "");
  const { Mod } = runInNewContext(`${src};\n({ Mod })`, h, { filename: "flutter-main.js" });
  // Copies of one mod share its module in Herdr (Devices numbers its views that way): `twin` makes a
  // second copy from the same module, for the launcher's module-wide lock.
  const twin = () => { const t = new Mod(); t.init({}, makeCx()); if (real) { t.resolver = context.resolveContext; t.io = real.io; t.home = real.home; } return t; };
  const m = new Mod();
  m.init({}, makeCx());
  m.twin = twin;
  m.tools = { node: "/n/node", simctl: "/x/simctl", adb: "/x/adb", uid: 501, shell: "/bin/zsh" };
  m.sdk = { dir: "/H/flutter", version: "3.41.1" }; m.sdkBusy = false; m.discoverSdk = async () => {};
  m.devices = [SIM1, SIM2, EMU, PHONE];
  m.sessions = []; m.listedOk = true;
  // The resolver: this app, the device chosen (or none), the session the test says is attached.
  m.answer = { device: null, session: null };
  m.resolver = async (inp) => {
    const dev = inp.device ?? m.answer.device;
    const match = m.answer.session ? { session: m.answer.session, project: "/H/app", device: dev, deviceName: m.devices.find((d) => d.id === dev)?.name } : null;
    return { status: "selected", reason: "single-candidate", project: { dir: "/H/app", name: "app", label: "app", platforms: ["ios", "android"], targets: ["lib/main.dart"] }, candidates: [],
      session: match ? { status: "attach", match, options: [] } : { status: "none", match: null, options: [] }, device: { id: dev, source: dev ? "chosen" : null }, diagnostics: {} };
  };
  // Real detection (context.mjs on a synthetic $HOME), for the launcher's tests.
  if (real) { m.resolver = context.resolveContext; m.io = real.io; m.home = real.home; }
  return { m, log, store };
}

/** The panel Herdr would start for a pane the simulated run() created: Flutter or Devices, by its props. */
export function panelFor(H, pane, opts = {}) {
  const p = H.paneList.find((x) => x.pane === pane);
  const sp = H.spacesList.find((s) => (s.tabs ?? []).some((t) => t.id === p.tab));
  H.focus = { space: sp.id, tab: p.tab, pane, terminal: null, cwd: null };
  return p.mod === "devices" ? devicesPanel(H, { props: p.props, ...opts.devices }) : flutterPanel(H, { props: p.props, ...opts.flutter });
}

/** The Flutter workspace, settled: identity, resolution, publication. */
export async function settleFlutter(f, cx) { f.m.ctxKey = null; f.m.render(cx); await ticks(); f.m.render(cx); await ticks(); }
export const runningSes = (sid, dev, phase = "running") => ({ sid, st: { sid, project: "/H/app", projectName: "app", device: dev.id, deviceName: dev.name, phase, startedAt: 1, counts: {} }, supervisor: true, flutter: true, managedBy: "launchd", responsive: true });

