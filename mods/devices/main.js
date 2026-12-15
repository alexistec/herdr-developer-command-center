// Devices (pane mod, view-only): an Android device's screen, live, in a Herdr pane.
//
//   devices list   `adb devices -l` every 2 s; a device is chosen by clicking it (never by itself)
//   start()        one helper.mjs (Node) per session, detached, for the chosen serial: it pushes the
//                  official scrcpy-server (pinned version, control=false), decodes with ffmpeg and
//                  writes JPEGs into this view's ring of files (render.js)
//   poll()         reads the session's state.json (~30 times a second), shows new frames, rewrites
//                  the lease every second; a helper that died without cleaning is cleaned after it
//   stop()/close() "stop" on the session's Unix socket and its lease removed: the helper removes
//                  its frames, its adb forward and its server on the phone, and exits
//
// Each copy of this pane has its own view id (v1, v2…) and ring of frames; each session its own
// id and private folder (.run/<view>/<sid>/), and a session starts only once no helper of its view
// is left (one that outlived a reload of this mod would otherwise clean up the new session's
// files). Nothing pending is shared between copies.
//
// Control mode (M2): View only is the default of every pane and every session. Control is chosen
// only with the panel's own Control button (no command, no setting, never remembered): the session
// restarts with scrcpy's control socket, and clicks, drags, the wheel, typing and the Back / Home /
// Recents buttons go to that session's phone, through files in its private folder (input.mjs says
// what can be sent; the helper checks it again). Any end of the session — Stop, the cable pulled,
// the pane closed, an error — ends control and the next session is View only again.
// One session per device across all panes: a device shown elsewhere offers "Show here".
//
// Device manager (M3): three sections, each from its own provider (providers.mjs), so a failure of
// one platform stays in its section: Android phones (adb, as before), Android emulators (the
// installed AVDs: start, graceful stop, boot progress; shown and controlled with the same session
// code as a phone), iOS simulators (simctl: boot, graceful shutdown, and a view-only screenshot
// preview, not live mirroring). "Window" opens the official scrcpy window instead of the panel's
// picture, through the same helper (lock, lease, cleanup), without clipboard sync. Nothing starts by
// itself; stopping an emulator or simulator this panel did not start asks first.
//
// iOS live (M3.4) and control (M3.5): three ways to see a booted simulator, each only from its
// button: Preview (simctl screenshots, the default), Live (AXe) (AXe v2.2.0's raw video at 5 or 8
// fps, half resolution, from a private folder checked file by file and run in a sandbox without
// network: see axe.mjs), and Simulator app (Apple's window). Live accepts Control like an Android
// device: chosen only with the Control button, never remembered; a click is a tap, holding is a
// long press, a drag is a swipe, plus Home and Rotate. One AXe gesture at a time, at most a few
// waiting; a gesture aimed at the picture before it turned is dropped.
//
// Two views (M3.6), the same for Android and iOS: the device manager (the three sections, choosing,
// Boot/Start/Stop) and, once a session starts, the device view: only the device's name, a short
// status, a compact toolbar and the picture, as large as the pane allows. Technical details fold
// away; warnings (control refused, screen off) and the Control frame always stay visible. "Devices"
// goes back to the manager without stopping the session (a bar there says it is still running);
// while the manager is shown nothing at all is sent to the device. Only the drawing changed: the
// sessions, the helper and what may be sent are those of M2–M3.5.
//
// Follow mode (M4.4.3), only with props {follow: true}: the Mobile Workspace's Devices. The device is the
// one the Flutter workspace of this pane's tab publishes (shared "mobile.context", mobile.mjs), by its
// id (UDID or adb serial), never by name. Following only selects: nothing is booted, nothing is shown,
// Control is never turned on and never carried to another device. A different device while one is
// shown waits for "Switch" (always View only after). "Show device screen when running" requests
// (shared "mobile.request", one per successful Run a person pressed) are checked (space, workspace,
// device, session, age) and consumed once. Commands by name reach every copy: in follow mode only
// "focus" is obeyed. Without the prop the panel is exactly the one above.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, theme, appHome, readTextFile, checking, nextCommand, settings, props, shared, setShared, focused, panes, spaces, run } from "herdr";
import { writeFile, unlink, readdir, rmdir, exists } from "fs/promises";
import { FileRing, fit } from "./render.js";
import { parseDevices, SERIAL, SHORTS, RATES, settingsFrom, unusable, FINAL, newSid, SID, lockDir } from "./core.mjs";
import { keyEvent, toFrame, scrollNotches, InputQueue } from "./input.mjs";
import { EmulatorProvider, SimulatorProvider } from "./providers.mjs";
import { AXE_SUBDIR, IOS_RATES, GESTURES_PENDING, gestureFrom } from "./axe.mjs";
import { identify as identifyPane, CONTEXT, REQUEST, readContext, readRequest } from "./mobile.mjs";

const EMULATORS_MS = 3000, SIMULATORS_MS = 5000;
const POLL_MS = 33, IDLE_MS = 250, DEVICES_MS = 2000, LEASE_MS = 1000, START_MS = 8000, STALE_MS = 4000, QUIET_MS = 7000;
const SETTINGS = "devices.settings", HANDLED = "devices.follow.handled", HANDLED_MAX = 50;
const HELPER = "/mods/devices/helper.mjs";
const claimed = new Set();
function claim() {
  for (let i = 1; ; i++) if (!claimed.has(`v${i}`)) { claimed.add(`v${i}`); return `v${i}`; }
}
const sleep = (cx, ms) => cx.sleep(ms);

// node, adb, ffmpeg, scrcpy and the scrcpy-server next to it: from PATH, or the login shell's.
const FIND = 'for t in node adb ffmpeg scrcpy; do p=$(command -v "$t") || p=-; echo "$p"; done; ' +
  's=$(command -v scrcpy) && d=$(cd -P "$(dirname "$s")/.." && pwd -P) && echo "$d/share/scrcpy/scrcpy-server" || echo -';
async function findTools() {
  const read = (out) => {
    const [node, adb, ffmpeg, scrcpy, server] = out.trim().split("\n").slice(-5).map((l) => l.trim());
    return { node, adb, ffmpeg, scrcpy, server };
  };
  let t = read((await exec("sh", ["-c", FIND], { timeout: 10000 })).stdout);
  if (Object.values(t).some((v) => !v || v === "-")) {
    const shell = (await exec("sh", ["-c", 'printf %s "${SHELL:-/bin/zsh}"'])).stdout || "/bin/zsh";
    t = read((await exec(shell, ["-lic", FIND], { timeout: 15000 })).stdout);
  }
  const missing = Object.entries(t).filter(([, v]) => !v || v === "-" || !v.startsWith("/")).map(([k]) => k);
  // What was found is kept: adb alone lists phones and emulators, node alone runs the iOS preview.
  const found = (k) => (t[k]?.startsWith("/") ? t[k] : null);
  return missing.length ? { missing, node: found("node"), adb: found("adb") } : t;
}

export default class Devices extends View {
  init(_props, cx) {
    this.view = claim();
    this.ring = new FileRing(this.view);
    this.devices = []; this.listError = null; this.selected = null;
    const s = settingsFrom(localStorage.getItem(SETTINGS));
    this.short = s.short; this.fps = s.fps;
    this.session = null; // {sid, run, serial, phase, state, startedAt, launched, pid}
    this.last = null;    // how the last session ended: {status, reason}
    this.box = null; this.tools = null; this.closed = false; this.measure = false;
    // "view" or "control": never saved, so every new pane starts View only.
    this.mode = "view"; this.restartAfter = false;
    this.queue = new InputQueue(); this.writing = false; this.drag = null; this.screen = null;
    this.focus = cx.focus_handle();
    // M3: the other platforms, each on its own; the iOS simulator chosen (instead of a serial).
    this.emu = new EmulatorProvider({ exec });
    this.sims = new SimulatorProvider({ exec });
    this.simSelected = null; this.confirm = null; this.restartHow = { kind: "android" };
    // iOS live: AXe's folder (installed by install-axe.sh, not by the panel), Apple's devicectl
    // next to simctl, 5 fps unless 8 is chosen (not saved).
    this.axeDir = null; this.axeReady = false; this.devicectl = null; this.iosFps = IOS_RATES[0];
    this.open = { phones: true, emulators: true, ios: true };
    // M3.6: the manager shown during a session ("Devices"), and the device view's details folded.
    this.managing = false; this.details = false;
    // M4.4.3: follow mode, its identity (first render), and what it says.
    this.follow = props()?.follow === true;
    this.fid = null; this.followManage = false; this.followSwitch = null; this.followNote = null; this.seen = new Set();
    this.app = appHome();
    this.frames = `${this.app}/mods/devices-frames`;
    this.base = `${this.frames}/.run/${this.view}`;
    if (checking()) return;
    cx.spawn((cx) => this.watchDevices(cx));
    cx.spawn((cx) => this.watchEmulators(cx));
    cx.spawn((cx) => this.watchSimulators(cx));
    cx.spawn(async (cx) => {
      const home = (await exec("sh", ["-c", 'printf %s "$HOME"']).catch(() => null))?.stdout;
      if (home?.startsWith("/")) { this.axeDir = `${home}/${AXE_SUBDIR}`; await this.checkAxe(); cx.notify(); }
    });
    cx.spawn((cx) => this.poll(cx));
    // Commands, only when asked for by name (herdr-app do devices.start, the command menu); no keys.
    // They do what the buttons do; none turns Control on (only the panel's own button does).
    cx.spawn(async (cx) => { while (!this.closed) { this.command(await nextCommand(), cx); cx.notify(); } });
    cx.spawn(async (cx) => { this.tools = await findTools().catch((e) => ({ missing: [String(e?.message ?? e)] })); cx.notify(); });
  }

