// M4.4.1: the project context resolver (flutter/context.mjs) on synthetic folders. Read-only: the
// resolver only lists folders and reads pubspec.yaml; nothing here runs Flutter or touches a session.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, realpathSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveContext, nodeIo, herdrIo, LIMITS } from "../mods/flutter/context.mjs";

const io = nodeIo(fsp);

/** A fake home with a tree; returns helpers. Everything is under the fake $HOME, as real projects are. */
function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "flctx-")));
  const p = (...x) => join(home, ...x);
  const app = (dir, name, { platforms = ["ios", "android"], mains = ["main.dart"], plugin = false } = {}) => {
    mkdirSync(p(dir, "lib"), { recursive: true });
    for (const x of platforms) mkdirSync(p(dir, x), { recursive: true });
    for (const m of mains) writeFileSync(p(dir, "lib", m), "void main() {}\n");
    writeFileSync(p(dir, "pubspec.yaml"), `name: ${name}\ndependencies:\n  flutter:\n    sdk: flutter\n${plugin ? "flutter:\n  plugin:\n    platforms: {}\n" : ""}`);
    return p(dir);
  };
  const pkg = (dir, name, flutter = true) => {
    mkdirSync(p(dir, "lib"), { recursive: true });
    writeFileSync(p(dir, "pubspec.yaml"), `name: ${name}\n${flutter ? "dependencies:\n  flutter:\n    sdk: flutter\n" : "dependencies:\n  path: any\n"}`);
    return p(dir);
  };
  const workspace = (dir, members) => { mkdirSync(p(dir), { recursive: true }); writeFileSync(p(dir, "pubspec.yaml"), `name: ${dir.split("/").pop().replace(/-/g, "_")}\nworkspace:\n${members.map((m) => `  - ${m}`).join("\n")}\n`); return p(dir); };
  const git = (dir) => { mkdirSync(p(dir, ".git"), { recursive: true }); return p(dir); };
  const cleanup = () => { try { rmSync(home, { recursive: true, force: true }); } catch { /* chmod'ed */ } };
  return { home, p, app, pkg, workspace, git, cleanup };
}
const run = (w, input) => resolveContext({ home: w.home, space: { id: "spc1", folder: null }, ...input }, io);
const names = (r) => r.candidates.map((c) => c.name);

test("1 standard app: a terminal in it selects it, with its platforms and entry points", async () => {
  const w = world();
  try {
    const a = w.app("sample-app", "sample_app", { mains: ["main.dart", "main_dev.dart"] });
    const r = await run(w, { focusedCwd: a });
    assert.equal(r.status, "selected"); assert.equal(r.reason, "focused-terminal-in-app");
    assert.equal(r.project.dir, a); assert.equal(r.project.name, "sample_app");
    assert.deepEqual(r.project.platforms, ["ios", "android"]); assert.deepEqual(r.project.targets, ["lib/main.dart", "lib/main_dev.dart"]);
    assert.equal(r.session.status, "none"); assert.equal(r.diagnostics.sources[0].result, "app");
  } finally { w.cleanup(); }
});

test("2 nested terminal folder: up to the app that holds it", async () => {
  const w = world();
  try {
    const a = w.app("sample-app", "sample_app");
    mkdirSync(w.p("sample-app", "lib", "features", "home", "widgets"), { recursive: true });
    const r = await run(w, { focusedCwd: w.p("sample-app", "lib", "features", "home", "widgets") });
    assert.equal(r.status, "selected"); assert.equal(r.project.dir, a);
  } finally { w.cleanup(); }
});

test("3 monorepo with one runnable app: a package terminal leads to the repository and its only app", async () => {
  const w = world();
  try {
    w.workspace("mono", ["apps/mobile", "packages/ui"]);
    const a = w.app("mono/apps/mobile", "mobile"); w.pkg("mono/packages/ui", "ui");
    const r = await run(w, { focusedCwd: w.p("mono", "packages", "ui", "lib") });
    assert.equal(r.status, "selected"); assert.equal(r.reason, "single-candidate"); assert.equal(r.project.dir, a);
    assert.equal(r.diagnostics.sources[0].result, "package"); assert.equal(r.diagnostics.sources[0].root, w.p("mono"));
  } finally { w.cleanup(); }
});

