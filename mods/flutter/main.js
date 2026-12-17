// Flutter (pane mod, M4.0 + M4.1): run a Flutter app on a simulator, emulator or phone, and
// hot reload, hot restart and stop it, with its build and runtime log.
//
//   discovery (discover.mjs, read-only)  the SDK (chosen, FVM, the shell's, the usual places;
//                     version from its own files), the apps under a folder (monorepos too), the
//                     devices (booted simulators, adb devices: the ids Flutter and Devices use),
//                     and `flutter run` processes not started here (left alone; their device busy)
//   Run               a supervisor (supervisor.mjs --launch), a launchd job of the user (M4.3), owns
//                     `flutter run --machine` (the official protocol): its own coalition, so it
//                     outlives this panel, agents, the Devices panel and Herdr, Force Quit included.
//                     One session per device. Nothing starts at login; nothing restarts by itself.
//   sessions          every session under mods/flutter-runs/<id>/ is listed, whichever panel or
//                     Herdr started it, by what launchd and the process table say (flutterctl list),
//                     never a pid file alone: Running (reconnected: started before this panel),
//                     Unresponsive (a forced Stop, confirmed), Supervisor failures (Clean up: its
//                     own orphaned Flutter process only), Ended by a macOS restart or logout, and
//                     History (Run again: a person's click, same app, device and entry point).
//                     Jobs whose session folder is gone are shown, to be retired by a click.
//   reconcile         at start and every 30 s: forget launchd jobs that have ended, mark sessions a
//                     restart ended (supervisor.mjs --reconcile: starts and ends nothing)
//   agents            flutterctl.mjs: status, reload, restart, logs, errors, diagnose, sdk of
//                     a named session; no run and no stop
//   log (M4.2a)       per session: the entries read from tail.json are kept here (5000 at most;
//                     a gap is marked, never hidden); source tabs, error/warning/stderr filters,
//                     search, times, a virtual list that follows the end until you scroll up
//                     ("↓ N new"), and Clear view (hides up to now; nothing is deleted). Filters
//                     only choose what is drawn: the entries and the files are never changed.
//
//   workspace (M4.4.2) with props {workspace: true}: one project, its device and its session, for a
//                     Mobile Workspace tab. The app comes from context.mjs (the terminals of this
//                     tab's space, read-only, never a collection folder), a managed session is attached
//                     only when its project and device match, and every action names that session.
//                     Without the prop the panel is exactly the one above.
//   Devices (M4.4.3)  the workspace publishes its app, device and session for its tab in
//                     shared("mobile.context") (mobile.mjs), only when they change and only with a sure
//                     identity; Devices in follow mode in the same tab shows that device. With "Show
//                     device screen when running" on (off by default), a Run a person pressed that
//                     succeeded leaves one request in shared("mobile.request"); nothing else ever does.
//   launcher (M4.4.4) the palette's "Open Mobile Workspace" opens this mod as a dialog (mod.open): it
//                     reads the terminal it was opened from before anything is created, finds the app
//                     (context.mjs), focuses the workspace of that app in that space if there is one
//                     (by space, tab and canonical folder, never by name), else opens a "📱 <app>" tab
//                     with this panel {workspace: true}, hands the app over (shared "mobile.launch")
//                     and shows it; the workspace then adds Devices {follow: true} beside it (below
//                     when narrow). It starts no Flutter, no device, no mirror; it closes nothing.
//
// Nothing starts by itself: Run is a button. Nothing is written into the project.
import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { exec, theme, appHome, home, readTextFile, checking, nextCommand, spaces, pickFolder, props, focused, panes, settings, shared, setShared, run, closeOverlay } from "herdr";
import { unlink, readdir, rmdir } from "fs/promises";
import { findSdk, findProjects, findDevices, externalRuns } from "./discover.mjs";
import { SID, normalize, BUILD_PHASES } from "./protocol.mjs";
import { resolveContext, herdrIo } from "./context.mjs";
import { identify as identifyPane, CONTEXT, REQUEST, V as MOBILE_V, REQUEST_MS, liveTabs, prune, newRequestId } from "./mobile.mjs";
import { LAUNCH, LAUNCH_MS, readLaunch, findWorkspaces, tabName, splitDirection, newTabs } from "./launcher.mjs";