  // --- the helper processes of this view -------------------------------------------------------

  /** The pids of this view's helpers still running, whichever copy of the mod started them. */
  async helpers() {
    const r = await exec("pgrep", ["-f", `${HELPER} --view ${this.view} `]).catch(() => null);
    return (r?.stdout ?? "").split("\n").map(Number).filter((p) => p > 1);
  }

  /** true, false, or null when it could not be told (then nothing is done to it). */
  async alive(pid, sid) {
    if (!(pid > 1)) return false;
    const r = await exec("ps", ["-p", String(pid), "-o", "command="], { timeout: 5000 }).catch(() => null);
    if (!r) return null;
    if (r.code !== 0) return r.stdout.trim() === "" ? false : null;
    return r.stdout.includes(HELPER) && r.stdout.includes(` --view ${this.view} `) && (!sid || r.stdout.includes(` --sid ${sid} `));
  }

  async readState(run) {
    try { return JSON.parse((await readTextFile(`${run}/state.json`)) ?? "null"); } catch { return null; }
  }

  /**
   * Before a session starts: no helper of this view is left, and no folder of an old session.
   * A helper of a copy that went away (a reload) ends within its lease; one still there after
   * QUIET_MS is told to stop, then sent SIGTERM (it cleans up on it). Only this view's helpers,
   * checked by their command line.
   */
  async quiesce(cx) {
    const until = Date.now() + QUIET_MS;
    for (let told = false; ; ) {
      const pids = await this.helpers();
      if (!pids.length) break;
      if (!told) { told = true; for (const d of await this.sessions()) this.tell(`${this.base}/${d}`, "stop"); }
      if (Date.now() > until) {
        for (const p of pids) if ((await this.alive(p)) === true) await exec("kill", ["-TERM", String(p)]).catch(() => null);
        await sleep(cx, 1500);
        break;
      }
      await sleep(cx, 200);
    }
    await this.sweep();
  }

  async sessions() {
    try { return (await readdir(this.base)).filter((d) => SID(d)); } catch { return []; }
  }

  /** Old session folders whose helper is gone: cleaned (adb forward, server on the phone, files). */
  async sweep() {
    for (const d of await this.sessions()) {
      const run = `${this.base}/${d}`, state = await this.readState(run);
      if (state?.pid && (await this.alive(state.pid, d)) !== false) continue;
      await this.cleanup(d, state?.serial, run, [], state?.kind);
    }
  }

  async cleanup(sid, serial, run, keep = [], kind = "android") {
    const t = this.tools;
    const k = kind === "ios" || kind === "external" ? kind : "android";
    if (t?.node && (k === "ios" || t.adb) && SID(sid) && SERIAL(serial)) {
      await exec(t.node, [`${this.app}${HELPER}`, "--cleanup", "--kind", k, "--view", this.view, "--sid", sid, "--serial", serial,
        "--frames", this.frames, "--run", run, ...(t.adb ? ["--adb", t.adb] : []), ...(keep.length ? ["--keep", keep.join(",")] : [])], { timeout: 15000 }).catch(() => null);
    } else {
      await this.removeRun(run, keep);
    }
  }

  async removeRun(run, keep = []) {
    try {
      for (const f of await readdir(run)) if (!keep.includes(f)) await unlink(`${run}/${f}`).catch(() => null);
      if (!keep.length) await rmdir(run);
    } catch {}
  }

  tell(run, what) {
    exec("sh", ["-c", 'printf "%s\\n" "$2" | nc -U "$1"', "sh", `${run}/ctl.sock`, what], { timeout: 3000 }).catch(() => null);
  }

  // --- loops ------------------------------------------------------------------------------------

