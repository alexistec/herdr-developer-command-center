// Devices — platform providers (M3). Each one finds its own tools, keeps its own list and its own
// error: a failure of one (no Xcode, no Android SDK, a command that hangs) shows in its section of
// the panel only, and never stops the others or the phone mirroring.
//
// They run commands only through the exec given to them (the mod's, or a fake in the tests), and
// only these: a read-only listing of the AVD folder, `ps`, `adb -s <emulator> emu avd name / emu
// kill / shell getprop`, `emulator -avd <name>`, and `simctl list / boot / bootstatus / shutdown`,
// `open -a Simulator`. Nothing starts by itself: start, stop, boot and shutdown are called only from
// the panel's buttons. Nothing is created, wiped, erased or installed.
import { AVD_NAME, AVD_LISTING, parseAvdListing, parseEmulatorProcs, parseAvdName, emulatorRows } from "./avd.mjs";
import { UDID, parseRuntimes, parseSimDevices, simRows } from "./simctl.mjs";

// What the panel itself started, shared by all its panes (not saved: after a reload of the mod,
// everything running counts as started outside Herdr, so stopping it asks first).
export const LAUNCHED = { avd: {}, sim: {} };

const firstLine = (r, d) => String(r?.stderr || r?.stdout || d || "").trim().split("\n")[0].slice(0, 160);

async function loginShell(exec, script) {
  const shell = (await exec("sh", ["-c", 'printf %s "${SHELL:-/bin/zsh}"'])).stdout || "/bin/zsh";
  return exec(shell, ["-lic", script], { timeout: 15000 });
}

// The SDK's emulator: $ANDROID_HOME, $ANDROID_SDK_ROOT, the default SDK folder, or PATH.
const FIND_EMULATOR = 'for c in "$ANDROID_HOME" "$ANDROID_SDK_ROOT" "$HOME/Library/Android/sdk"; do ' +
  '[ -n "$c" ] && [ -x "$c/emulator/emulator" ] && { echo "$c/emulator/emulator"; exit 0; }; done; command -v emulator || echo -';

export class EmulatorProvider {
  constructor({ exec, launched = LAUNCHED.avd, now = () => Date.now() }) {
    this.exec = exec; this.launched = launched; this.now = now;
    this.emulator = undefined; // undefined: not looked for yet; null: not found
    this.avds = []; this.procs = []; this.names = {}; this.booted = {}; this.stopping = {};
    this.listedAt = 0; this.error = null; this.actionError = null;
  }

  async find() {
    const pick = (r) => String(r?.stdout ?? "").trim().split("\n").pop()?.trim();
    let p = pick(await this.exec("sh", ["-c", FIND_EMULATOR], { timeout: 5000 }).catch(() => null));
    if (!p?.startsWith("/")) p = pick(await loginShell(this.exec, FIND_EMULATOR).catch(() => null));
    this.emulator = p?.startsWith("/") ? p : null;
  }

  /** adb: the parsed `adb devices -l` list and the adb path (null when adb isn't there). */
  async refresh(adb = [], adbPath = null) {
    try {
      if (this.emulator === undefined) await this.find();
      const now = this.now();
      if (now - this.listedAt > 10000) {
        const r = await this.exec("sh", ["-c", AVD_LISTING], { timeout: 5000 });
        this.avds = parseAvdListing(r.stdout); this.listedAt = now;
      }
      const ps = await this.exec("ps", ["-axo", "pid=,command="], { timeout: 5000 });
      this.procs = parseEmulatorProcs(ps.stdout);
      const serials = new Set(adb.filter((d) => d.emulator).map((d) => d.serial));
      for (const s of Object.keys(this.names)) if (!serials.has(s)) delete this.names[s];
      for (const s of Object.keys(this.booted)) if (!serials.has(s)) delete this.booted[s];
      if (adbPath) {
        for (const d of adb) {
          if (!d.emulator || d.state !== "device") continue;
          if (!this.names[d.serial]) {
            const r = await this.exec(adbPath, ["-s", d.serial, "emu", "avd", "name"], { timeout: 4000 }).catch(() => null);
            const n = parseAvdName(r?.stdout);
            if (n) this.names[d.serial] = n;
          }
          if (!this.booted[d.serial]) {
            const r = await this.exec(adbPath, ["-s", d.serial, "shell", "getprop sys.boot_completed"], { timeout: 4000 }).catch(() => null);
            if (String(r?.stdout ?? "").trim() === "1") this.booted[d.serial] = true;
          }
        }
      }
      // Forget what is over: a stop that finished, a start whose process never came or is gone.
      const rows = this.rows(adb);
      for (const n of Object.keys(this.stopping)) if (!rows.some((r) => r.id === n && r.state !== "stopped") || now - this.stopping[n] > 120000) delete this.stopping[n];
      for (const n of Object.keys(this.launched)) if (rows.some((r) => r.id === n && r.state === "stopped")) delete this.launched[n];
      this.error = null;
    } catch (e) {
      this.error = `Android emulators: ${String(e?.message ?? e).slice(0, 160)}`;
    }
  }