const SDK_KEY = "flutter.sdk", ROOT_KEY = "flutter.root", MEMORY_KEY = "flutter.workspace";
const PREVIEW = 6, MEMORY_SPACES = 50, MEMORY_TABS = 20, APPEAR_MS = 3000;
// One launcher operation at a time in this app (copies share the module): repeated or concurrent
// palette use never creates two tabs.
let LAUNCHING = null;
// Why the workspace shows this app (context.mjs reasons), in words.
const REASONS = {
  chosen: "chosen", "chosen-folder": "the app in the folder you chose", "chosen-folder-several": "several apps in the folder you chose: pick one",
  "focused-terminal-in-app": "your terminal is in this app", "terminals-in-app": "this space's terminals are in this app", "space-in-app": "this space's folder is this app",
  "terminals-disagree": "this space's terminals are in different apps: pick one", "single-candidate": "the only app here",
  "managed-session": "it is running", remembered: "remembered for this space", "several-candidates": "several apps here: pick one",
  "collection-not-scanned": "this space's folder holds many projects: open a terminal in your app, or choose its folder",
  "no-app-found": "no Flutter mobile app in this space's folders", "no-sources": "no terminal or folder in this space yet", error: "detection failed",
};
const SESSIONS_MS = 700, CHECK_MS = 3000, DEVICES_MS = 4000, RECONCILE_MS = 30000, HISTORY_SHOWN = 20;
const ENDED = new Set(["stopped", "ended", "failed"]);
const LIVE = new Set(["starting", "building", "running", "reloading", "restarting", "stopping"]);
const sleep = (cx, ms) => cx.sleep(ms);
const BUFFER = 5000, ROW = 17;
// The log's source tabs: what each shows. Build is by the session's phase (or a build entry of
// an older session); the rest by the entry's source, which is "unattributed" when not certain.
const TABS = [
  ["all", "All", () => true],
  ["build", "Build", (e) => BUILD_PHASES.has(e.phase) || (e.legacy && e.kind === "build")],
  ["app", "App", (e) => e.source === "app"],
  ["flutter-tool", "Flutter", (e) => e.source === "flutter-tool"],
  ["unattributed", "Unattributed", (e) => e.source === "unattributed"],
  ["supervisor", "Herdr", (e) => e.source === "supervisor"],
];
const LEVEL_FILTERS = { error: (e) => e.level === "error", warning: (e) => e.level === "warning", stderr: (e) => e.stream === "stderr" || e.kind === "stderr" };
const tagOf = (e) => e.gap ? "gap" : e.source === "flutter-tool" ? "flutter" : e.source === "supervisor" ? "herdr" : e.source === "app" ? "app" : e.stream === "stderr" || e.kind === "stderr" ? "stderr" : e.stream === "stdout" || e.kind === "output" ? "stdout" : e.kind;
const clock = (t) => { const d = new Date(t); const p = (n, w = 2) => String(n).padStart(w, "0"); return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`; };
const newSid = () => Array.from({ length: 8 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
const tilde = (p, h) => (h && p?.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p ?? "");

// node and adb: from PATH, or the login shell's (adb also from the usual SDK place). simctl: from
// the selected Xcode, called directly, as Devices does (xcrun may offer to install tools).
const FIND = 'for t in node adb; do p=$(command -v "$t") || p=-; echo "$p"; done; ' +
  'x=$(xcode-select -p 2>/dev/null) && [ -x "$x/usr/bin/simctl" ] && echo "$x/usr/bin/simctl" || echo -; id -u';
async function findTools(h) {
  const read = (out) => { const [node, adb, simctl, uid] = out.trim().split("\n").slice(-4).map((l) => l.trim()); return { node, adb, simctl, uid: Number(uid) }; };
  let t = read((await exec("sh", ["-c", FIND], { timeout: 15000 })).stdout);
  const shell = (await exec("sh", ["-c", 'printf %s "${SHELL:-/bin/zsh}"'])).stdout || "/bin/zsh";
  if (!t.node.startsWith("/") || !t.adb.startsWith("/")) {
    const l = read((await exec(shell, ["-lic", FIND], { timeout: 20000 }).catch(() => ({ stdout: "" }))).stdout || "-\n-\n-\n-");
    for (const k of ["node", "adb", "simctl"]) if (!t[k]?.startsWith("/") && l[k]?.startsWith("/")) t[k] = l[k];
  }
  if (!t.adb?.startsWith("/") && (await exec("test", ["-x", `${h}/Library/Android/sdk/platform-tools/adb`]).catch(() => null))?.code === 0) t.adb = `${h}/Library/Android/sdk/platform-tools/adb`;
  for (const k of ["node", "adb", "simctl"]) if (!t[k]?.startsWith("/")) t[k] = null;
  return { ...t, shell };
}

export default class Flutter extends View {
  init(_props, cx) {
    this.closed = false;
    this.app = appHome();
    this.home = home();
    this.dir = `${this.app}/mods/flutter`;
    this.base = `${this.app}/mods/flutter-runs`;
    this.tools = null; this.sdk = null; this.sdkTried = []; this.sdkBusy = true;
    this.root = null; this.projects = null; this.project = null; this.target = null;
    this.devices = []; this.deviceErrors = []; this.device = null; this.external = [];
    this.sessions = []; this.shown = null; this.tail = null;
    this.openedAt = Date.now(); this.orphans = []; this.listError = null; this.confirm = null;
    this.note = null; this.acting = null; this.launching = false;
    // The log: per-session buffers, and how it is shown (filters never touch the entries).
    this.logs = new Map(); // sid -> {entries, last, cleared, version}
    this.lv = { tab: "all", levels: new Set(), grep: "", times: false, follow: true, unseen: 0, picked: null, drawn: -1 };
    this.memo = null;
    this.search = InputState.new({ placeholder: "Search the log" });
    this.search.on("change", (_e, cx) => { this.lv.grep = this.search.value(); this.lv.picked = null; cx.notify(); });
    this.logScroll = VirtualListScrollHandle.new();
    // Workspace mode (M4.4.2): only with the prop; everything below is per copy (workspaces are isolated).
    this.ws = props()?.workspace === true;
    this.wsId = null; this.ctx = null; this.ctxKey = null; this.ctxGen = 0; this.pick = null; this.lastCwd = null;
    this.attached = null; this.sessionChoices = []; this.listedOk = false; this.size = null; this.wsOpen = { apps: false, settings: false, logs: false };
    this.resolver = resolveContext; this.io = herdrIo({ exec, readTextFile });
    // Launcher (M4.4.4): this mod opened as a dialog. Where it was opened from is read now, before
    // anything is created or focused.
    this.launcher = !this.ws && props()?.overlay != null;
    this.wantDevices = false; this.devicesTried = false; this.launchSeen = null;
    if (this.launcher) { this.origin = this.captureOrigin(); this.lx = { phase: "resolving" }; }
    if (checking()) return;
    if (this.launcher) { cx.spawn((cx) => this.launchResolve(cx)); return; }
    cx.spawn(async (cx) => {
      this.tools = await findTools(this.home).catch((e) => ({ error: String(e?.message ?? e) }));
      cx.notify();
      await this.discoverSdk(cx);
      if (this.ws) { this.maybeResolve(cx); return; } // the workspace asks context.mjs, never scans a root
      const saved = localStorage.getItem(ROOT_KEY);
      const space = (spaces() ?? []).find((s) => s.active)?.folder;
      await this.discoverProjects(saved || space || null, cx);
    });
    cx.spawn((cx) => this.watchDevices(cx));
    cx.spawn((cx) => this.watchSessions(cx));
    // By name (herdr-app do flutter.reload …, the command menu): only the session this panel
    // shows; never Run or Stop.
    cx.spawn(async (cx) => { while (!this.closed) { this.command(await nextCommand(), cx); cx.notify(); } });
  }

  async close() {
    this.closed = true; // sessions are not this panel's to end
    // Its own context entry goes (Devices then says the workspace closed); never another tab's or pane's.
    const id = this.wsId, cur = id?.status === "ok" ? shared(CONTEXT) : null;
    if (cur && cur[id.tab]?.pane === id.pane) { const next = { ...cur }; delete next[id.tab]; setShared(CONTEXT, next); }
  }

  // --- discovery ---------------------------------------------------------------------------------

  async discoverSdk(cx) {
    this.sdkBusy = true; cx.notify();
    const t = this.tools ?? {};
    const r = await findSdk({ chosen: localStorage.getItem(SDK_KEY), project: this.project?.dir, home: this.home, exec, readTextFile, uid: t.uid, shell: t.shell })
      .catch((e) => ({ sdk: null, tried: [{ dir: "-", how: "-", error: String(e?.message ?? e) }] }));
    this.sdk = r.sdk; this.sdkTried = r.tried; this.sdkBusy = false;
    cx.notify();
  }

  async chooseSdk(cx) {
    const d = await pickFolder({ prompt: "Choose the Flutter SDK folder (the one with bin/flutter)" });
    if (!d) return;
    localStorage.setItem(SDK_KEY, d);
    await this.discoverSdk(cx);
  }

  async discoverProjects(root, cx) {
    this.root = root; this.projects = null; this.note = null;
    if (!root || root === "/" || root === this.home) { this.projects = { apps: [], packages: [], error: "Choose the folder of your app or repository" }; cx.notify(); return; }
    cx.notify();
    this.projects = await findProjects(root, { exec, readTextFile }).catch((e) => ({ apps: [], packages: [], error: String(e?.message ?? e) }));
    if (this.project && !this.projects.apps.some((a) => a.dir === this.project.dir)) this.project = null;
    if (!this.project && this.projects.apps.length === 1) this.chooseProject(this.projects.apps[0], cx);
    cx.notify();
  }

  async chooseRoot(cx) {
    const d = await pickFolder({ prompt: "Choose your app's folder, or a repository with several apps" });
    if (!d) return;
    localStorage.setItem(ROOT_KEY, d);
    await this.discoverProjects(d, cx);
  }

  chooseProject(p, cx) {
    this.project = p; this.target = p.targets[0] ?? null;
    // An FVM SDK in the project wins over the others: look again.
    cx.spawn((cx) => this.discoverSdk(cx));
    cx.notify();
  }

  async watchDevices(cx) {
    while (!this.closed) {
      const t = this.tools;
      if (t && !t.error) {
        const r = await findDevices({ exec, simctl: t.simctl, adb: t.adb }).catch((e) => ({ devices: [], errors: [String(e?.message ?? e)] }));
        const ps = await exec("ps", ["-axo", "pid=,command="], { timeout: 5000 }).catch(() => null);
        if (this.closed) return;
        this.devices = r.devices; this.deviceErrors = r.errors;
        const ours = new Set(this.sessions.map((s) => s.st.flutterPid).filter(Boolean));
        this.external = externalRuns(ps?.stdout ?? "").filter((x) => !ours.has(x.pid));
        if (this.device && !this.devices.some((d) => d.id === this.device.id)) this.device = null;
        cx.notify();
      }
      await sleep(cx, DEVICES_MS);
    }
  }

  // --- sessions ------------------------------------------------------------------------------------

  async readJson(p) { try { return JSON.parse((await readTextFile(p)) ?? "null"); } catch { return null; } }

  /** flutterctl list: each session as launchd and the process table see it, and orphaned jobs. */
  async listSessions() {
    const r = await exec(this.tools.node, [`${this.dir}/flutterctl.mjs`, "list", "--base", this.base], { timeout: 20000 }).catch(() => null);
    try { return JSON.parse((r?.stdout ?? "").trim().split("\n").pop()); } catch { return null; }
  }

  async watchSessions(cx) {
    let checkedAt = 0, reconciledAt = 0;
    const alive = new Map(); // sid -> {supervisor, flutter, recovery, responsive, managedBy}
    while (!this.closed) {
      const names = (await readdir(this.base).catch(() => [])).filter((n) => SID.test(n));
      const list = [];
      for (const sid of names) {
        const st = await this.readJson(`${this.base}/${sid}/state.json`);
        if (st?.sid === sid) list.push({ sid, st, ...(alive.get(sid) ?? { supervisor: LIVE.has(st.phase), flutter: false }) });
      }
      // Who is really there: launchd and the process table (flutterctl list), never a pid file alone.
      // When they cannot be asked, what was known stays: nothing is shown as ended for that.
      if (this.tools?.node && Date.now() - reconciledAt > RECONCILE_MS) {
        reconciledAt = Date.now();
        await exec(this.tools.node, [`${this.dir}/supervisor.mjs`, "--reconcile", "--base", this.base], { timeout: 20000 }).catch(() => null);
      }
      if (this.tools?.node && Date.now() - checkedAt > CHECK_MS) {
        checkedAt = Date.now();
        const r = await this.listSessions();
        if (r?.ok) {
          this.listError = null; this.listedOk = true; this.orphans = r.result.orphanJobs ?? [];
          for (const x of r.result.sessions ?? []) alive.set(x.session, { supervisor: x.alive === true, flutter: false, recovery: x.recovery, responsive: x.responsive, managedBy: x.managedBy });
          for (const s of list) Object.assign(s, alive.get(s.sid) ?? {});
        } else this.listError = r?.error?.message ?? "the sessions could not be checked";
      }
      this.adopt(list);
      const shown = list.find((s) => s.sid === this.shown);
      this.tail = shown ? await this.readJson(`${this.base}/${shown.sid}/tail.json`) : null;
      if (shown) this.absorb(shown.sid, this.tail);
      for (const sid of this.logs.keys()) if (!list.some((s) => s.sid === sid)) this.logs.delete(sid);
      if (this.ws) this.maybeResolve(cx);
      cx.notify();
      await sleep(cx, SESSIONS_MS);
    }
  }

  /** The sessions as just read. The panel shows the newest running one; a workspace shows only the
   *  session attached to it (applyContext). */
  adopt(list) {
    list.sort((a, b) => (b.st.startedAt ?? 0) - (a.st.startedAt ?? 0));
    this.sessions = list;
    if (this.shown && !list.some((s) => s.sid === this.shown)) this.shown = null;
    if (!this.ws && !this.shown && list.length && list[0].supervisor) this.shown = list[0].sid;
  }

  session(sid) { return this.sessions.find((s) => s.sid === sid) ?? null; }

  // --- the log -------------------------------------------------------------------------------------

  /** New entries of tail.json into the session's buffer. Entries the panel missed: a gap row. */
  absorb(sid, tail) {
    const b = this.logs.get(sid) ?? { entries: [], last: 0, cleared: 0, version: 0, gaps: 0 };
    this.logs.set(sid, b);
    const incoming = (tail?.entries ?? []).map(normalize).filter((e) => e && Number.isFinite(e.seq) && e.seq > b.last);
    if (!incoming.length) return 0;
    if (b.last > 0 && incoming[0].seq > b.last + 1) {
      const n = incoming[0].seq - 1 - b.last;
      b.entries.push({ seq: b.last + 0.5, t: incoming[0].t, gap: true, kind: "gap", source: "panel", stream: null, level: null, phase: null,
        text: `${n} entr${n === 1 ? "y" : "ies"} not read here (they came faster than the panel reads): flutterctl logs --cursor ${b.last}, or run.log` });
      b.gaps++;
    }
    b.entries.push(...incoming);
    if (b.entries.length > BUFFER) b.entries.splice(0, b.entries.length - BUFFER);
    b.last = incoming[incoming.length - 1].seq;
    b.version++;
    if (sid === this.shown && !this.lv.follow) { const f = this.filterFn(); this.lv.unseen += incoming.filter((e) => e.seq > b.cleared && f(e)).length; }
    return incoming.length;
  }

  filterFn() {
    const tab = (TABS.find((x) => x[0] === this.lv.tab) ?? TABS[0])[2];
    const levels = [...this.lv.levels].map((k) => LEVEL_FILTERS[k]);
    const g = this.lv.grep.trim().toLowerCase();
    return (e) => e.gap || (tab(e) && (!levels.length || levels.some((f) => f(e))) && (!g || String(e.text).toLowerCase().includes(g)));
  }

  /** What the list draws: the buffer, filtered, after Clear view. Computed once per change. */
  visible(sid) {
    const b = this.logs.get(sid);
    if (!b) return [];
    const key = `${sid}|${b.version}|${b.cleared}|${this.lv.tab}|${[...this.lv.levels].sort()}|${this.lv.grep}`;
    if (this.memo?.key !== key) { const f = this.filterFn(); this.memo = { key, rows: b.entries.filter((e) => e.seq > b.cleared && f(e)) }; }
    return this.memo.rows;
  }

  setView(change, cx) { Object.assign(this.lv, change, { picked: null }); this.follow(cx); }
  follow(cx) { this.lv.follow = true; this.lv.unseen = 0; this.lv.drawn = -1; cx.notify(); }
  clearView(sid, cx) { const b = this.logs.get(sid); if (b) { b.cleared = b.last; this.lv.picked = null; this.follow(cx); } }
  unclear(sid, cx) { const b = this.logs.get(sid); if (b) { b.cleared = 0; this.follow(cx); } }

  /** Scrolling up stops following; back at the end, it follows again. */
  wheel(e, cx) {
    const dy = e?.delta?.y ?? 0;
    if (dy > 0 && this.lv.follow) { this.lv.follow = false; cx.notify(); return; }
    if (dy < 0 && !this.lv.follow) {
      const s = this.logScroll, high = s.content_size?.().height ?? 0, view = s.viewport_size?.().height ?? 0;
      if (high && s.offset().y + view >= high - ROW * 2) this.follow(cx);
    }
  }

  /** Why Run is not possible now, or null. */
  blocked() {
    const t = this.tools;
    if (!t) return "Looking for node, simctl and adb…";
    if (t.error) return t.error;
    if (!t.node) return "Missing: node (it runs the session supervisor)";
    if (this.sdkBusy) return "Looking for the Flutter SDK…";
    if (!this.sdk) return "No Flutter SDK found: choose its folder";
    if (!this.project) return "Choose an app";
    if (!this.target) return "The app has no lib/main*.dart";
    if (!this.device) {
      const gone = this.ws && this.ctx?.device?.source === "remembered-absent" ? this.ctx.device.instead : null;
      return gone ? `${this.deviceLabel(gone)} (remembered) is not ready: choose a device` : "Choose a device (a booted simulator, an emulator or a phone)";
    }
    const busy = this.deviceBusy(this.device.id);
    if (busy) return busy;
    if (this.launching) return "Starting…";
    return null;
  }

  /** A device's name by its id: from the devices ready now, else from a session that ran on it. */
  deviceLabel(id) {
    const d = this.devices.find((x) => x.id === id);
    if (d) return d.name ?? id;
    const s = this.sessions.find((x) => x.st?.device === id && x.st?.deviceName);
    return s ? s.st.deviceName : id;
  }

  /** Workspace: why the device shown was proposed when a person did not choose it (null otherwise). */
  deviceWhy() {
    const dv = this.ctx?.device, d = this.device;
    if (!this.ws || this.attached || !dv) return null;
    if (dv.source === "only-device" && d?.id === dv.id) return dv.instead
      ? { auto: true, text: `Chosen automatically: ${this.deviceLabel(dv.instead)} (remembered) is not ready, and ${d.name ?? d.id} is the only compatible device ready. Click a device to keep your choice.` }
      : { auto: true, text: `Chosen automatically: ${d.name ?? d.id} is the only compatible device ready` };
    if (dv.source === "remembered-absent" && !d) return { auto: false, text: dv.compatible > 1
      ? `${this.deviceLabel(dv.instead)} (remembered) is not ready: ${dv.compatible} compatible devices are, choose one`
      : `${this.deviceLabel(dv.instead)} (remembered) is not ready, and no compatible device is` };
    return null;
  }

  /** A device in use by a session of ours or by a `flutter run` outside Herdr. */
  deviceBusy(id) {
    const s = this.sessions.find((x) => x.st.device === id && (x.supervisor || (LIVE.has(x.st.phase) && !ENDED.has(x.st.phase)) || x.flutter));
    if (s) return s.supervisor ? `In use by Flutter session ${s.sid}` : `Session ${s.sid} left its Flutter process: Clean up first`;
    const e = this.external.find((x) => x.device === id);
    if (e) return `Flutter is already running on it outside Herdr (pid ${e.pid}); it is left alone`;
    return null;
  }

  async run(cx) {
    if (this.blocked()) return;
    return this.launch({ sdk: this.sdk.dir, project: this.project.dir, device: this.device, target: this.target }, cx);
  }

  /** Run again an ended session: a person's click; same app, device, entry point (and SDK if still there). */
  async runAgain(sid, cx) {
    const s = this.session(sid), st = s?.st;
    if (!st || s.supervisor || this.launching || !this.tools?.node) return;
    const d = this.devices.find((x) => x.id === st.device);
    const why = !d ? `${st.deviceName} is not ready: boot it in Devices first (nothing is started here)` : this.deviceBusy(d.id) ?? (!(st.sdk || this.sdk?.dir) ? "No Flutter SDK found" : null);
    if (why) { this.note = { text: `Cannot run again: ${why}`, tone: "blocked" }; cx.notify(); return; }
    await this.launch({ sdk: st.sdk ?? this.sdk.dir, project: st.project, device: d, target: st.target }, cx);
  }

  /** The supervisor as a launchd job (supervisor.mjs --launch): it answers once the session exists. */
  async launch(c, cx) {
    const t = this.tools, d = c.device, sid = newSid();
    this.launching = true; this.note = null; cx.notify();
    const args = [`${this.dir}/supervisor.mjs`, "--launch", "--base", this.base, "--sid", sid, "--sdk", c.sdk, "--project", c.project,
      "--device", d.id, "--device-name", d.name, "--mode", "debug", "--target", c.target,
      ...(t.simctl ? ["--simctl", t.simctl] : []), ...(t.adb ? ["--adb", t.adb] : [])];
    const r = await exec(t.node, args, { timeout: 20000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
    let ans = null;
    try { ans = JSON.parse((r.stdout ?? "").trim().split("\n").pop()); } catch { /* none */ }
    this.launching = false;
    if (r.code !== 0 || ans?.ok === false) this.note = { text: `Could not start: ${ans?.error ?? (r.stderr || r.stdout || "").trim().split("\n")[0]}`, tone: "blocked" };
    else this.shown = sid;
    cx.notify();
    return r.code !== 0 || ans?.ok === false ? null : sid;
  }

  /** flutterctl, for this panel: one JSON answer. */
  async ctl(op, sid, extra = [], timeout = 10000) {
    const r = await exec(this.tools.node, [`${this.dir}/flutterctl.mjs`, op, "--session", sid, "--base", this.base, ...extra], { timeout }).catch((e) => ({ stdout: "", stderr: String(e?.message ?? e) }));
    try { return JSON.parse(r.stdout.trim().split("\n").pop()); } catch { return { ok: false, error: { message: (r.stderr || "no answer").trim().split("\n")[0] } }; }
  }

  async act(what, sid, cx) {
    const s = this.session(sid);
    if (!s || !s.supervisor || this.acting || !this.tools?.node) return;
    this.acting = { what, sid }; this.note = null; cx.notify();
    let r;
    if (what === "stop") {
      const key = ((await readTextFile(`${this.base}/${sid}/panel.key`).catch(() => null)) ?? "").trim();
      r = /^[0-9a-f]{32}$/.test(key) ? await this.ctl("stop", sid, ["--key", key]) : { ok: false, error: { message: "the session's key is gone" } };
    } else r = await this.ctl(what, sid, [], 135000);
    this.acting = null;
    const label = { reload: "Hot reload", restart: "Hot restart", stop: "Stop" }[what];
    this.note = r.ok
      ? { text: what === "stop" ? "Stopping…" : `${label} done in ${r.result?.ms ?? "?"} ms${r.result?.message ? ` · ${r.result.message}` : ""}`, tone: "done" }
      : { text: `${label} failed: ${r.error?.message ?? "unknown"}`, tone: "blocked" };
    cx.notify();
  }

  /** A session that does not answer: a forced Stop through launchd, after a second, confirming click. */
  async forceStop(sid, cx) {
    const s = this.session(sid);
    if (!s || !s.supervisor || this.acting || !this.tools?.node) return;
    if (this.confirm?.sid !== sid) { this.confirm = { sid, at: Date.now() }; this.note = { text: "Force stop: click again to confirm (launchd ends its supervisor; its Flutter may need Clean up)", tone: "working" }; cx.notify(); return; }
    this.confirm = null; this.acting = { what: "stop", sid }; cx.notify();
    const key = ((await readTextFile(`${this.base}/${sid}/panel.key`).catch(() => null)) ?? "").trim();
    const r = /^[0-9a-f]{32}$/.test(key) ? await this.ctl("stop", sid, ["--key", key, "--force"], 45000) : { ok: false, error: { message: "the session's key is gone" } };
    this.acting = null;
    this.note = r.ok ? { text: "Force stopped", tone: "done" } : { text: `Force stop failed: ${r.error?.message ?? "unknown"}`, tone: "blocked" };
    cx.notify();
  }

  /** A launchd job whose session folder is gone: retired (its pid checked first). */
  async retireJob(sid, cx) {
    if (!SID.test(sid) || !this.tools?.node) return;
    const r = await exec(this.tools.node, [`${this.dir}/supervisor.mjs`, "--retire", "--base", this.base, "--sid", sid], { timeout: 45000 }).catch(() => null);
    this.note = r?.code === 0 ? { text: `Job ${sid} retired`, tone: "done" } : { text: `Could not retire job ${sid}: ${(r?.stdout || r?.stderr || "").trim().split("\n")[0]}`, tone: "blocked" };
    cx.notify();
  }

  async cleanup(sid, cx) {
    const s = this.session(sid);
    if (!s || s.supervisor || !this.tools?.node) return;
    const r = await exec(this.tools.node, [`${this.dir}/supervisor.mjs`, "--cleanup", "--base", this.base, "--sid", sid], { timeout: 15000 }).catch(() => null);
    this.note = r?.code === 0 ? { text: "Cleaned up", tone: "done" } : { text: `Clean up failed: ${(r?.stdout || r?.stderr || "").trim().split("\n")[0]}`, tone: "blocked" };
    cx.notify();
  }

  /** An ended session's folder (its state and log), on request. */
  async remove(sid, cx) {
    const s = this.session(sid);
    if (!s || s.supervisor || s.flutter || !SID.test(sid)) return;
    const run = `${this.base}/${sid}`;
    for (const f of await readdir(run).catch(() => [])) await unlink(`${run}/${f}`).catch(() => null);
    await rmdir(run).catch(() => null);
    if (this.shown === sid) this.shown = null;
    cx.notify();
  }

  toggleLevel(k, cx) { const l = new Set(this.lv.levels); if (l.has(k)) l.delete(k); else l.add(k); this.setView({ levels: l }, cx); }

  command(c, cx) {
    // Commands by name reach every shown copy (M4.4.0): a workspace never acts on a session through them.
    if (this.ws) { if (c === "refresh") { this.ctxKey = null; this.maybeResolve(cx); } return; }
    const s = this.shown && this.session(this.shown);
    if (c === "reload" && s) this.act("reload", s.sid, cx);
    else if (c === "restart" && s) this.act("restart", s.sid, cx);
    else if (c === "refresh") { cx.spawn((cx) => this.discoverSdk(cx)); cx.spawn((cx) => this.discoverProjects(this.root, cx)); }
  }

  // --- workspace mode (M4.4.2) -------------------------------------------------------------------------
  // Identity (M4.4.0 spike): a copy starts only when shown, so at its first render focused() names its
  // tab; its pane is the focused one if it is a Flutter pane of that tab, else the only Flutter pane
  // there. Unsure: "unlinked" (no memory used) until the person presses Link here.

  identify() {
    this.wsId = identifyPane({ focused, panes, spaces }, "flutter");
    this.pubKey = null;
    // The app this tab was opened for (launcher or a person's choice) stays this tab's after a restart.
    const id = this.wsId, tabApp = id.status === "ok" ? this.memory()[id.space]?.tabs?.[id.tab] : null;
    if (tabApp && !this.pick?.project) this.pick = { ...(this.pick ?? {}), project: tabApp, at: Date.now() };
    return this.wsId;
  }

  rememberTab(project) {
    const id = this.wsId;
    if (id?.status !== "ok") return;
    const m = this.memory(), e = m[id.space] ?? {};
    const tabs = { ...(e.tabs ?? {}) };
    if (project) tabs[id.tab] = project; else delete tabs[id.tab];
    for (const k of Object.keys(tabs).slice(0, Math.max(0, Object.keys(tabs).length - MEMORY_TABS))) delete tabs[k];
    m[id.space] = { ...e, tabs, at: Date.now() };
    localStorage.setItem(MEMORY_KEY, JSON.stringify(m));
  }

  /** The app the launcher handed over for this tab: it becomes this workspace's explicit choice,
   *  once (its entry is removed only if it is still that one). */
  takeLaunch(cx) {
    const id = this.wsId;
    if (id?.status !== "ok" || !cx?.spawn) return;
    const l = readLaunch(shared(LAUNCH), id.tab);
    if (!l || l.id === this.launchSeen || l.space !== id.space) return;
    this.launchSeen = l.id;
    this.pick = { ...(this.pick ?? {}), project: l.project, at: Date.now() };
    this.rememberTab(l.project);
    if (l.devices) { this.wantDevices = true; this.devicesTried = false; }
    this.ctxKey = null;
    cx.spawn(async () => { const cur = shared(LAUNCH); if (cur?.[id.tab]?.id === l.id) { const next = { ...cur }; delete next[id.tab]; setShared(LAUNCH, next); } });
  }

  devicesPanes() { const id = this.wsId; return id?.tab ? (panes() ?? []).filter((p) => p.mod === "devices" && p.tab === id.tab).map((p) => p.pane) : []; }

  /** Devices {follow: true} beside this panel (below when the tab is narrow), once; never a second one. */
  addDevices(cx, direction) {
    const id = this.wsId;
    if (id?.status !== "ok" || this.devicesPanes().length || this.addingDevices) return;
    this.devicesTried = true; this.addingDevices = true; this.wantDevices = false;
    run("pane.split", { direction, pane: id.pane, mod: "devices", props: { follow: true } });
    cx.spawn(async (cx) => {
      for (let t = 0; t < APPEAR_MS && !this.devicesPanes().length && !this.closed; t += 100) await cx.sleep(100);
      this.addingDevices = false;
      if (this.devicesPanes().length) run("pane.focus", { pane: id.pane });
      else this.note = { text: "The Devices panel could not be added: press ＋ Devices to try again", tone: "blocked" };
      cx.notify();
    });
  }

  /** What Devices in this tab follows (mobile.mjs). Written only when it changed, only with a sure
   *  identity, and never over the entry of another Flutter workspace still open in this tab. */
  publish(cx) {
    const id = this.wsId;
    if (!this.ws || id?.status !== "ok" || this.closed) return;
    const a = this.attached ? this.session(this.attached.sid) : null;
    const d = this.device;
    const entry = { v: MOBILE_V, space: id.space, pane: id.pane, project: this.project?.dir ?? null, projectName: this.project?.name ?? null, target: this.target ?? null,
      device: d ? { id: d.id, name: d.name ?? d.id, platform: d.platform ?? null, kind: d.kind ?? null } : null, session: this.attached?.sid ?? null, phase: a?.st.phase ?? null };
    const key = JSON.stringify(entry);
    if (key === this.pubKey) return;
    const cur = shared(CONTEXT);
    const other = cur?.[id.tab];
    this.conflict = Boolean(other && other.pane !== id.pane && (panes() ?? []).some((p) => p.pane === other.pane && p.mod === "flutter" && p.tab === id.tab));
    if (this.conflict) return;
    this.pubKey = key;
    cx.spawn(async () => { setShared(CONTEXT, { ...prune(shared(CONTEXT), liveTabs(spaces)), [id.tab]: { ...entry, at: Date.now() } }); });
  }

  wsSpace() { return this.wsId?.space ? (spaces() ?? []).find((x) => x.id === this.wsId.space) ?? null : null; }

  memory() { try { const m = JSON.parse(localStorage.getItem(MEMORY_KEY) ?? "{}"); return m && typeof m === "object" ? m : {}; } catch { return {}; } }

  /** What a person chose, per space (never what was only detected). */
  remember(patch) {
    const sp = this.wsId?.status !== "unlinked" ? this.wsId?.space : null;
    if (!sp) return;
    const m = this.memory();
    m[sp] = { ...(m[sp] ?? {}), ...patch, at: Date.now() };
    for (const k of Object.keys(m).sort((a, b) => (m[b].at ?? 0) - (m[a].at ?? 0)).slice(MEMORY_SPACES)) delete m[k];
    localStorage.setItem(MEMORY_KEY, JSON.stringify(m));
  }

  /** The resolver's question, from live Herdr data: this space's terminals, its folder, its memory, the
   *  sessions (alive only once flutterctl list answered: before that, unknown), the devices. */
  wsInputs() {
    const sp = this.wsSpace();
    const tabs = new Set((sp?.tabs ?? []).map((x) => x.id));
    const f = focused();
    if (f?.terminal && f.cwd && tabs.has(f.tab)) this.lastCwd = f.cwd;
    const cwds = [...new Set((panes() ?? []).filter((p) => p.terminal && p.cwd && tabs.has(p.tab)).map((p) => p.cwd))].filter((c) => c !== this.lastCwd).sort();
    const linked = sp && this.wsId?.status !== "unlinked";
    const mem = linked ? this.memory()[sp.id] ?? null : null;
    const known = this.listedOk && !this.listError;
    return {
      home: this.home,
      space: linked ? { id: sp.id, folder: sp.folder || null } : null,
      project: this.pick?.project ?? null,
      focusedCwd: this.lastCwd, terminalCwds: cwds,
      remembered: mem ? { project: mem.project ?? null, device: mem.device ?? null } : null,
      sessions: this.sessions.map((x) => ({ session: x.sid, project: x.st.project, device: x.st.device, deviceName: x.st.deviceName, alive: known ? x.supervisor === true : null })),
      device: this.pick?.device ?? null,
      devices: this.tools && !this.tools.error ? this.devices.map((d) => ({ id: d.id, platform: d.platform })) : null,
    };
  }

  /** Asks again only when the question changed. A newer question makes older answers stale: they are
   *  dropped, so a late answer never replaces a newer choice. */
  maybeResolve(cx) {
    if (!this.ws || !this.wsId || !this.tools || this.tools.error || !cx?.spawn) return;
    const input = this.wsInputs();
    const key = JSON.stringify({ ...input, sessions: input.sessions.map((x) => [x.session, x.alive, x.device]), devices: input.devices?.map((d) => d.id) ?? null });
    if (key === this.ctxKey) return;
    this.ctxKey = key;
    const gen = ++this.ctxGen;
    this.ctx = { ...(this.ctx ?? {}), busy: true };
    cx.spawn(async (cx) => {
      const r = await this.resolver(input, this.io).catch((e) => ({ status: "error", reason: "error", error: String(e?.message ?? e), project: null, candidates: [], session: { status: "none", options: [] }, device: { id: null }, diagnostics: {} }));
      if (gen !== this.ctxGen || this.closed) return; // stale
      this.applyContext(r, cx);
      cx.notify();
    });
  }

  applyContext(r, cx) {
    this.ctx = { ...r, busy: false, at: Date.now() };
    const p = r.project;
    if (p && p.dir !== this.project?.dir) {
      this.project = { dir: p.dir, name: p.name, label: p.label, platforms: p.platforms, targets: p.targets };
      this.target = p.targets[0] ?? null;
      cx.spawn((cx) => this.discoverSdk(cx)); // an FVM SDK in the project wins
    } else if (p) this.project = { ...this.project, label: p.label, targets: p.targets, platforms: p.platforms };
    else this.project = null;
    if (this.project && this.target && !this.project.targets.includes(this.target)) this.target = this.project.targets[0] ?? null;
    const ses = r.session ?? { status: "none", options: [] };
    const match = ses.status === "attach" ? ses.match : null;
    const dev = r.device?.id ? this.devices.find((d) => d.id === r.device.id) ?? (match ? { id: match.device, name: match.deviceName ?? match.device, platform: null } : null) : null;
    this.device = dev;
    this.sessionChoices = ses.status === "choose" || ses.status === "other-device" ? ses.options ?? [] : [];
    if (match && p) { this.attached = { sid: match.session, project: p.dir, device: match.device }; this.shown = match.session; }
    else { if (this.attached) this.lastSid = this.attached.sid; this.attached = null; if (this.shown && !this.session(this.shown)?.supervisor) this.shown = null; }
  }

  /** A person's choice: it goes into the question (so it wins), and is remembered for this space. */
  choose(patch, cx) {
    this.pick = { ...(this.pick ?? {}), ...patch, at: Date.now() };
    const mem = {};
    if ("project" in patch) { mem.project = patch.project; this.rememberTab(patch.project); }
    if ("device" in patch) mem.device = patch.device;
    this.remember(mem);
    this.wsOpen.apps = false;
    this.maybeResolve(cx);
    cx.notify();
  }

  async chooseWsFolder(cx) {
    const d = await pickFolder({ prompt: "Choose your app's folder, or a repository with several apps" });
    if (d) this.choose({ project: d }, cx);
  }

  async wsRun(cx) {
    if (this.blocked() || this.attached) return;
    const id = this.wsId, device = this.device;
    this.remember({ project: this.project.dir, device: device.id });
    const sid = await this.run(cx);
    // Only here, after a Run a person pressed that started: one request for this tab's Devices panel.
    // Restored preferences, reconnections and attaching to a running session never write one.
    const mem = id?.status === "ok" ? this.memory()[id.space] ?? {} : {};
    if (sid && mem.showScreen === true && id?.status === "ok" && !this.closed) {
      setShared(REQUEST, { ...prune(shared(REQUEST), liveTabs(spaces), { maxAge: REQUEST_MS }),
        [id.tab]: { v: MOBILE_V, op: "show", id: newRequestId(), space: id.space, pane: id.pane, device: { id: device.id, platform: device.platform ?? null }, session: sid, at: Date.now() } });
    }
    return sid;
  }

  /** Every action names the attached session and checks it is still that one (project and device). */
  async wsAct(what, sid, cx) {
    const s = this.session(sid), a = this.attached;
    if (!(s?.supervisor && a?.sid === sid && s.st.device === a.device)) {
      this.note = { text: `Not sent: session ${sid} is no longer the one attached to this workspace`, tone: "blocked" };
      cx.notify(); return;
    }
    await this.act(what, sid, cx);
  }


  // --- launcher (M4.4.4): this mod opened as a dialog by the palette ---------------------------------

  /** Where the palette was opened: read in init, before any tab is created or focused. */
  captureOrigin() {
    const f = focused(), all = spaces() ?? [];
    const sp = all.find((x) => x.id === f?.space) ?? all.find((x) => (x.tabs ?? []).some((t) => t.id === f?.tab)) ?? null;
    return { space: sp?.id ?? null, folder: sp?.folder ?? null, tab: f?.tab ?? null, pane: f?.pane ?? null, terminal: f?.terminal ?? null, cwd: f?.terminal ? f.cwd ?? null : null };
  }

  closeLauncher() { const o = props()?.overlay; if (o != null) closeOverlay(o); }

  /** The app, from the origin (or a person's choice): context.mjs, as the workspace asks it. */
  async launchResolve(cx, project = null) {
    const o = this.origin;
    if (!o?.space) { this.lx = { phase: "error", text: "Herdr did not say where this was opened from: open it from a terminal in your app's space" }; cx.notify(); return; }
    this.lx = { phase: "resolving" }; cx.notify();
    // Opened from a workspace tab: that workspace's app (it is not replaced by anything else).
    const own = shared(CONTEXT)?.[o.tab];
    const fromWs = !project && own?.space === o.space && typeof own.project === "string" ? own.project : null;
    const sp = (spaces() ?? []).find((x) => x.id === o.space);
    const tabs = new Set((sp?.tabs ?? []).map((t) => t.id));
    const cwds = [...new Set((panes() ?? []).filter((p) => p.terminal && p.cwd && tabs.has(p.tab) && p.cwd !== o.cwd).map((p) => p.cwd))].sort();
    const input = { home: this.home, space: { id: o.space, folder: o.folder }, project: project ?? fromWs, focusedCwd: o.cwd, terminalCwds: cwds, remembered: null, sessions: [], device: null, devices: null };
    const r = await this.resolver(input, this.io).catch((e) => ({ status: "none", reason: "error", error: String(e?.message ?? e), project: null, candidates: [], diagnostics: {} }));
    if (this.closed) return;
    if (r.status === "selected" && r.project) { this.lx = { phase: "found", r }; await this.launchDecide(cx); }
    else this.lx = { phase: r.status === "choose" ? "choose" : "none", r };
    cx.notify();
  }

  /** The workspace of that app in that space: focused if there is one, asked if several, else made. */
  async launchDecide(cx) {
    const o = this.origin, p = this.lx.r.project;
    if (LAUNCHING && LAUNCHING.by !== this && Date.now() - LAUNCHING.at < 15000) {
      this.lx = { ...this.lx, phase: "busy" }; cx.notify();
      for (let t = 0; t < 15000 && LAUNCHING && !this.closed; t += 200) await cx.sleep(200);
      if (this.closed) return;
    }
    const ws = findWorkspaces({ context: shared(CONTEXT), launch: shared(LAUNCH), spaces: spaces(), panes: panes(), space: o.space, project: p.dir });
    if (ws.length > 1) { this.lx = { ...this.lx, phase: "pick", ws }; cx.notify(); return; }
    if (ws.length === 1) { this.launchExisting(ws[0], cx); return; }
    await this.launchCreate(cx);
  }

  launchExisting(w, cx) {
    if (w.status === "no-devices" || w.status === "no-flutter") { this.lx = { ...this.lx, phase: "missing", w }; cx.notify(); return; }
    run("tab.select", { id: w.tab });
    this.closeLauncher();
  }

  /** A hand-over for a workspace tab: the app (and whether Devices should be added). */
  handOver(tab, devices) {
    const o = this.origin, p = this.lx.r.project;
    setShared(LAUNCH, { ...prune(shared(LAUNCH), liveTabs(spaces), { maxAge: LAUNCH_MS }),
      [tab]: { v: MOBILE_V, id: newRequestId(), space: o.space, project: p.dir, label: p.label ?? p.name, devices, origin: { space: o.space, tab: o.tab, terminal: o.terminal, cwd: o.cwd }, at: Date.now() } });
  }

  /** The missing panel of an existing workspace, without touching the other one. */
  async launchRestore(cx) {
    const w = this.lx.w;
    if (w.status === "no-devices") { this.handOver(w.tab, true); run("tab.select", { id: w.tab }); this.closeLauncher(); return; }
    // Only Devices is left: Flutter {workspace: true} split from it, then moved to its left.
    LAUNCHING = { at: Date.now(), by: this };
    this.lx = { ...this.lx, phase: "creating" }; cx.notify();
    try {
      const before = new Set(w.flutter);
      this.handOver(w.tab, false);
      run("tab.select", { id: w.tab });
      run("pane.split", { direction: "right", pane: w.devices[0], mod: "flutter", props: { workspace: true } });
      let pane = null;
      for (let t = 0; t <= APPEAR_MS && !pane && !this.closed; t += 100) {
        pane = (panes() ?? []).find((x) => x.mod === "flutter" && x.tab === w.tab && !before.has(x.pane))?.pane ?? null;
        if (!pane) await cx.sleep(100);
      }
      if (!pane) { this.lx = { ...this.lx, phase: "error", text: "The Flutter panel could not be added; the Devices panel is untouched" }; cx.notify(); return; }
      run("pane.swap", { pane, direction: "left" });
      this.closeLauncher();
    } finally { LAUNCHING = null; }
  }

  /** A new "📱 <app>" tab: created in the background, checked, handed the app, then shown. */
  async launchCreate(cx) {
    const o = this.origin, p = this.lx.r.project;
    LAUNCHING = { at: Date.now(), by: this };
    this.lx = { ...this.lx, phase: "creating" }; cx.notify();
    try {
      const tabsOf = () => new Set(((spaces() ?? []).find((s) => s.id === o.space)?.tabs ?? []).map((t) => t.id));
      const before = tabsOf();
      const name = tabName(p.dir, p.label ?? p.name, shared(CONTEXT));
      run("tab.new", { name, space: o.space, mod: "flutter", props: { workspace: true }, focus: false });
      let fresh = [];
      for (let t = 0; t <= APPEAR_MS && !this.closed; t += 100) { fresh = newTabs(spaces(), o.space, before); if (fresh.length) break; await cx.sleep(100); }
      if (this.closed) return;
      if (fresh.length !== 1) {
        this.lx = { ...this.lx, phase: "error", text: fresh.length ? "Several tabs appeared at once: it cannot be told which one is the new workspace, so none is changed or closed" : "Herdr did not open the tab: nothing was created" };
        cx.notify(); return;
      }
      const tab = fresh[0];
      let mine = [];
      for (let t = 0; t <= APPEAR_MS && !this.closed; t += 100) { mine = (panes() ?? []).filter((x) => x.tab === tab); if (mine.some((x) => x.mod === "flutter")) break; await cx.sleep(100); }
      if (!mine.some((x) => x.mod === "flutter")) {
        // The tab is this operation's (it appeared after tab.new, in that space); closed only if nothing else is in it.
        const own = !mine.some((x) => x.terminal || (x.mod && x.mod !== "flutter"));
        if (own) run("tab.close", { id: tab });
        this.lx = { ...this.lx, phase: "error", text: own ? "The workspace panel did not open: its empty tab was closed" : "The workspace panel did not open: the new tab has other panels, so it was left as it is" };
        cx.notify(); return;
      }
      this.handOver(tab, true);
      run("tab.select", { id: tab });
      this.closeLauncher();
    } finally { LAUNCHING = null; }
  }

  async launchFolder(cx) {
    const d = await pickFolder({ prompt: "Choose your app's folder, or a repository with several apps" });
    if (d) await this.launchResolve(cx, d);
  }

  launcherView(ui) {
    const { t, chip, small, note, title, row, h } = ui;
    const lx = this.lx ?? { phase: "resolving" }, r = lx.r, o = this.origin ?? {};
    const where = o.cwd ? `from ${tilde(o.cwd, h)}` : o.space ? "from this space (no terminal focused)" : "";
    const reason = r ? REASONS[r.reason] ?? r.reason : null;
    let body = v_flex().id("launch-body").gap(6);
    if (lx.phase === "resolving") body = body.child(note("Looking for your app…"));
    else if (lx.phase === "busy") body = body.child(note("Another Mobile Workspace is being opened: waiting for it…"));
    else if (lx.phase === "creating") body = body.child(note(`Opening 📱 ${r?.project?.label ?? r?.project?.name ?? ""}…`));
    else if (lx.phase === "found") body = body.child(note(`${r.project.name} · ${reason}`));
    else if (lx.phase === "choose") body = body.child(note(reason ?? "Several apps: choose one"))
      .children((r.candidates ?? []).map((c) => row(`launch-app-${c.dir}`, false, c.label ?? c.name, tilde(c.dir, h), c.session ? "running" : "", c.session ? t.done : t.dim, [], (cx) => this.launchResolve(cx, c.dir))));
    else if (lx.phase === "none") body = body.child(note(r?.reason === "error" ? `Detection failed: ${r.error}` : reason ?? "No Flutter mobile app found", t.working))
      .children((r?.diagnostics?.denied ?? []).length ? [note(`Not readable: ${r.diagnostics.denied.slice(0, 2).map((x) => tilde(x, h)).join(", ")}`, t.working)] : [])
      .children((r?.diagnostics?.missing ?? []).length ? [note(`Gone or moved: ${r.diagnostics.missing.slice(0, 2).map((x) => tilde(x.path ?? x, h)).join(", ")}`, t.working)] : []);
    else if (lx.phase === "pick") body = body.child(note(`${r.project.name} has several workspaces in this space: choose one`))
      .children(lx.ws.map((w) => row(`launch-ws-${w.tab}`, false, w.name ?? w.tab, w.status, "", t.dim, [], () => { run("tab.select", { id: w.tab }); this.closeLauncher(); })));
    else if (lx.phase === "missing") body = body.child(note(lx.w.status === "no-devices" ? `The workspace of ${r.project.name} has no Devices panel any more` : `The workspace of ${r.project.name} has only its Devices panel left`, t.working))
      .child(h_flex().gap(6).child(chip("launch-restore", lx.w.status === "no-devices" ? "Add the Devices panel" : "Add the Flutter panel", (cx) => this.launchRestore(cx)))
        .child(chip("launch-asis", "Open it as it is", () => { run("tab.select", { id: lx.w.tab }); this.closeLauncher(); })));
    else if (lx.phase === "error") body = body.child(note(lx.text, t.blocked));
    const canFolder = ["choose", "none", "error", "found"].includes(lx.phase);
    return v_flex().id("flutter-launcher").size_full().bg(t.background).p(12).gap(8)
      .child(h_flex().gap(6).items_center().child(title("Open Mobile Workspace")).child(div().flex_1()).child(note(where)))
      .child(body)
      .child(note("Nothing is started: no Flutter run, no simulator, no screen. A running session of this app and device is attached."))
      .child(h_flex().gap(6).items_center().child(div().flex_1())
        .when(canFolder, (el) => el.child(small("launch-folder", "Folder…", (cx) => this.launchFolder(cx))))
        .child(small("launch-close", "Close", () => this.closeLauncher())));
  }

  // --- drawing ---------------------------------------------------------------------------------------

  /** The session shown, its controls and its whole log (M4.2a): the same in the panel and in the
   *  workspace's expanded log. */
  sessionPanel(ui, s) {
    const { t, small, note, toneOf, h } = ui;
    const st = s?.st;
    const canAct = Boolean(s?.supervisor && st?.phase === "running" && !this.acting);
    const act = (what, cx) => (this.ws ? this.wsAct(what, s.sid, cx) : this.act(what, s.sid, cx));
    const rows = s ? this.visible(s.sid) : [];
    const buf = s ? this.logs.get(s.sid) : null;
    const toneOfEntry = (e) => (e.gap ? t.working : e.level === "error" ? t.blocked : e.level === "warning" ? t.working : e.stream === "stderr" || e.kind === "stderr" ? t.blocked : e.source === "supervisor" || e.source === "flutter-tool" ? t.dim : t.foreground);
    if (s && this.lv.follow && rows.length && this.lv.drawn !== rows.length) { this.lv.drawn = rows.length; this.logScroll.scroll_to_bottom(); }
    const picked = this.lv.picked != null ? rows.find((e) => e.seq === this.lv.picked) ?? null : null;
    const lineOf = (e) => `${this.lv.times ? `${clock(e.t)}  ` : ""}${tagOf(e).padEnd(8)}${e.text}`;
    const logRow = (e) => div().id(`l-${e.seq}`).h(ROW).px(4).text_size(11).whitespace_nowrap().overflow_hidden().text_ellipsis()
      .rounded(3).bg(this.lv.picked === e.seq ? t.selected : t.surface).text_color(toneOfEntry(e)).child(lineOf(e));
    const counts = st?.counts ?? {};
    const hidden = buf?.cleared ? buf.entries.filter((e) => e.seq <= buf.cleared).length : 0;
    const statusOf = () => {
      if (!st) return null;
      if (!s.supervisor) return s.flutter ? "Its supervisor stopped while Flutter still runs: Clean up ends that Flutter process (not other ones)"
        : s.recovery === "crashed" || s.recovery === "lost" ? "Its supervisor stopped without ending the session: Clean up ends only its own orphaned Flutter process, if any. Nothing restarts by itself"
        : s.recovery === "system" ? `${st.reason ?? "Ended by a macOS restart, shutdown or logout"} · its log and settings are kept · ▶ Run again when you want it`
        : st.reason ?? st.phase;
      if (s.responsive === false) return "Running, but its supervisor does not answer: wait, ■ Stop, or Force stop…";
      if (st.phase === "building" || st.phase === "starting") return `Building${st.progress ? ` · ${st.progress.message}` : "…"} (${Math.round((Date.now() - st.startedAt) / 1000)} s)`;
      if (st.phase === "running") return `Running · debug · ${st.deviceName}${st.last ? ` · last ${st.last.what} ${st.last.ok ? "ok" : "failed"} in ${st.last.ms} ms` : ""}`;
      return st.phase[0].toUpperCase() + st.phase.slice(1) + "…";
    };
    return v_flex().id("session").flex_1().min_h(0).gap(6)
        .child(h_flex().gap(6).items_center().flex_wrap()
          .child(div().text_size(12).text_color(toneOf(st.phase)).child(statusOf()))
          .child(div().flex_1())
          .child(small("reload", this.acting?.what === "reload" ? "Reloading…" : "⟳ Hot Reload", (cx) => act("reload", cx), { disabled: !canAct }))
          .child(small("restart", this.acting?.what === "restart" ? "Restarting…" : "↻ Hot Restart", (cx) => act("restart", cx), { disabled: !canAct })))
        // The log's tools: source tabs, level toggles, search, times, clear view.
        .child(h_flex().id("log-tools").gap(4).items_center().flex_wrap()
          .children(TABS.map(([id, label]) => small(`log-tab-${id}`, label, (cx) => this.setView({ tab: id }, cx), { active: this.lv.tab === id })))
          .child(div().w(6))
          .child(small("log-errors", `Errors ${counts.errors ?? 0}`, (cx) => this.toggleLevel("error", cx), { active: this.lv.levels.has("error") }))
          .child(small("log-warnings", `Warnings ${counts.warnings ?? 0}`, (cx) => this.toggleLevel("warning", cx), { active: this.lv.levels.has("warning") }))
          .child(small("log-stderr", "stderr", (cx) => this.toggleLevel("stderr", cx), { active: this.lv.levels.has("stderr") }))
          .child(div().id("log-search").w(170).h(22).px(6).flex().items_center().rounded(6).border(1).border_color(this.lv.grep ? t.accent : t.border).bg(t.background)
            .child(Input.new(this.search).w_full().text_size(11)))
          .child(small("log-times", "Times", (cx) => { this.lv.times = !this.lv.times; cx.notify(); }, { active: this.lv.times }))
          .child(small("log-clear", "Clear view", (cx) => this.clearView(s.sid, cx), { disabled: !buf?.entries.length })))
        .child(v_flex().id("log").flex_1().min_h(0).p(4).rounded(6).bg(t.surface).on_scroll_wheel((e, cx) => this.wheel(e, cx))
          .children(rows.length
            ? [v_virtual_list("log-list", rows.length, ROW, (i) => String(rows[i].seq), (range) => rows.slice(range.start, range.end).map(logRow))
              .track_scroll(this.logScroll).size_full().on_item_click((key, cx) => { const q = Number(key); this.lv.picked = this.lv.picked === q ? null : q; cx?.notify?.(); })]
            : [note(buf?.entries.length ? (hidden ? "Nothing new since Clear view" : "Nothing matches these filters") : "No log yet")]))
        .when(Boolean(picked), (el) => el.child(v_flex().id("log-detail").gap(2).p(6).rounded(6).border(1).border_color(t.border).bg(t.background)
          .child(note(`#${picked.seq} · ${clock(picked.t)} · source ${picked.source}${picked.stream ? ` · ${picked.stream}` : ""}${picked.level ? ` · ${picked.level}` : ""}${picked.phase ? ` · while ${picked.phase}` : ""}${picked.source === "unattributed" ? " · Flutter sends app, device and tool text alike: its origin is unknown" : ""}`))
          .child(div().text_size(11).text_color(toneOfEntry(picked)).child(picked.text))))
        .child(h_flex().id("log-foot").gap(6).items_center()
          .child(note(`${rows.length} shown · ${buf?.entries.length ?? 0} kept${hidden ? ` · ${hidden} hidden by Clear view` : ""}${buf?.gaps ? ` · ${buf.gaps} gap(s)` : ""}`))
          .when(hidden > 0, (el) => el.child(small("log-unclear", "Show all", (cx) => this.unclear(s.sid, cx))))
          .child(div().flex_1())
          .when(!this.lv.follow, (el) => el.child(small("log-follow", this.lv.unseen ? `↓ ${this.lv.unseen} new` : "↓ Follow", (cx) => this.follow(cx)))))
        .child(note(`Agents: node ${tilde(this.dir, h)}/flutterctl.mjs status|reload|restart|logs|errors|diagnose|sdk --session ${s.sid} · full log: ${tilde(`${this.base}/${s.sid}/run.log`, h)}`));
  }


  /** Breakpoints in logical px: on_size_change gives window px, so divide by Herdr's zoom (M4.4.0 V5). */
  layoutOf() {
    const z = Number(settings()?.zoom) || 1, w = (this.size?.width ?? 600) / z, hgt = (this.size?.height ?? 600) / z;
    return { narrow: w < 380, short: hgt < 340, preview: hgt < 340 ? 3 : PREVIEW };
  }

  /** The newest entries of the attached session, for the compact preview (never a second log). */
  preview(sid, n) {
    const b = this.logs.get(sid);
    if (!b) return [];
    const out = [];
    for (let i = b.entries.length - 1; i >= 0 && out.length < n; i--) if (b.entries[i].seq > b.cleared) out.unshift(b.entries[i]);
    return out;
  }

  /** The Mobile Workspace panel (M4.4.2): Prepare (no session) or Develop (a session attached). */
  workspaceView(ui) {
    const { t, chip, small, note, title, row, toneOf, h } = ui;
    const L = this.layoutOf(), ctx = this.ctx, id = this.wsId;
    const clip = (el) => el.min_w(0).overflow_hidden().whitespace_nowrap().text_ellipsis();
    const line = (text, tone = t.dim, size = 11) => clip(div().text_size(size).text_color(tone).child(text));
    const reasonText = ctx?.busy && !ctx?.reason ? "Looking for your app…" : ctx ? `${REASONS[ctx.reason] ?? ctx.reason}${ctx.busy ? " · checking…" : ""}` : "Waiting for the tools…";
    const a = this.attached ? this.session(this.attached.sid) : null;
    const st = a?.st;
    const header = h_flex().id("ws-head").gap(6).items_center().min_w(0)
      .child(clip(div().text_size(14).text_color(t.foreground).child(this.project ? `📱 ${this.project.label ?? this.project.name}` : "📱 Mobile Workspace")))
      .child(div().flex_1())
      .when(Boolean(this.pick), (el) => el.child(small("ws-auto", "Auto", (cx) => { this.pick = null; this.remember({ project: null, device: null }); this.rememberTab(null); this.maybeResolve(cx); cx.notify(); })))
      .when(id?.status === "ok" && !this.devicesPanes().length, (el) => el.child(small("ws-add-devices", this.addingDevices ? "Adding…" : "＋ Devices",
        (cx) => { this.devicesTried = false; this.addDevices(cx, splitDirection(this.size?.width ?? 1200, Number(settings()?.zoom) || 1)); }, { disabled: Boolean(this.addingDevices) })))
      .child(small("ws-refresh", "⟳", (cx) => { this.ctxKey = null; this.maybeResolve(cx); }));
    const why = line(`${this.project ? "" : ""}${reasonText}`, ctx?.status === "none" && !ctx?.busy ? t.working : t.dim);
    const idBar = id?.status === "unlinked" || id?.status === "partial" || this.conflict
      ? h_flex().id("ws-unlinked").gap(6).items_center().flex_wrap().child(note(id?.status === "unlinked" ? `Not linked to a space (${id.why}): nothing is remembered`
        : this.conflict ? "Another Flutter workspace in this tab is linked to Devices: this one is not" : "Several Flutter panels in this tab: Devices follows none until one is linked", t.working))
        .child(small("ws-link", "Link here", (cx) => { this.identify(); this.ctxKey = null; this.maybeResolve(cx); cx.notify(); }))
      : null;
    const errs = [];
    if (this.tools?.error) errs.push(this.tools.error);
    if (ctx?.reason === "error") errs.push(`Detection failed: ${ctx.error}`);
    const dg = ctx?.diagnostics ?? {};
    if (dg.denied?.length) errs.push(`Not readable: ${dg.denied.slice(0, 2).map((x) => tilde(x, h)).join(", ")}${dg.denied.length > 2 ? ` +${dg.denied.length - 2}` : ""}`);
    if (dg.missing?.length) errs.push(`Gone or moved: ${dg.missing.slice(0, 2).map((x) => tilde(x.path ?? x, h)).join(", ")}`);
    if (dg.truncated) errs.push("Stopped looking at the search limit: choose the app's folder if it is not listed");
    const errorBox = errs.length ? v_flex().id("ws-errors").gap(2).children(errs.map((e) => line(e, t.working))) : null;

    // The apps to choose from: only when the choice is open (ambiguous, or Change app).
    const showApps = ctx?.status === "choose" || this.wsOpen.apps || (ctx?.status === "none" && !ctx?.busy);
    const appBox = showApps ? v_flex().id("ws-apps").gap(3)
      .children((ctx?.candidates ?? []).map((c) => row(`ws-app-${c.dir}`, this.project?.dir === c.dir, c.label ?? c.name, L.narrow ? "" : tilde(c.dir, h), c.session ? "running" : "", c.session ? t.done : t.dim, [],
        (cx) => this.choose({ project: c.dir }, cx))))
      .child(h_flex().gap(6).items_center().child(small("ws-folder", "Folder…", (cx) => this.chooseWsFolder(cx)))
        .when(this.wsOpen.apps, (el) => el.child(small("ws-apps-close", "Close", (cx) => { this.wsOpen.apps = false; cx.notify(); })))) : null;

    // Sessions this app has that are not attached: chosen by a click, never silently.
    const sesChoice = !a && this.sessionChoices.length ? v_flex().id("ws-session-choice").gap(3)
      .child(note(ctx?.session?.status === "other-device" ? `${this.project?.name} is running on another device: attach to it, or Run here` : `${this.project?.name} runs in several sessions: choose one`))
      .children(this.sessionChoices.map((o) => row(`ws-ses-${o.session}`, false, o.deviceName ?? o.device, o.session, "attach", t.done, [], (cx) => this.choose({ device: o.device }, cx)))) : null;

    // Devices, compatible with the app (or all while no app is known).
    const plats = new Set(this.project?.platforms ?? ["ios", "android"]);
    const devs = this.devices.filter((d) => plats.has(d.platform));
    const devWhy = this.deviceWhy();
    const devBox = v_flex().id("ws-devices").gap(3).child(title("Device"))
      .children(devWhy ? [div().id(devWhy.auto ? "ws-device-auto" : "ws-device-absent").text_size(11).text_color(t.working).child(devWhy.text)] : [])
      .children(this.deviceErrors.length ? [line(this.deviceErrors.join(" · "), t.blocked)] : [])
      .children(!devs.length && this.tools ? [note("No device ready: boot a simulator or start an emulator in Devices, or connect a phone")] : [])
      .children(devs.map((d) => { const busy = this.deviceBusy(d.id); return row(`ws-dev-${d.id}`, this.device?.id === d.id, d.name, L.narrow ? "" : d.platform === "ios" ? "iOS simulator" : d.kind === "emulator" ? "Android emulator" : "Android phone",
        busy ? "in use" : "", busy ? t.working : t.dim, [], (cx) => this.choose({ device: d.id }, cx)); }));
    const sdkText = this.sdkBusy ? "Looking for the Flutter SDK…" : this.sdk ? `Flutter ${this.sdk.version}${this.sdk.dart ? ` · Dart ${this.sdk.dart}` : ""}${L.narrow ? "" : ` · ${tilde(this.sdk.dir, h)}`}` : "No Flutter SDK found";
    const targets = this.project?.targets ?? [];
    const mem = this.wsId?.status !== "unlinked" && this.wsId?.space ? this.memory()[this.wsId.space] ?? {} : {};
    const config = v_flex().id("ws-config").gap(3)
      .child(h_flex().gap(6).items_center().min_w(0).child(line(sdkText, this.sdk ? t.dim : t.blocked)).child(div().flex_1()).child(small("ws-sdk", "SDK…", (cx) => this.chooseSdk(cx))))
      .child(h_flex().gap(4).items_center().flex_wrap().child(note("Debug ·"))
        .children(targets.length > 1 ? targets.map((x) => small(`ws-target-${x}`, x, (cx) => { this.target = x; cx.notify(); }, { active: this.target === x })) : [note(this.target ?? "no lib/main*.dart")]));
    const blocked = this.blocked();

    let body;
    if (!a) {
      // Prepare
      body = v_flex().id("ws-prepare").gap(8)
        .children([sesChoice, devBox, config].filter(Boolean))
        .child(h_flex().gap(6).items_center().flex_wrap()
          .child(chip("ws-run", "▶ Run", (cx) => this.wsRun(cx), { disabled: Boolean(blocked) }))
          .child(line(blocked ?? `${this.project?.name} on ${this.device?.name}${devWhy?.auto ? " · chosen automatically" : ""}`, blocked ? t.dim : t.foreground)))
        .child(small("ws-screen", `${mem.showScreen ? "☑" : "☐"} Show device screen when running`, (cx) => { this.remember({ showScreen: !mem.showScreen }); cx.notify(); }, { active: Boolean(mem.showScreen), disabled: this.wsId?.status === "unlinked" }));
    } else {
      // Develop: the attached session, named in every action.
      const sup = a.supervisor ? (a.responsive === false ? "supervisor not answering" : `supervisor ok${a.managedBy === "launchd" ? " · launchd" : ""}`) : "supervisor gone";
      const appState = st.phase === "building" || st.phase === "starting" ? `Building${st.progress ? ` · ${st.progress.message}` : "…"}` : st.phase;
      const canAct = Boolean(a.supervisor && st.phase === "running" && !this.acting);
      const counts = st.counts ?? {};
      const prev = this.preview(a.sid, L.preview);
      const toneOfEntry = (e) => (e.gap ? t.working : e.level === "error" ? t.blocked : e.level === "warning" ? t.working : e.stream === "stderr" || e.kind === "stderr" ? t.blocked : t.foreground);
      body = v_flex().id("ws-develop").gap(6).flex_1().min_h(0)
        .child(h_flex().id("ws-status").gap(6).items_center().flex_wrap()
          .child(div().text_size(12).text_color(toneOf(st.phase)).child(appState))
          .child(line(`${st.deviceName} · ${a.sid} · ${sup}`)))
        .child(h_flex().id("ws-actions").gap(4).items_center().flex_wrap()
          .child(small("ws-reload", this.acting?.what === "reload" ? "Reloading…" : "⟳ Hot Reload", (cx) => this.wsAct("reload", a.sid, cx), { disabled: !canAct }))
          .child(small("ws-restart", this.acting?.what === "restart" ? "Restarting…" : "↻ Hot Restart", (cx) => this.wsAct("restart", a.sid, cx), { disabled: !canAct }))
          .child(small("ws-stop", "■ Stop app", (cx) => this.wsAct("stop", a.sid, cx), { disabled: !a.supervisor || Boolean(this.acting) || st.phase === "stopping" }))
          .child(div().flex_1())
          .child(small("ws-errors-n", `Errors ${counts.errors ?? 0}`, (cx) => { this.wsOpen.logs = true; this.setView({ levels: new Set(["error"]) }, cx); }, { active: (counts.errors ?? 0) > 0 }))
          .child(small("ws-warnings-n", `Warnings ${counts.warnings ?? 0}`, (cx) => { this.wsOpen.logs = true; this.setView({ levels: new Set(["warning"]) }, cx); })))
        .when(Boolean(this.note), (el) => el.child(line(this.note.text, t[this.note.tone] ?? t.dim)))
        .child(this.wsOpen.logs
          ? v_flex().id("ws-logs").flex_1().min_h(0).gap(4)
            .child(small("ws-logs-toggle", "▾ Hide full log", (cx) => { this.wsOpen.logs = false; cx.notify(); }))
            .child(this.sessionPanel(ui, a))
          : v_flex().id("ws-preview").gap(1).p(4).rounded(6).bg(t.surface)
            .children(prev.length ? prev.map((e) => clip(div().id(`ws-p-${e.seq}`).text_size(11).text_color(toneOfEntry(e)).child(`${tagOf(e).padEnd(8)}${e.text}`))) : [note("No log yet")])
            .child(small("ws-logs-toggle", "▸ Full log", (cx) => { this.wsOpen.logs = true; this.follow(cx); })))
        .child(v_flex().id("ws-settings").gap(4)
          .child(small("ws-settings-toggle", `${this.wsOpen.settings ? "▾" : "▸"} Project and device`, (cx) => { this.wsOpen.settings = !this.wsOpen.settings; cx.notify(); }))
          .when(this.wsOpen.settings, (el) => el
            .child(line(`${this.project?.name} · ${tilde(this.project?.dir, h)}`, t.foreground))
            .child(line(`${st.deviceName} · ${st.device}`))
            .child(config)
            .child(note("Changing the app or device here does not stop this session"))
            .child(small("ws-change-app", "Change app…", (cx) => { this.wsOpen.apps = true; cx.notify(); }))));
    }
    const others = (dg.unrelatedSessions ?? []).length;
    return v_flex().id("flutter-ws").size_full().bg(t.background).p(L.narrow ? 6 : 10).gap(L.short ? 4 : 8)
      .on_size_change((size, cx) => { const old = this.size; this.size = size; if (!old || Math.abs(old.width - size.width) > 1 || Math.abs(old.height - size.height) > 1) cx?.notify?.(); })
      .child(header).child(why)
      .children([idBar, errorBox, appBox].filter(Boolean))
      .when(!a && Boolean(this.note), (el) => el.child(line(this.note.text, t[this.note.tone] ?? t.dim)))
      .child(body)
      .when(others > 0 && !L.short, (el) => el.child(note(`${others} other session(s) of other apps or devices: not attached here`)));
  }

  render(cx) {
    const t = theme();
    const chip = (id, label, on, { active = false, disabled = false } = {}) => {
      let el = div().id(id).px(10).py(3).rounded(6).border(1).text_size(12)
        .border_color(active ? t.accent : t.border).bg(active ? t.selected : t.surface)
        .text_color(disabled ? t.dim : t.foreground).child(label);
      if (!disabled) el = el.cursor_pointer().hover((x) => x.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation?.(); on(cx); });
      return el;
    };
    const small = (id, label, on, opts = {}) => chip(id, label, on, opts).px(8).py(1).text_size(11);
    const note = (text, tone = t.dim) => div().text_size(11).text_color(tone).child(text);
    const title = (text) => div().text_size(12).text_color(t.foreground).child(text);
    const row = (id, on, name, detail, right, tone, extra, click) => {
      let r = h_flex().id(id).px(8).py(3).gap(8).items_center().rounded(6)
        .bg(on ? t.selected : t.surface).border(1).border_color(on ? t.accent : t.border)
        .child(div().text_size(13).text_color(t.foreground).child(name))
        .child(div().text_size(11).text_color(t.dim).child(detail))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(tone).child(right))
        .children(extra ?? []);
      if (click) r = r.cursor_pointer().hover((y) => y.bg(t.hover)).on_click((_e, cx) => click(cx));
      return r;
    };
    const toneOf = (phase) => ({ running: t.done, building: t.working, starting: t.working, reloading: t.working, restarting: t.working, stopping: t.working, failed: t.blocked, ended: t.dim, stopped: t.dim }[phase] ?? t.dim);
    const h = this.home;
    const ui = { t, chip, small, note, title, row, toneOf, h };
    if (this.ws) {
      // Identity from the first render (M4.4.0): then focused() names this copy's tab.
      if (!this.wsId) this.identify();
      this.takeLaunch(cx);
      this.maybeResolve(cx);
      this.publish(cx);
      // Opened by the launcher: Devices beside it, once its own size (the whole tab) is known.
      if (this.wantDevices && !this.devicesTried && this.size && cx?.spawn) this.addDevices(cx, splitDirection(this.size.width, Number(settings()?.zoom) || 1));
    }
    if (this.launcher) return this.launcherView(ui);
    if (this.ws) {
      return this.workspaceView(ui);
    }

    // SDK
    const sdkLine = this.sdkBusy ? "Looking for the Flutter SDK…"
      : this.sdk ? `Flutter ${this.sdk.version}${this.sdk.channel ? ` · ${this.sdk.channel}` : ""}${this.sdk.dart ? ` · Dart ${this.sdk.dart}` : ""} · ${tilde(this.sdk.dir, h)} (${this.sdk.how})`
      : `No Flutter SDK found (${this.sdkTried.map((x) => `${tilde(x.dir, h)}: ${x.error}`).join("; ") || "nothing to try"})`;

    // Apps
    const pr = this.projects;
    const apps = pr?.apps ?? [];
    const appRows = apps.map((a) => row(`app-${a.dir}`, this.project?.dir === a.dir, a.name, tilde(a.dir, h), a.platforms.join(" "), t.dim, [],
      (cx) => this.chooseProject(a, cx)));
    const appNote = !pr ? note(this.root ? `Looking for Flutter apps in ${tilde(this.root, h)}…` : "…")
      : pr.error ? note(pr.error, pr.error.startsWith("Choose") ? t.dim : t.blocked)
      : !apps.length ? note(`No Flutter app in ${tilde(this.root, h)} (up to 4 folders down)`) : null;
    const targets = this.project?.targets ?? [];

    // Devices
    const devRows = this.devices.map((d) => {
      const busy = this.deviceBusy(d.id);
      return row(`dev-${d.id}`, this.device?.id === d.id, d.name, `${d.platform === "ios" ? "iOS simulator" : d.kind === "emulator" ? "Android emulator" : "Android phone"} · ${d.id}`,
        busy ? (busy.startsWith("In use") ? "in use" : busy.includes("outside") ? "flutter run outside Herdr" : "needs clean up") : "", busy ? t.working : t.dim, [],
        (cx) => { this.device = d; cx.notify(); });
    });
    const devNote = this.deviceErrors.length ? note(this.deviceErrors.join(" · "), t.blocked)
      : !this.devices.length && this.tools ? note("No device ready: boot a simulator or start an emulator in Devices, or connect a phone") : null;

    // Sessions, by what launchd and the process table say (groupOf), each with its own actions.
    const groupOf = (s) => s.supervisor ? (s.responsive === false ? "unresponsive" : "running")
      : s.recovery === "system" || s.st.endedBy === "system" ? "system"
      : s.flutter || LIVE.has(s.st.phase) || s.recovery === "crashed" || s.recovery === "lost" ? "failed" : "history";
    const GROUPS = [["running", "Running"], ["unresponsive", "Unresponsive (running, not answering)"], ["failed", "Supervisor failures"],
      ["system", "Ended by a macOS restart, shutdown or logout"], ["history", "History"]];
    const sesRow = (s) => {
      const st = s.st, g = groupOf(s);
      const phase = g === "failed" ? (s.flutter ? "unmanaged" : "gone") : g === "unresponsive" ? "not answering" : st.phase;
      const badges = [g === "running" && (st.startedAt ?? 0) < this.openedAt ? "reconnected" : null, s.supervisor && s.managedBy === "process" ? "started before M4.3" : null, st.privacy ? "macOS privacy" : null].filter(Boolean);
      const again = small(`again-${s.sid}`, "▶ Run again", (cx) => this.runAgain(s.sid, cx), { disabled: this.launching });
      const extra = g === "running" ? [small(`stop-${s.sid}`, "■ Stop", (cx) => this.act("stop", s.sid, cx), { disabled: Boolean(this.acting) || st.phase === "stopping" })]
        : g === "unresponsive" ? [small(`stop-${s.sid}`, "■ Stop", (cx) => this.act("stop", s.sid, cx), { disabled: Boolean(this.acting) }),
          small(`force-${s.sid}`, this.confirm?.sid === s.sid ? "Confirm force stop" : "Force stop…", (cx) => this.forceStop(s.sid, cx), { disabled: Boolean(this.acting), active: this.confirm?.sid === s.sid })]
        : g === "failed" ? [small(`clean-${s.sid}`, "Clean up", (cx) => this.cleanup(s.sid, cx))]
        : [again, small(`remove-${s.sid}`, "Remove", (cx) => this.remove(s.sid, cx))];
      return row(`ses-${s.sid}`, this.shown === s.sid, `${st.projectName} → ${st.deviceName}`, [s.sid, ...badges].join(" · "), phase, g === "unresponsive" ? t.blocked : toneOf(phase), extra, (cx) => { if (this.shown !== s.sid) { this.shown = s.sid; this.lv.picked = null; this.follow(cx); } });
    };
    const sesGroups = GROUPS.map(([g, label]) => {
      const all = this.sessions.filter((s) => groupOf(s) === g);
      const shownRows = g === "history" ? all.slice(0, HISTORY_SHOWN) : all;
      return all.length ? v_flex().id(`group-${g}`).gap(3).child(note(`${label}${all.length > shownRows.length ? ` · ${all.length - shownRows.length} older not shown` : ""}`)).children(shownRows.map(sesRow)) : null;
    }).filter(Boolean);
    const orphanRows = this.orphans.map((j) => row(`orphan-${j.session}`, false, `launchd job without a session folder`, j.label, j.running ? (j.supervisor ? "running" : "running (not a supervisor)") : "registered",
      j.running ? t.working : t.dim, [small(`retire-${j.session}`, "Retire job", (cx) => this.retireJob(j.session, cx), { disabled: j.running && !j.supervisor })]));

    // The session shown
    const s = this.shown ? this.session(this.shown) : null;
    const st = s?.st;
    const blocked = this.blocked();
    // macOS privacy grants follow the Node executable: a different one may be asked again.
    const lastHere = this.project ? this.sessions.find((x) => x.st.project === this.project.dir && x.st.node) : null;
    const nodeChanged = lastHere && this.tools?.node && lastHere.st.node !== this.tools.node
      ? `Node changed since the last session of this app (${tilde(lastHere.st.node, h)} → ${tilde(this.tools.node, h)}): macOS may ask again before it can open a project in Desktop, Documents or Downloads` : null;

    return v_flex().id("flutter-root").size_full().bg(t.background).p(10).gap(8)
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(14).text_color(t.foreground).child("Flutter"))
        .child(div().text_size(11).text_color(this.sdk ? t.dim : t.blocked).child(sdkLine))
        .child(div().flex_1())
        .child(small("choose-sdk", "SDK…", (cx) => this.chooseSdk(cx))))
      .child(v_flex().gap(3)
        .child(h_flex().gap(6).items_center().child(title("App")).child(note(this.root ? tilde(this.root, h) : "")).child(div().flex_1())
          .child(small("choose-root", "Folder…", (cx) => this.chooseRoot(cx))))
        .children(appNote ? [appNote] : []).children(appRows)
        .when(Boolean(pr?.packages?.length), (el) => el.child(note(`${pr.packages.length} Flutter package(s) without an app (not runnable): ${pr.packages.map((x) => x.name).slice(0, 6).join(", ")}`)))
        .when(targets.length > 1, (el) => el.child(h_flex().gap(4).items_center().child(note("Entry point:"))
          .children(targets.map((x) => small(`target-${x}`, x, (cx) => { this.target = x; cx.notify(); }, { active: this.target === x }))))))
      .child(v_flex().gap(3).child(title("Device")).children(devNote ? [devNote] : []).children(devRows))
      .child(h_flex().gap(6).items_center()
        .child(chip("run", "▶ Run (debug)", (cx) => this.run(cx), { disabled: Boolean(blocked) }))
        .child(note(blocked ?? `${this.project?.name} on ${this.device?.name}`, blocked ? t.dim : t.foreground)))
      .when(Boolean(nodeChanged), (el) => el.child(note(nodeChanged, t.working)))
      .when(Boolean(this.note), (el) => el.child(note(this.note.text, t[this.note.tone] ?? t.dim)))
      .when(this.sessions.length > 0 || this.orphans.length > 0, (el) => el.child(v_flex().id("sessions").gap(4).child(title("Sessions"))
        .children(this.listError ? [note(`Sessions could not be checked (${this.listError}): what was known is shown, nothing is assumed ended`, t.working)] : [])
        .children(sesGroups).children(orphanRows.length ? [v_flex().id("group-orphans").gap(3).child(note("Jobs without a session")).children(orphanRows)] : [])))
      .when(Boolean(st), (el) => el.child(this.sessionPanel(ui, s)));
  }
}
