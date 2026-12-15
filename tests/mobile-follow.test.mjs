// Mobile Workspace, M4.4.3: Devices in follow mode (props {follow: true}) and the Flutter workspace,
// joined by a simulated shared() (the contract in mobile.mjs). Synthetic devices and sessions only:
// every command either panel runs is recorded here, nothing real is started.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as mobile from "../mods/flutter/mobile.mjs";
import { local, nodes, byId, textOf, ticks, makeCx, herdr, SIM1, SIM2, EMU, PHONE, devicesPanel, launches, arg, flutterPanel, settleFlutter, runningSes } from "./mobile-harness.mjs";

// --- tests ------------------------------------------------------------------------------------------------

test("contract: one file in both mods; prune keeps live tabs, drops gone ones, and nothing when tabs are unknown", () => {
  assert.equal(readFileSync(local("flutter/mobile.mjs"), "utf8"), readFileSync(local("devices/mobile.mjs"), "utf8"), "mods/flutter/mobile.mjs and mods/devices/mobile.mjs are the same");
  const map = { t1: { at: 1 }, t2: { at: 2 }, bad: "x" };
  assert.deepEqual(Object.keys(mobile.prune(map, new Set(["t1"]))), ["t1"]);
  assert.deepEqual(Object.keys(mobile.prune(map, null)).sort(), ["t1", "t2"], "unknown tabs (spaces() empty): nothing removed");
  assert.equal(mobile.liveTabs(() => []), null);
  assert.deepEqual(Object.keys(mobile.prune({ a: { at: 1000 }, b: { at: 100 } }, null, { maxAge: 500, now: 1200 })), ["a"]);
  for (const bad of [{ id: "a b" }, { id: "-rf" }, { id: "../x" }, { id: "" }, null, { name: "iPhone" }]) assert.equal(mobile.deviceOf(bad), null, JSON.stringify(bad));
  assert.equal(mobile.deviceOf({ id: "A0A0A0A0-1111-4222-8333-444444444444", platform: "ios" }).id, "A0A0A0A0-1111-4222-8333-444444444444");
});

test("legacy Devices: without the prop nothing of follow mode runs; its commands still act", async () => {
  const H = herdr(); const t = H.tab("s1", "t1"); H.focusOn(t, "devices");
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-f", device: SIM1, session: null, at: Date.now() } };
  const d = devicesPanel(H, { props: {} });
  const cx = makeCx();
  assert.equal(d.m.follow, false);
  const v = d.m.render(cx); await ticks();
  assert.equal(byId(v, "follow-head"), null); assert.match(textOf(v), /Android phones/);
  assert.equal(d.m.simSelected, null, "never follows without the prop"); assert.equal(d.m.fid, null);
  d.m.choose("EX4MPLE0001", cx); d.m.command("start", cx); await ticks();
  assert.equal(launches(d.log).length, 1, "devices.start still starts the classic panel");
});