test("4 monorepo with several apps: inside one selects it; at the root, the person chooses among only those", async () => {
  const w = world();
  try {
    w.workspace("mono", ["apps/alpha", "apps/beta", "packages/core"]);
    const alpha = w.app("mono/apps/alpha", "alpha"); w.app("mono/apps/beta", "beta"); w.pkg("mono/packages/core", "core");
    const inAlpha = await run(w, { focusedCwd: alpha, space: { id: "s", folder: w.p("mono") } });
    assert.equal(inAlpha.status, "selected"); assert.equal(inAlpha.project.name, "alpha"); assert.deepEqual(names(inAlpha), ["alpha", "beta"]);
    const atRoot = await run(w, { focusedCwd: w.p("mono") });
    assert.equal(atRoot.status, "choose"); assert.equal(atRoot.reason, "several-candidates"); assert.deepEqual(names(atRoot), ["alpha", "beta"]);
    assert.equal(atRoot.project, null);
  } finally { w.cleanup(); }
});

test("5 shared Dart package alone: never offered as an app", async () => {
  const w = world();
  try {
    w.git("lib-repo"); w.pkg("lib-repo/packages/ui", "ui"); w.pkg("lib-repo/packages/dartonly", "dartonly", false);
    w.app("lib-repo/packages/plug", "plug", { plugin: true });
    const r = await run(w, { focusedCwd: w.p("lib-repo", "packages", "ui") });
    assert.equal(r.status, "none"); assert.equal(r.reason, "no-app-found"); assert.deepEqual(r.candidates, []);
  } finally { w.cleanup(); }
});

test("6 duplicate app names: labels tell them apart; nothing chosen without a terminal in one", async () => {
  const w = world();
  try {
    w.git("repo"); w.app("repo/client/app", "app"); w.app("repo/admin/app", "app");
    const r = await run(w, { focusedCwd: w.p("repo") });
    assert.equal(r.status, "choose"); assert.deepEqual(r.candidates.map((c) => c.label).sort(), ["app · admin/app", "app · client/app"]);
  } finally { w.cleanup(); }
});

test("7 non-mobile projects: a Flutter app without iOS/Android and a Node project are not mobile apps", async () => {
  const w = world();
  try {
    const desk = w.app("desk", "desk", { platforms: ["macos", "web"] });
    mkdirSync(w.p("web-node"), { recursive: true }); writeFileSync(w.p("web-node", "package.json"), "{}"); w.git("web-node");
    const r1 = await run(w, { focusedCwd: desk });
    assert.equal(r1.status, "none"); assert.equal(r1.diagnostics.sources[0].result, "other");
    const r2 = await run(w, { focusedCwd: w.p("web-node") });
    assert.equal(r2.status, "none"); assert.equal(r2.diagnostics.sources[0].result, "repository");
  } finally { w.cleanup(); }
});

test("8 collection folders ($HOME, a projects folder) are never scanned", async () => {
  const w = world();
  try {
    for (let i = 0; i < 6; i++) w.app(`Projects/app${i}`, `app${i}`);
    const r1 = await run(w, { focusedCwd: w.p("Projects"), space: { id: "s", folder: w.home } });
    assert.equal(r1.status, "none"); assert.equal(r1.reason, "collection-not-scanned");
    assert.deepEqual(r1.diagnostics.sources.map((s) => s.result), ["collection", "collection"]); assert.equal(r1.diagnostics.dirs, 0, "no folder scanned");
    // Even when $HOME itself is a git checkout (dotfiles), neither it nor a folder under it is scanned from above.
    w.git("");
    const r2 = await run(w, { focusedCwd: w.p("Projects"), space: { id: "s", folder: w.home } });
    assert.equal(r2.status, "none"); assert.equal(r2.diagnostics.dirs, 0, "a git $HOME is not a repository to scan");
  } finally { w.cleanup(); }
});

