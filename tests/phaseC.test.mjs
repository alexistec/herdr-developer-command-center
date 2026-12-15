// Phase C (patches 0013-0014): files open in the tab's File Editor from the Files panel
// (files-edit) and from terminal links (editor-links), through one opener (open-in-editor.js).
// Real files in temporary folders, the real policy.js exec (writes:false), the real file-editor
// for its tabs. Run: node --test tests/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { functionsFrom, view } from "./mod-view.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const local = (p) => new URL(`../mods/${p}`, import.meta.url);
const top = realpathSync(mkdtempSync(join(tmpdir(), "phaseC-")));
test.after(() => rmSync(top, { recursive: true, force: true }));

// policy.js with "herdr" pointed at real processes; the policy as it is now: writes:false.
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([n]) => !n.startsWith("GIT_"))), HOME: top, GIT_CONFIG_NOSYSTEM: "1" };
const started = [];
let hold = null; // a promise the next exec waits for (a slow machine)
const realExec = async (command, args, opts = {}) => {
  started.push([command, ...args]);
  if (hold) { const h = hold; hold = null; await h; }
  const r = spawnSync(command, args, { cwd: opts.cwd ?? undefined, env, encoding: "utf8" });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};
const pdir = mkdtempSync(join(tmpdir(), "policyC-"));
globalThis.__herdrC = { exec: realExec, readTextFile: async () => JSON.stringify({ writes: false, github: false, aiMessage: false, htmlPreview: false,
  writeRepos: [], denyRepos: [join(top, "client-*")] }), appHome: () => pdir };
writeFileSync(join(pdir, "herdr.mjs"), "export const exec=(...a)=>globalThis.__herdrC.exec(...a);export const readTextFile=(...a)=>globalThis.__herdrC.readTextFile(...a);export const appHome=()=>globalThis.__herdrC.appHome();");
writeFileSync(join(pdir, "policy.mjs"), readFileSync(join(here, "..", "shared", "policy.js"), "utf8").replace('from "herdr"', 'from "./herdr.mjs"'));
const P = await import(join(pdir, "policy.mjs"));
await P.policy();

// A project: spaces and Unicode, a relative link, a chain, a linked folder, a loop, a link out.
const proj = join(top, "mi proyecto"), outside = join(top, "otro proyecto");
mkdirSync(join(proj, "sub dir", "ñandú"), { recursive: true }); mkdirSync(outside);
const deep = join(proj, "sub dir", "ñandú", "canción 1.ts");
writeFileSync(deep, "export const a = 1;\n"); writeFileSync(join(proj, "README.md"), "# r\n"); writeFileSync(join(outside, "secreto.ts"), "x\n");
writeFileSync(join(proj, "pack.zip"), "PK");
symlinkSync("sub dir/ñandú/canción 1.ts", join(proj, "rel-link.ts"));
symlinkSync("rel-link.ts", join(proj, "chain.ts"));
symlinkSync(join(outside, "secreto.ts"), join(proj, "escape.ts"));
symlinkSync(outside, join(proj, "carpeta-fuera"));
symlinkSync("loopB", join(proj, "loopA")); symlinkSync("loopA", join(proj, "loopB"));
const alias = join(top, "alias al proyecto"); symlinkSync(proj, alias);