test("follow activation: the Flutter workspace's device is selected, never started; commands by name do nothing", async () => {
  const H = herdr(); const t = H.tab("s1", "t1");
  const f = flutterPanel(H); const cx = makeCx();
  H.focusOn(t, "flutter"); f.m.answer.device = "SIM-1"; await settleFlutter(f, cx);
  const ctx = H.store["mobile.context"].t1;
  assert.deepEqual({ space: ctx.space, pane: ctx.pane, device: ctx.device.id, session: ctx.session, project: ctx.project }, { space: "s1", pane: "t1-f", device: "SIM-1", session: null, project: "/H/app" });
  H.focusOn(t, "devices");
  const d = devicesPanel(H);
  const v = d.m.render(cx); await ticks();
  assert.equal(d.m.fid.status, "ok"); assert.equal(d.m.simSelected, "SIM-1"); assert.equal(d.m.mode, "view");
  assert.match(textOf(byId(v, "follow-head")), /📱 app.*following Flutter/);
  assert.match(textOf(byId(v, "follow-device")), /iPhone 17 Pro.*iOS simulator · booted/);
  assert.ok(byId(v, "follow-show") && byId(v, "mode-view") && byId(v, "mode-control") && byId(v, "follow-max"));
  assert.equal(launches(d.log).length, 0, "following only selects");
  for (const c of ["start", "live", "preview", "next-simulator", "next-device"]) { d.m.command(c, cx); await ticks(); }
  assert.equal(launches(d.log).length, 0, "devices.start and the others reach every copy: a follow copy ignores them");
  // Maximize: Herdr's own pane.zoom, for this pane.
  byId(v, "follow-max").click(null, cx);
  assert.equal(JSON.stringify(H.runs), JSON.stringify([["pane.zoom", { pane: "t1-d" }]]));
  // Show screen: a person's click; View only, Live (AXe), the followed UDID.
  byId(v, "follow-show").click(null, cx); await ticks();
  const [a] = launches(d.log);
  assert.equal(arg(a, "--serial"), "SIM-1"); assert.equal(arg(a, "--backend"), "axe"); assert.ok(!a.includes("--control"));
  // Control chosen with no device shown, then Flutter changes device: View only again (Control never moves).
  await d.m.finish(d.m.session, { status: "stopped" }, cx);
  d.m.setMode("control", cx); assert.equal(d.m.mode, "control");
  H.focusOn(t, "flutter"); f.m.choose({ device: "SIM-2" }, cx); await settleFlutter(f, cx);
  d.m.render(cx); assert.equal(d.m.simSelected, "SIM-2"); assert.equal(d.m.mode, "view");
  d.m.showFollowed(SIM2, cx); await ticks();
  // Flutter changes device to an Android emulator: after the session, the selection follows by id.
  await d.m.finish(d.m.session, { status: "stopped" }, cx);
  H.focusOn(t, "flutter"); f.m.choose({ device: "emulator-5554" }, cx); await settleFlutter(f, cx);
  d.m.render(cx); assert.equal(d.m.selected, "emulator-5554"); assert.equal(d.m.simSelected, null);
  assert.match(textOf(d.m.render(cx)), /Android emulator · connected/);
});

test("two workspaces, different devices and the same device: each Devices follows its own tab; one mirror per device", async () => {
  const H = herdr(); const t1 = H.tab("s1", "t1"), t2 = H.tab("s2", "t2");
  const cx = makeCx();
  const f1 = flutterPanel(H), f2 = flutterPanel(H);
  H.focusOn(t1, "flutter"); f1.m.answer.device = "SIM-1"; await settleFlutter(f1, cx);
  H.focusOn(t2, "flutter"); f2.m.answer.device = "EX4MPLE0001"; await settleFlutter(f2, cx);
  assert.deepEqual(Object.keys(H.store["mobile.context"]).sort(), ["t1", "t2"], "neither workspace removed the other's state");
  H.focusOn(t1, "devices"); const d1 = devicesPanel(H); d1.m.render(cx);
  H.focusOn(t2, "devices"); const d2 = devicesPanel(H); d2.m.render(cx);
  assert.equal(d1.m.simSelected, "SIM-1"); assert.equal(d2.m.selected, "EX4MPLE0001"); assert.equal(d2.m.simSelected, null);
  // Now both select SIM-1: both follow it; the mirror lock (the helper's) lets one show it, the other offers Show here.
  H.focusOn(t2, "flutter"); f2.m.choose({ device: "SIM-1" }, cx); await settleFlutter(f2, cx);
  d2.m.render(cx); assert.equal(d2.m.simSelected, "SIM-1");
  d1.m.showFollowed({ id: "SIM-1", platform: "ios" }, cx); await ticks();
  assert.equal(launches(d1.log).length, 1);
  // The helper of d2 would find the device's lock taken: it ends busy, as M2 does.
  d2.m.last = { status: "error", reason: "shown in another panel", busy: { view: d1.m.view, sid: d1.m.session.sid }, kind: "ios", backend: "axe" };
  const v2 = d2.m.render(cx);
  assert.ok(byId(v2, "show-here"), "the other panel offers Show here"); assert.equal(byId(v2, "follow-show"), null);
  assert.equal(launches(d2.log).length, 0, "never a second mirror of the same device");
});