test("9 several terminal folders: the focused one decides; without focus, agreeing terminals decide, disagreeing ones ask", async () => {
  const w = world();
  try {
    const a = w.app("a", "a"), b = w.app("b", "b");
    const f = await run(w, { focusedCwd: b, terminalCwds: [a, a] });
    assert.equal(f.project.dir, b); assert.equal(f.reason, "focused-terminal-in-app");
    const agree = await run(w, { focusedCwd: null, terminalCwds: [a, w.p("a", "lib")] });
    assert.equal(agree.project.dir, a); assert.equal(agree.reason, "terminals-in-app");
    const disagree = await run(w, { focusedCwd: null, terminalCwds: [a, b] });
    assert.equal(disagree.status, "choose"); assert.equal(disagree.reason, "terminals-disagree");
  } finally { w.cleanup(); }
});

test("10 stale remembered project: a deleted app is reported and never selected; a valid one breaks a tie", async () => {
  const w = world();
  try {
    w.git("repo"); const x = w.app("repo/x", "x"); w.app("repo/y", "y");
    const tie = await run(w, { focusedCwd: w.p("repo"), remembered: { project: x, device: null } });
    assert.equal(tie.project.dir, x); assert.equal(tie.reason, "remembered");
    const stale = await run(w, { focusedCwd: w.p("repo"), remembered: { project: w.p("repo", "gone"), device: null } });
    assert.equal(stale.status, "choose"); assert.ok(stale.diagnostics.missing.includes(w.p("repo", "gone")));
    const noId = await run(w, { space: null, focusedCwd: w.p("repo"), remembered: { project: x } });
    assert.equal(noId.status, "choose", "without a workspace identity the memory is not used"); assert.equal(noId.diagnostics.identity, "missing");
  } finally { w.cleanup(); }
});

test("11 renamed or moved project: the old path is missing, the new one resolves; sessions on the old path are stale", async () => {
  const w = world();
  try {
    const old = w.app("old-name", "app1");
    renameSync(old, w.p("new-name"));
    const r = await run(w, { focusedCwd: w.p("new-name"), remembered: { project: old }, sessions: [{ session: "aaaa0001", project: old, device: "D1", alive: true }] });
    assert.equal(r.project.dir, w.p("new-name")); assert.equal(r.session.status, "none");
    assert.ok(r.diagnostics.sources.some((s) => s.source === "session" && s.result === "stale"));
    const gone = await run(w, { focusedCwd: old });
    assert.equal(gone.status, "none"); assert.equal(gone.diagnostics.sources[0].result, "missing");
  } finally { w.cleanup(); }
});

test("12 symbolic links: a linked terminal folder resolves to the real app; links are not followed while scanning; loops are harmless", async () => {
  const w = world();
  try {
    const real = w.app("real/app", "linked_app");
    symlinkSync(real, w.p("shortcut"));
    const r = await run(w, { focusedCwd: w.p("shortcut"), sessions: [{ session: "aaaa0002", project: w.p("shortcut"), device: "D1", alive: true }] });
    assert.equal(r.project.dir, real, "canonical"); assert.equal(r.session.status, "attach", "a session given through the link matches the real path");
    w.git("repo"); w.app("repo/inner", "inner"); symlinkSync(real, w.p("repo", "outside")); symlinkSync(w.p("repo"), w.p("repo", "loop"));
    const s = await run(w, { focusedCwd: w.p("repo") });
    assert.deepEqual(names(s), ["inner"], "the linked app outside the repository is not pulled in");
    assert.ok(s.diagnostics.links.includes(w.p("repo", "outside")) && s.diagnostics.links.includes(w.p("repo", "loop")));
    symlinkSync(w.p("l2"), w.p("l1")); symlinkSync(w.p("l1"), w.p("l2"));
    assert.equal((await run(w, { focusedCwd: w.p("l1") })).diagnostics.sources[0].result, "missing");
  } finally { w.cleanup(); }
});

test("13 permission-denied folders are reported and skipped; the rest still resolves", async () => {
  const w = world();
  try {
    w.git("repo"); w.app("repo/ok", "ok_app"); w.app("repo/locked/app", "hidden_app");
    chmodSync(w.p("repo", "locked"), 0o000);
    try {
      const r = await run(w, { focusedCwd: w.p("repo") });
      assert.deepEqual(names(r), ["ok_app"]); assert.equal(r.project.name, "ok_app");
      assert.ok(r.diagnostics.denied.includes(w.p("repo", "locked")));
    } finally { chmodSync(w.p("repo", "locked"), 0o755); }
  } finally { w.cleanup(); }
});