  async watchDevices(cx) {
    while (!this.closed) {
      const t = this.tools;
      if (t?.adb) {
        const r = await exec(t.adb, ["devices", "-l"], { timeout: 5000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
        if (this.closed) return;
        if (r.code === 0) { this.devices = parseDevices(r.stdout); this.listError = null; }
        else this.listError = (r.stderr || "adb did not answer").trim().split("\n")[0];
        cx.notify();
      }
      await sleep(cx, DEVICES_MS);
    }
  }

  // Emulators and simulators: each provider catches its own failures (shown in its section).
  async watchEmulators(cx) {
    while (!this.closed) {
      if (this.tools) { await this.emu.refresh(this.devices, this.tools.adb ?? null); if (this.closed) return; cx.notify(); }
      await sleep(cx, EMULATORS_MS);
    }
  }

  /** Is AXe in its folder (checked file by file only by the helper, before each session)? */
  async checkAxe() {
    if (this.axeDir) this.axeReady = await exists(`${this.axeDir}/axe`).catch(() => false);
    const sc = this.sims.simctl;
    // test -x, not exists(): Herdr's exists() does not see /Applications.
    if (sc && !this.devicectl) { const d = sc.replace(/\/simctl$/, "/devicectl"); if ((await exec("test", ["-x", d]).catch(() => null))?.code === 0) this.devicectl = d; }
  }

  async watchSimulators(cx) {
    while (!this.closed) {
      await this.sims.refresh();
      await this.checkAxe();
      if (this.closed) return;
      cx.notify();
      await sleep(cx, SIMULATORS_MS);
    }
  }

  async poll(cx) {
    let leaseAt = 0, checkedAt = 0;
    while (!this.closed) {
      const s = this.session;
      if (!s || !s.launched) { await sleep(cx, IDLE_MS); continue; }
      const now = Date.now();
      if (s.phase !== "stopping" && now - leaseAt >= LEASE_MS) {
        leaseAt = now;
        // The helper reads only the file's time; what is in it is for diagnostics.
        await writeFile(`${s.run}/lease`, JSON.stringify({ at: now, shown: this.ring.shown, promoted: this.ring.total })).catch(() => null);
      }
      const state = await this.readState(s.run);
      if (this.session !== s) continue; // stopped or replaced while reading
      if (state?.sid === s.sid) {
        s.state = state;
        if (FINAL.has(state.status)) { await this.finish(s, state, cx); continue; }
        if (state.status === "live") { this.ring.frame(state, cx); if (s.phase === "starting") s.phase = "live"; }
        cx.notify();
      }
      // The helper never wrote, or stopped writing without saying why: is it still there?
      const since = s.state?.at ?? s.launched;
      if (now - since > (s.state ? STALE_MS : START_MS) && now - checkedAt > 2000) {
        checkedAt = now;
        if ((await this.alive(s.state?.pid ?? s.pid, s.sid)) === false) {
          await writeFile(`${s.run}/why.json`, JSON.stringify({ at: now, since, pid: s.state?.pid ?? s.pid, last: s.state })).catch(() => null);
          await this.cleanup(s.sid, s.serial, s.run, ["helper.log", "why.json"], s.kind);
          await this.finish(s, { status: "error", reason: s.state ? "The mirroring helper stopped unexpectedly" : "The mirroring helper did not start" }, cx, true);
          continue;
        }
      }
      await sleep(cx, POLL_MS);
    }
  }

  async finish(s, state, cx, cleaned = false) {
    if (this.session !== s) return;
    this.session = null;
    this.ring.reset();
    this.queue.clear(); this.drag = null;
    this.last = { status: state.status, reason: state.reason ?? null, busy: state.busy ?? null, kind: s.kind, backend: s.backend };
    // Stopped to change mode: start again in the new one. Any other end: back to View only.
    const again = this.restartAfter && state.status === "stopped";
    this.restartAfter = false; this.managing = false;
    if (!again) this.mode = "view";
    // Follow mode: a person pressed Switch: the followed device, View only.
    const to = this.followSwitch;
    this.followSwitch = null;
    // After an error the helper's text log (no pictures) stays until the next Start, to see why.
    if (!cleaned) await this.removeRun(s.run, state.status === "error" ? ["helper.log", "why.json"] : []);
    cx.notify();
    if (again) { const how = this.restartHow; cx.spawn((cx) => this.start(cx, how)); }
    else if (to && state.status === "stopped" && !this.closed) { this.select(to); this.mode = "view"; cx.spawn((cx) => this.start(cx, this.howFor(to))); }
  }

  // --- what the buttons and commands do --------------------------------------------------------

  /** What Start would show now, or null: {kind, serial, udid?, name}. */
  startable(kind) {
    const t = this.tools;
    if (!t) return null;
    if (kind === "ios") {
      const r = this.sims.rows().find((x) => x.udid === this.simSelected);
      return r && r.state === "booted" && t.node && this.sims.simctl ? { kind, serial: r.udid, name: r.name } : null;
    }
    if (kind === "ios-live") {
      const d = this.startable("ios");
      return d && this.axeReady && this.axeDir ? d : null;
    }
    const d = this.devices.find((x) => x.serial === this.selected);
    if (t.missing || unusable(d) || !SERIAL(d.serial)) return null;
    // An emulator only once it has finished booting.
    if (d.emulator && !this.emu.booted[d.serial]) return null;
    return { kind: kind === "external" ? "external" : "android", serial: d.serial, name: d.model ?? d.serial };
  }

  async start(cx, how = {}) {
    if (this.session || this.closed || this.taking) return;
    const kind = how.kind ?? (this.simSelected ? "ios" : "android");
    const backend = kind === "ios" && how.backend === "axe" ? "axe" : kind === "ios" ? "shots" : null;
    const t = this.tools, d = this.startable(backend === "axe" ? "ios-live" : kind);
    if (!d) return;
    // The screenshot preview takes no input: starting it puts the panel back in View only.
    if (backend === "shots") this.mode = "view";
    this.managing = false; // a session is shown in the device view
    const sid = newSid();
    const s = { sid, run: `${this.base}/${sid}`, serial: d.serial, kind: d.kind, backend, fps: backend === "axe" ? this.iosFps : null, phase: "starting", state: null, startedAt: Date.now(), launched: 0, pid: null,
      control: (d.kind !== "ios" || backend === "axe") && this.mode === "control", inputSeq: 0 };
    this.queue.limit = d.kind === "ios" ? GESTURES_PENDING : 200;
    this.session = s; this.last = null; this.ring.reset();
    cx.notify();
    await this.quiesce(cx);
    // Stopped (or closed) before anything was started: nothing to undo.
    if (this.session !== s || this.closed || s.phase === "stopping") { if (this.session === s) { this.session = null; this.last = { status: "stopped" }; } cx.notify(); return; }
    // The private folder and the lease are there before the helper looks for them.
    await exec("sh", ["-c", 'umask 077 && mkdir -p "$1" && chmod 700 "$(dirname "$(dirname "$1")")" "$(dirname "$1")" "$1"', "sh", s.run]).catch(() => null);
    await writeFile(`${s.run}/lease`, String(Date.now())).catch(() => null);
    if (this.session !== s || this.closed) { await this.removeRun(s.run); return; }
    const args = s.backend === "axe"
      ? [`${this.app}${HELPER}`, "--view", this.view, "--sid", sid, "--serial", d.serial, "--kind", "ios", "--backend", "axe", "--simctl", this.sims.simctl,
        "--axe-dir", this.axeDir, ...(this.devicectl ? ["--devicectl", this.devicectl] : []), "--fps", String(this.iosFps),
        "--frames", this.frames, "--run", s.run, ...(s.control ? ["--control"] : [])]
      : s.kind === "ios"
      ? [`${this.app}${HELPER}`, "--view", this.view, "--sid", sid, "--serial", d.serial, "--kind", "ios", "--simctl", this.sims.simctl, "--fps", "2",
        "--frames", this.frames, "--run", s.run]
      : [`${this.app}${HELPER}`, "--view", this.view, "--sid", sid, "--serial", d.serial, ...(s.kind === "external" ? ["--kind", "external"] : []),
        "--short", String(this.short), "--fps", String(this.fps),
        "--frames", this.frames, "--run", s.run, "--adb", t.adb, "--ffmpeg", t.ffmpeg, "--scrcpy", t.scrcpy, "--server", t.server,
        ...(s.control ? ["--control"] : []), ...(this.measure && s.kind === "android" ? ["--measure"] : [])];
    const r = await exec("sh", ["-c", 'nohup "$@" </dev/null >/dev/null 2>&1 & echo $!', "sh", t.node, ...args], { timeout: 5000 }).catch(() => null);
    s.pid = Number(r?.stdout?.trim()) || null;
    s.launched = Date.now();
    // Stopped or closed meanwhile: the lease is gone and the helper ends by itself; say so now too.
    if (this.closed || this.session !== s || s.phase === "stopping") { unlink(`${s.run}/lease`).catch(() => null); this.tell(s.run, this.closed ? "close" : "stop"); }
    cx.notify();
  }

  stop(cx) {
    const s = this.session;
    if (!s || s.phase === "stopping") return;
    s.phase = "stopping";
    unlink(`${s.run}/lease`).catch(() => null);
    if (s.launched) this.tell(s.run, "stop");
    cx.notify();
  }

  // --- Control mode ----------------------------------------------------------------------------

  /** Only from the panel's own buttons. A running session restarts in the new mode. */
  setMode(mode, cx) {
    if (mode !== "view" && mode !== "control") return;
    const s = this.session;
    if (s && s.phase !== "live") return; // starting or stopping: wait
    // iOS: only Live (AXe) takes input; the screenshot preview never does.
    if (mode === "control" && (s ? s.kind === "ios" && s.backend !== "axe" : this.simSelected && !this.axeReady)) return;
    if (mode === this.mode && (!s || s.control === (mode === "control"))) return;
    this.mode = mode;
    if (s) { this.restartAfter = true; this.restartHow = { kind: s.kind, backend: s.backend }; this.stop(cx); }
    cx.notify();
  }

  /** M3.6: the same device in the other place (the panel's picture ⇄ the official scrcpy window),
   *  through the restart that changing mode already uses. Always View only after the switch. */
  switchPlace(cx) {
    const s = this.session;
    if (!s || s.phase !== "live" || (s.kind ?? "android") === "ios") return;
    this.mode = "view";
    this.restartAfter = true; this.restartHow = { kind: s.kind === "external" ? "android" : "external" };
    this.stop(cx);
    cx.notify();
  }

  /** The live session that takes input, or null: started in Control mode, and the helper says so. */
  controlling() {
    const s = this.session;
    return s && !this.closed && ((s.kind ?? "android") === "android" || (s.kind === "ios" && s.backend === "axe")) && s.control && s.phase === "live" && s.state?.status === "live" && s.state.control === true && s.state.sid === s.sid ? s : null;
  }

  /** The picture as the mod maps onto it: drawn size and real size. */
  target() {
    const s = this.controlling();
    if (!s || !this.screen || this.managing) return null;
    return { s, box: this.screen, frame: { width: s.state.width, height: s.state.height } };
  }

  send(ev, cx) {
    if (!ev || !this.controlling()) return;
    this.queue.push(ev);
    if (!this.writing) { this.writing = true; cx.spawn((cx) => this.flush(cx)); }
  }

  /** One writer per pane: batches go out in order, each as <run>/input/<n>.json. */
  async flush(cx) {
    try {
      while (this.queue.size) {
        const s = this.controlling();
        if (!s) { this.queue.clear(); break; }
        const events = this.queue.take();
        s.inputSeq += 1;
        await writeFile(`${s.run}/input/${s.inputSeq}.json`, JSON.stringify({ sid: s.sid, events }));
      }
    } catch { this.queue.clear(); } finally { this.writing = false; }
  }

  key(name, cx) { if (!this.managing) this.send({ t: "key", k: name }, cx); }

  /** iOS: Home and Rotate, for the picture now on show (its geometry generation). */
  iosButton(t, cx) {
    const s = this.controlling();
    if (!s || s.kind !== "ios" || this.managing) return;
    this.send(t === "home" ? { t: "button", b: "home", g: s.state.geo } : { t: "rotate", g: s.state.geo }, cx);
  }

  pointerDown(e, cx) {
    const g = this.target();
    if (!g) return;
    const p = toFrame(e.local_position, g.box, g.frame);
    if (!p) return;
    this.focus.focus();
    // iOS: nothing is sent until the button is released: then it is a tap, a long press or a
    // swipe, for the picture that was on show when it was pressed.
    if (g.s.kind === "ios") { this.drag = { sid: g.s.sid, last: p, down: p, at: Date.now(), g: g.s.state.geo, ios: true }; cx.stop_propagation(); return; }
    this.drag = { sid: g.s.sid, last: p };
    this.send({ t: "touch", a: "down", ...p }, cx);
    cx.stop_propagation();
  }

  pointerMove(e, cx) {
    const d = this.drag;
    if (!d) return;
    const g = this.target();
    if (!g || g.s.sid !== d.sid) { this.drag = null; return; }
    // Released outside the window: the move says no button is held any more.
    if (e.pressed_button !== "left") { this.pointerUp(e, cx); return; }
    const p = toFrame(e.local_position, g.box, g.frame, true);
    if (!p || (p.x === d.last.x && p.y === d.last.y)) return;
    d.last = p;
    if (d.ios) return;
    this.send({ t: "touch", a: "move", ...p }, cx);
  }

  pointerUp(e, cx) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    const g = this.target();
    if (!g || g.s.sid !== d.sid) return;
    const p = (e?.local_position && toFrame(e.local_position, g.box, g.frame, true)) || d.last;
    if (d.ios) {
      // The picture turned (or changed size) while the button was held: dropped, not misplaced.
      if (g.s.state.geo !== d.g || p.w !== d.down.w || p.h !== d.down.h) { this.stale = (this.stale ?? 0) + 1; return; }
      const pts = { width: g.s.state.ptWidth, height: g.s.state.ptHeight };
      this.send(gestureFrom(d.down, p, Date.now() - d.at, g.frame, pts, d.g), cx);
      return;
    }
    this.send({ t: "touch", a: "up", ...p }, cx);
  }

  wheel(e, cx) {
    const g = this.target();
    if (!g || g.s.kind === "ios") return;
    const p = toFrame(e.local_position, g.box, g.frame);
    const n = scrollNotches(e);
    if (!p || (!n.dx && !n.dy)) return;
    this.send({ t: "scroll", ...p, dx: n.dx, dy: n.dy }, cx);
    cx.stop_propagation();
  }

  keyDown(e, cx) {
    if (!this.controlling() || this.session?.kind === "ios" || this.managing) return; // iOS: no typing (M3.5); the device hidden: nothing
    const ev = keyEvent(e);
    if (!ev) return; // Cmd, Ctrl and function keys stay Herdr's
    this.send(ev, cx);
    cx.stop_propagation();
  }

  /** The device is shown in another pane: stop it there, then start it here. */
  async showHere(cx) {
    const b = this.last?.busy, kind = this.last?.kind ?? "android", backend = this.last?.backend;
    const id = kind === "ios" ? this.simSelected : this.devices.find((x) => x.serial === this.selected)?.serial;
    if (this.session || !id || !b || !/^v\d{1,3}$/.test(b.view ?? "") || !SID(b.sid)) return;
    this.last = null; this.taking = true;
    cx.notify();
    this.tell(`${this.frames}/.run/${b.view}/${b.sid}`, "stop");
    const lock = lockDir(this.frames, id);
    for (let i = 0; i < 50 && (await exists(lock).catch(() => false)); i++) await sleep(cx, 100);
    this.taking = false;
    await this.start(cx, { kind, backend });
  }

  // --- emulators and simulators: only from their buttons ----------------------------------------

  /** Stop / shut down: at once if this panel started it, else only after "Stop it" is pressed. */
  askStop(row, cx) {
    if (!row) return;
    if (row.origin === "herdr") this.lifecycle(row, false, cx);
    else { this.confirm = { kind: row.kind, id: row.id }; cx.notify(); }
  }

  lifecycle(row, confirmed, cx) {
    this.confirm = null;
    cx.spawn(async (cx) => {
      // This pane's own session on that device ends first (a stop that is asked, not an error).
      const s = this.session;
      if (s && (s.serial === row.serial || s.serial === row.udid)) this.stop(cx);
      if (row.kind === "emulator") await this.emu.stop(row, this.tools?.adb ?? null, { confirmed });
      else await this.sims.shutdown(row, { confirmed });
      cx.notify();
    });
    cx.notify();
  }

  startEmulator(name, cx) {
    cx.spawn(async (cx) => { await this.emu.start(name, this.devices); cx.notify(); await this.emu.refresh(this.devices, this.tools?.adb ?? null); cx.notify(); });
  }

  bootSimulator(udid, cx) {
    cx.spawn(async (cx) => { const p = this.sims.boot(udid); cx.notify(); await p; await this.sims.refresh(); cx.notify(); });
    cx.spawn(async (cx) => { await sleep(cx, 300); await this.sims.refresh(); cx.notify(); });
  }

  chooseSim(udid, cx) {
    if (this.session) return;
    this.simSelected = udid; this.selected = null; this.last = null; this.mode = "view";
    cx.notify();
  }

  async close() {
    this.closed = true;
    this.queue.clear(); this.drag = null;
    claimed.delete(this.view);
    const s = this.session;
    if (s) {
      // Nobody will read how it ended: the helper removes everything, its folder included. Without
      // the lease it would end anyway within a second if the socket isn't there yet.
      unlink(`${s.run}/lease`).catch(() => null);
      this.tell(s.run, "close");
    }
  }

  command(c, cx) {
    // The keyboard comes to this pane (pane.go onto it, "focusable" in mod.json).
    if (c === "focus") this.focus.focus();
    // Commands by name reach every shown copy (M4.4.0): a follow copy acts only from its own buttons.
    else if (this.follow) return;
    else if (c === "start") this.start(cx);
    else if (c === "stop") this.stop(cx);
    else if (c === "next-device" && !this.session && this.devices.length) {
      const i = this.devices.findIndex((d) => d.serial === this.selected);
      this.choose(this.devices[(i + 1) % this.devices.length].serial, cx);
    } else if (c === "next-simulator" && !this.session) {
      // The same as clicking a booted simulator's row (M3.4: for the command menu and the checks).
      const booted = this.sims.rows().filter((r) => r.state === "booted");
      if (booted.length) this.chooseSim(booted[(booted.findIndex((r) => r.udid === this.simSelected) + 1) % booted.length].udid, cx);
    } else if (c === "preview") this.start(cx, { kind: "ios", backend: "shots" });
    else if (c === "live") this.start(cx, { kind: "ios", backend: "axe" });
    else if (/^ios-fps-(5|8)$/.test(c) && !this.session) this.iosFps = Number(c.slice(8));
    else if (/^res-(480|720)$/.test(c)) this.set("short", Number(c.slice(4)), cx);
    else if (/^fps-(10|15|30)$/.test(c)) this.set("fps", Number(c.slice(4)), cx);
    // Diagnostics for the M0 measurements only: the next session also records frame thumbnails
    // and times in its private folder (removed when it ends).
    else if (c === "measure" && !this.session) this.measure = !this.measure;
    else if (c === "manager") { this.managing = Boolean(this.session); cx.notify(); }
    else if (c === "device") { this.managing = false; cx.notify(); }
  }

  choose(serial, cx) {
    if (this.session) return;
    this.selected = serial; this.simSelected = null; this.last = null;
    cx.notify();
  }

  set(key, value, cx) {
    if (this.session) return;
    this[key] = value;
    localStorage.setItem(SETTINGS, JSON.stringify({ short: this.short, fps: this.fps }));
    cx.notify();
  }


  // --- follow mode (M4.4.3) ---------------------------------------------------------------------

  identifyFollow() { this.fid = identifyPane({ focused, panes, spaces }, "devices"); return this.fid; }

  /** The followed context: read on every render, so a copy that was hidden reads it when shown. */
  followed() {
    const id = this.fid;
    if (!this.follow || !id || id.status === "unlinked") return { status: "unlinked", entry: null };
    return readContext(shared(CONTEXT), id, panes);
  }

  /** ios or android, by the device's platform, else by where its id is listed. */
  platformOf(dev) {
    if (dev?.platform === "ios" || dev?.platform === "android") return dev.platform;
    return this.sims.rows().some((r) => r.udid === dev?.id) ? "ios" : "android";
  }

  howFor(dev) { return this.platformOf(dev) === "ios" ? { kind: "ios", backend: this.axeReady ? "axe" : "shots" } : {}; }

  /** Only the selection, as a click on its row would (never under a session); Control does not move. */
  select(dev) {
    if (this.session || !dev) return;
    const ios = this.platformOf(dev) === "ios";
    const same = ios ? this.simSelected === dev.id : this.selected === dev.id;
    if (same) return;
    if (ios) { this.simSelected = dev.id; this.selected = null; } else { this.selected = dev.id; this.simSelected = null; }
    this.last = null; this.mode = "view";
  }

  /** The followed device as this panel sees it now: {text, tone, ready}. Nothing is booted for it. */
  deviceState(dev) {
    if (!dev) return { text: "No device", tone: "dim", ready: false };
    if (this.platformOf(dev) === "ios") {
      const r = this.sims.rows().find((x) => x.udid === dev.id);
      if (!r) return { text: this.sims.simctl ? "not found among the iOS simulators" : "simulators not listed yet", tone: "blocked", ready: false };
      if (r.state === "booted") return { text: "iOS simulator · booted", tone: "done", ready: true };
      return { text: `iOS simulator · ${r.state.replace("-", " ")} · boot it in Devices… (never booted automatically)`, tone: r.state === "booting" ? "working" : "blocked", ready: false };
    }
    const d = this.devices.find((x) => x.serial === dev.id);
    const what = dev.kind === "emulator" || /^emulator-/.test(dev.id) ? "Android emulator" : "Android phone";
    if (!d) return { text: `${what} · not connected (adb does not list it)${this.tools?.missing && !this.tools.adb ? ` · missing: ${this.tools.missing.join(", ")}` : ""}`, tone: "blocked", ready: false };
    const bad = unusable(d);
    if (bad) return { text: `${what} · ${bad}`, tone: "blocked", ready: false };
    if (d.emulator && !this.emu.booted[d.serial]) return { text: `${what} · still booting`, tone: "working", ready: false };
    return { text: `${what} · connected`, tone: "done", ready: Boolean(this.tools && !this.tools.missing) };
  }

  handledMap() { try { const m = JSON.parse(localStorage.getItem(HANDLED) ?? "{}"); return m && typeof m === "object" ? m : {}; } catch { return {}; } }

  /** A request is removed (only this tab's entry, only if it is still that request) and never replayed. */
  consume(req, id, cx) {
    this.seen.add(req.id);
    const m = this.handledMap();
    m[id.tab] = req.id;
    const keys = Object.keys(m); if (keys.length > HANDLED_MAX) for (const k of keys.slice(0, keys.length - HANDLED_MAX)) delete m[k];
    localStorage.setItem(HANDLED, JSON.stringify(m));
    cx.spawn(async () => { const cur = shared(REQUEST); if (cur?.[id.tab]?.id === req.id) { const next = { ...cur }; delete next[id.tab]; setShared(REQUEST, next); } });
  }

  /** Every render: keep the followed device selected, and answer a screen request once. */
  followTick(ctx, cx) {
    const id = this.fid;
    const dev = ctx.status === "ok" ? ctx.entry.device : null;
    if (dev && !this.session && !this.taking) this.select(dev);
    if (id?.status !== "ok" || !cx?.spawn) return;
    const r = readRequest(shared(REQUEST), id, ctx, { handled: this.handledMap()[id.tab] ?? null });
    if (r.status === "none" || r.status === "wait" || this.seen.has(r.req?.id)) return;
    if (!r.req?.id) return; // invalid without an id: left for the workspace to prune
    this.consume(r.req, id, cx);
    if (r.status === "handled") return;
    if (r.status !== "ok") { this.followNote = { text: `A screen request was not used (${r.status}${r.why ? `: ${r.why}` : ""})`, tone: "dim" }; return; }
    const want = r.req.device, s = this.session;
    if (s) {
      if (s.serial !== want.id) this.followNote = { text: `Flutter ran on ${ctx.entry.device.name}: this panel keeps showing ${s.serial} until you press Switch`, tone: "working" };
      return;
    }
    if (this.taking || this.last?.busy) return;
    const ds = this.deviceState(want);
    if (!ds.ready) { this.followNote = { text: `Flutter ran on ${ctx.entry.device.name}, but its screen cannot be shown: ${ds.text}`, tone: "blocked" }; return; }
    this.select(want); this.mode = "view"; this.followNote = null;
    cx.spawn((cx) => this.start(cx, this.howFor(want)));
  }

  /** "Switch": the shown device stops, then the followed one starts, View only (Control never moves). */
  switchFollow(dev, cx) {
    const s = this.session;
    if (!dev || !s || s.serial === dev.id || s.phase === "stopping") return;
    this.followSwitch = dev; this.mode = "view"; this.restartAfter = false; this.followNote = null;
    this.stop(cx);
  }

  showFollowed(dev, cx, backend) {
    if (!dev || this.session || this.taking) return;
    this.select(dev);
    const how = this.platformOf(dev) === "ios" ? { kind: "ios", backend: backend ?? (this.axeReady ? "axe" : "shots") } : {};
    cx.spawn((cx) => this.start(cx, how));
  }

  maximize() { if (this.fid?.pane) run("pane.zoom", { pane: this.fid.pane }); }

  /** The follow bar (device view) and the follow view (no session shown). */
  followParts(ui, ctx) {
    const { t, small, chip } = ui;
    const id = this.fid, e = ctx.entry, dev = ctx.status === "ok" || ctx.status === "closed" ? e?.device ?? null : null;
    const s = this.session;
    const head = h_flex().id("follow-head").gap(6).items_center().min_w(0)
      .child(div().text_size(13).text_color(t.foreground).min_w(0).overflow_hidden().whitespace_nowrap().text_ellipsis().child(e?.projectName ? `📱 ${e.projectName}` : "📱 Devices"))
      .child(div().id("follow-indicator").text_size(11).text_color(ctx.status === "ok" ? t.accent : t.dim)
        .child(ctx.status === "ok" ? "● following Flutter" : ctx.status === "closed" ? "○ Flutter workspace closed" : "○ not following"))
      .child(div().flex_1())
      .when(Boolean(id?.pane), (el) => el.child(small("follow-max", "⤢ Maximize", () => this.maximize())));
    const why = id?.status === "unlinked" ? h_flex().id("follow-unlinked").gap(6).items_center().flex_wrap()
        .child(div().text_size(11).text_color(t.working).child(`Not linked to a tab (${id.why}): nothing is followed`))
        .child(small("follow-link", "Link here", (cx) => { this.identifyFollow(); this.seen.clear(); cx.notify(); }))
      : id?.status === "partial" ? h_flex().id("follow-unlinked").gap(6).items_center().flex_wrap()
        .child(div().text_size(11).text_color(t.working).child("Several Devices panels in this tab: screen requests wait until one is linked"))
        .child(small("follow-link", "Link here", (cx) => { this.identifyFollow(); cx.notify(); }))
      : null;
    const empty = ctx.status === "none" ? "No Flutter workspace in this tab yet: open one, then choose a device there"
      : ctx.status === "closed" ? "The Flutter workspace of this tab was closed: nothing changes by itself"
      : ctx.status === "other-space" || ctx.status === "invalid" ? "The workspace data of this tab is not usable: it is ignored"
      : ctx.status === "ok" && !dev ? "No device selected in the Flutter workspace" : null;
    const mismatch = s && dev && ctx.status === "ok" && s.serial !== dev.id && !this.followSwitch
      ? h_flex().id("follow-mismatch").gap(6).items_center().flex_wrap()
        .child(div().text_size(11).text_color(t.working).child(`Flutter now uses ${dev.name}; this panel shows ${s.state?.device ?? s.serial}${this.controlling() ? " with Control (it stays there)" : ""}`))
        .child(small("follow-switch", `Switch to ${dev.name}`, (cx) => this.switchFollow(dev, cx), { disabled: s.phase !== "live" }))
      : null;
    const note = this.followNote ? div().id("follow-note").text_size(11).text_color(t[this.followNote.tone] ?? t.dim).child(this.followNote.text) : null;
    return { head, why, empty, mismatch, note, dev };
  }

  // --- drawing ----------------------------------------------------------------------------------

  status() {
    const s = this.session, st = s?.state;
    const ios = s ? s.kind === "ios" : Boolean(this.simSelected);
    if (!ios && this.tools?.missing) return { text: `Missing: ${this.tools.missing.join(", ")}`, tone: "blocked" };
    if (!this.tools) return { text: "Looking for adb, scrcpy, ffmpeg and node…", tone: "dim" };
    if (s?.phase === "stopping") return { text: this.restartAfter ? `Switching to ${this.mode === "control" ? "Control" : "View only"}…` : s.kind === "external" ? "Closing the scrcpy window…" : "Stopping…", tone: "dim" };
    if (this.taking) return { text: "Moving the device to this panel…", tone: "working" };
    if (s && (!st || st.status === "starting")) return { text: s.kind === "external" ? "Opening the scrcpy window…" : "Starting…", tone: "working" };
    if (s?.kind === "external" && (st?.status === "connecting" || st?.status === "live")) {
      if (s.control && st.controlRefused) return { text: `CONTROL REFUSED BY THE PHONE · ${st.device ?? s.serial} does not accept touches or keys from USB. On Xiaomi / Redmi / POCO: Developer options → turn on “USB debugging (Security settings)”.`, tone: "blocked" };
      return s.control
        ? { text: `CONTROL · ${st.device ?? s.serial} · in the official scrcpy window: clicks and keys in that window go to the device · clipboard not synced`, tone: "blocked" }
        : { text: `WINDOW · ${st.device ?? s.serial} · official scrcpy window, view only · clipboard not synced`, tone: "done" };
    }
    if (s?.backend === "axe" && st?.status === "connecting") return { text: `Checking AXe v2.2.0 and starting the live picture of ${st.device ?? "the simulator"}…`, tone: "working" };
    if (s?.backend === "axe" && st?.status === "live") {
      const where = `${st.device ?? "simulator"} · ${st.width}×${st.height} · ${st.orientation}`;
      if (this.controlling()) return { text: `CONTROL · ${where} · click = tap, hold = long press, drag = swipe · Home and Rotate below · no typing, no clipboard`, tone: "blocked" };
      return { text: `LIVE (AXe) · ${where} · ${this.ring.shown.toFixed(1)} fps shown (${st.fpsIn ?? "?"} received, ${s.fps} asked) · view only`, tone: "done" };
    }
    if (s?.kind === "ios" && st?.status === "connecting") return { text: `Taking the first screenshot of ${st.device ?? "the simulator"}…`, tone: "working" };
    if (s?.kind === "ios" && st?.status === "live") return { text: `PREVIEW · ${st.device ?? "simulator"} · screenshots, ${st.fpsWritten ?? "~2"} per second · not live mirroring · touch and keyboard not available yet`, tone: "done" };
    if (st?.status === "connecting" && st.screen === "off") return { text: "The phone's screen is off: turn it on to see it", tone: "blocked" };
    if (st?.status === "connecting") return { text: `Waiting for the first picture from ${st.device ?? s.serial}…`, tone: "working" };
    if (st?.status === "live") {
      const off = st.screen === "off" ? " · screen off" : "";
      if (this.controlling() && st.controlRefused) return { text: `CONTROL REFUSED BY THE PHONE · ${st.device ?? s.serial} does not accept touches or keys from USB. On Xiaomi / Redmi / POCO: Developer options → turn on “USB debugging (Security settings)”, then Stop and Start.`, tone: "blocked" };
      if (this.controlling()) return { text: `CONTROL · ${st.device ?? s.serial} · ${st.width}×${st.height} · ${st.orientation} · clicks, drags, wheel and typing go to the phone (Cmd/Ctrl shortcuts stay Herdr's)${off}`, tone: "blocked" };
      return { text: `${st.device ?? s.serial} · ${st.width}×${st.height} · ${st.orientation} · ${this.ring.shown.toFixed(1)} fps shown (${st.fpsWritten} written)${off}`, tone: "done" };
    }
    if (this.last) {
      const what = { stopped: "Stopped", disconnected: "Disconnected", error: "Error" }[this.last.status] ?? this.last.status;
      const why = this.last.status === "stopped" ? (this.last.reason === "The scrcpy window was closed" ? ": the scrcpy window was closed" : "") : this.last.reason ? `: ${this.last.reason}` : "";
      return { text: `${what}${why}`, tone: this.last.status === "stopped" ? "dim" : "blocked" };
    }
    if (ios) {
      const r = this.sims.rows().find((x) => x.udid === this.simSelected);
      if (!r) return { text: "Choose a simulator", tone: "dim" };
      if (r.state !== "booted") return { text: `${r.name} is ${r.state.replace("-", " ")}: boot it to preview it`, tone: "dim" };
      if (!this.tools.node) return { text: "Missing: node (the preview needs it)", tone: "blocked" };
      return { text: this.axeReady ? "Ready: Preview (screenshots, ~2 a second), Live (AXe) (live picture, uses about one CPU core) or Simulator app"
        : "Ready: press Preview (screenshots, not live mirroring) · Live (AXe) is not installed", tone: "dim" };
    }
    if (this.listError) return { text: this.listError, tone: "blocked" };
    const d = this.devices.find((x) => x.serial === this.selected);
    if (d?.emulator && !unusable(d) && !this.emu.booted[d.serial]) return { text: "The emulator is still booting", tone: "working" };
    return { text: unusable(d) ?? "Ready: press Start", tone: "dim" };
  }

  /** Herdr's zoom (settings().zoom), 1 when unknown. */
  zoom() {
    let z = 1;
    try { z = Number(settings()?.zoom); } catch { z = 1; }
    return z > 0 && z < 10 ? z : 1;
  }

  /** M3.6: the device view's short status, and whether the full text must stay in sight (a
   *  warning) rather than fold into the details. */
  brief() {
    const s = this.session, st = s?.state, full = this.status();
    const alert = full.tone === "blocked" && !(this.controlling() && !st?.controlRefused) && !(s?.kind === "external" && s.control && !st?.controlRefused);
    if (!s) return { text: "Not running", tone: "dim", alert };
    if (s.phase === "stopping") return { text: this.restartAfter ? "Switching…" : "Stopping…", tone: "dim", alert: false };
    if (!st || st.status === "starting" || st.status === "connecting") return { text: s.backend === "axe" && st?.status === "connecting" ? "Checking AXe…" : "Connecting…", tone: alert ? "blocked" : "working", alert };
    if (st.status !== "live") return { text: full.text, tone: full.tone, alert };
    if (s.kind === "external") return { text: "In the scrcpy window", tone: alert ? "blocked" : "done", alert };
    if (s.kind === "ios" && s.backend !== "axe") return { text: `Preview · ${st.fpsWritten ?? "~2"}/s`, tone: "done", alert };
    return { text: `Live · ${this.ring.shown.toFixed(1)} fps${st.screen === "off" ? " · screen off" : ""}`, tone: alert ? "blocked" : "done", alert };
  }

  render(cx) {
    const t = theme(), s = this.session, busy = Boolean(s);
    const chip = (id, label, on, { active = false, disabled = false } = {}) => {
      let el = div().id(id).px(10).py(3).rounded(6).border(1).text_size(12)
        .border_color(active ? t.accent : t.border).bg(active ? t.selected : t.surface)
        .text_color(disabled ? t.dim : t.foreground).child(label);
      if (!disabled) el = el.cursor_pointer().hover((x) => x.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation?.(); on(cx); });
      return el;
    };
    const small = (id, label, on, opts = {}) => chip(id, label, on, opts).px(8).py(1).text_size(11);
    const st = this.status();
    const ios = s ? s.kind === "ios" : Boolean(this.simSelected);
    const ctrl = this.controlling();
    const red = t.blocked ?? t.accent;
    const controlOn = Boolean(ctrl) || (s?.kind === "external" && s.control);
    const live = s?.phase === "live";
    const modeLocked = Boolean(s) && !live;
    const modeChips = (mk) => [
      mk("mode-view", "View only", (cx) => this.setMode("view", cx), { active: this.mode === "view", disabled: modeLocked }),
      mk("mode-control", "Control", (cx) => this.setMode("control", cx), { active: this.mode === "control",
        disabled: modeLocked || (ios && (s ? s.backend !== "axe" : !this.axeReady)) }),
    ];
    const stopLabel = s?.phase === "stopping" ? "Stopping…" : s?.kind === "external" ? "Close window" : this.follow ? "Stop mirroring" : "Stop";
    const stopChip = (mk) => mk("stop", stopLabel, (cx) => this.stop(cx), { disabled: s?.phase === "stopping" });
    const deviceName = () => {
      if (!s) return "";
      if (s.kind === "ios") return s.state?.device ?? this.sims.rows().find((r) => r.udid === s.serial)?.name ?? "Simulator";
      return s.state?.device ?? this.devices.find((x) => x.serial === s.serial)?.model ?? s.serial;
    };
    const root = () => v_flex().id("devices-root").size_full().bg(t.background).track_focus(this.focus).on_key_down((e, cx) => this.keyDown(e, cx));
    // Follow mode: identity at the first render, then the followed context read on every render.
    let fp = null;
    if (this.follow) {
      if (!this.fid) this.identifyFollow();
      const ctx = this.followed();
      this.followTick(ctx, cx);
      fp = this.followParts({ t, small, chip }, ctx);
    }

    // ---- the device view: only the device, as large as the pane allows -------------------------
    if (busy && !this.managing) {
      const b = this.brief();
      const frame = s.state?.status === "live" && s.kind !== "external" ? { width: s.state.width, height: s.state.height } : null;
      // In Control mode the picture has a 2 px frame: the drawn picture is the box minus it.
      // Herdr's zoom: on_size_change and pointer positions are window px, w()/h() are scaled by the
      // zoom. The picture is drawn at box / zoom; what pointers are mapped onto stays in window px.
      const z = this.zoom();
      const avail = this.box ? { width: this.box.width / z, height: this.box.height / z } : null;
      const inner = avail && ctrl ? { width: avail.width - 4, height: avail.height - 4 } : avail;
      const size = fit(inner, frame);
      this.screen = size && this.ring.stack.length ? { width: size.width * z, height: size.height * z } : null; // what pointer positions are mapped onto
      const idle = s.kind === "external" ? "The device is in the official scrcpy window, outside Herdr" : "";
      let screen = this.screen ? this.ring.element(size.width, size.height) : div().text_size(12).text_color(t.dim).child(idle);
      if (ctrl && this.screen) {
        screen = div().id("devices-touch").w(size.width).h(size.height).cursor_pointer()
          .on_mouse_down("left", (e, cx) => this.pointerDown(e, cx))
          .on_window_mouse_move((e, cx) => this.pointerMove(e, cx))
          .on_window_mouse_up("left", (e, cx) => this.pointerUp(e, cx))
          // scrcpy's own mouse conventions: right button = Back, middle = Home (Android only).
          .on_mouse_down("right", (_e, cx) => { if (ctrl.kind !== "ios") this.key("back", cx); cx.stop_propagation(); })
          .on_mouse_down("middle", (_e, cx) => { if (ctrl.kind !== "ios") this.key("home", cx); else this.iosButton("home", cx); cx.stop_propagation(); })
          .on_scroll_wheel((e, cx) => this.wheel(e, cx))
          .child(screen);
        screen = div().border(2).border_color(red).rounded(4).child(screen);
      }
      // Navigation buttons: shown wherever input is possible, usable only in Control.
      const takesInput = s.kind === "android" || (s.kind === "ios" && s.backend === "axe");
      const nav = !takesInput ? [] : s.kind === "ios"
        ? [small("ios-home", "○ Home", (cx) => this.iosButton("home", cx), { disabled: !ctrl }), small("ios-rotate", "⟳ Rotate", (cx) => this.iosButton("rotate", cx), { disabled: !ctrl })]
        : [small("key-back", "◁ Back", (cx) => this.key("back", cx), { disabled: !ctrl }), small("key-home", "○ Home", (cx) => this.key("home", cx), { disabled: !ctrl }),
          small("key-recents", "▢ Recents", (cx) => this.key("recents", cx), { disabled: !ctrl })];
      const external = s.kind === "ios"
        ? [small("sim-window", "Simulator app", (cx) => cx.spawn(async (cx) => { await this.sims.openWindow(s.serial); cx.notify(); }))]
        : [small("switch-place", s.kind === "external" ? "Show in panel" : "Window (scrcpy)", (cx) => this.switchPlace(cx), { disabled: !live })];
      const hint = !ctrl ? null : ctrl.kind === "ios" ? "click = tap · hold = long press · drag = swipe" : "click, drag, wheel and typing go to the phone";
      const tech = [
        st.text,
        s.kind === "ios" ? (s.backend === "axe" ? `Live (AXe) v2.2.0 · ${s.fps} fps asked · half resolution · sandbox without network` : "Preview: simctl screenshots · no input")
          : s.kind === "external" ? "Official scrcpy window · clipboard not synced" : `${this.short}p · ${this.fps} fps asked · scrcpy-server`,
        `${s.kind === "ios" ? "UDID" : "Serial"} ${s.serial}${frame ? ` · picture ${frame.width}×${frame.height}` : ""}${this.screen ? ` · drawn ${size.width}×${size.height}` : ""}`,
        ...(hint ? [`Control: ${hint}${ctrl.kind === "ios" ? " · Home and Rotate in the bar · no typing, no clipboard" : " · Cmd/Ctrl shortcuts stay Herdr's · clipboard not synced"}`] : []),
      ];
      return root().p(6).gap(6)
        .when(Boolean(fp), (el) => el.child(fp.head).children([fp.why, fp.mismatch, fp.note].filter(Boolean)))
        .child(h_flex().gap(8).items_center()
          .child(small("back", "← Devices", (cx) => { this.managing = true; cx.notify(); }))
          .child(div().text_size(13).text_color(t.foreground).child(deviceName()))
          .child(div().text_size(11).text_color(t[b.tone] ?? t.dim).child(b.text))
          .child(div().flex_1())
          .child(div().id("security").text_size(11).text_color(controlOn ? red : t.dim).child(controlOn ? "● CONTROL" : "view only")))
        .child(h_flex().gap(4).items_center().flex_wrap()
          .children(modeChips(small))
          .when(nav.length > 0, (el) => el.child(div().w(6)).children(nav))
          .child(div().w(6))
          .children(external)
          .child(stopChip(small))
          .child(div().flex_1())
          .child(small("details", this.details ? "Details ▾" : "Details ▸", (cx) => { this.details = !this.details; cx.notify(); }, { active: this.details })))
        .when(b.alert, (el) => el.child(div().id("alert").text_size(12).text_color(red).child(st.text)))
        .when(this.details, (el) => el.child(v_flex().id("details-body").gap(2).px(4).children(tech.map((x) => div().text_size(11).text_color(t.dim).child(x)))))
        .child(div().id("devices-screen").flex_1().min_h(0).w_full().flex().items_center().justify_center()
          .on_size_change((box, cx) => { this.box = box; cx.notify(); })
          .child(screen));
    }

    // ---- follow mode, no device shown: the followed device and its actions ----------------------
    this.screen = null; // no picture shown: nothing is mapped, nothing is sent
    if (fp && !this.managing && !this.followManage) {
      const dev = fp.dev, ds = this.deviceState(dev), ios = dev && this.platformOf(dev) === "ios";
      const busyHere = Boolean(this.last?.busy) && dev && (ios ? this.simSelected === dev.id : this.selected === dev.id);
      const can = Boolean(dev) && ds.ready && !this.taking && !busyHere;
      const st2 = this.status();
      return root().p(10).gap(8)
        .child(fp.head).children([fp.why, fp.note].filter(Boolean))
        .children(fp.empty ? [div().id("follow-empty").text_size(12).text_color(t.dim).child(fp.empty)] : [])
        .when(Boolean(dev), (el) => el
          .child(h_flex().id("follow-device").gap(8).items_center().min_w(0)
            .child(div().text_size(13).text_color(t.foreground).min_w(0).overflow_hidden().whitespace_nowrap().text_ellipsis().child(dev.name))
            .child(div().text_size(11).text_color(t[ds.tone] ?? t.dim).min_w(0).overflow_hidden().whitespace_nowrap().text_ellipsis().child(ds.text)))
          .child(h_flex().id("follow-actions").gap(4).items_center().flex_wrap()
            .child(busyHere
              ? chip("show-here", "Show here", (cx) => cx.spawn((cx) => this.showHere(cx)), { disabled: this.taking })
              : chip("follow-show", "▶ Show screen", (cx) => this.showFollowed(dev, cx), { disabled: !can }))
            .when(Boolean(ios) && this.axeReady, (el) => el.child(small("follow-preview", "Preview", (cx) => this.showFollowed(dev, cx, "shots"), { disabled: !can })))
            .child(div().w(6))
            .children(modeChips(small)))
          .child(div().id("follow-security").text_size(11).text_color(this.mode === "control" ? red : t.dim)
            .child(this.mode === "control" ? "Control: the next Show screen sends clicks and keys to the device" : "View only: nothing is sent to the device"))
          .when(Boolean(this.last), (el) => el.child(div().text_size(11).text_color(t[st2.tone] ?? t.dim).child(st2.text))))
        .child(h_flex().gap(6).items_center().child(div().flex_1())
          .child(small("follow-manage", "Devices…", (cx) => { this.followManage = true; cx.notify(); })));
    }

    // ---- the device manager ---------------------------------------------------------------------
    const want = ios ? "ios" : "android";
    const canStart = !busy && !this.taking && Boolean(this.startable(want));
    const canWindow = !busy && !this.taking && !ios && Boolean(this.startable("external"));
    const toneOf = (state) => ({ ready: t.done, booted: t.done, starting: t.working, booting: t.working, unavailable: t.blocked }[state] ?? t.dim);
    const row = (id, on, name, detail, stateText, tone, extra, click) => {
      let r = h_flex().id(id).px(8).py(3).gap(8).items_center().rounded(6)
        .bg(on ? t.selected : t.surface).border(1).border_color(on ? t.accent : t.border)
        .child(div().text_size(13).text_color(t.foreground).child(name))
        .child(div().text_size(11).text_color(t.dim).child(detail))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(tone).child(stateText))
        .children(extra);
      if (click && !busy) r = r.cursor_pointer().hover((y) => y.bg(t.hover)).on_click((_e, cx) => click(cx));
      return r;
    };
    const note = (text, tone = t.dim) => div().text_size(11).text_color(tone).child(text);
    const section = (key, title, count, body) => v_flex().gap(3)
      .child(h_flex().id(`sec-${key}`).gap(6).items_center().cursor_pointer().on_click((_e, cx) => { this.open[key] = !this.open[key]; cx.notify(); })
        .child(div().text_size(12).text_color(t.foreground).child(`${this.open[key] ? "▾" : "▸"} ${title}`))
        .child(div().text_size(11).text_color(t.dim).child(String(count))))
      .when(this.open[key], (el) => el.children(body));
    const secs = (since) => (since ? ` ${Math.max(0, Math.round((Date.now() - since) / 1000))} s` : "");
    const confirmFor = (r, what) => this.confirm?.kind === r.kind && this.confirm.id === r.id
      ? [note(`Started outside Herdr: ${what} it?`, t.blocked), small(`yes-${r.id}`, what === "stop" ? "Stop it" : "Shut it down", (cx) => this.lifecycle(r, true, cx)), small(`no-${r.id}`, "Cancel", (cx) => { this.confirm = null; cx.notify(); })]
      : null;