test("hidden panel: a context published while it was hidden is read when it is shown again", async () => {
  const H = herdr(); const t = H.tab("s1", "t1"); const cx = makeCx();
  const f = flutterPanel(H); H.focusOn(t, "flutter"); f.m.answer.device = "SIM-1"; await settleFlutter(f, cx);
  H.focusOn(t, "devices"); const d = devicesPanel(H); d.m.render(cx);
  assert.equal(d.m.simSelected, "SIM-1");
  // Hidden: no render while Flutter changes device twice.
  H.focusOn(t, "flutter"); f.m.choose({ device: "SIM-2" }, cx); await settleFlutter(f, cx);
  f.m.choose({ device: "emulator-5554" }, cx); await settleFlutter(f, cx);
  assert.equal(d.m.selected, null, "nothing reached the hidden copy");
  d.m.render(cx);
  assert.equal(d.m.selected, "emulator-5554", "shown again: the latest context, read in render");
});

test("identity: unknown → nothing followed, no request used; Link here; several Devices panes → partial, requests wait", async () => {
  const H = herdr(); const t = H.tab("s1", "t1"); const cx = makeCx();
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-f", device: SIM1, session: "aaaa0001", at: Date.now() } };
  H.store["mobile.request"] = { t1: { v: 1, op: "show", id: "0123456789abcdef", space: "s1", pane: "t1-f", device: { id: "SIM-1", platform: "ios" }, session: "aaaa0001", at: Date.now() } };
  H.focus = null;
  const d = devicesPanel(H);
  let v = d.m.render(cx); await ticks();
  assert.equal(d.m.fid.status, "unlinked"); assert.ok(byId(v, "follow-link")); assert.equal(d.m.simSelected, null);
  assert.equal(launches(d.log).length, 0); assert.ok(H.store["mobile.request"].t1, "the request is left alone");
  // Several Devices panes in the tab, none focused: the tab is known, the pane is not.
  H.paneList.push({ pane: "t1-d2", terminal: null, mod: "devices", tab: "t1" });
  H.focus = { space: "s1", tab: "t1", pane: "t1-f" };
  byId(v, "follow-link").click(null, cx); v = d.m.render(cx); await ticks();
  assert.equal(d.m.fid.status, "partial"); assert.equal(d.m.simSelected, "SIM-1", "following is read-only: allowed");
  assert.equal(launches(d.log).length, 0, "a request needs a sure identity"); assert.equal(byId(v, "follow-max"), null, "no pane to maximize");
  // Linked from its own pane: now it is sure, and the request is used.
  H.focus = { space: "s1", tab: "t1", pane: "t1-d" };
  byId(v, "follow-link").click(null, cx); d.m.render(cx); await ticks();
  assert.equal(d.m.fid.status, "ok"); assert.equal(launches(d.log).length, 1);
});

test("stale and conflicting shared state: a closed workspace, another space, bad data, another Flutter pane's entry", async () => {
  const H = herdr(); const t = H.tab("s1", "t1"); const cx = makeCx();
  H.focusOn(t, "devices");
  const d = devicesPanel(H);
  // Its Flutter pane is gone: "closed", the selection does not move.
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-gone", device: SIM2, at: 1 } };
  let v = d.m.render(cx);
  assert.match(textOf(v), /Flutter workspace closed/); assert.equal(d.m.simSelected, null);
  for (const bad of [{ v: 2, space: "s1", pane: "t1-f", device: SIM2 }, { v: 1, space: "s1", pane: "t1-f", device: { id: "a b" } }, { v: 1, space: "s9", pane: "t1-f", device: SIM2 }, "x"]) {
    H.store["mobile.context"] = { t1: bad };
    v = d.m.render(cx);
    assert.equal(d.m.simSelected, null, JSON.stringify(bad)); assert.match(textOf(v), /not usable|not following/);
  }
  // Display names never match: the id does.
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-f", device: { id: "SIM-9", name: "iPhone 17 Pro", platform: "ios" }, at: 1 } };
  v = d.m.render(cx);
  assert.equal(d.m.simSelected, "SIM-9"); assert.match(textOf(byId(v, "follow-device")), /not found among the iOS simulators/);
  assert.equal(byId(v, "follow-show").click, null, "Show screen is disabled");
  // A second Flutter workspace in the same tab never overwrites the first one's entry.
  H.paneList.push({ pane: "t1-f2", terminal: null, mod: "flutter", tab: "t1" });
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-f", device: SIM1, at: 1 } };
  const f2 = flutterPanel(H); H.focus = { space: "s1", tab: "t1", pane: "t1-f2" }; f2.m.answer.device = "SIM-2";
  const fv = (await settleFlutter(f2, cx), f2.m.render(cx));
  assert.equal(H.store["mobile.context"].t1.pane, "t1-f"); assert.equal(f2.m.conflict, true); assert.match(textOf(fv), /Another Flutter workspace/);
  assert.equal(f2.m.wsId.status, "ok");
  await f2.m.close();
  assert.equal(H.store["mobile.context"].t1.pane, "t1-f", "closing the second workspace leaves the first one's entry");
  // Entries of tabs that no longer exist are pruned by the next writer; live tabs stay.
  H.store["mobile.context"].tOld = { v: 1, space: "s0", pane: "x", at: 1 };
  const t2 = H.tab("s2", "t2"); const f3 = flutterPanel(H); H.focusOn(t2, "flutter"); f3.m.answer.device = "SIM-1"; await settleFlutter(f3, cx);
  assert.deepEqual(Object.keys(H.store["mobile.context"]).sort(), ["t1", "t2"]);
});