test("14 compatible managed session: same canonical project and device → attach; the session's device is proposed", async () => {
  const w = world();
  try {
    const a = w.app("sample-app", "sample_app");
    const sessions = [{ session: "0a1b2c3d", project: a, device: "SIM-1", deviceName: "iPhone 17 Pro", alive: true, phase: "running" }];
    const r = await run(w, { focusedCwd: a, sessions });
    assert.equal(r.session.status, "attach"); assert.equal(r.session.match.session, "0a1b2c3d"); assert.deepEqual(r.device, { id: "SIM-1", source: "session" });
    const withDevice = await run(w, { focusedCwd: a, sessions, device: "SIM-1" });
    assert.equal(withDevice.session.status, "attach");
    const otherDevice = await run(w, { focusedCwd: a, sessions, device: "EMU-2", devices: [{ id: "EMU-2", platform: "android" }] });
    assert.equal(otherDevice.session.status, "other-device", "never attaches to a session on another device"); assert.equal(otherDevice.device.id, "EMU-2");
    const ended = await run(w, { focusedCwd: a, sessions: [{ ...sessions[0], alive: false }] });
    assert.equal(ended.session.status, "none", "an ended session is not attached");
    const unknown = await run(w, { focusedCwd: a, sessions: [{ ...sessions[0], alive: null }] });
    assert.equal(unknown.session.status, "none", "unknown liveness (sandbox) is never treated as attachable");
  } finally { w.cleanup(); }
});

test("15 unrelated managed session: a running app elsewhere never overrides the app being worked on", async () => {
  const w = world();
  try {
    const mine = w.app("mine", "mine"), other = w.app("other", "other");
    const r = await run(w, { focusedCwd: mine, sessions: [{ session: "bbbb0001", project: other, device: "SIM-1", alive: true }] });
    assert.equal(r.project.dir, mine); assert.equal(r.session.status, "none");
    assert.deepEqual(r.diagnostics.unrelatedSessions.map((s) => s.session), ["bbbb0001"]);
  } finally { w.cleanup(); }
});

test("16 several compatible sessions: the person chooses; a session breaks a tie between apps only when it is the only one", async () => {
  const w = world();
  try {
    w.git("repo"); const x = w.app("repo/x", "x"), y = w.app("repo/y", "y");
    const two = [{ session: "cccc0001", project: x, device: "SIM-1", alive: true }, { session: "cccc0002", project: x, device: "EMU-1", alive: true }];
    const r = await run(w, { focusedCwd: x, sessions: two });
    assert.equal(r.session.status, "choose"); assert.deepEqual(r.session.options.map((s) => s.session), ["cccc0001", "cccc0002"]); assert.equal(r.device.id, null);
    const tie = await run(w, { focusedCwd: w.p("repo"), sessions: [two[0]] });
    assert.equal(tie.project.dir, x); assert.equal(tie.reason, "managed-session"); assert.equal(tie.session.status, "attach");
    const both = await run(w, { focusedCwd: w.p("repo"), sessions: [two[0], { session: "cccc0003", project: y, device: "SIM-2", alive: true }] });
    assert.equal(both.status, "choose");
  } finally { w.cleanup(); }
});

test("17 missing or ambiguous workspace identity: memory unused and said so; direct evidence still works; nothing at all → none", async () => {
  const w = world();
  try {
    const a = w.app("a", "a");
    const amb = await run(w, { space: { id: "s", ambiguous: true }, focusedCwd: a, remembered: { project: a } });
    assert.equal(amb.diagnostics.identity, "ambiguous"); assert.equal(amb.project.dir, a); assert.ok(!amb.project.via.includes("remembered"));
    const none = await run(w, { space: null });
    assert.equal(none.status, "none"); assert.equal(none.reason, "no-sources"); assert.equal(none.diagnostics.identity, "missing");
    const bad = await run(w, { focusedCwd: "relative/path" });
    assert.equal(bad.diagnostics.sources[0].result, "invalid");
  } finally { w.cleanup(); }
});

