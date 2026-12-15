// Flutter (M4.0): finding the SDK, the projects and the devices. Read-only: files are read and
// `find`, `stat`, `test`, `simctl list` and `adb devices` are run; `flutter` itself never is.
// Every function takes the few host services it needs, so the tests give fakes.

/** Where a Flutter SDK usually is, after the one chosen in the panel and the shell's PATH. */
export function sdkCandidates(home) {
  return [`${home}/develop/flutter`, `${home}/flutter`, `${home}/fvm/default`, `${home}/.flutter`, "/opt/homebrew/share/flutter", "/usr/local/share/flutter"];
}

/** bin/cache/flutter.version.json (or the older `version` file): what the SDK says it is. */
export function parseVersion(json, plain) {
  try {
    const v = JSON.parse(json ?? "");
    if (v && typeof v.frameworkVersion === "string") {
      return { version: v.frameworkVersion, channel: typeof v.channel === "string" ? v.channel : null, dart: typeof v.dartSdkVersion === "string" ? v.dartSdkVersion.split(" ")[0] : null, revision: typeof v.frameworkRevision === "string" ? v.frameworkRevision.slice(0, 10) : null };
    }
  } catch { /* the older file below */ }
  const p = (plain ?? "").trim();
  return /^\d+\.\d+\.\d+([-.+][\w.]+)?$/.test(p) ? { version: p, channel: null, dart: null, revision: null } : null;
}

/** `stat -f '%u %Lp' dir dir/bin dir/bin/flutter`: owned by uid and nobody else may write. */
export function privateEnough(statOut, uid) {
  const rows = (statOut ?? "").trim().split("\n").filter(Boolean);
  if (rows.length < 3) return "the SDK folder could not be checked";
  for (const r of rows) {
    const [u, mode] = r.trim().split(/\s+/);
    if (Number(u) !== Number(uid) && Number(u) !== 0) return "the SDK is not yours (or root's)";
    if (!/^[0-7]{3,4}$/.test(mode ?? "") || (parseInt(mode, 8) & 0o022)) return "others can write into the SDK";
  }
  return null;
}

/** One SDK folder: {dir, flutter, dart, version, channel, …} or {dir, error}. */
export async function sdkAt(dir, { exec, readTextFile, uid }) {
  if (typeof dir !== "string" || !dir.startsWith("/") || dir.includes("\n") || /(^|\/)\.\.(\/|$)/.test(dir)) return { dir, error: "not an absolute folder" };
  dir = dir.replace(/\/+$/, "");
  const flutter = `${dir}/bin/flutter`;
  const x = await exec("test", ["-x", flutter], { timeout: 3000 }).catch(() => null);
  if (x?.code !== 0) return { dir, error: "no bin/flutter here" };
  const v = parseVersion(await readTextFile(`${dir}/bin/cache/flutter.version.json`).catch(() => null), await readTextFile(`${dir}/version`).catch(() => null));
  if (!v) return { dir, error: "its version is unknown (run `flutter --version` once in a terminal)" };
  const st = await exec("stat", ["-f", "%u %Lp", dir, `${dir}/bin`, flutter], { timeout: 3000 }).catch(() => null);
  const bad = privateEnough(st?.stdout, uid);
  if (bad) return { dir, error: bad };
  return { dir, flutter, dart: `${dir}/bin/dart`, ...v };
}

/** The folder of `flutter` as the login shell finds it (realpath of bin/flutter, two levels up). */
export async function sdkFromPath({ exec, shell }) {
  const r = await exec(shell || "/bin/zsh", ["-lic", 'p=$(command -v flutter) && cd -P "$(dirname "$p")/.." && pwd -P'], { timeout: 15000 }).catch(() => null);
  const line = (r?.stdout ?? "").trim().split("\n").pop()?.trim();
  return r?.code === 0 && line?.startsWith("/") ? line : null;
}

/** FVM in the project: .fvm/flutter_sdk (a link to the SDK) when it is there. */
export async function sdkFromFvm(project, { exec }) {
  if (!project) return null;
  const r = await exec("sh", ["-c", 'cd -P "$1/.fvm/flutter_sdk" 2>/dev/null && pwd -P', "sh", project], { timeout: 3000 }).catch(() => null);
  const line = (r?.stdout ?? "").trim();
  return r?.code === 0 && line.startsWith("/") ? line : null;
}