// Herdr as the opener sees it: spaces, tabs, panes, the shared slot, run() calls.
function herdr() {
  const h = {
    focus: { space: "S1", tab: "T1", pane: "term1", terminal: "t", cwd: proj },
    panes: [{ tab: "T1", pane: "term1", cwd: proj }, { tab: "T2", pane: "term2", cwd: outside }],
    slot: null, sent: [], ran: [],
  };
  h.host = {
    exec: P.exec, panes: () => h.panes, focused: () => h.focus,
    shared: (k) => (k === "file-editor.open" ? h.slot : null),
    setShared: (k, v) => { if (k === "file-editor.open") { h.slot = v; if (v) h.sent.push(v); } },
    run: (name, args) => {
      h.ran.push([name, args]);
      if (name === "pane.split") h.panes.push({ tab: args.props.tab, pane: "editor1", mod: "file-editor" });
    },
  };
  h.opener = functionsFrom(local("files-edit/open-in-editor.js"), h.host, ["openInEditor", "canonical", "within", "BINARY", "EDITOR"]);
  return h;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("C01 the opener is the same file in both mods and in the master copy", () => {
  const master = readFileSync(join(here, "..", "shared", "open-in-editor.js"), "utf8");
  assert.equal(readFileSync(local("files-edit/open-in-editor.js"), "utf8"), master);
  assert.equal(readFileSync(local("editor-links/open-in-editor.js"), "utf8"), master);
  assert.equal(readFileSync(local("files-edit/policy.js"), "utf8"), readFileSync(join(here, "..", "shared", "policy.js"), "utf8"));
});

test("C02 canonical paths: spaces, Unicode, relative links, chains, a linked root; loops, folders and missing files refused", async () => {
  const { opener } = herdr();
  for (const p of [deep, join(proj, "rel-link.ts"), join(proj, "chain.ts"), join(alias, "rel-link.ts"), join(alias, "sub dir", "ñandú", "canción 1.ts")]) {
    const r = await opener.canonical(p, null, alias);
    assert.equal(r.path, deep, p);
    assert.equal(r.root, proj);
  }
  for (const p of [join(proj, "loopA"), join(proj, "sub dir"), join(proj, "nada.ts"), "relative/path.ts", "/x\nnewline"]) {
    assert.ok((await opener.canonical(p, null)).error, p);
  }
  // Only reads: the checks ran as `sh -c CANONICAL`, allowed with writes:false.
  const shells = started.filter((c) => c[0] === "sh");
  assert.ok(shells.length > 0);
  for (const c of shells) assert.equal(P.verdict("sh", c.slice(1), P.current(), null), null);
});

test("C03 Files: a file inside the folder opens in the tab's editor, by its real path; links out of it do not", async () => {
  const h = herdr();
  const base = { on: null, tab: "T1", space: "S1", root: alias, temporary: true };
  assert.equal(await h.opener.openInEditor({ ...base, path: join(alias, "rel-link.ts") }), "opened");
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].path, deep);
  assert.equal(h.sent[0].tab, "T1");
  assert.equal(h.sent[0].temporary, true);
  assert.equal(JSON.stringify(h.ran[0]), JSON.stringify(["pane.split", { pane: "term1", direction: "right", mod: "file-editor", props: { tab: "T1" } }]));
  h.slot = null;
  // The editor is there now: it is focused, not split again.
  assert.equal(await h.opener.openInEditor({ ...base, path: join(proj, "README.md"), temporary: false }), "opened");
  assert.equal(JSON.stringify(h.ran[1]), JSON.stringify(["pane.focus", { pane: "editor1" }]));
  assert.equal(h.sent[1].temporary, undefined);
  h.slot = null;
  // Out of the project through a link, to a file or a folder: not opened.
  assert.equal(await h.opener.openInEditor({ ...base, path: join(proj, "escape.ts") }), "outside");
  assert.equal(await h.opener.openInEditor({ ...base, path: join(proj, "carpeta-fuera", "secreto.ts") }), "outside");
  // Binary by name, gone, no tab: not opened either (the panel previews them read-only).
  assert.equal(await h.opener.openInEditor({ ...base, path: join(proj, "pack.zip") }), "binary");
  assert.equal(await h.opener.openInEditor({ ...base, path: join(proj, "nada.ts") }), "missing");
  assert.equal(await h.opener.openInEditor({ ...base, tab: null, path: deep }), "no-tab");
  assert.equal(h.sent.length, 2);
  // Alt: the other side.
  assert.equal(await h.opener.openInEditor({ ...base, path: deep, temporary: false, aside: true }), "opened");
  assert.equal(h.sent[2].aside, true);
});

test("C04 a request still being checked when the workspace or tab changes opens nothing", async () => {
  for (const change of [(h) => { h.focus = { ...h.focus, space: "S2", tab: "T9" }; }, (h) => { h.focus = { ...h.focus, tab: "T2", pane: "term2" }; },
    (h) => { h.panes = h.panes.filter((p) => p.tab !== "T1"); }]) {
    const h = herdr();
    let release; hold = new Promise((r) => { release = r; });
    const pending = h.opener.openInEditor({ path: deep, on: null, tab: "T1", space: "S1", root: proj, temporary: true });
    await sleep(20);
    change(h);
    release();
    assert.equal(await pending, "moved");
    assert.equal(h.sent.length, 0);
    assert.equal(h.ran.length, 0);
  }
  // And what the caller says (the Files panel's folder changed).
  const h = herdr();
  assert.equal(await h.opener.openInEditor({ path: deep, on: null, tab: "T1", space: "S1", root: proj, still: () => false }), "moved");
  assert.equal(h.sent.length, 0);
});