test("requests: stale ones are dropped, handled ones never replayed after a reconnection; a valid one waits for its session", async () => {
  const H = herdr(); const t = H.tab("s1", "t1"); const cx = makeCx();
  H.focusOn(t, "devices");
  const ctx = (session) => ({ t1: { v: 1, space: "s1", pane: "t1-f", device: SIM1, session, at: Date.now() } });
  const req = (over = {}) => ({ t1: { v: 1, op: "show", id: "00000000000000a1", space: "s1", pane: "t1-f", device: { id: "SIM-1", platform: "ios" }, session: "aaaa0001", at: Date.now(), ...over } });
  // Stale (older than 60 s): consumed, nothing shown.
  H.store["mobile.context"] = ctx("aaaa0001"); H.store["mobile.request"] = req({ at: Date.now() - 61000 });
  const store = {};
  let d = devicesPanel(H, { store }); let v = d.m.render(cx); await ticks();
  assert.equal(launches(d.log).length, 0); assert.equal(H.store["mobile.request"].t1, undefined, "its own entry removed");
  assert.match(textOf(d.m.render(cx)), /not used \(stale\)/);
  // Valid, but the context does not have the new session yet: waits, untouched.
  H.store["mobile.context"] = ctx(null); H.store["mobile.request"] = req({ id: "00000000000000a2" });
  d = devicesPanel(H, { store }); d.m.render(cx); await ticks();
  assert.equal(launches(d.log).length, 0); assert.ok(H.store["mobile.request"].t1);
  // The session is attached: shown once, View only.
  H.store["mobile.context"] = ctx("aaaa0001");
  d.m.render(cx); d.m.render(cx); await ticks(); d.m.render(cx); await ticks();
  assert.equal(launches(d.log).length, 1); assert.ok(!launches(d.log)[0].includes("--control"));
  // A reconnection (a new copy, the same request written again by an old state): not replayed.
  await d.m.finish(d.m.session, { status: "stopped" }, cx);
  H.store["mobile.request"] = req({ id: "00000000000000a2" });
  const again = devicesPanel(H, { store }); again.m.render(cx); await ticks();
  assert.equal(launches(again.log).length, 0, "a handled request id is remembered");
  // Another workspace's request (its pane) or another device: not used.
  H.store["mobile.request"] = req({ id: "00000000000000a3", pane: "t9-f" });
  again.m.render(cx); await ticks();
  assert.equal(launches(again.log).length, 0); assert.match(textOf(again.m.render(cx)), /another workspace/);
});