  rows(adb = []) {
    return emulatorRows({ avds: this.avds, procs: this.procs, adb, names: this.names, booted: this.booted, launched: this.launched, stopping: this.stopping, now: this.now() });
  }

  /** Start an installed AVD, as it is (its own snapshot settings; never -wipe-data). */
  async start(name, adb = []) {
    this.actionError = null;
    if (!AVD_NAME(name) || !this.emulator) return false;
    if (!this.avds.some((a) => a.name === name)) return false;
    const row = this.rows(adb).find((r) => r.id === name);
    if (!row || row.state !== "stopped") return false;
    this.launched[name] = { pid: null, at: this.now() };
    const r = await this.exec("sh", ["-c", 'nohup "$@" </dev/null >/dev/null 2>&1 & echo $!', "sh", this.emulator, "-avd", name, "-no-boot-anim"], { timeout: 5000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
    const pid = Number(String(r?.stdout ?? "").trim());
    if (r?.code !== 0 || !(pid > 1)) { delete this.launched[name]; this.actionError = `Could not start ${name}: ${firstLine(r, "no process")}`; return false; }
    this.launched[name].pid = pid;
    return true;
  }

  /**
   * A graceful stop: the emulator's own console (`adb emu kill`), which also saves its quick-boot
   * state as Android Studio does. Not on adb yet and started by this panel: SIGTERM to the very
   * process it started, checked by its command line. One started elsewhere needs confirmed.
   */
  async stop(row, adbPath, { confirmed = false } = {}) {
    this.actionError = null;
    if (!row || row.kind !== "emulator" || !row.actions.includes("stop")) return false;
    if (row.origin !== "herdr" && !confirmed) return false;
    if (row.serial && adbPath && /^emulator-\d{1,5}$/.test(row.serial)) {
      this.stopping[row.id] = this.now();
      const r = await this.exec(adbPath, ["-s", row.serial, "emu", "kill"], { timeout: 8000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
      if (r?.code !== 0) { delete this.stopping[row.id]; this.actionError = `Could not stop ${row.name}: ${firstLine(r)}`; return false; }
      return true;
    }
    const pid = this.launched[row.id]?.pid;
    if (row.origin === "herdr" && pid > 1 && AVD_NAME(row.id)) {
      const ps = await this.exec("ps", ["-p", String(pid), "-o", "command="], { timeout: 5000 }).catch(() => null);
      const cmd = String(ps?.stdout ?? "");
      if (!cmd.includes(`-avd ${row.id}`) || !/emulator|qemu-system/.test(cmd)) { this.actionError = "That emulator process is not the one this panel started: left alone"; return false; }
      this.stopping[row.id] = this.now();
      await this.exec("kill", ["-TERM", String(pid)]).catch(() => null);
      return true;
    }
    return false;
  }
}

// simctl from the selected Xcode, called directly (not through xcrun, which offers to install
// developer tools when there are none). If Xcode still has to finish its first launch, nothing is
// called: that would install system packages.
const FIND_SIMCTL = 'p=$(xcode-select -p 2>/dev/null) && [ -x "$p/usr/bin/simctl" ] && [ -x "$p/usr/bin/xcodebuild" ] && echo "$p" || echo -';

export class SimulatorProvider {
  constructor({ exec, launched = LAUNCHED.sim, now = () => Date.now() }) {
    this.exec = exec; this.launched = launched; this.now = now;
    this.simctl = undefined; this.blocked = null; // why simulators can't be used (no Xcode, first launch)
    this.sims = []; this.runtimes = []; this.settling = {}; this.stopping = {};
    this.runtimesAt = 0; this.error = null; this.actionError = null;
  }

  async find() {
    const r = await this.exec("sh", ["-c", FIND_SIMCTL], { timeout: 5000 }).catch(() => null);
    const dev = String(r?.stdout ?? "").trim().split("\n").pop()?.trim();
    if (!dev?.startsWith("/")) { this.simctl = null; this.blocked = "Xcode not found (xcode-select -p): iOS simulators need Xcode"; return; }
    const f = await this.exec(`${dev}/usr/bin/xcodebuild`, ["-checkFirstLaunchStatus"], { timeout: 10000 }).catch(() => null);
    if (f?.code !== 0) { this.simctl = null; this.blocked = "Xcode has to finish its first launch: open Xcode once (Devices installs nothing)"; return; }
    this.simctl = `${dev}/usr/bin/simctl`; this.blocked = null;
  }

  async refresh() {
    try {
      if (this.simctl === undefined) await this.find();
      if (!this.simctl) return;
      const now = this.now();
      if (now - this.runtimesAt > 30000) {
        const r = await this.exec(this.simctl, ["list", "-j", "runtimes"], { timeout: 15000 });
        const rt = parseRuntimes(r.stdout);
        if (rt) { this.runtimes = rt; this.runtimesAt = now; }
      }
      const r = await this.exec(this.simctl, ["list", "-j", "devices"], { timeout: 15000 });
      const sims = parseSimDevices(r.stdout);
      if (!sims) throw new Error(firstLine(r, "simctl gave no list"));
      this.sims = sims;
      for (const u of Object.keys(this.stopping)) if (!sims.some((s) => s.udid === u && s.state !== "Shutdown") || now - this.stopping[u] > 120000) delete this.stopping[u];
      for (const u of Object.keys(this.launched)) if (sims.some((s) => s.udid === u && s.state === "Shutdown") && !this.settling[u]) delete this.launched[u];
      this.error = null;
    } catch (e) {
      this.error = `iOS simulators: ${String(e?.message ?? e).slice(0, 160)}`;
    }
  }

  rows() {
    return simRows({ sims: this.sims, runtimes: this.runtimes, launched: this.launched, settling: this.settling, stopping: this.stopping });
  }

  /** Boot, then wait until it has finished booting (bootstatus), for "ready". */
  async boot(udid) {
    this.actionError = null;
    const row = this.rows().find((r) => r.udid === udid);
    if (!this.simctl || !UDID(udid) || !row || row.state !== "shutdown") return false;
    this.launched[udid] = { at: this.now() }; this.settling[udid] = true;
    try {
      const r = await this.exec(this.simctl, ["boot", udid], { timeout: 120000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
      if (r?.code !== 0) { delete this.launched[udid]; this.actionError = `Could not boot ${row.name}: ${firstLine(r)}`; return false; }
      // Without -b: it only waits, it never boots anything itself.
      await this.exec(this.simctl, ["bootstatus", udid], { timeout: 300000 }).catch(() => null);
      return true;
    } finally { delete this.settling[udid]; }
  }

  /** A graceful shutdown. One booted elsewhere (Xcode, flutter run) needs confirmed. */
  async shutdown(row, { confirmed = false } = {}) {
    this.actionError = null;
    if (!this.simctl || !row || row.kind !== "ios" || !UDID(row.udid) || !row.actions.includes("shutdown")) return false;
    if (row.origin !== "herdr" && !confirmed) return false;
    this.stopping[row.udid] = this.now();
    const r = await this.exec(this.simctl, ["shutdown", row.udid], { timeout: 60000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
    if (r?.code !== 0) { delete this.stopping[row.udid]; this.actionError = `Could not shut down ${row.name}: ${firstLine(r)}`; return false; }
    return true;
  }

  /** Apple's Simulator app, on that simulator (the person asked for its window). */
  async openWindow(udid) {
    if (!UDID(udid) || !this.sims.some((s) => s.udid === udid && s.state === "Booted")) return false;
    const r = await this.exec("open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", udid], { timeout: 10000 }).catch(() => null);
    return r?.code === 0;
  }
}
