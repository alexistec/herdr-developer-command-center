// Temporary React Native projects for the M5.3 tests: real package files, a fake Metro in place of the
// CLI entry point, and the installed-code markers the planner reads. Not a test file.
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

const FAKE = new URL("./fixtures/metro/fake-metro.cjs", import.meta.url).pathname;
const put = (f, s) => { mkdirSync(f.slice(0, f.lastIndexOf("/")), { recursive: true }); writeFileSync(f, typeof s === "string" ? s : JSON.stringify(s, null, 2)); };
const pkg = (dir, name, version, extra = {}) => put(join(dir, "node_modules", name, "package.json"), { name, version, ...extra });

export const EXPO_INDEX = "const spec = {\n        '--port': Number,\n        '--dev-client': Boolean,\n        '--localhost': Boolean,\n        '--offline': Boolean,\n};\n";
export const EXPO_INST_55 = "const { address, server, hmrServer, metro } = await (0, _runServerfork.runServer)(metroBundler, metroConfig, {\n        host: options.host,\n        websocketEndpoints,\n";
export const EXPO_INST_54 = "const { server, hmrServer, metro } = await (0, _runServerfork.runServer)(metroBundler, metroConfig, {\n        websocketEndpoints,\n";
export const EXPO_DEV = "            host: options.location.hostType === 'localhost' ? 'localhost' : undefined,\n";
export const EXPO_ENV = "    /** Disable all network requests */ get EXPO_OFFLINE() {\n        return (0, _getenv().boolish)('EXPO_OFFLINE', false);\n    }\n";
export const EXPO_FETCH = "    return function fetchWithOffline(url, options = {}) {\n        if (_env.env.EXPO_OFFLINE) {\n            debug('Skipping network request: ' + url);\n            const abortController = new AbortController();\n            abortController.abort();\n";

/** kind: "expo" (dev client, SDK 55 markers) | "expo54" | "expo-go" | "rn-cli" | "rn-cli-nohost" | "repack". */
export const EXPO_WATCH = "function isWatchEnabled() {\n    if (_env.env.CI) {\n        _log.Log.log('Metro is running in CI mode');\n    }\n    return !_env.env.CI;\n}\n";
export const EXPO_INTERACTIVE = "function isInteractive() {\n    return !(0, _events.shouldReduceLogs)() && !_env.env.CI && process.stdout.isTTY;\n}\n";
export const EXPO_PROMPTS = "async function prompt(questions, { nonInteractiveHelp, ...options } = {}) {\n    if (!(0, _interactive.isInteractive)() && questions.length !== 0) {\n        throw new CommandError('NON_INTERACTIVE', message);\n";
export function project(kind = "expo", { scripts = {}, root = null, name = "lab", offlineMarkers = true, devMarkers = true, watchMarker = devMarkers, ttyMarker = devMarkers } = {}) {
  const t = root ?? realpathSync(mkdtempSync("/tmp/rnm-"));
  const dir = join(t, name);
  mkdirSync(dir, { recursive: true });
  const expo = kind.startsWith("expo");
  const deps = expo
    ? { expo: kind === "expo54" ? "~54.0.0" : "~55.0.0", react: "19.1.0", "react-native": "0.83.2", ...(kind === "expo-go" ? {} : { "expo-dev-client": "~6.0.0" }) }
    : kind === "repack" ? { react: "19.1.0", "react-native": "0.81.5", "@callstack/repack": "5.0.0", "@react-native-community/cli": "20.0.0", "@rspack/core": "1.0.0" }
    : { react: "19.1.0", "react-native": "0.81.5", "@react-native-community/cli": "20.0.0" };
  put(join(dir, "package.json"), { name, version: "1.0.0", private: true, main: expo ? "expo-router/entry" : "index.js", dependencies: deps, scripts });
  if (expo) put(join(dir, "app.json"), { expo: { name, slug: name, ...(kind === "expo-go" ? {} : { plugins: ["expo-dev-client"] }) } });
  for (const [n, v] of Object.entries(deps)) pkg(dir, n, v.replace(/^[~^]/, ""));
  if (expo) {
    cpSync(FAKE, join(dir, "node_modules/expo/bin/cli"));
    pkg(dir, "@expo/cli", kind === "expo54" ? "54.0.23" : "55.0.14");
    put(join(dir, "node_modules/@expo/cli/build/src/start/index.js"), EXPO_INDEX);
    put(join(dir, "node_modules/@expo/cli/build/src/start/server/metro/instantiateMetro.js"), (kind === "expo54" ? EXPO_INST_54 : EXPO_INST_55.replace("websocketEndpoints,\n", "websocketEndpoints,\n        watch: !isExporting && isWatchEnabled(),\n")) + (watchMarker ? EXPO_WATCH : ""));
    put(join(dir, "node_modules/@expo/cli/build/src/utils/interactive.js"), ttyMarker ? EXPO_INTERACTIVE : "function isInteractive() {\n    return true;\n}\n");
    put(join(dir, "node_modules/@expo/cli/build/src/utils/prompts.js"), EXPO_PROMPTS);
    put(join(dir, "node_modules/@expo/cli/build/src/start/server/metro/MetroBundlerDevServer.js"), kind === "expo54" ? "// no host\n" : EXPO_DEV);
    put(join(dir, "node_modules/@expo/cli/build/src/utils/env.js"), offlineMarkers ? EXPO_ENV : "// no EXPO_OFFLINE\n");
    put(join(dir, "node_modules/@expo/cli/build/src/api/rest/wrapFetchWithOffline.js"), offlineMarkers ? EXPO_FETCH : "// no offline wrapper\n");
  } else {
    cpSync(FAKE, join(dir, "node_modules/react-native/cli.js"));
    pkg(dir, "@react-native/community-cli-plugin", "0.81.5");
    put(join(dir, "node_modules/@react-native/community-cli-plugin/dist/commands/start/index.js"),
      `module.exports = { name: "start", options: [{ name: "--port <number>" }${kind === "rn-cli-nohost" ? "" : ", { name: \"--host <string>\" }"}] };\n`);
    if (kind === "repack") put(join(dir, "rspack.config.mjs"), "export default {};\n");
  }
  put(join(dir, "index.js"), "// app entry (never run by the tests)\n");
  return { t, dir };
}
export { FAKE };