test("device unavailable or disconnected: said, nothing booted, nothing shown", async () => {
  const H = herdr(); const t = H.tab("s1", "t1"); const cx = makeCx();
  H.focusOn(t, "devices");
  const d = devicesPanel(H, { sims: [{ udid: "SIM-1", name: "iPhone 17 Pro", state: "shutdown" }], adb: [] });
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-f", device: SIM1, session: "aaaa0001", at: Date.now() } };
  H.store["mobile.request"] = { t1: { v: 1, op: "show", id: "00000000000000b1", space: "s1", pane: "t1-f", device: { id: "SIM-1", platform: "ios" }, session: "aaaa0001", at: Date.now() } };
  let v = d.m.render(cx); await ticks(); v = d.m.render(cx);
  assert.match(textOf(byId(v, "follow-device")), /shutdown · boot it in Devices… \(never booted automatically\)/);
  assert.match(textOf(v), /cannot be shown/);
  assert.equal(launches(d.log).length, 0);
  assert.ok(!d.log.exec.some((c) => c.includes("boot")), "no simctl boot");
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-f", device: PHONE, at: Date.now() } };
  v = d.m.render(cx);
  assert.match(textOf(byId(v, "follow-device")), /Android phone · not connected/);
  // Disconnected during a session: the M2 end, then the follow view says so; nothing restarts.
  const d2 = devicesPanel(H);
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-f", device: PHONE, at: Date.now() } };
  d2.m.render(cx); d2.m.showFollowed(PHONE, cx); await ticks();
  await d2.m.finish(d2.m.session, { status: "disconnected", reason: "The device was disconnected" }, cx);
  d2.m.devices = [];
  v = d2.m.render(cx);
  assert.match(textOf(v), /Disconnected: The device was disconnected/); assert.equal(launches(d2.log).length, 1);
});

test("switching devices while one is shown: never automatic; Switch stops it and shows the new one in View only; Control never moves", async () => {
  const H = herdr(); const t = H.tab("s1", "t1"); const cx = makeCx();
  H.focusOn(t, "devices");
  const d = devicesPanel(H);
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-f", device: EMU, at: Date.now() } };
  d.m.render(cx);
  // Control on the emulator: chosen with the panel's button, then shown.
  d.m.setMode("control", cx); d.m.showFollowed(EMU, cx); await ticks();
  const s = d.m.session; s.phase = "live"; s.state = { sid: s.sid, status: "live", control: true, width: 1080, height: 2400, orientation: "portrait", device: "Pixel 9" };
  assert.ok(launches(d.log)[0].includes("--control")); assert.ok(d.m.controlling());
  // Flutter moves to SIM-2: nothing stops, nothing starts; a banner asks.
  H.store["mobile.context"] = { t1: { v: 1, space: "s1", pane: "t1-f", device: SIM2, at: Date.now() } };
  const before = d.log.exec.length;
  let v = d.m.render(cx); await ticks();
  assert.equal(d.log.exec.length, before, "no command at all"); assert.equal(d.m.session, s); assert.ok(d.m.controlling(), "Control stays where it was");
  assert.match(textOf(byId(v, "follow-mismatch")), /Flutter now uses iPhone Air; this panel shows Pixel 9 with Control \(it stays there\)/);
  // A screen request for SIM-2 does not switch either.
  H.store["mobile.context"].t1.session = "aaaa0002";
  H.store["mobile.request"] = { t1: { v: 1, op: "show", id: "00000000000000c1", space: "s1", pane: "t1-f", device: { id: "SIM-2", platform: "ios" }, session: "aaaa0002", at: Date.now() } };
  d.m.render(cx); await ticks();
  assert.equal(launches(d.log).length, 1); assert.match(textOf(d.m.render(cx)), /until you press Switch/);
  // Switch: stop told to its own session, then SIM-2 in View only.
  byId(d.m.render(cx), "follow-switch").click(null, cx); await ticks();
  assert.ok(d.log.exec.some((c) => c[0] === "sh" && c.includes(`${s.run}/ctl.sock`) && c.includes("stop")));
  await d.m.finish(s, { status: "stopped" }, cx); await ticks();
  const second = launches(d.log)[1];
  assert.equal(arg(second, "--serial"), "SIM-2"); assert.ok(!second.includes("--control"), "Control is not carried to the new device"); assert.equal(d.m.mode, "view");
});