test("18 bounded discovery: a huge repository stops at the folder budget, fast, and says it was truncated", async () => {
  const w = world();
  try {
    w.git("huge"); w.app("huge/app", "the_app");
    for (let i = 0; i < 60; i++) for (let j = 0; j < 40; j++) mkdirSync(w.p("huge", `d${i}`, `e${j}`), { recursive: true });
    const t = Date.now();
    const r = await run(w, { focusedCwd: w.p("huge"), limits: { maxDirs: 300 } });
    const ms = Date.now() - t;
    assert.ok(r.diagnostics.dirs <= 300); assert.equal(r.diagnostics.truncated, true);
    assert.ok(ms < 2000, `took ${ms} ms`);
    const full = await run(w, { focusedCwd: w.p("huge") });
    assert.equal(full.project.name, "the_app"); assert.ok(full.diagnostics.dirs <= LIMITS.maxDirs);
    // deeper than maxDepth is not reached
    w.git("deep"); w.app("deep/a/b/c/d/e/f/app", "too_deep");
    assert.equal((await run(w, { focusedCwd: w.p("deep") })).status, "none");
  } finally { w.cleanup(); }
});

test("the space folder alone in an app: its own reason, not the terminals'", async () => {
  const w = world();
  try {
    const a = w.app("solo", "solo");
    const r = await run(w, { space: { id: "s1", folder: join(a, "lib") } });
    assert.equal(r.project.dir, a); assert.equal(r.reason, "space-in-app");
    const t = await run(w, { space: { id: "s1", folder: a }, terminalCwds: [a] });
    assert.equal(t.reason, "terminals-in-app");
  } finally { w.cleanup(); }
});

test("explicit choice: a chosen app wins over the terminals; a chosen folder is looked in; a chosen non-app is not forced", async () => {
  const w = world();
  try {
    w.git("repo"); const x = w.app("repo/x", "x"), y = w.app("repo/y", "y"); const other = w.app("other", "other");
    const r = await run(w, { project: y, focusedCwd: x, sessions: [{ session: "dddd0001", project: y, device: "SIM-1", alive: true }] });
    assert.equal(r.project.dir, y); assert.equal(r.reason, "chosen"); assert.equal(r.session.status, "attach");
    const folder = await run(w, { project: w.p("repo"), focusedCwd: other });
    assert.equal(folder.status, "choose"); assert.equal(folder.reason, "chosen-folder-several"); assert.deepEqual(names(folder).sort(), ["x", "y"], "only the chosen folder's apps");
    w.git("one"); const only = w.app("one/app", "only");
    const one = await run(w, { project: w.p("one"), focusedCwd: other });
    assert.equal(one.project.dir, only); assert.equal(one.reason, "chosen-folder");
    w.pkg("pkgonly", "pkgonly");
    const notApp = await run(w, { project: w.p("pkgonly"), focusedCwd: other });
    assert.equal(notApp.project.dir, other, "a chosen package is not forced; the terminal's app stays"); assert.equal(notApp.reason, "focused-terminal-in-app");
  } finally { w.cleanup(); }
});

test("herdrIo: system tools by absolute path, no shell; missing, denied and links mapped", async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const p = args.at(-1);
    if (cmd === "/bin/realpath") return p === "/a" ? { code: 0, stdout: "/real/a\n" } : { code: 1, stdout: "", stderr: "No such file" };
    if (cmd === "/bin/ls") return p === "/a" ? { code: 0, stdout: "pubspec.yaml\nlib\n" } : p === "/locked" ? { code: 1, stderr: "ls: /locked: Permission denied" } : { code: 1, stderr: "No such file" };
    if (cmd === "/usr/bin/stat") return { code: 0, stdout: p === "/l" ? "Symbolic Link\n" : "Directory\n" };
    if (cmd === "/bin/test") return { code: args[0] === "-e" || p === "/a/pubspec.yaml" ? 0 : 1 };
    return { code: 127 };
  };
  const h = herdrIo({ exec, readTextFile: async () => "name: x\n" });
  assert.equal(await h.realpath("/a"), "/real/a"); assert.equal(await h.realpath("/b"), null);
  assert.deepEqual(await h.list("/a"), ["pubspec.yaml", "lib"]); assert.equal(await h.list("/locked"), undefined); assert.equal(await h.list("/none"), null);
  assert.equal(await h.kind("/l"), "link"); assert.equal(await h.kind("/a"), "dir");
  assert.equal(await h.readText("/a/pubspec.yaml"), "name: x\n"); assert.equal(await h.readText("/locked/pubspec.yaml"), undefined);
  assert.ok(calls.every((c) => c[0].startsWith("/")), "absolute tools only");
  assert.ok(!calls.some((c) => /flutter|dart|git|sh$/.test(c[0])), "nothing of the project or a shell is run");
});

