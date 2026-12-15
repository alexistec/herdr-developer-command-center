// Mobile Workspace, M4.4.4: "Open Mobile Workspace" (the palette opens the Flutter mod as a dialog). A
// simulated Herdr whose run() creates tabs and panes, synthetic apps on a fake $HOME (real detection,
// context.mjs), simulated sessions. Nothing real runs: every command is recorded.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as context from "../mods/flutter/context.mjs";
import * as launcher from "../mods/flutter/launcher.mjs";
import { local, byId, textOf, ticks as ticks30, makeCx, herdr, SIM1, flutterPanel, panelFor, launches } from "./mobile-harness.mjs";

// Detection reads real (synthetic) folders: give it time to finish, not a fixed count of turns.
const ticks = async () => { await ticks30(400); };

function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "fla-")));
  const p = (r) => join(home, r);
  const put = (r, text) => { mkdirSync(join(p(r), ".."), { recursive: true }); writeFileSync(p(r), text); };
  const app = (r, name) => { put(`${r}/pubspec.yaml`, `name: ${name}\ndependencies:\n  flutter:\n    sdk: flutter\n`); put(`${r}/lib/main.dart`, "void main() {}\n"); mkdirSync(p(`${r}/ios`), { recursive: true }); return p(r); };
  const git = (r) => { mkdirSync(p(`${r}/.git`), { recursive: true }); return p(r); };
  return { home, p, app, git, real: { home, io: context.nodeIo(fsp) }, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/** The palette's dialog, opened over whatever is focused now. */
function openLauncher(H, w, store = {}) { return flutterPanel(H, { props: { overlay: `o${H.seq++}` }, real: w.real, store }); }
const tabsNew = (H) => H.runs.filter(([n]) => n === "tab.new");
/** What Herdr does after the launcher: the new workspace pane starts (shown), renders and gets its size. */
async function startWorkspace(H, w, tab, { width = 1400, store = {} } = {}) {
  const pane = H.paneList.find((p) => p.tab === tab && p.mod === "flutter").pane;
  const f = panelFor(H, pane, { flutter: { real: w.real, store } });
  const cx = makeCx();
  f.m.render(cx); await ticks();
  const root = f.m.render(cx);
  byId(root, "flutter-ws").size?.({ width, height: 900 }, cx);
  f.m.size = { width, height: 900 };
  f.m.render(cx); await ticks(); f.m.render(cx); await ticks();
  return { f, cx };
}

test("palette: one 'Open Mobile Workspace' entry opening this mod as a dialog; no key; the other entries kept", () => {
  const mod = JSON.parse(readFileSync(local("flutter/mod.json"), "utf8"));
  const e = mod.palette.filter((x) => x.title === "Open Mobile Workspace");
  assert.equal(e.length, 1);
  assert.deepEqual(e[0].args, { name: "flutter" }); assert.equal(e[0].command, "mod.open");
  assert.equal(mod.overlay.kind, "dialog"); assert.equal(mod.place, "none");
  assert.deepEqual(mod.palette.slice(1).map((x) => x.title), ["Flutter: Open beside this pane", "Flutter: Open below this pane", "Flutter: Open in a new tab"]);
  assert.ok(!("keys" in mod) && !JSON.stringify(mod).includes("\"key\""), "no keyboard shortcut");
  const dev = JSON.parse(readFileSync(local("devices/mod.json"), "utf8"));
  assert.ok(!dev.palette.some((x) => /Mobile Workspace/.test(x.title)), "Devices is unchanged");
});

test("origin and creation: the terminal it was opened from decides the app; a 📱 tab with Flutter {workspace} then Devices {follow} beside it", async () => {
  const w = world();
  try {
    w.git("repo"); const a = w.app("repo/apps/alpha", "alpha"); w.app("repo/apps/beta", "beta");
    const H = herdr(); H.space("s1", w.p("repo"), [join(a, "lib"), w.p("repo/apps/beta")]); H.focusTerminal("s1", 0);
    const l = openLauncher(H, w);
    assert.deepEqual({ space: l.m.origin.space, cwd: l.m.origin.cwd, terminal: l.m.origin.terminal }, { space: "s1", cwd: join(a, "lib"), terminal: "s1-x0" });
    // The focus moves before detection runs (the dialog, another click): the origin stays.
    H.focusTerminal("s1", 1);
    const cx = makeCx();
    await l.m.launchResolve(cx); await ticks();
    assert.equal(l.m.lx.r.project.dir, a); assert.equal(l.m.lx.r.reason, "focused-terminal-in-app");
    const [[, args]] = tabsNew(H);
    assert.deepEqual(args, { name: "📱 alpha", space: "s1", mod: "flutter", props: { workspace: true }, focus: false });
    const tab = H.spacesList[0].tabs.at(-1).id;
    assert.equal(H.focus.tab, tab, "shown only after the hand-over");
    assert.equal(H.store["mobile.launch"][tab].project, a); assert.equal(H.overlaysClosed.length, 1);
    // The new workspace: its own space has terminals in two apps, but it takes the app handed over.
    const { f } = await startWorkspace(H, w, tab);
    assert.equal(f.m.project.dir, a); assert.equal(f.m.ctx.reason, "chosen");
    assert.equal(H.store["mobile.launch"][tab], undefined, "the hand-over is consumed");
    const split = H.runs.find(([n]) => n === "pane.split");
    assert.equal(JSON.stringify(split[1]), JSON.stringify({ direction: "right", pane: `${tab}-p1`, mod: "devices", props: { follow: true } }));
    await ticks();
    assert.equal(H.runs.at(-1)[0], "pane.focus", "the focus goes back to Flutter");
    assert.equal(H.store["mobile.context"][tab].project, a);
    // A restart: the tab keeps its app (per-tab memory), not the space's ambiguous terminals.
    const again = flutterPanel(H, { real: w.real, store: f.store }); H.focus = { space: "s1", tab, pane: `${tab}-p1` };
    const cx2 = makeCx(); again.m.render(cx2); await ticks(); again.m.render(cx2); await ticks();
    assert.equal(again.m.project.dir, a);
  } finally { w.cleanup(); }
});

test("narrow tab: Devices below; long and duplicate names: the folder is added", async () => {
  const w = world();
  try {
    const a = w.app("client/app", "app");
    const H = herdr(); H.space("s1", a, [a]); H.focusTerminal("s1");
    H.store["mobile.context"] = { other: { v: 1, space: "s9", pane: "x", project: "/H/server/app", projectName: "app" } };
    const l = openLauncher(H, w); const cx = makeCx();
    await l.m.launchResolve(cx); await ticks();
    assert.equal(tabsNew(H)[0][1].name, "📱 app · client/app");
    const tab = H.spacesList[0].tabs.at(-1).id;
    await startWorkspace(H, w, tab, { width: 600 });
    assert.equal(H.runs.find(([n]) => n === "pane.split")[1].direction, "down");
    assert.equal(launcher.splitDirection(1400, 2), "down", "zoom 2: 700 logical px");
    assert.equal(launcher.splitDirection(1600, 2), "right");
  } finally { w.cleanup(); }
});

test("idempotent: an existing workspace is focused (no tab, no panel, no session touched); repeated and concurrent launches open one", async () => {
  const w = world();
  try {
    const a = w.app("app", "app");
    const H = herdr(); H.space("s1", a, [a]); H.focusTerminal("s1");
    const cx = makeCx();
    // Two launchers at the same time.
    const l1 = openLauncher(H, w), l2 = openLauncher(H, w);
    await Promise.all([l1.m.launchResolve(cx), l2.m.launchResolve(cx)]); await ticks();
    assert.equal(tabsNew(H).length, 1, "one tab");
    const tab = H.spacesList[0].tabs.at(-1).id;
    const { f } = await startWorkspace(H, w, tab);
    const panesBefore = H.paneList.length;
    // Again, from the terminal: focused, nothing created.
    H.focusTerminal("s1");
    const l3 = openLauncher(H, w); await l3.m.launchResolve(cx); await ticks();
    assert.equal(tabsNew(H).length, 1); assert.equal(H.paneList.length, panesBefore);
    assert.equal(JSON.stringify(H.runs.at(-1)), JSON.stringify(["tab.select", { id: tab }]));
    // From inside the workspace itself (its Flutter pane focused): the same workspace.
    H.focus = { space: "s1", tab, pane: `${tab}-p1`, terminal: null, cwd: null };
    const l4 = openLauncher(H, w); await l4.m.launchResolve(cx); await ticks();
    assert.equal(tabsNew(H).length, 1);
    // Found by its published context, not its name: a renamed tab is still it; a tab only named "📱 app" is not.
    H.spacesList[0].tabs.find((t) => t.id === tab).name = "renamed";
    H.spacesList[0].tabs.push({ id: "fake", name: "📱 app" }); H.paneList.push({ pane: "fake-p", terminal: null, mod: "flutter", tab: "fake" });
    H.focusTerminal("s1");
    const selects = H.runs.filter(([n]) => n === "tab.select").length;
    const l5 = openLauncher(H, w); await l5.m.launchResolve(cx); await ticks();
    assert.equal(tabsNew(H).length, 1); assert.notEqual(l5.m.lx.phase, "pick", "the name alone makes no workspace");
    assert.equal(H.runs.filter(([n]) => n === "tab.select").length, selects + 1); assert.equal(H.runs.at(-1)[1].id, tab);
    // Asked to add Devices when it is there: nothing.
    const splits = H.runs.filter(([n]) => n === "pane.split").length;
    f.m.devicesTried = false; f.m.addDevices(cx, "right"); await ticks();
    assert.equal(H.runs.filter(([n]) => n === "pane.split").length, splits, "never a second Devices panel");
    assert.ok(!f.log.exec.some((c) => c.includes("--launch")), "no Flutter run");
  } finally { w.cleanup(); }
});

test("Herdr slow to create the tab: a second launch waits for the first (the lock), never two tabs", async () => {
  const w = world();
  try {
    const a = w.app("app", "app");
    const H = herdr(); H.space("s1", a, [a]); H.focusTerminal("s1");
    const apply = H.apply; H.apply = (n, x) => { if (n === "tab.new") setTimeout(() => apply(n, x), 15); else apply(n, x); };
    const cx = { ...makeCx(), sleep: () => new Promise((r) => setTimeout(r, 2)) };
    cx.spawn = (f) => Promise.resolve().then(() => f(cx));
    const l1 = openLauncher(H, w), l2 = { m: l1.m.twin() }; // two dialogs of the same mod: one module
    const p1 = l1.m.launchResolve(cx);
    await new Promise((r) => setTimeout(r, 5));
    const p2 = l2.m.launchResolve(cx);
    await Promise.all([p1, p2]); await new Promise((r) => setTimeout(r, 50));
    assert.equal(tabsNew(H).length, 1, "one tab");
    assert.equal(H.spacesList[0].tabs.length, 2);
  } finally { w.cleanup(); }
});

test("a launch in progress is waited for; several workspaces of one app are asked about; other apps' workspaces are ignored", async () => {
  const w = world();
  try {
    const a = w.app("app", "app"), b = w.app("other", "other");
    const H = herdr(); H.space("s1", w.p(""), [a, b]); H.focusTerminal("s1", 0);
    const cx = makeCx();
    // Another launcher holds the lock: this one waits, then finds what it made.
    const l1 = openLauncher(H, w);
    H.fail["tab.new"] = false;
    const p1 = l1.m.launchResolve(cx);
    const l2 = openLauncher(H, w);
    await Promise.all([p1, l2.m.launchResolve(cx)]); await ticks();
    assert.equal(tabsNew(H).length, 1);
    // A workspace of another app in this space: not this app's.
    H.store["mobile.context"] ??= {};
    H.store["mobile.context"].zz = { v: 1, space: "s1", pane: "zz-p", project: b, projectName: "other" };
    H.spacesList[0].tabs.push({ id: "zz" }); H.paneList.push({ pane: "zz-p", mod: "flutter", tab: "zz", terminal: null }, { pane: "zz-d", mod: "devices", tab: "zz", terminal: null });
    // A second workspace of the same app (made by hand): the launcher asks.
    H.store["mobile.context"].yy = { v: 1, space: "s1", pane: "yy-p", project: a, projectName: "app" };
    H.spacesList[0].tabs.push({ id: "yy" }); H.paneList.push({ pane: "yy-p", mod: "flutter", tab: "yy", terminal: null }, { pane: "yy-d", mod: "devices", tab: "yy", terminal: null });
    const first = H.spacesList[0].tabs.find((t) => /^n/.test(t.id)).id;
    H.store["mobile.context"][first] = { v: 1, space: "s1", pane: `${first}-p1`, project: a, projectName: "app" };
    H.paneList.push({ pane: `${first}-d`, mod: "devices", tab: first, terminal: null });
    H.focusTerminal("s1", 0);
    const l3 = openLauncher(H, w); await l3.m.launchResolve(cx); await ticks();
    assert.equal(l3.m.lx.phase, "pick"); assert.deepEqual(l3.m.lx.ws.map((x) => x.tab).sort(), [first, "yy"].sort());
    const v = l3.m.render(cx);
    byId(v, "launch-ws-yy").click(null, cx);
    assert.equal(JSON.stringify(H.runs.at(-1)), JSON.stringify(["tab.select", { id: "yy" }])); assert.equal(tabsNew(H).length, 1);
  } finally { w.cleanup(); }
});

test("ambiguous, missing and unreadable projects: asked or said, nothing created; Folder… is offered", async () => {
  const w = world();
  try {
    w.git("repo"); const x = w.app("repo/x", "x"); w.app("repo/y", "y");
    mkdirSync(w.p("Desktop/Projects"), { recursive: true }); w.app("Desktop/Projects/one", "one"); w.app("Desktop/Projects/two", "two");
    const H = herdr(); H.space("s1", w.p("repo"), []); H.focus = { space: "s1", tab: "s1-t0", pane: null, terminal: null, cwd: null };
    const cx = makeCx();
    const l = openLauncher(H, w); await l.m.launchResolve(cx);
    assert.equal(l.m.lx.phase, "choose"); assert.equal(tabsNew(H).length, 0);
    let v = l.m.render(cx);
    assert.ok(byId(v, `launch-app-${x}`) && byId(v, "launch-folder"));
    byId(v, `launch-app-${x}`).click(null, cx); await ticks();
    assert.equal(tabsNew(H)[0][1].name, "📱 x");
    // A collection folder: not scanned, nothing created.
    const H2 = herdr(); H2.space("s2", w.p("Desktop/Projects"), []); H2.focus = { space: "s2", tab: "s2-t0", pane: null };
    const l2 = openLauncher(H2, w); await l2.m.launchResolve(cx);
    assert.equal(l2.m.lx.phase, "none"); assert.equal(l2.m.lx.r.reason, "collection-not-scanned"); assert.equal(tabsNew(H2).length, 0);
    assert.match(textOf(l2.m.render(cx)), /holds many projects/);
    // A terminal in a folder that is gone.
    const H3 = herdr(); H3.space("s3", w.p("gone"), [w.p("gone/app")]); H3.focusTerminal("s3");
    const l3 = openLauncher(H3, w); await l3.m.launchResolve(cx);
    assert.equal(l3.m.lx.phase, "none"); assert.match(textOf(l3.m.render(cx)), /Gone or moved/); assert.equal(tabsNew(H3).length, 0);
    // No identity at all (nothing focused): said, nothing done.
    const H4 = herdr(); H4.space("s4", x, [x]); H4.focus = null;
    const l4 = openLauncher(H4, w); await l4.m.launchResolve(cx);
    assert.equal(l4.m.lx.phase, "error"); assert.equal(tabsNew(H4).length, 0);
  } finally { w.cleanup(); }
});

test("existing session (D5): the new workspace attaches to its app's running session; never another app's; several → asked; nothing runs", async () => {
  const w = world();
  try {
    const a = w.app("app", "app"), b = w.app("b", "b");
    const H = herdr(); H.space("s1", a, [a]); H.focusTerminal("s1");
    const cx = makeCx();
    const l = openLauncher(H, w); await l.m.launchResolve(cx); await ticks();
    const tab = H.spacesList[0].tabs.at(-1).id;
    const pane = `${tab}-p1`;
    const f = panelFor(H, pane, { flutter: { real: w.real } });
    const ses = (sid, project, dev) => ({ sid, st: { sid, project, projectName: "x", device: dev.id, deviceName: dev.name, phase: "running", startedAt: 1, counts: {} }, supervisor: true, flutter: true, managedBy: "launchd", responsive: true });
    f.m.sessions = [ses("bbbb0002", b, SIM1), ses("aaaa0001", a, SIM1)]; f.m.listedOk = true;
    f.m.render(cx); await ticks(); f.m.render(cx); await ticks();
    assert.equal(f.m.attached.sid, "aaaa0001"); assert.equal(H.store["mobile.context"][tab].session, "aaaa0001");
    assert.equal(H.store["mobile.request"], undefined, "reattaching is not a Run: no screen request");
    assert.ok(!H.exec.some((c) => c.includes("--launch")), "no flutter run");
    f.m.sessions = [ses("aaaa0001", a, SIM1), ses("cccc0003", a, { id: "SIM-2", name: "iPhone Air" })]; f.m.ctxKey = null; f.m.pick = { project: a };
    f.m.render(cx); await ticks(); f.m.render(cx); await ticks();
    assert.equal(f.m.attached, null); assert.equal(f.m.ctx.session.status, "choose");
  } finally { w.cleanup(); }
});

test("a missing panel is offered back, without replacing the other one", async () => {
  const w = world();
  try {
    const a = w.app("app", "app");
    const H = herdr(); H.space("s1", a, [a]); H.focusTerminal("s1");
    const cx = makeCx();
    await openLauncher(H, w).m.launchResolve(cx); await ticks();
    const tab = H.spacesList[0].tabs.at(-1).id;
    const { f } = await startWorkspace(H, w, tab);
    const dev = H.paneList.find((p) => p.tab === tab && p.mod === "devices").pane;
    // Devices closed by a person: the launcher offers it back; the workspace adds it.
    H.paneList = H.paneList.filter((p) => p.pane !== dev);
    H.focusTerminal("s1");
    const l = openLauncher(H, w); await l.m.launchResolve(cx);
    assert.equal(l.m.lx.phase, "missing"); assert.equal(l.m.lx.w.status, "no-devices");
    let v = l.m.render(cx);
    assert.ok(byId(v, "launch-restore") && byId(v, "launch-asis"));
    const splits = () => H.runs.filter(([n]) => n === "pane.split").length;
    const before = splits();
    byId(v, "launch-restore").click(null, cx); await ticks();
    assert.equal(H.focus.tab, tab);
    f.m.render(cx); await ticks();
    assert.equal(splits(), before + 1); assert.equal(H.paneList.filter((p) => p.tab === tab && p.mod === "devices").length, 1);
    // The workspace's own ＋ Devices does the same, and never makes a second one.
    v = f.m.render(cx); assert.equal(byId(v, "ws-add-devices"), null, "Devices is there: no button");
    // Flutter closed: only Devices left; the launcher adds Flutter and moves it to the left.
    const devPane = H.paneList.find((p) => p.tab === tab && p.mod === "devices").pane;
    await f.m.close(); H.paneList = H.paneList.filter((p) => !(p.tab === tab && p.mod === "flutter"));
    H.focusTerminal("s1");
    H.store["mobile.context"][tab] = { v: 1, space: "s1", pane: `${tab}-p1`, project: a, projectName: "app" }; // a context left by an unclean close
    const l2 = openLauncher(H, w); await l2.m.launchResolve(cx);
    assert.equal(l2.m.lx.w.status, "no-flutter");
    byId(l2.m.render(cx), "launch-restore").click(null, cx); await ticks();
    const order = H.paneList.filter((p) => p.tab === tab).map((p) => p.mod);
    assert.deepEqual(order, ["flutter", "devices"], "Flutter on the left");
    assert.ok(H.paneList.some((p) => p.pane === devPane), "the Devices panel was not replaced");
    assert.equal(H.store["mobile.launch"][tab].project, a); assert.equal(H.store["mobile.launch"][tab].devices, false);
  } finally { w.cleanup(); }
});

test("partial failures: nothing created is said; a tab of its own without its panel is closed; anything else is left", async () => {
  const w = world();
  try {
    const a = w.app("app", "app");
    const cx = makeCx();
    const run = async (fail) => { const H = herdr(); H.space("s1", a, [a]); H.focusTerminal("s1"); Object.assign(H.fail, fail); const l = openLauncher(H, w); await l.m.launchResolve(cx); await ticks(); return { H, l }; };
    let { H, l } = await run({ "tab.new": true });
    assert.equal(l.m.lx.phase, "error"); assert.match(l.m.lx.text, /nothing was created/); assert.ok(!H.runs.some(([n]) => n === "tab.close"));
    ({ H, l } = await run({ paneOfTab: true }));
    assert.match(l.m.lx.text, /empty tab was closed/); assert.equal(H.runs.filter(([n]) => n === "tab.close").length, 1);
    assert.equal(H.spacesList[0].tabs.length, 1, "only the empty new tab went; the terminal's tab stays");
    ({ H, l } = await run({ paneOfTab: true, extraTerminal: true }));
    assert.match(l.m.lx.text, /left as it is/); assert.ok(!H.runs.some(([n]) => n === "tab.close"), "a tab with a terminal is never closed");
    // Devices could not be added: said in the workspace, with ＋ Devices; Flutter is not touched.
    ({ H, l } = await run({}));
    const tab = H.spacesList[0].tabs.at(-1).id;
    H.fail["pane.split"] = true;
    const { f } = await startWorkspace(H, w, tab);
    for (let i = 0; i < 40 && !f.m.note; i++) await ticks(); // the 3 s wait runs on cx.sleep, immediate here
    const v = f.m.render(makeCx());
    assert.match(textOf(v), /Devices panel could not be added/); assert.ok(byId(v, "ws-add-devices"));
    H.fail["pane.split"] = false;
    byId(v, "ws-add-devices").click(null, cx); await ticks();
    assert.equal(H.paneList.filter((p) => p.tab === tab && p.mod === "devices").length, 1);
    // Two tabs appearing at once (someone else made one): none is touched.
    const H2 = herdr(); H2.space("s1", a, [a]); H2.focusTerminal("s1");
    const realApply = H2.apply; H2.apply = (n, x) => { realApply(n, x); if (n === "tab.new") realApply("tab.new", { space: "s1", focus: false }); };
    const l2 = openLauncher(H2, w); await l2.m.launchResolve(cx); await ticks();
    assert.match(l2.m.lx.text, /cannot be told/); assert.ok(!H2.runs.some(([n]) => n === "tab.close" || n === "tab.select"));
  } finally { w.cleanup(); }
});

test("nothing starts: no flutter run, no boot, no mirror, no Control, no screen request; closing the launcher or the tab ends nothing", async () => {
  const w = world();
  try {
    const a = w.app("app", "app");
    const H = herdr(); H.space("s1", a, [a]); H.focusTerminal("s1");
    const cx = makeCx();
    const l = openLauncher(H, w); await l.m.launchResolve(cx); await ticks();
    const tab = H.spacesList[0].tabs.at(-1).id;
    const { f } = await startWorkspace(H, w, tab);
    // The Devices panel the workspace added starts as Herdr would start it.
    const dpane = H.paneList.find((p) => p.tab === tab && p.mod === "devices").pane;
    const d = panelFor(H, dpane);
    d.m.render(cx); await ticks(); d.m.render(cx);
    assert.equal(d.m.follow, true); assert.equal(d.m.mode, "view"); assert.equal(d.m.session, null);
    assert.equal(launches(d.log).length, 0, "no mirror");
    assert.ok(!H.exec.some((c) => c.join(" ").match(/--launch|boot|emulator -avd|--control/)), "no flutter run, boot, emulator or Control");
    assert.equal(H.store["mobile.request"], undefined);
    // Closing the dialog, the workspace and Devices: no command at all.
    const n = H.exec.length;
    await l.m.close(); await f.m.close(); await d.m.close();
    assert.equal(H.exec.length, n);
    // Legacy: the Flutter panel without props is neither launcher nor workspace.
    const classic = flutterPanel(H, { props: {} });
    assert.equal(classic.m.launcher, false); assert.equal(classic.m.ws, false);
    assert.ok(byId(classic.m.render(cx), "flutter-root"));
    await classic.m.close(); // no identity: closing must not throw (M4.4.3 regression, found here)
  } finally { w.cleanup(); }
});

test("stale hand-overs are ignored; a hand-over for another space is not taken", async () => {
  const now = Date.now();
  const raw = { t1: { v: 1, id: "0123456789abcdef", space: "s1", project: "/H/app", devices: true, at: now - 121000 }, t2: { v: 1, id: "0123456789abcdef", space: "s1", project: "rel", at: now }, t3: { v: 2, id: "0123456789abcdef", space: "s1", project: "/H/a", at: now } };
  for (const t of ["t1", "t2", "t3", "t9"]) assert.equal(launcher.readLaunch(raw, t, now), null, t);
  assert.equal(launcher.readLaunch({ t: { v: 1, id: "0123456789abcdef", space: "s1", project: "/H/a", at: now } }, "t", now).devices, false);
  const w = world();
  try {
    const a = w.app("app", "app");
    const H = herdr(); H.space("s1", a, [a]);
    H.spacesList[0].tabs.push({ id: "wt" }); H.paneList.push({ pane: "wt-p", terminal: null, mod: "flutter", tab: "wt", props: { workspace: true } });
    H.store["mobile.launch"] = { wt: { v: 1, id: "0123456789abcdef", space: "s9", project: a, devices: true, at: now } };
    const f = panelFor(H, "wt-p", { flutter: { real: w.real } });
    const cx = makeCx(); f.m.render(cx); await ticks();
    assert.equal(f.m.pick, null); assert.ok(H.store["mobile.launch"].wt, "not consumed");
  } finally { w.cleanup(); }
});