/**
 * The SDK to use, in order: the one chosen in the panel, the project's FVM one, the shell's
 * `flutter`, the usual places. Returns {sdk, tried}: every candidate and why it was not used.
 */
export async function findSdk({ chosen, project, home, exec, readTextFile, uid, shell }) {
  const tried = [], seen = new Set();
  const consider = async (dir, how) => {
    if (!dir || seen.has(dir)) return null;
    seen.add(dir);
    const s = await sdkAt(dir, { exec, readTextFile, uid });
    tried.push({ dir, how, error: s.error ?? null });
    return s.error ? null : { ...s, how };
  };
  return {
    sdk: (await consider(chosen, "chosen")) ?? (await consider(await sdkFromFvm(project, { exec }), "fvm"))
      ?? (await consider(await sdkFromPath({ exec, shell }), "PATH")) ?? await (async () => {
        for (const d of sdkCandidates(home)) { const s = await consider(d, "usual place"); if (s) return s; }
        return null;
      })(),
    tried,
  };
}

/**
 * A pubspec.yaml, read without a YAML library: its name, whether it depends on the Flutter SDK,
 * whether it is a plugin or a workspace (melos or pub workspaces). Enough to tell apps apart.
 */
export function parsePubspec(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  let name = null, flutterDep = false, workspace = false, plugin = false, section = null, sub = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const top = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (top) {
      section = top[1]; sub = null;
      if (section === "name") name = top[2].trim().replace(/^["']|["']$/g, "") || null;
      if (section === "workspace") workspace = true;
      continue;
    }
    const two = /^ {2}([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (two) {
      sub = two[1];
      if (section === "dependencies" && sub === "flutter" && /sdk:\s*flutter/.test(two[2])) flutterDep = true;
      if (section === "flutter" && sub === "plugin") plugin = true;
      continue;
    }
    if (section === "dependencies" && sub === "flutter" && /^ {4}sdk:\s*["']?flutter["']?\s*$/.test(line)) flutterDep = true;
  }
  return { name: name && /^[a-z_][a-z0-9_]*$/.test(name) ? name : null, flutter: flutterDep, workspace, plugin };
}

export const SKIP = ["build", ".dart_tool", ".git", "node_modules", "Pods", ".symlinks", "ephemeral", ".fvm", ".pub-cache", ".gradle", "DerivedData"];
const PLATFORMS = ["ios", "android", "macos", "web", "linux", "windows"];

/** `find` arguments: pubspec.yaml files up to `depth` folders down, without build output and caches. */
export function findArgs(root, depth = 4) {
  const prune = SKIP.flatMap((d, i) => [...(i ? ["-o"] : []), "-name", d]);
  return [root, "-maxdepth", String(depth), "(", "-type", "d", "(", ...prune, ")", "-prune", ")", "-o", "(", "-type", "f", "-name", "pubspec.yaml", "-print", ")"];
}

/**
 * The Flutter apps under a folder (a repository, a monorepo, or one app), nearest first:
 * [{dir, name, platforms, targets, workspace}]. Packages without a platform folder are listed
 * apart (`packages`), as they cannot be run.
 */
export async function findProjects(root, { exec, readTextFile, limit = 40 }) {
  if (typeof root !== "string" || !root.startsWith("/")) return { apps: [], packages: [], error: "no folder" };
  root = root.replace(/\/+$/, "") || "/";
  const r = await exec("find", findArgs(root), { timeout: 10000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
  if (r.code !== 0 && !r.stdout) return { apps: [], packages: [], error: (r.stderr || "find failed").trim().split("\n")[0] };
  const files = (r.stdout ?? "").split("\n").filter((f) => f.endsWith("/pubspec.yaml")).slice(0, 400);
  const apps = [], packages = [];
  for (const f of files) {
    const dir = f.slice(0, -"/pubspec.yaml".length);
    const p = parsePubspec(await readTextFile(f).catch(() => null));
    if (!p.flutter) continue;
    const ls = await exec("ls", ["-1", dir], { timeout: 3000 }).catch(() => null);
    const names = new Set((ls?.stdout ?? "").split("\n").map((x) => x.trim()));
    const platforms = PLATFORMS.filter((x) => names.has(x));
    const libs = await exec("ls", ["-1", `${dir}/lib`], { timeout: 3000 }).catch(() => null);
    const targets = (libs?.stdout ?? "").split("\n").map((x) => x.trim()).filter((x) => /^main[\w-]*\.dart$/.test(x)).sort((a, b) => (a === "main.dart" ? -1 : b === "main.dart" ? 1 : a.localeCompare(b))).map((x) => `lib/${x}`);
    const item = { dir, name: p.name ?? dir.split("/").pop(), platforms, targets, workspace: p.workspace, plugin: p.plugin, depth: dir.split("/").length - root.split("/").length };
    (platforms.length && targets.length && !p.plugin ? apps : packages).push(item);
  }
  const order = (a, b) => a.depth - b.depth || a.dir.localeCompare(b.dir);
  return { apps: apps.sort(order).slice(0, limit), packages: packages.sort(order).slice(0, limit), error: null };
}

/** Booted iOS simulators from `simctl list -j devices booted`: [{id, name, platform}]. */
export function parseSimulators(json) {
  let d;
  try { d = JSON.parse(json); } catch { return []; }
  const out = [];
  for (const [runtime, list] of Object.entries(d?.devices ?? {})) {
    if (!/iOS/i.test(runtime)) continue;
    for (const s of list ?? []) {
      if (s?.state === "Booted" && UDID.test(s.udid ?? "")) out.push({ id: s.udid, name: s.name ?? "Simulator", platform: "ios", kind: "simulator", os: runtime.replace(/^.*SimRuntime\./, "").replace(/-/g, ".").replace(/^iOS\./, "iOS ") });
    }
  }
  return out;
}

/** Android devices and emulators ready for use from `adb devices -l`. */
export function parseAdb(out) {
  return String(out ?? "").split("\n").slice(1).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [serial, state, ...rest] = l.split(/\s+/);
    const model = rest.find((x) => x.startsWith("model:"))?.slice(6)?.replace(/_/g, " ");
    return { id: serial, name: model ?? serial, platform: "android", kind: serial.startsWith("emulator-") ? "emulator" : "phone", state };
  }).filter((d) => d.state === "device" && DEVICE_ID.test(d.id)).map(({ state, ...d }) => d);
}

export const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
/** What `flutter run -d` may be given: a simulator UDID or an adb serial; never an option. */
export const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * The devices Flutter can run on now, with the same ids as Flutter and the Devices panel:
 * a simulator's UDID, an adb serial. iOS phones and desktop targets are not offered yet.
 */
export async function findDevices({ exec, simctl, adb }) {
  const out = [], errors = [];
  if (simctl) {
    const r = await exec(simctl, ["list", "-j", "devices", "booted"], { timeout: 10000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
    if (r.code === 0) out.push(...parseSimulators(r.stdout)); else errors.push(`iOS: ${(r.stderr || "simctl failed").trim().split("\n")[0]}`);
  }
  if (adb) {
    const r = await exec(adb, ["devices", "-l"], { timeout: 5000 }).catch((e) => ({ code: -1, stderr: String(e?.message ?? e) }));
    if (r.code === 0) out.push(...parseAdb(r.stdout)); else errors.push(`Android: ${(r.stderr || "adb failed").trim().split("\n")[0]}`);
  }
  return { devices: out, errors };
}

/**
 * `flutter run` processes not started by this panel (another terminal, an agent, an IDE), from
 * `ps -axo pid=,command=`: [{pid, device, managed}] — never stopped or touched by the panel, but
 * their device is then busy.
 */
export function externalRuns(psOut, managedPids = new Set()) {
  const out = [];
  for (const line of String(psOut ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const cmd = m[2];
    // The tool (the Dart VM on flutter_tools.snapshot), or the bin/flutter script before it.
    if (!/(?:flutter_tools\.snapshot|\/bin\/flutter)\s+run(\s|$)/.test(cmd)) continue;
    const d = /(?:\s-d|\s--device-id)(?:=|\s+)("?)([^\s"]+)\1/.exec(cmd);
    out.push({ pid: Number(m[1]), device: d ? d[2] : null, machine: /\s--machine(\s|$)/.test(cmd), managed: managedPids.has(Number(m[1])) });
  }
  return out;
}