    // Android phones: exactly the M2 rows.
    const phones = this.devices.filter((x) => !x.emulator);
    const phoneRows = phones.map((x) => row(`dev-${x.serial}`, x.serial === this.selected, x.model ?? x.serial, `${x.serial} · ${x.usb ? "USB" : "other"}`,
      x.state === "device" ? "connected" : x.state, x.state === "device" ? t.done : t.blocked, [], (cx) => this.choose(x.serial, cx)));
    const phonesNote = this.tools?.missing && !this.tools.adb ? note(`Missing: ${this.tools.missing.join(", ")}`, t.blocked)
      : this.listError ? note(this.listError, t.blocked)
      : !phones.length && this.tools ? note("No Android phone connected (USB debugging on, cable plugged in)") : null;

    // Android emulators.
    const emus = this.emu.rows(this.devices);
    const emuRows = emus.map((r) => {
      const label = r.state === "starting" ? `starting…${secs(r.since)}` : r.state === "booting" ? `booting…${secs(r.since)}` : r.state;
      const extra = confirmFor(r, "stop") ?? [
        ...(r.origin === "outside" ? [note("outside Herdr")] : []),
        ...(r.actions.includes("start") ? [small(`emu-start-${r.id}`, "Start", (cx) => this.startEmulator(r.id, cx), { disabled: !this.emu.emulator })] : []),
        ...(r.actions.includes("stop") ? [small(`emu-stop-${r.id}`, "Stop", (cx) => this.askStop(r, cx))] : []),
      ];
      return row(`emu-${r.id}`, Boolean(r.serial) && r.serial === this.selected, r.name, r.detail, r.timedOut ? "still starting (slow?)" : label, toneOf(r.state), extra,
        r.serial ? (cx) => this.choose(r.serial, cx) : null);
    });
    const emuNote = this.emu.error ? note(this.emu.error, t.blocked)
      : this.emu.actionError ? note(this.emu.actionError, t.blocked)
      : this.emu.emulator === null ? note("Android emulator not found (Android SDK: $ANDROID_HOME/emulator)")
      : this.emu.emulator && !emus.length ? note("No AVD installed (create one in Android Studio's Device Manager)") : null;