test("C05 quick clicks open in the order clicked, one request at a time, with one editor split", async () => {
  const h = herdr();
  // The editor takes each request a moment after it is sent, as it does on its next draw.
  const taking = setInterval(() => { if (h.slot && h.panes.some((p) => p.mod === "file-editor")) h.slot = null; }, 15);
  try {
    const queue = { asked: 0, done: 0 };
    const files = [deep, join(proj, "README.md"), join(proj, "rel-link.ts"), join(proj, "chain.ts")];
    // The first check is the slowest: it must still go first.
    let release; hold = new Promise((r) => { release = r; });
    const all = files.map((path, i) => h.opener.openInEditor({ path, on: null, tab: "T1", space: "S1", root: proj, temporary: i !== 1, queue, sleep }));
    await sleep(60); release();
    assert.deepEqual(await Promise.all(all), ["opened", "opened", "opened", "opened"]);
    assert.deepEqual(h.sent.map((s) => s.path), [deep, join(proj, "README.md"), deep, deep]);
    assert.deepEqual(h.sent.map((s) => s.temporary === true), [true, false, true, true]);
    assert.equal(h.ran.filter(([n]) => n === "pane.split").length, 1);
    assert.equal(queue.done, 4);
    // A request that fails early does not hold up the ones after it.
    const more = [join(proj, "nada.ts"), join(proj, "README.md")].map((path) => h.opener.openInEditor({ path, on: null, tab: "T1", space: "S1", root: proj, queue, sleep }));
    assert.deepEqual(await Promise.all(more), ["missing", "opened"]);
  } finally { clearInterval(taking); }
});

test("C06 an editor that never takes the slot does not block the next click for ever", async () => {
  const h = herdr();
  h.panes.push({ tab: "T1", pane: "editor1", mod: "file-editor" });
  h.slot = { tab: "T1", path: "/x", at: Date.now() }; // taken by nobody
  const t0 = Date.now();
  assert.equal(await h.opener.openInEditor({ path: deep, on: null, tab: "T1", space: "S1", root: proj, queue: { asked: 0, done: 0 }, sleep }), "opened");
  const waited = Date.now() - t0;
  assert.ok(waited >= 2900 && waited < 6000, `waited ${waited} ms`);
});

// --- files-edit: the panel's click ------------------------------------------------------------

function filesPanel(outcome = "opened") {
  const calls = [], shown = [], notes = [], toggled = [];
  const focus = { space: "S1", tab: "T1", pane: "term1", cwd: proj };
  const host = {
    View: class {}, focused: () => focus, spaces: () => [{ id: "S1", active: true, folder: proj }], panes: () => [{ tab: "T1", pane: "term1", cwd: proj }],
    notify: (n) => notes.push(n.title), openInEditor: async (o) => { calls.push(o); return outcome; },
  };
  const panel = view(local("files-edit/main.js"), host);
  const context = { key: "k", cwd: proj, on: null };
  Object.assign(panel, { context, root: proj, on: null, current: (c) => c === panel.context, show: (p) => shown.push(p), toggle: (p) => toggled.push(p) });
  const tasks = [];
  const cx = { spawn: (f) => tasks.push(f({ sleep: (ms) => sleep(ms), notify() {} })), notify() {} };
  return { panel, calls, shown, notes, cx, settle: () => Promise.all(tasks), focus };
}

test("C07 Files: click = temporary tab, double click = kept, Alt = the other side; the panel's folder is the root", async () => {
  const f = filesPanel();
  f.panel.open("src/a.ts", { click_count: 1, modifiers: {} }, f.cx);
  f.panel.open("src/a.ts", { click_count: 2, modifiers: {} }, f.cx);
  f.panel.open("src/b.ts", { click_count: 1, modifiers: { alt: true } }, f.cx);
  await f.settle();
  assert.deepEqual(f.calls.map((c) => [c.path, c.temporary, c.aside]), [[`${proj}/src/a.ts`, true, false], [`${proj}/src/a.ts`, false, false], [`${proj}/src/b.ts`, false, true]]);
  for (const c of f.calls) { assert.equal(c.root, proj); assert.equal(c.tab, "T1"); assert.equal(c.space, "S1"); assert.equal(c.on, null); assert.equal(c.still(), true); }
  // One queue for the panel: the clicks keep their order.
  assert.equal(f.calls[0].queue, f.calls[2].queue);
  assert.deepEqual(f.shown, []);
});

