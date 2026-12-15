// Devices — Android emulators (M3.1): the pure part, shared by the mod (QuickJS) and the tests.
// Nothing here runs a command: the provider (android.mjs) does, and hands the text over.
//
//   installed AVDs   ~/.android/avd/<name>.ini (+ the folder it names, config.ini), read only
//   running          `adb devices` (emulator-5554…), `adb emu avd name` to know which AVD, and
//                    the emulator's own process (`-avd <name>`) before adb sees it
//   booting / ready  `getprop sys.boot_completed`
// AVDs are never created, changed, wiped or deleted.

/** An AVD name the emulator accepts and that can't be read as an option or a shell word. */
export const AVD_NAME = (s) => typeof s === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(s) && !s.startsWith("-") && !s.startsWith(".");

/**
 * The text of a small read-only shell listing: for each `<avd>/<name>.ini`, "@@INI <file>", its
 * lines, then "@@CFG" and the lines of the config.ini its path= names (when there is one).
 */
export const AVD_LISTING = 'd="${ANDROID_AVD_HOME:-${ANDROID_USER_HOME:-$HOME/.android}/avd}"; ' +
  'for f in "$d"/*.ini; do [ -f "$f" ] || continue; printf "@@INI %s\\n" "$f"; cat "$f"; echo; ' +
  'p=$(sed -n "s/^path=//p" "$f" | head -n 1); [ -n "$p" ] && [ -f "$p/config.ini" ] && { echo "@@CFG"; cat "$p/config.ini"; echo; }; done; true';

const ini = (lines) => {
  const o = {};
  for (const l of lines) { const m = /^\s*([A-Za-z0-9_.]+)\s*=\s*(.*?)\s*$/.exec(l); if (m) o[m[1]] = m[2]; }
  return o;
};

/** AVD_LISTING's output -> [{name, display, api, playStore, abi, width, height}], by name. */
export function parseAvdListing(text) {
  const out = [];
  let cur = null, part = null;
  const flush = () => {
    if (!cur) return;
    const a = ini(cur.ini), c = ini(cur.cfg);
    const target = c["target"] ?? a["target"] ?? "";
    const api = /^android-(\d+(?:\.\d+)?)$/.exec(target)?.[1] ?? (/(\d+(?:\.\d+)?)/.exec(c["image.sysdir.1"] ?? "")?.[1] ?? null);
    if (AVD_NAME(cur.name)) out.push({
      name: cur.name,
      display: (c["avd.ini.displayname"] || cur.name.replace(/_/g, " ")).slice(0, 80),
      api,
      playStore: c["PlayStore.enabled"] === "true" || /playstore/.test(c["tag.id"] ?? ""),
      abi: c["abi.type"] ?? null,
      width: Number(c["hw.lcd.width"]) || null,
      height: Number(c["hw.lcd.height"]) || null,
    });
    cur = null;
  };
  for (const line of String(text ?? "").split("\n")) {
    const m = /^@@INI (.*\/)?([^/]+)\.ini$/.exec(line);
    if (m) { flush(); cur = { name: m[2], ini: [], cfg: [] }; part = "ini"; continue; }
    if (line === "@@CFG") { part = "cfg"; continue; }
    if (cur) cur[part].push(line);
  }
  flush();
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * `ps -axo pid=,command=` -> the Android emulators running: [{pid, name}]. The emulator and its
 * qemu both carry `-avd <name>` (or `@<name>`); one per AVD is enough, the launcher if both.
 */
export function parseEmulatorProcs(text) {
  const seen = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)(.*)$/.exec(line);
    if (!m) continue;
    const exe = m[2], rest = m[3];
    if (!/(^|\/)emulator$|(^|\/)qemu-system-[\w-]+$/.test(exe)) continue;
    const n = /(?:^|\s)-avd\s+([A-Za-z0-9._-]+)(?=\s|$)/.exec(rest)?.[1] ?? /(?:^|\s)@([A-Za-z0-9._-]+)(?=\s|$)/.exec(rest)?.[1];
    if (!AVD_NAME(n)) continue;
    const pid = Number(m[1]);
    const launcher = /(^|\/)emulator$/.test(exe);
    if (!seen.has(n) || launcher) seen.set(n, { pid, name: n, launcher });
  }
  return [...seen.values()];
}

/** `adb -s emulator-5554 emu avd name` -> "Pixel_6" (the console answers the name, then "OK"). */
export function parseAvdName(text) {
  const first = String(text ?? "").split("\n").map((l) => l.trim()).find((l) => l && l !== "OK");
  return AVD_NAME(first) ? first : null;
}

export const START_TIMEOUT_MS = 240000;

/**
 * One row per AVD (and one per emulator adb shows that matches no AVD). What it is doing:
 *   stopped · starting (its process, not on adb yet) · booting (on adb, not finished) · ready ·
 *   stopping (asked to stop, still there)
 * origin: "herdr" when this panel started it, "outside" otherwise (Android Studio, flutter, a
 * terminal): stopping one of those needs a confirmation.
 */
export function emulatorRows({ avds = [], procs = [], adb = [], names = {}, booted = {}, launched = {}, stopping = {}, now = Date.now() }) {
  const rows = [], used = new Set();
  const serialOf = (name) => Object.keys(names).find((s) => names[s] === name && adb.some((d) => d.serial === s));
  const make = (name, avd) => {
    const serial = serialOf(name) ?? null, dev = serial ? adb.find((d) => d.serial === serial) : null;
    const proc = procs.find((p) => p.name === name) ?? null;
    const mine = launched[name] && (proc ? proc.pid === launched[name].pid || now - launched[name].at < START_TIMEOUT_MS : now - launched[name].at < 30000);
    let state = "stopped";
    if (dev) state = dev.state === "device" && booted[serial] ? "ready" : "booting";
    else if (proc || mine) state = "starting";
    if (stopping[name] && state !== "stopped") state = "stopping";
    if (serial) used.add(serial);
    const origin = state === "stopped" ? null : launched[name] ? "herdr" : "outside";
    const since = launched[name]?.at ?? null;
    const actions = state === "stopped" ? ["start"]
      : state === "ready" ? ["show", "window", "stop"]
      : state === "stopping" ? []
      : (serial || (origin === "herdr" && proc)) ? ["stop"] : [];
    return {
      kind: "emulator", id: name, name: avd?.display ?? name.replace(/_/g, " "),
      detail: avd ? [avd.api ? `API ${avd.api}` : null, avd.playStore ? "Play Store" : null, serial].filter(Boolean).join(" · ") : [serial, "AVD not found"].filter(Boolean).join(" · "),
      serial, state, origin, actions, pid: proc?.pid ?? null, since,
      timedOut: state === "starting" && since !== null && now - since > START_TIMEOUT_MS,
    };
  };
  for (const a of avds) rows.push(make(a.name, a));
  // Running AVDs this listing doesn't know (another AVD home), and emulators of unknown name.
  for (const p of procs) if (!avds.some((a) => a.name === p.name)) rows.push(make(p.name, null));
  for (const d of adb) if (d.emulator && !used.has(d.serial) && !rows.some((r) => r.serial === d.serial)) {
    rows.push({ kind: "emulator", id: d.serial, name: d.serial, detail: "AVD name not known yet", serial: d.serial,
      state: d.state === "device" && booted[d.serial] ? "ready" : "booting", origin: "outside",
      actions: d.state === "device" && booted[d.serial] ? ["show", "window", "stop"] : ["stop"], pid: null, since: null, timedOut: false });
  }
  return rows;
}