test("Show device screen when running: off by default; only a successful Run a person pressed asks; restore and reattach never do", async () => {
  const H = herdr(); const t = H.tab("s1", "t1"); const cx = makeCx();
  const f = flutterPanel(H); H.focusOn(t, "flutter"); f.m.answer.device = "SIM-1"; await settleFlutter(f, cx);
  let v = f.m.render(cx);
  assert.match(textOf(byId(v, "ws-screen")), /☐/);
  await f.m.wsRun(cx);
  assert.equal(f.log.exec.filter((c) => c.includes("--launch")).length, 1);
  assert.equal(H.store["mobile.request"], undefined, "off: no request");
  // Turned on by a person, then a Run: one request, for that session, device and pane.
  f.m.sessions = []; f.m.attached = null; f.m.launching = false;
  byId(f.m.render(cx), "ws-screen").click(null, cx);
  await f.m.wsRun(cx);
  const launch = f.log.exec.filter((c) => c.includes("--launch"))[1];
  const r = H.store["mobile.request"].t1;
  assert.deepEqual({ op: r.op, space: r.space, pane: r.pane, device: r.device.id, session: r.session }, { op: "show", space: "s1", pane: "t1-f", device: "SIM-1", session: arg(launch, "--sid") });
  // A Run that fails asks nothing.
  delete H.store["mobile.request"];
  const fail = flutterPanel(H, { store: f.store }); fail.m.answer.device = "SIM-1"; await settleFlutter(fail, cx);
  fail.m.launch = async () => null; await fail.m.wsRun(cx);
  assert.equal(H.store["mobile.request"], undefined);
  // Restored preferences (the memory says on) and a reattached session: no request.
  const back = flutterPanel(H, { store: f.store }); back.m.answer = { device: "SIM-1", session: "aaaa0001" }; back.m.sessions = [runningSes("aaaa0001", SIM1)];
  await settleFlutter(back, cx);
  assert.equal(back.m.attached.sid, "aaaa0001"); assert.equal(H.store["mobile.context"].t1.session, "aaaa0001");
  assert.equal(H.store["mobile.request"], undefined, "attaching is not a Run");
});

test("lifecycle: stopping the mirror never touches Flutter; closing either panel ends nothing of the other; Flutter's close removes only its own entry", async () => {
  const H = herdr(); const t1 = H.tab("s1", "t1"), t2 = H.tab("s1", "t2"); const cx = makeCx();
  const f = flutterPanel(H); H.focusOn(t1, "flutter"); f.m.answer = { device: "SIM-1", session: "aaaa0001" }; f.m.sessions = [runningSes("aaaa0001", SIM1)]; await settleFlutter(f, cx);
  const g = flutterPanel(H); H.focusOn(t2, "flutter"); g.m.answer.device = "SIM-2"; await settleFlutter(g, cx);
  H.focusOn(t1, "devices"); const d = devicesPanel(H); d.m.render(cx);
  d.m.showFollowed(SIM1, cx); await ticks();
  const run = d.m.session.run;
  const flutterBefore = H.exec.filter((c) => c[0] === "flutter").length;
  // Stop mirroring: only its own helper is told.
  d.m.session.phase = "live"; const v = d.m.render(cx);
  assert.match(textOf(v), /Stop mirroring/);
  d.m.stop(cx); await ticks();
  const told = d.log.exec.filter((c) => c[0] === "sh" && c.join(" ").includes("nc -U"));
  assert.ok(told.length >= 1 && told.every((c) => c.includes(`${run}/ctl.sock`)));
  assert.equal(H.exec.filter((c) => c[0] === "flutter").length, flutterBefore, "Flutter got nothing");
  assert.ok(!H.exec.some((c) => c.join(" ").includes("simctl") && c.join(" ").includes("shutdown")), "no device shut down");
  // Closing the Flutter workspace: no command; only its own context entry goes; the mirror is not touched.
  await d.m.finish(d.m.session, { status: "stopped" }, cx); d.m.showFollowed(SIM1, cx); await ticks();
  const mirror = d.m.session;
  const n = H.exec.length;
  await f.m.close();
  assert.equal(H.exec.length, n, "closing Flutter runs nothing");
  assert.deepEqual(Object.keys(H.store["mobile.context"]), ["t2"], "only its own entry; the other tab's stays");
  H.paneList = H.paneList.filter((p) => p.pane !== "t1-f");
  assert.equal(d.m.session, mirror); assert.match(textOf(d.m.render(cx)), /Flutter workspace|not following/);
  // Closing Devices: its own mirror's helper is told to close; nothing reaches Flutter.
  await d.m.close();
  assert.ok(H.exec.at(-1).join(" ").includes(`${mirror.run}/ctl.sock`)); assert.ok(H.exec.slice(n).every((c) => c[0] === "devices"));
  // The workspace of the other tab, closed by someone else's pane: never removes t2's entry.
  H.focusOn(t1, "flutter"); const late = flutterPanel(H); late.m.identify();
  await late.m.close();
  assert.ok(H.store["mobile.context"].t2);
});