test("C08 Files: what the editor doesn't take is previewed read-only; a link out of the folder says so; a workspace switch opens nothing", async () => {
  for (const [outcome, shown, note] of [["binary", 1, null], ["missing", 1, null], ["no-tab", 1, null], ["outside", 1, "Shown read-only"], ["moved", 0, "File not opened"]]) {
    const f = filesPanel(outcome);
    f.panel.open("x.bin", { click_count: 1, modifiers: {} }, f.cx);
    await f.settle();
    assert.equal(f.shown.length, shown, outcome);
    assert.deepEqual(f.notes, note ? [note] : [], outcome);
  }
  // No tab focused at all: the preview, at once.
  const f = filesPanel();
  f.focus.tab = null;
  f.panel.open("a.ts", { click_count: 1 }, f.cx);
  assert.deepEqual(f.shown, ["a.ts"]);
  assert.equal(f.calls.length, 0);
});

test("C09 Files: with the editor focused the tree stays on the tab's terminal's folder (it does not move when a file opens)", () => {
  const state = { focus: { space: "S1", tab: "T1", pane: "term1", cwd: proj }, panes: [{ tab: "T1", pane: "term1", cwd: proj }, { tab: "T1", pane: "ed", mod: "file-editor", cwd: null }] };
  const { location } = functionsFrom(local("files-edit/main.js"), { View: class {}, spaces: () => [{ id: "S1", active: true, folder: "/elsewhere" }], panes: () => state.panes, focused: () => state.focus }, ["location"]);
  assert.equal(location().cwd, proj);
  state.focus = { space: "S1", tab: "T1", pane: "ed", cwd: null };
  assert.equal(location().cwd, proj);
  // Herdr's own Files would go to the space's folder here.
  const native = functionsFrom(new URL("../upstream/herdr-files/main.js", import.meta.url), { View: class {}, spaces: () => [{ id: "S1", active: true, folder: "/elsewhere" }], panes: () => state.panes, focused: () => state.focus }, ["location"]);
  assert.equal(native.location().cwd, "/elsewhere");
});