    // iOS simulators.
    const sims = this.sims.rows();
    const simRows = sims.map((r) => {
      const extra = confirmFor(r, "shut down") ?? [
        ...(r.origin === "outside" ? [note("outside Herdr")] : []),
        ...(r.actions.includes("boot") ? [small(`sim-boot-${r.udid}`, "Boot", (cx) => this.bootSimulator(r.udid, cx))] : []),
        ...(r.actions.includes("shutdown") ? [small(`sim-off-${r.udid}`, "Shut down", (cx) => this.askStop(r, cx))] : []),
      ];
      return row(`sim-${r.udid}`, r.udid === this.simSelected, r.name, r.detail, r.state === "unavailable" ? `unavailable: ${r.why ?? ""}` : r.state.replace("-", " "),
        toneOf(r.state), extra, r.state === "booted" ? (cx) => this.chooseSim(r.udid, cx) : null);
    });
    const runtimes = this.sims.runtimes.filter((r) => r.platform === "iOS" || /^iOS/.test(r.name));
    const simNote = this.sims.blocked ? note(this.sims.blocked, t.blocked)
      : this.sims.error ? note(this.sims.error, t.blocked)
      : this.sims.actionError ? note(this.sims.actionError, t.blocked)
      : this.sims.simctl ? note(`Runtimes: ${runtimes.map((r) => r.available ? r.name : `${r.name} (unavailable)`).join(", ") || "none"} · Preview = screenshots · ${this.axeReady ? "Live (AXe) v2.2.0 installed" : "Live (AXe) not installed (~/.config/herdr-app/mods/devices/install-axe.sh)"}`) : null;

