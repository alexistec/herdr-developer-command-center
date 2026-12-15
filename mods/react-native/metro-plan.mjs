// Managed Metro (M5.3): what exactly would run, decided from installed files only (nothing is run to
// find out). Two strategies, the approved scope:
//   expo-dev-client  <node> <expo>/bin/cli start --port P --localhost --dev-client
//                    (CI=1, EXPO_NO_TELEMETRY=1, EXPO_OFFLINE=1): only when the installed @expo/cli passes
//                    the host to Metro's listen() for --localhost (Expo SDK 55+; Expo 54 does not, and is
//                    refused) and reads EXPO_OFFLINE from the environment.
//                    M5.3.1: never --offline. Expo accepts at most one of --offline/--host/--lan/--localhost/
//                    --tunnel, and --offline forces "lan" (every interface). EXPO_OFFLINE=1 is what --offline
//                    sets internally (disableNetwork), without changing the host type.
//                    M5.3.2: never CI (and an inherited CI is removed): in @expo/cli, CI turns off Metro's
//                    file watching (isWatchEnabled → watch:false, no Fast Refresh). Expo stays
//                    non-interactive because Herdr gives it no TTY (stdin ignored, stdout piped), which is
//                    what its isInteractive() checks; verified in the installed code, or not started.
//   rn-cli           <node> <react-native>/cli.js start --port P --host 127.0.0.1
//                    (CI=1): only when the installed start command has --host.
// Never npx, never a package.json script, never a package download; always the project's own copy.
// A project whose `start` script is not one of these plain commands is reported, not guessed at.

