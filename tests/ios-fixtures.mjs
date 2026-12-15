// A temporary world for the M5.4 tests: an Expo development-build project (metro-fixtures), fake Xcode
// (DEVELOPER_DIR with simctl and xcodebuild), a fake pod, a fake flutterctl, and fake simulators. Nothing
// real is touched: no real simulator, Xcode, CocoaPods, Expo, Flutter session or network. Not a test file.
import { chmodSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { project } from "./metro-fixtures.mjs";

const FAKE = new URL("./fixtures/ios/fake-ios.cjs", import.meta.url).pathname;
const put = (f, s, mode) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, s); if (mode) chmodSync(f, mode); };

// The installed @expo/cli's own lines (55.0.14), which the planner looks for.
export const CLI = {
  prebuildIndex: "    const args = (0, _args().assertWithOptionsArgs)({\n        // Types\n        '--help': Boolean,\n        '--clean': Boolean,\n        '--npm': Boolean,\n        '--no-install': Boolean,\n        '--template': String,\n        '--platform': String,\n",
  resolveTemplate: "        // The default is to use `expo/template.tgz` which exists in all published versions of it\n        templatePath = (0, _resolvefrom().default)(projectRoot, 'expo/template.tgz');\n",
  manifest: "        return {\n            hostname: (0, _url.stripPort)(req.headers['host']),\n            protocol: req.headers['x-forwarded-proto'],\n",
  urlCreator: "    } else if (options.hostname === 'localhost') {\n        // NOTE: We always convert \"localhost\" as a request to 127.0.0.1,\n        // to normalize to an address that's consistent\n        return '127.0.0.1';\n    } else {\n",
};
export const BUSY_UDID = "A0A0A0A0-1111-4222-8333-444444444444";
export const IPHONE17 = "B1B1B1B1-1111-4222-8333-555555555555";
export const TWIN17 = "11111111-2222-4333-8444-555555555555";   // another simulator also named "iPhone 17"
const RT = "com.apple.CoreSimulator.SimRuntime.iOS-26-2";

export function iosWorld({ bundleId = "dev.herdr.testlab", cli = CLI, template = true, flutter = "busy" } = {}) {
  const { t, dir } = project("expo", { name: "lab" });
  const app = JSON.parse(readFileSync(join(dir, "app.json"), "utf8"));
  app.expo.ios = { bundleIdentifier: bundleId };
  writeFileSync(join(dir, "app.json"), JSON.stringify(app, null, 2));
  put(join(dir, "node_modules/expo/bin/cli"), `require(${JSON.stringify(FAKE)}).main("expo");\n`);
  if (template) put(join(dir, "node_modules/expo/template.tgz"), "fake template\n");
  const c = join(dir, "node_modules/@expo/cli/build/src");
  put(join(c, "prebuild/index.js"), cli.prebuildIndex);
  put(join(c, "prebuild/resolveLocalTemplate.js"), cli.resolveTemplate);
  put(join(c, "start/server/middleware/ExpoGoManifestHandlerMiddleware.js"), cli.manifest);
  put(join(c, "start/server/UrlCreator.js"), cli.urlCreator);
  const wrapper = (tool) => `#!${process.execPath}\nrequire(${JSON.stringify(FAKE)}).main(${JSON.stringify(tool)});\n`;
  const dev = join(t, "Xcode.app/Contents/Developer");
  put(join(dev, "usr/bin/simctl"), wrapper("simctl"), 0o755);
  put(join(dev, "usr/bin/xcodebuild"), wrapper("xcodebuild"), 0o755);
  mkdirSync(join(t, "bin"), { mode: 0o755 }); chmodSync(join(t, "bin"), 0o755);
  put(join(t, "bin/pod"), wrapper("pod"), 0o755);
  const state = join(t, "ios-state.json");
  writeFileSync(state, JSON.stringify({ devices: [
    { udid: BUSY_UDID, name: "iPhone 17 Pro", state: "Booted", runtime: RT },
    { udid: IPHONE17, name: "iPhone 17", state: "Shutdown", runtime: RT },
    { udid: TWIN17, name: "iPhone 17", state: "Shutdown", runtime: RT },
  ], installed: {}, running: {}, urls: [], calls: [], forbidden: [] }));
  const flutterList = join(t, "flutter-list.json");
  const sessions = flutter === "busy" ? [{ session: "4e5f6a7b", alive: true, device: BUSY_UDID, deviceName: "iPhone 17 Pro", project: "/x/sample-app", phase: "running" }, { session: "0a1b2c3d", alive: false, device: IPHONE17, deviceName: "iPhone 17", phase: "stopped" }] : [];
  writeFileSync(flutterList, flutter === "broken" ? "not json" : JSON.stringify({ ok: true, op: "list", result: { sessions } }));
  put(join(t, "flutterctl.mjs"), `import { readFileSync } from "node:fs";\nprocess.stdout.write(readFileSync(process.env.RN_SUPERVISOR_FAKE_FLUTTER_LIST, "utf8") + "\\n");\n`);
  const env = { DEVELOPER_DIR: dev, RN_SUPERVISOR_FAKE_IOS_STATE: state, RN_SUPERVISOR_FLUTTERCTL: join(t, "flutterctl.mjs"), RN_SUPERVISOR_FAKE_FLUTTER_LIST: flutterList, RN_SUPERVISOR_CANCEL_MS: "800", RN_SUPERVISOR_FAKE_IOS_MODE: "" };
  const ios = {
    t, dir, env, pod: join(t, "bin/pod"), dev,
    state: () => JSON.parse(readFileSync(state, "utf8")),
    setSim: (udid, st) => { const s = ios.state(); s.devices.find((d) => d.udid === udid).state = st; writeFileSync(state, JSON.stringify(s)); },
    calls: (tool) => ios.state().calls.filter((c) => !tool || c.tool === tool),
  };
  return ios;
}