    const idle = ios ? (this.mode === "control" ? "Control: press Live (AXe); clicks become taps, swipes and long presses on the simulator" : "iOS: Preview = screenshots about twice a second · Live (AXe) = live picture, 5 or 8 fps · nothing is sent to the simulator in View only")
      : this.mode === "control" ? "Control: press Start; clicks and keys will go to the phone" : "View only: nothing is sent to the phone";
    const sel = ios ? this.simSelected : this.selected;
    const busyOther = !s && this.last?.busy && sel && (ios ? sims.some((r) => r.udid === sel && r.state === "booted") : this.devices.some((x) => x.serial === sel && x.state === "device"));
    const startLabel = ios ? "Preview" : "Start";
    const canLive = !busy && !this.taking && ios && Boolean(this.startable("ios-live"));
    const b = busy ? this.brief() : null;
    return root().p(10).gap(8)
      .child(h_flex().gap(8).items_center()
        .when(Boolean(fp), (el) => el.child(small("follow-back", "← Follow", (cx) => { this.followManage = false; this.managing = false; cx.notify(); })))
        .child(div().text_size(14).text_color(t.foreground).child("Devices"))
        .child(div().id("security").text_size(11).text_color(controlOn ? red : t.dim)
          .child(controlOn ? "control" : s?.backend === "axe" ? "live, view only" : s?.kind === "ios" || (!s && ios) ? "preview only" : "view only"))
        .child(div().flex_1())
        .children(modeChips(chip)))
      // A session still running while the manager is shown: say so, and how to get back to it.
      .when(busy, (el) => el.child(h_flex().id("running").gap(8).items_center().px(8).py(4).rounded(6).border(1)
        .border_color(controlOn ? red : t.accent).bg(t.surface)
        .child(div().text_size(12).text_color(t.foreground).child(`● ${deviceName()}`))
        .child(div().text_size(11).text_color(t[b.tone] ?? t.dim).child(controlOn ? `${b.text} · Control paused while hidden` : b.text))
        .child(div().flex_1())
        .child(small("show-device", "Show device", (cx) => { this.managing = false; cx.notify(); }))
        .child(stopChip(small))))
      .child(v_flex().id("device-lists").flex_1().min_h(0).gap(8)
        .child(section("phones", "Android phones", phones.length, [...(phonesNote ? [phonesNote] : []), ...phoneRows]))
        .child(section("emulators", "Android emulators", emus.length, [...(emuNote ? [emuNote] : []), ...emuRows]))
        .child(section("ios", "iOS simulators", sims.length, [...(simNote ? [simNote] : []), ...simRows])))
      .when(!busy, (el) => el.child(h_flex().gap(6).items_center().flex_wrap()
        .when(!ios, (el) => el
          .children(SHORTS.map((v) => chip(`res-${v}`, `${v}p`, (cx) => this.set("short", v, cx), { active: this.short === v })))
          .child(div().w(8))
          .children(RATES.map((v) => chip(`fps-${v}`, `${v} fps`, (cx) => this.set("fps", v, cx), { active: this.fps === v }))))
        // Live (AXe) only: 5 (default) or 8 pictures a second, half resolution.
        .when(ios && this.axeReady, (el) => el
          .children(IOS_RATES.map((v) => chip(`ios-fps-${v}`, `${v} fps`, (cx) => { this.iosFps = v; cx.notify(); }, { active: this.iosFps === v }))))
        .child(div().flex_1())
        .when(!busyOther && !ios, (el) => el.child(chip("window", "Window (scrcpy)", (cx) => cx.spawn((cx) => this.start(cx, { kind: "external" })), { disabled: !canWindow })))
        .when(!busyOther && ios, (el) => el.child(chip("sim-window", "Simulator app", (cx) => cx.spawn(async (cx) => { await this.sims.openWindow(this.simSelected); cx.notify(); }),
          { disabled: !sims.some((r) => r.udid === this.simSelected && r.state === "booted") }))
          .child(chip("ios-live", "Live (AXe)", (cx) => cx.spawn((cx) => this.start(cx, { kind: "ios", backend: "axe" })), { disabled: !canLive })))
        .child(busyOther
          ? chip("show-here", "Show here", (cx) => cx.spawn((cx) => this.showHere(cx)), { disabled: !canStart })
          : chip("start", startLabel, (cx) => cx.spawn((cx) => this.start(cx, ios ? { kind: "ios", backend: "shots" } : {})), { disabled: !canStart }))))
      .when(!busy, (el) => el.child(div().text_size(12).text_color(t[st.tone] ?? t.dim).child(st.text))
        .child(div().text_size(11).text_color(t.dim).child(idle)));
  }
}