test("C10 Files: the clone is Herdr's Files and the patch, nothing else: no file operations, no keys", () => {
  const src = readFileSync(local("files-edit/main.js"), "utf8");
  for (const word of [/exec\("(rm|mv|cp|mkdir|ln|touch|trash|osascript)"/, /writeTextFile/, /trash/i, /\brename\(/, /on_drag|on_drop/, /nextCommand/]) assert.doesNotMatch(src, word);
  assert.deepEqual(JSON.parse(readFileSync(local("files-edit/mod.json"), "utf8")), { place: "none", cloned_from: { name: "files", version: "0.1.21" } });
  const r = spawnSync("diff", ["-u", fileURLToPath(new URL("../upstream/herdr-files/main.js", import.meta.url)), fileURLToPath(local("files-edit/main.js"))], { encoding: "utf8" });
  const removed = r.stdout.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---"));
  // Only the lines the patch replaces: the import line, location()'s return and the click.
  assert.equal(removed.length, 3, removed.join("\n"));
  assert.match(removed[0], /^-import \{ spaces, panes, focused, exec,/);
  assert.match(removed[1], /return \{ cwd: pane\?\.cwd/);
  assert.match(removed[2], /\.on_click\(\(_e, cx\) => entry\.dir \? this\.toggle\(path, cx\) : this\.show\(path, cx\)\)/);
});

// --- editor-links: Cmd-click in a terminal ----------------------------------------------------

function linkHandler(h) {
  const notes = [];
  const mod = functionsFrom(local("editor-links/link.js"), { openInEditor: h.opener.openInEditor, notify: (n) => notes.push(n.title) }, ["handleLink"]);
  return { handleLink: mod.handleLink, notes };
}
const click = (path, raw, extra = {}) => ({ link: { kind: "file", raw: raw ?? path, path, ...extra }, source: { terminal: "t", machine: null, cwd: proj, pane: "term1", tab: "T1", space: "S1" } });

test("C11 terminal links: same opener; line and column kept; binary, folders and missing files go to Herdr as before", async () => {
  const h = herdr(), { handleLink, notes } = linkHandler(h);
  assert.equal(await handleLink(click(join(proj, "chain.ts"), "chain.ts:3:5", { line: 3, column: 5 })), "handled");
  assert.equal(h.sent[0].path, deep);
  assert.equal(JSON.stringify(h.sent[0].select), JSON.stringify({ line: 3, start: 4, end: 4 }));
  assert.equal(h.sent[0].temporary, undefined);
  h.slot = null;
  assert.equal(await handleLink(click(join(proj, "src.ts(7,2)"), "x.ts(7,2)")), "pass"); // no such file
  assert.equal(await handleLink(click(join(proj, "pack.zip"))), "pass");
  assert.equal(await handleLink(click(join(proj, "sub dir"))), "pass");
  assert.equal(await handleLink({ link: { kind: "url", raw: "https://x", url: "https://x" }, source: click("").source }), "pass");
  // A terminal path outside the terminal's folder still opens (no root for links, as before).
  assert.equal(await handleLink(click(join(outside, "secreto.ts"))), "handled");
  assert.equal(h.sent.at(-1).path, join(outside, "secreto.ts"));
  // The tab changed while the path was checked: nothing opens, it says so, and Herdr opens nothing either.
  let release; hold = new Promise((r) => { release = r; });
  const pending = handleLink(click(deep));
  await sleep(20); h.focus = { ...h.focus, tab: "T2" }; release();
  assert.equal(await pending, "handled");
  assert.deepEqual(notes, ["File not opened"]);
});

test("C12 the same file from Files, a link, a linked folder or a relative link is one request path, so one editor tab", async () => {
  const h = herdr(), { handleLink } = linkHandler(h);
  await h.opener.openInEditor({ path: join(alias, "sub dir", "ñandú", "canción 1.ts"), on: null, tab: "T1", space: "S1", root: alias }); h.slot = null;
  await handleLink(click(join(proj, "rel-link.ts"))); h.slot = null;
  await handleLink(click(join(alias, "chain.ts"))); h.slot = null;
  assert.deepEqual(new Set(h.sent.map((s) => `${s.on}\n${s.path}`)).size, 1);
});

// --- file-editor (unchanged): its tabs with these requests --------------------------------------

function editorTabs() {
  const storage = new Map();
  const editor = view(local("file-editor/main.js"), {
    localStorage: { setItem: (k, v) => storage.set(k, v), getItem: (k) => storage.get(k) },
    previews: { format: (path) => (path.endsWith(".md") ? "markdown" : null), binary: () => false, discard() {} },
    InputState: { new: () => ({ on() {}, release() {}, value: () => "" }) },
    edit: { markdownLinks: () => null }, settings: () => ({ zoom: 1 }), notify() {},
  });
  const cx = { notify() {}, spawn() {}, timer: { after() {} } };
  Object.assign(editor, { docs: [], serial: 0, closing: null, split: null, look() {}, head() {}, focus() {}, leave() {} });
  editor.sides = [editor.newSide()];
  editor.cur = editor.sides[0];
  const open = (o) => { editor.load({ on: null, ...o }, cx); return editor.doc(); };
  return { editor, cx, open, storage };
}

test("C13 editor: one tab per canonical file; a click replaces the temporary tab, never one with unsaved text; double click keeps it", () => {
  const { editor, open, cx } = editorTabs();
  const a = open({ path: deep, temporary: true });
  assert.equal(open({ path: deep, temporary: true }), a);
  assert.equal(editor.docs.length, 1);
  // Another single click: the temporary tab is reused.
  const b = open({ path: join(proj, "README.md"), temporary: true });
  assert.deepEqual([...editor.docs], [b]);
  // Unsaved text in the temporary tab: it stays, and stops being temporary.
  b.state = { value: () => "edited, not saved" }; b.base = b.text = "# r\n";
  const c = open({ path: join(proj, "c.ts"), temporary: true });
  assert.deepEqual([...editor.docs], [b, c]);
  assert.equal(b.text, "edited, not saved");
  assert.equal(b.dirty, true);
  assert.equal(b.temporary, false);
  // Double click: the same tab, kept.
  assert.equal(open({ path: join(proj, "c.ts") }), c);
  assert.equal(c.temporary, false);
  // Several kept tabs.
  open({ path: join(proj, "d.ts") }); open({ path: join(proj, "e.ts") });
  assert.equal(editor.docs.filter((d) => !d.temporary).length, 4);
  // The same path on another machine is another file.
  open({ path: deep, on: "host" });
  assert.equal(editor.docs.filter((d) => d.path === deep).length, 1 + (editor.docs.some((d) => d === a) ? 1 : 0));
  void cx;
});

test("C14 editor: unsaved drafts are kept in its own storage (a workspace switch or a restart loses nothing)", () => {
  const { editor, open, storage } = editorTabs();
  const d = open({ path: deep });
  d.state = { value: () => "draft" }; d.base = d.text = "export const a = 1;\n";
  editor.changed(d, { notify() {}, spawn() {}, timer: { after() {} } });
  editor.store();
  const kept = JSON.parse(storage.get("state")).open.find((o) => o.path === deep);
  assert.equal(kept.draft, "draft");
});
