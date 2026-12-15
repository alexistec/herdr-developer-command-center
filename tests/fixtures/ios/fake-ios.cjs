// Fake Apple and Expo tools for the M5.4 tests (never the real ones): simctl, xcodebuild, pod and the Expo
// CLI's prebuild, each with the rules of the real tool that matter to Herdr. Their world is one JSON file
// (RN_SUPERVISOR_FAKE_IOS_STATE): simulators, installed and running apps, opened URLs, and every call made.
// Modes (RN_SUPERVISOR_FAKE_IOS_MODE, comma separated): xcb-fail, xcb-slow, xcb-stubborn, xcb-wrongid,
// pod-fail, prebuild-pkg (prebuild changes package.json), install-noop, slow-ms=N.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const STATE = process.env.RN_SUPERVISOR_FAKE_IOS_STATE;
const MODES = new Set(String(process.env.RN_SUPERVISOR_FAKE_IOS_MODE ?? "").split(",").filter(Boolean));
const slowMs = Number([...MODES].find((m) => m.startsWith("slow-ms="))?.slice(8)) || 3000;
const load = () => JSON.parse(fs.readFileSync(STATE, "utf8"));
const save = (s) => { fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 1)); fs.renameSync(`${STATE}.tmp`, STATE); };
const record = (tool, argv) => { const s = load(); s.calls.push({ tool, argv, cwd: process.cwd(), pid: process.pid, env: { CI: process.env.CI ?? null, EXPO_OFFLINE: process.env.EXPO_OFFLINE ?? null, EXPO_NO_TELEMETRY: process.env.EXPO_NO_TELEMETRY ?? null, LANG: process.env.LANG ?? null, COCOAPODS_DISABLE_STATS: process.env.COCOAPODS_DISABLE_STATS ?? null }, stdinTTY: require("node:tty").isatty(0), stdin: (() => { try { const st = fs.fstatSync(0); return st.isCharacterDevice() ? "char" : st.isFIFO() ? "pipe" : st.isFile() ? "file" : "other"; } catch { return "closed"; } })() }); save(s); };
const die = (msg, code) => { process.stderr.write(`${msg}\n`); process.exit(code); };
const onPath = (bin) => String(process.env.PATH ?? "").split(":").some((d) => { try { fs.accessSync(`${d}/${bin}`, fs.constants.X_OK); return true; } catch { return false; } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function simctl(argv) {
  record("simctl", argv);
  const s = load();
  const dev = (u) => s.devices.find((d) => d.udid === u);
  const booted = (u) => { const d = dev(u); if (!d) die(`Invalid device: ${u}`, 164); if (d.state !== "Booted") die(`An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=405):\nUnable to lookup in current state: ${d.state}`, 149); return d; };
  const [cmd, ...a] = argv;
  if (cmd === "list" && a[0] === "-j" && a[1] === "devices") {
    const out = {};
    for (const d of s.devices) (out[d.runtime] ??= []).push({ udid: d.udid, name: d.name, state: d.state, isAvailable: true, deviceTypeIdentifier: "x" });
    return process.stdout.write(JSON.stringify({ devices: out }));
  }
  if (cmd === "list" && a[0] === "-j" && a[1] === "runtimes") return process.stdout.write(JSON.stringify({ runtimes: [{ identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-2", name: "iOS 26.2", version: "26.2", platform: "iOS", isAvailable: true }] }));
  if (cmd === "get_app_container") { booted(a[0]); const p = s.installed[a[0]]?.[a[1]]; if (!p) die("An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=2):\nNo such file or directory", 2); return process.stdout.write(`${p}\n`); }
  if (cmd === "spawn" && a[1] === "launchctl" && a[2] === "list") {
    booted(a[0]);
    const lines = ["PID\tStatus\tLabel", "-\t0\tcom.apple.springboard.fake"];
    for (const [bid, pid] of Object.entries(s.running[a[0]] ?? {})) lines.push(`${pid}\t0\tUIKitApplication:${bid}[a1b2][rb-legacy]`);
    return process.stdout.write(lines.join("\n") + "\n");
  }
  if (cmd === "install") {
    booted(a[0]);
    let bid; try { bid = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)</.exec(fs.readFileSync(`${a[1]}/Info.plist`, "utf8"))[1]; } catch { die("An error was encountered processing the command (domain=IXUserPresentableErrorDomain, code=1):\nThis app could not be installed at this time.", 1); }
    if (MODES.has("install-noop")) return;   // answers 0 but installs nothing (an interrupted install)
    ((s.installed[a[0]] ??= {}))[bid] = `/fake/Containers/Bundle/Application/${bid}/${path.basename(a[1])}`; save(s); return;
  }
  if (cmd === "launch") {
    booted(a[0]);
    if (!s.installed[a[0]]?.[a[1]]) die(`An error was encountered processing the command (domain=FBSOpenApplicationServiceErrorDomain, code=4):\nThe request to open "${a[1]}" failed.`, 4);
    const pid = s.running[a[0]]?.[a[1]] ?? 40000 + Math.floor(Math.random() * 9999);
    ((s.running[a[0]] ??= {}))[a[1]] = pid; save(s);
    return process.stdout.write(`${a[1]}: ${pid}\n`);
  }
  if (cmd === "openurl") { booted(a[0]); s.urls.push({ udid: a[0], url: a[1] }); save(s); return; }
  if (cmd === "terminate") {
    booted(a[0]);
    if (!s.running[a[0]]?.[a[1]]) die(`An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=3):\nfound nothing to terminate`, 3);
    delete s.running[a[0]][a[1]]; save(s); return;
  }
  if (["boot", "shutdown", "erase", "delete", "create"].includes(cmd)) { s.forbidden.push(argv); save(s); return; }
  die(`fake simctl: unsupported ${argv.join(" ")}`, 64);
}

async function xcodebuild(argv) {
  record("xcodebuild", argv);
  const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const ws = opt("-workspace"), scheme = opt("-scheme"), dest = opt("-destination"), derived = opt("-derivedDataPath");
  if (!ws || !fs.existsSync(`${ws}/contents.xcworkspacedata`)) die(`xcodebuild: error: '${ws}' does not exist.`, 66);
  const ios = path.dirname(ws), product = path.basename(ws, ".xcworkspace");
  if (!fs.existsSync(`${ios}/${product}.xcodeproj/xcshareddata/xcschemes/${scheme}.xcscheme`)) die(`xcodebuild: error: The workspace named "${product}" does not contain a scheme named "${scheme}".`, 65);
  const udid = /^id=(.+)$/.exec(dest ?? "")?.[1];
  if (!load().devices.some((d) => d.udid === udid)) die(`xcodebuild: error: Unable to find a destination matching the provided destination specifier:\n\t\t{ ${dest} }`, 70);
  if (!argv.includes("CODE_SIGNING_ALLOWED=NO")) die("error: Signing for \"x\" requires a development team.", 65);
  const out = (l) => process.stdout.write(`${l}\n`);
  out("Command line invocation:"); out(`    /fake/xcodebuild ${argv.join(" ")}`);
  let stop = false;
  process.on("SIGTERM", () => { if (MODES.has("xcb-stubborn")) return out("(ignoring SIGTERM)"); stop = true; out("** BUILD INTERRUPTED **"); process.exit(65); });
  out(`PhaseScriptExecution [CP]\\ Check\\ Pods\\ Manifest.lock ${derived}/Build/Intermediates.noindex/x.sh (in target '${product}' from project '${product}')`);
  let lock = null, man = null; try { lock = fs.readFileSync(`${ios}/Podfile.lock`, "utf8"); man = fs.readFileSync(`${ios}/Pods/Manifest.lock`, "utf8"); } catch { /* none */ }
  if (!lock || lock !== man) { out("error: The sandbox is not in sync with the Podfile.lock. Run 'pod install' or update your CocoaPods installation."); out("** BUILD FAILED **"); process.exit(65); }
  if (!onPath("node")) { out("error: Can't find the 'node' binary to build the React Native bundle."); out("** BUILD FAILED **"); process.exit(65); }
  for (let i = 0; i < 5 && !stop; i++) { out(`SwiftCompile normal arm64 ${ios}/${product}/AppDelegate.swift (in target '${product}' from project '${product}')`); out(`CompileC ${derived}/Build/x${i}.o /x/y${i}.m normal arm64 objective-c`); await sleep(MODES.has("xcb-slow") || MODES.has("xcb-stubborn") ? slowMs / 5 : 20); }
  if (MODES.has("xcb-fail")) { out(`${ios}/${product}/AppDelegate.swift:12:5: error: cannot find 'Foo' in scope`); out("** BUILD FAILED **"); out(""); out("The following build commands failed:"); out(`\tSwiftCompile normal arm64 ${ios}/${product}/AppDelegate.swift`); process.exit(65); }
  out(`Ld ${derived}/Build/Products/Debug-iphonesimulator/${product}.app/${product} normal`);
  const bid = MODES.has("xcb-wrongid") ? "com.other.app" : /PRODUCT_BUNDLE_IDENTIFIER = "?([^";]+)"?;/.exec(fs.readFileSync(`${ios}/${product}.xcodeproj/project.pbxproj`, "utf8"))[1];
  const app = `${derived}/Build/Products/Debug-iphonesimulator/${product}.app`;
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(`${app}/Info.plist`, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bid}</string><key>CFBundleExecutable</key><string>${product}</string></dict></plist>\n`);
  out("** BUILD SUCCEEDED **");
}

function pod(argv) {
  record("pod", argv);
  if (argv[0] !== "install" || argv.length !== 1) die(`[!] Unknown command: \`${argv.join(" ")}\``, 1);
  if (!fs.existsSync("Podfile")) die("[!] No `Podfile' found in the project directory.", 1);
  if (!/UTF-8/i.test(process.env.LANG ?? "")) die("    WARNING: CocoaPods requires your terminal to be using UTF-8 encoding.\nUnicode Normalization not appropriate for ASCII-8BIT (Encoding::CompatibilityError)", 1);
  if (!onPath("node")) die("[!] Invalid `Podfile` file: No such file or directory - node.", 1);
  if (MODES.has("pod-fail")) die("[!] CDN: trunk URL couldn't be downloaded: https://cdn.cocoapods.org/all_pods_versions_a_7_5.txt Response: Couldn't connect to server", 1);
  process.stdout.write("Using Expo modules\nFound 12 modules for CocoaPods\nAnalyzing dependencies\nDownloading dependencies\nGenerating Pods project\nPod installation complete! There are 60 dependencies from the Podfile and 70 total pods installed.\n");
  const product = fs.readdirSync(".").find((n) => n.endsWith(".xcodeproj")).slice(0, -10);
  const lock = "PODFILE CHECKSUM: fake\n\nCOCOAPODS: 1.16.2\n";
  fs.mkdirSync("Pods", { recursive: true }); fs.writeFileSync("Pods/Manifest.lock", lock); fs.writeFileSync("Podfile.lock", lock);
  fs.mkdirSync(`${product}.xcworkspace`, { recursive: true }); fs.writeFileSync(`${product}.xcworkspace/contents.xcworkspacedata`, "<Workspace version = \"1.0\"></Workspace>\n");
}

function expo(argv) {
  record("expo", argv);
  if (argv[0] !== "prebuild") die(`fake expo: unsupported ${argv[0]}`, 64);
  if (argv.includes("--clean")) { const s = load(); s.forbidden.push(argv); save(s); }
  if (argv.join(" ") !== "prebuild --platform ios --no-install") die(`fake expo: unexpected ${argv.join(" ")}`, 64);
  if (fs.existsSync("ios")) die("CommandError: ios/ exists (the fake refuses to touch it)", 1);
  const app = JSON.parse(fs.readFileSync("app.json", "utf8")).expo;
  const product = app.name.replace(/[^A-Za-z0-9]/g, ""), bid = app.ios?.bundleIdentifier;
  if (!bid) die("CommandError: no ios.bundleIdentifier (the real CLI would prompt, and fails without a terminal)", 1);
  const put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
  process.stdout.write("- Creating native directory (./ios)\n✔ Created native directory\n- Updating package.json\n✔ Updated package.json | no changes\n- Running prebuild\n✔ Finished prebuild\n");
  put("ios/Podfile", "require File.join(File.dirname(`node --print \"require.resolve('expo/package.json')\"`), \"scripts/autolinking\")\nplatform :ios, '15.1'\n");
  put("ios/Podfile.properties.json", "{\"expo.jsEngine\":\"hermes\"}\n");
  put("ios/.xcode.env", "export NODE_BINARY=$(command -v node)\n");
  put(`ios/${product}.xcodeproj/project.pbxproj`, `// !$*UTF8*$!\n{ buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = ${bid}; }; buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = ${bid}; }; }\n`);
  put(`ios/${product}.xcodeproj/xcshareddata/xcschemes/${product}.xcscheme`, "<Scheme></Scheme>\n");
  put(`ios/${product}/Info.plist`, `<plist><dict><key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>${bid}</string><string>exp+${app.slug}</string></array></dict></array></dict></plist>\n`);
  put(`ios/${product}/AppDelegate.swift`, "import Expo\n");
  if (MODES.has("prebuild-pkg")) { const p = JSON.parse(fs.readFileSync("package.json", "utf8")); p.scripts = { ...(p.scripts ?? {}), ios: "expo run:ios" }; fs.writeFileSync("package.json", JSON.stringify(p, null, 2)); }
}

exports.main = (tool) => {
  const argv = process.argv.slice(2);
  if (tool === "simctl") return simctl(argv);
  if (tool === "xcodebuild") return xcodebuild(argv);
  if (tool === "pod") return pod(argv);
  if (tool === "expo") return expo(argv);
  die(`fake: unknown tool ${tool}`, 64);
};