export const PLAN_V = 1;
const MARKERS = {
  expoListenHost: /runServer\)\(\s*metroBundler\s*,\s*metroConfig\s*,\s*\{\s*host:\s*options\.host/,
  expoLocalhostHost: /hostType\s*===\s*'localhost'\s*\?\s*'localhost'/,
  expoFlags: ["'--localhost': Boolean", "'--dev-client': Boolean", "'--port': Number"],
  expoOfflineEnv: /boolish\)\('EXPO_OFFLINE'/,
  expoFetchOffline: /if\s*\(_env\.env\.EXPO_OFFLINE\)\s*\{[^}]*abort\(\)/,
  expoWatchCi: /function isWatchEnabled\(\)\s*\{[\s\S]{0,400}?return !_env\.env\.CI;\s*\}/,
  expoWatchPassed: /watch:\s*!isExporting\s*&&\s*isWatchEnabled\(\)/,
  expoInteractiveTty: /function isInteractive\(\)\s*\{\s*return [^;]*!_env\.env\.CI[^;]*&&\s*process\.stdout\.isTTY;/,
  expoPromptNonInteractive: /if\s*\(!\(0,\s*_interactive\.isInteractive\)\(\)\s*&&\s*questions\.length/,
  rnHost: /["']--host <string>["']/,
  rnPort: /["']--port <number>["']/,
};
/** Expo's host-type options: at most one, and only --localhost (D-RN10). null when the args are safe. */
const EXPO_HOST_FLAGS = ["--offline", "--host", "--lan", "--localhost", "--tunnel", "-m"];
export function expoArgsProblem(args) {
  const used = args.filter((a) => EXPO_HOST_FLAGS.includes(a));
  if (used.length !== 1 || used[0] !== "--localhost") return `Expo host options must be exactly --localhost (got ${used.join(" ") || "none"})`;
  return null;
}
/** Metro's environment: the parent's (already filtered by jobEnv), the plan's fixed values, minus the plan's
 *  removed names (Expo: CI, even if inherited). */
export function metroEnv(parent, plan) {
  const e = { ...parent, ...plan.env };
  for (const k of plan.unset ?? []) delete e[k];
  return e;
}
export const PORT_MIN = 1024, PORT_MAX = 65535, DEFAULT_PORT = 8081;
export const portOk = (p) => Number.isInteger(p) && p >= PORT_MIN && p <= PORT_MAX;
const abs = (p) => typeof p === "string" && p.startsWith("/") && !/[\0-\x1f]/.test(p) && !/(^|\/)\.\.(\/|$)/.test(p);
const inside = (child, dir) => child === dir || child.startsWith(dir.endsWith("/") ? dir : dir + "/");
const parentOf = (p) => (p === "/" ? null : p.slice(0, p.lastIndexOf("/")) || "/");

/** Allowed `start` scripts: the plain CLI with flags that change nothing Herdr decides. */
const ALLOWED = {
  "expo-dev-client": { cmd: /^expo start$/, flags: new Set(["--dev-client", "-d", "--localhost", "--offline", "--clear", "-c"]), valued: new Set(["--port", "-p"]) },
  "rn-cli": { cmd: /^(react-native|rnc-cli) start$/, flags: new Set(["--reset-cache", "--no-interactive"]), valued: new Set(["--port"]) },
};
/** null when absent or plain; otherwise why it is custom. */
export function customStart(script, strategy) {
  if (script == null) return null;
  if (typeof script !== "string" || script.length > 500) return "the start script is not plain text";
  const a = ALLOWED[strategy];
  const t = script.trim().split(/\s+/);
  if (!a.cmd.test(t.slice(0, 2).join(" "))) return `the start script runs "${t.slice(0, 2).join(" ").slice(0, 60)}"`;
  for (let i = 2; i < t.length; i++) {
    if (a.flags.has(t[i])) continue;
    if (a.valued.has(t[i]) && /^\d{2,5}$/.test(t[i + 1] ?? "")) { i++; continue; }
    return `the start script passes ${t[i].slice(0, 40)}`;
  }
  return null;
}

/** Where Node would find a package from `from`, climbing to `root`: {dir, real} or null. */
async function resolvePkg(name, from, root, io) {
  for (let d = from; d; d = parentOf(d)) {
    const p = `${d}/node_modules/${name}`;
    const k = await io.kind(p);
    if (k === "dir" || k === "link") {
      const real = await io.realpath(p);
      if (!real || !inside(real, root)) return { dir: p, real: null, outside: true };
      return { dir: p, real };
    }
    if (d === root) break;
  }
  return null;
}
const text = async (io, f) => { const r = await io.read(f, 4 << 20); return r?.text ?? null; };
const version = async (io, dir) => { try { return JSON.parse(await text(io, `${dir}/package.json`))?.version ?? null; } catch { return null; } };

/**
 * project: describeProject() output (M5.1). io: discovery's io (realpath, kind, read, list).
 * → {ok:true, strategy, cwd, cli, args, env, port, host, versions, checks} | {ok:false, reason, detail}
 */
export async function planMetro(project, { port = DEFAULT_PORT } = {}, io) {
  const no = (reason, detail = null) => ({ ok: false, reason, detail });
  if (!project?.dir || !abs(project.dir)) return no("no-project");
  if (!portOk(port)) return no("bad-port", `ports ${PORT_MIN}–${PORT_MAX}`);
  const sup = project.operations?.supported ?? [];
  if (!sup.includes("start-metro")) {
    const why = project.operations?.unsupported?.find((u) => u.op === "start-metro")?.reason ?? "not-supported";
    return no(why, { "expo-go-not-managed": "Expo Go projects are not managed (approved scope: Expo development client and React Native CLI)", "bundler-repack": "Re.Pack projects are not managed yet" }[why] ?? null);
  }
  const strategy = project.runtime === "expo-dev-client" ? "expo-dev-client" : project.runtime === "rn-cli" ? "rn-cli" : null;
  if (!strategy) return no("runtime-not-managed", project.runtime);
  const dir = project.dir;
  const root = project.repoRoot && inside(dir, project.repoRoot) ? project.repoRoot : dir;
  let pkg = null;
  try { pkg = JSON.parse(await text(io, `${dir}/package.json`)); } catch { return no("invalid-package-json"); }
  const custom = customStart(pkg?.scripts?.start ?? null, strategy);
  if (custom) return no("custom-start-script", `${custom}: Herdr runs only the plain ${strategy === "rn-cli" ? "react-native start" : "expo start"} and does not guess custom commands`);
  const checks = [];

  if (strategy === "expo-dev-client") {
    const expo = await resolvePkg("expo", dir, root, io);
    if (!expo?.real) return no(expo?.outside ? "cli-outside-project" : "cli-not-installed", "expo");
    const cli = `${expo.real}/bin/cli`;
    if ((await io.kind(cli)) !== "file") return no("cli-not-installed", "expo/bin/cli");
    const ec = (await resolvePkg("@expo/cli", expo.real, root, io)) ?? null;
    if (!ec?.real) return no("cli-not-installed", "@expo/cli");
    const ev = await version(io, ec.real);
    const idx = await text(io, `${ec.real}/build/src/start/index.js`);
    if (!idx || !MARKERS.expoFlags.every((f) => idx.includes(f))) return no("cli-options-unverified", `@expo/cli ${ev ?? "?"}: start options not found in its installed code`);
    const inst = await text(io, `${ec.real}/build/src/start/server/metro/instantiateMetro.js`);
    const dev = await text(io, `${ec.real}/build/src/start/server/metro/MetroBundlerDevServer.js`);
    if (!inst || !dev || !MARKERS.expoListenHost.test(inst) || !MARKERS.expoLocalhostHost.test(dev))
      return no("loopback-not-supported", `@expo/cli ${ev ?? "?"} listens on every network interface even with --localhost (D-RN10): not started. Expo SDK 55 or later binds to localhost`);
    checks.push(`@expo/cli ${ev}: --localhost binds Metro to localhost (verified in its installed code)`);
    const envJs = await text(io, `${ec.real}/build/src/utils/env.js`);
    const fetchJs = await text(io, `${ec.real}/build/src/api/rest/wrapFetchWithOffline.js`);
    if (!envJs || !fetchJs || !MARKERS.expoOfflineEnv.test(envJs) || !MARKERS.expoFetchOffline.test(fetchJs))
      return no("cli-options-unverified", `@expo/cli ${ev ?? "?"}: EXPO_OFFLINE could not be verified in its installed code: not started (Herdr does not start Expo with network access)`);
    checks.push(`@expo/cli ${ev}: EXPO_OFFLINE=1 disables its network requests (verified)`);
    const interJs = await text(io, `${ec.real}/build/src/utils/interactive.js`);
    const promptsJs = await text(io, `${ec.real}/build/src/utils/prompts.js`);
    if (!MARKERS.expoWatchCi.test(inst) || !MARKERS.expoWatchPassed.test(inst) || !interJs || !promptsJs
      || !MARKERS.expoInteractiveTty.test(interJs) || !MARKERS.expoPromptNonInteractive.test(promptsJs))
      return no("cli-options-unverified", `@expo/cli ${ev ?? "?"}: file watching without CI, or non-interactive mode without a terminal, could not be verified in its installed code: not started`);
    checks.push(`@expo/cli ${ev}: without CI Metro watches files; with no terminal it never prompts (verified)`);
    if (!project.versions?.["expo-dev-client"]?.installed) return no("dev-client-not-installed");
    const args = ["start", "--port", String(port), "--localhost", "--dev-client"];
    const bad = expoArgsProblem(args);
    if (bad) return no("bad-arguments", bad);
    return {
      ok: true, v: PLAN_V, strategy, cwd: dir, cli, port, host: "localhost",
      args,
      env: { EXPO_NO_TELEMETRY: "1", EXPO_OFFLINE: "1" }, unset: ["CI"],
      versions: { expo: project.versions?.expo?.installed ?? null, "@expo/cli": ev, "react-native": project.versions?.["react-native"]?.installed ?? null }, checks,
    };
  }

  const rn = await resolvePkg("react-native", dir, root, io);
  if (!rn?.real) return no(rn?.outside ? "cli-outside-project" : "cli-not-installed", "react-native");
  const cli = `${rn.real}/cli.js`;
  if ((await io.kind(cli)) !== "file") return no("cli-not-installed", "react-native/cli.js");
  const community = await resolvePkg("@react-native-community/cli", rn.real, root, io);
  if (!community?.real) return no("cli-not-installed", "@react-native-community/cli");
  const plugin = await resolvePkg("@react-native/community-cli-plugin", rn.real, root, io);
  if (!plugin?.real) return no("cli-not-installed", "@react-native/community-cli-plugin");
  const pv = await version(io, plugin.real);
  const start = await text(io, `${plugin.real}/dist/commands/start/index.js`);
  if (!start || !MARKERS.rnPort.test(start)) return no("cli-options-unverified", `community-cli-plugin ${pv ?? "?"}: start options not found`);
  if (!MARKERS.rnHost.test(start)) return no("loopback-not-supported", `community-cli-plugin ${pv ?? "?"} has no --host option (D-RN10): not started`);
  checks.push(`@react-native/community-cli-plugin ${pv}: start --host 127.0.0.1 (verified in its installed code)`);
  return {
    ok: true, v: PLAN_V, strategy, cwd: dir, cli, port, host: "127.0.0.1",
    args: ["start", "--port", String(port), "--host", "127.0.0.1"],
    env: { CI: "1" },
    versions: { "react-native": project.versions?.["react-native"]?.installed ?? null, "community-cli-plugin": pv, "@react-native-community/cli": await version(io, community.real) }, checks,
  };
}

/** Free ports to offer (never chosen automatically): from `from` upward, not listened on, not locked. */
export function freePorts(listenerPorts, locked = [], { from = 8082, to = 8099, n = 3 } = {}) {
  const used = new Set([...listenerPorts, ...locked]);
  const out = [];
  for (let p = from; p <= to && out.length < n; p++) if (!used.has(p)) out.push(p);
  return out;
}