test("19 remembered device not ready (M4.4 bug, v0.1.1): the only compatible device is proposed; several → a person chooses", async () => {
  const w = world();
  try {
    const a = w.app("sample-app", "sample_app");
    const SIMID = "SIM-REMEMBERED", PHONE = "PHONE0001";
    const sim = { id: SIMID, platform: "ios" }, phone = { id: PHONE, platform: "android" }, emu = { id: "emulator-5554", platform: "android" };
    const remembered = { project: a, device: SIMID };
    // iOS → Android: the remembered simulator is gone, one physical phone is ready.
    const one = await run(w, { focusedCwd: a, remembered, devices: [phone] });
    assert.deepEqual(one.device, { id: PHONE, source: "only-device", instead: SIMID });
    // Several compatible devices: nothing is proposed; the reason names the remembered one.
    const two = await run(w, { focusedCwd: a, remembered, devices: [phone, emu] });
    assert.deepEqual(two.device, { id: null, source: "remembered-absent", instead: SIMID, compatible: 2 });
    // None ready: nothing, said.
    const none = await run(w, { focusedCwd: a, remembered, devices: [] });
    assert.deepEqual(none.device, { id: null, source: "remembered-absent", instead: SIMID, compatible: 0 });
    // The remembered device is back: it wins again over the other device (memory never replaced).
    const back = await run(w, { focusedCwd: a, remembered, devices: [phone, sim] });
    assert.deepEqual(back.device, { id: SIMID, source: "remembered" });
    // A person's choice wins over the remembered device and over the proposal.
    const chosen = await run(w, { focusedCwd: a, remembered, device: PHONE, devices: [phone, sim] });
    assert.deepEqual(chosen.device, { id: PHONE, source: "chosen" });
    // Android → iOS: the remembered phone is unplugged, one simulator is booted.
    const toIos = await run(w, { focusedCwd: a, remembered: { project: a, device: PHONE }, devices: [sim] });
    assert.deepEqual(toIos.device, { id: SIMID, source: "only-device", instead: PHONE });
    // The only device ready does not fit the app: never proposed.
    const ios = w.app("ios-only", "ios_only", { platforms: ["ios"] });
    const misfit = await run(w, { focusedCwd: ios, remembered: { project: ios, device: SIMID }, devices: [phone] });
    assert.deepEqual(misfit.device, { id: null, source: "remembered-absent", instead: SIMID, compatible: 0 });
    // Devices not known yet (tools not ready): the remembered device is kept as it was.
    const unknown = await run(w, { focusedCwd: a, remembered, devices: null });
    assert.deepEqual(unknown.device, { id: SIMID, source: "remembered" });
    // Memory of another app does not count; no memory: the only device, without `instead`.
    const fresh = await run(w, { focusedCwd: a, devices: [phone] });
    assert.deepEqual(fresh.device, { id: PHONE, source: "only-device" });
    // A live session of this app always wins: its device is never swapped for the proposal.
    const sessions = [{ session: "0a1b2c3d", project: a, device: SIMID, deviceName: "iPhone 17 Pro", alive: true, phase: "running" }];
    const live = await run(w, { focusedCwd: a, remembered: { project: a, device: PHONE }, sessions, devices: [sim] });
    assert.equal(live.session.status, "attach"); assert.deepEqual(live.device, { id: SIMID, source: "session" });
    const liveGone = await run(w, { focusedCwd: a, remembered, sessions, devices: [phone] });
    assert.equal(liveGone.session.status, "attach", "a live session is not dropped because its device is not listed");
    assert.deepEqual(liveGone.device, { id: SIMID, source: "session" });
  } finally { w.cleanup(); }
});
