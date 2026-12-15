// React Native static discovery (M5.1): synthetic projects on a fake $HOME, real filesystem, nothing
// executed. Every configuration file written here would be dangerous if it were run: the tests
// prove it never is.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveRnContext, describeProject, nodeIo, LIMITS } from "../mods/react-native/discovery.mjs";

const io = nodeIo(fsp);
const TRAP = `throw new Error("executed"); require("child_process").execSync("touch EXECUTED");\n`;

function world() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "rnd-")));
  const p = (r) => join(home, r);
  const put = (r, text) => { mkdirSync(join(p(r), ".."), { recursive: true }); writeFileSync(p(r), text); return p(r); };
  const json = (r, v) => put(r, JSON.stringify(v, null, 2));
  const dir = (r) => { mkdirSync(p(r), { recursive: true }); return p(r); };
  const git = (r) => dir(`${r}/.git`);
  const installed = (r, name, version) => json(`${r}/node_modules/${name}/package.json`, { name, version });
  /** A React Native Community CLI app with native projects. */
  const rnCli = (r, name = "cliapp", { install = true, scheme = name, flavors = "" } = {}) => {
    json(`${r}/package.json`, { name, dependencies: { react: "19.1.0", "react-native": "0.81.5" }, devDependencies: { "@react-native-community/cli": "20.0.0" } });
    put(`${r}/index.js`, TRAP); put(`${r}/metro.config.js`, TRAP); put(`${r}/react-native.config.js`, TRAP); put(`${r}/app.json`, JSON.stringify({ name, displayName: name }));
    put(`${r}/ios/${scheme}.xcodeproj/project.pbxproj`, `/* */\n\t\tA1 /* Debug */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "org.example.${name}";\n\t\t\t};\n\t\t\tname = Debug;\n\t\t};\n\t\tA2 /* Release */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n\t\t\t};\n\t\t\tname = Release;\n\t\t};\n`);
    put(`${r}/ios/${scheme}.xcodeproj/xcshareddata/xcschemes/${scheme}.xcscheme`, "<Scheme/>");
    put(`${r}/ios/Podfile`, TRAP); dir(`${r}/ios/Pods`);
    put(`${r}/android/settings.gradle`, TRAP);
    put(`${r}/android/app/build.gradle`, `android {\n  defaultConfig {\n    applicationId "org.example.${name}"\n  }\n  buildTypes {\n    debug { }\n    release { minifyEnabled false }\n  }\n${flavors}}\n`);
    dir(`${r}/android/app/src/main`); dir(`${r}/android/app/src/debug`);
    put(`${r}/package-lock.json`, "{}");
    if (install) { installed(r, "react-native", "0.81.5"); installed(r, "@react-native-community/cli", "20.0.0"); }
    return p(r);
  };
  /** An Expo app (CNG: no native folders unless asked). */
  const expo = (r, name = "expoapp", { devClient = false, native = false, install = true, dynamic = false, platforms = null } = {}) => {
    json(`${r}/package.json`, { name, main: "expo-router/entry", dependencies: { expo: "~54.0.33", react: "19.1.0", "react-native": "0.81.5", ...(devClient ? { "expo-dev-client": "~6.0.0" } : {}) } });
    if (dynamic) put(`${r}/app.config.ts`, TRAP); else json(`${r}/app.json`, { expo: { name, slug: name, ...(platforms ? { platforms } : {}), ios: { bundleIdentifier: `com.example.${name}` }, android: { package: `com.example.${name}` } } });
    put(`${r}/tsconfig.json`, "{}"); put(`${r}/package-lock.json`, "{}");
    if (native) { put(`${r}/ios/${name}.xcodeproj/project.pbxproj`, "isa = XCBuildConfiguration;\n name = Debug;\n"); put(`${r}/android/build.gradle`, TRAP); put(`${r}/android/app/build.gradle`, "android { }\n"); }
    if (install) { installed(r, "react-native", "0.81.5"); installed(r, "expo", "54.0.33"); if (devClient) installed(r, "expo-dev-client", "6.0.1"); }
    return p(r);
  };
  return { home, p, put, json, dir, git, installed, rnCli, expo, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}
const ctx = (w, extra) => resolveRnContext({ home: w.home, space: { id: "s1", folder: extra.space ?? null }, ...extra }, io);
const notExecuted = (w) => { for (const d of [w.home, process.cwd()]) assert.equal(require_exists(join(d, "EXECUTED")), false, "a configuration file was executed"); };
function require_exists(f) { try { return Boolean(realpathSync(f)); } catch { return false; } }

test("Community CLI app: framework, versions declared and installed, native projects, scheme, configurations, variants, operations", async () => {
  const w = world();
  try {
    w.git("cli"); const a = w.rnCli("cli", "cliapp", { flavors: "  productFlavors {\n    free { }\n    paid { }\n  }\n" });
    const r = await ctx(w, { focusedCwd: join(a, "android/app") });
    assert.equal(r.status, "selected"); assert.equal(r.reason, "focused-terminal-in-app");
    const p = r.project;
    assert.equal(p.dir, a); assert.equal(p.kind, "app"); assert.equal(p.framework, "rn-cli"); assert.equal(p.runtime, "rn-cli");
    assert.deepEqual({ ...p.versions["react-native"].declared }, { spec: "0.81.5", peer: null, resolved: null }); assert.equal(p.versions["react-native"].installed, "0.81.5");
    assert.equal(p.packageManager.name, "npm"); assert.equal(p.bundler.type, "metro"); assert.deepEqual([...p.bundler.configFiles], ["metro.config.js"]);
    assert.equal(p.platforms.ios.status, "native"); assert.deepEqual([...p.platforms.ios.schemes], ["cliapp"]); assert.deepEqual([...p.platforms.ios.configurations], ["Debug", "Release"]);
    assert.deepEqual([...p.platforms.ios.bundleIds], ["org.example.cliapp"]); assert.equal(p.platforms.ios.podsInstalled, true);
    assert.equal(p.platforms.android.status, "native"); assert.equal(p.platforms.android.applicationId, "org.example.cliapp");
    assert.deepEqual([...p.platforms.android.variants.flavors], ["free", "paid"]); assert.deepEqual([...p.platforms.android.variants.buildTypes], ["debug", "release"]); assert.deepEqual([...p.platforms.android.variants.sourceSets], ["debug"]);
    assert.deepEqual([...p.operations.supported], ["observe-metro", "start-metro", "build-ios", "build-android", "native-logs"]);
    assert.deepEqual(p.operations.unsupported.map((x) => x.op), ["reload"]); assert.match(p.operations.unsupported[0].reason, /D-RN5/);
    assert.equal(p.config.reactNativeConfig, "react-native.config.js");
    notExecuted(w);
  } finally { w.cleanup(); }
});

test("Expo without native folders: prebuild required, Expo Go candidate (not managed); with native folders and a dev client: managed", async () => {
  const w = world();
  try {
    const a = w.expo("go", "goapp");
    let p = (await ctx(w, { focusedCwd: a })).project;
    assert.equal(p.framework, "expo"); assert.equal(p.runtime, "expo-go"); assert.equal(p.devClient.declared, false);
    assert.equal(p.platforms.ios.status, "prebuild-required"); assert.equal(p.platforms.android.status, "prebuild-required");
    assert.deepEqual([...p.operations.supported], ["observe-metro"]);
    assert.equal(p.operations.unsupported.find((x) => x.op === "start-metro").reason, "expo-go-not-managed");
    assert.equal(p.config.expo.iosBundleId, "com.example.goapp");
    const b = w.expo("dev", "devapp", { devClient: true, native: true });
    p = (await ctx(w, { focusedCwd: b })).project;
    assert.equal(p.runtime, "expo-dev-client"); assert.deepEqual({ ...p.devClient }, { declared: true, installed: true, buildOnDevice: "unknown" });
    assert.equal(p.platforms.ios.status, "native"); assert.equal(p.platforms.android.status, "native");
    assert.ok(p.operations.supported.includes("start-metro") && p.operations.supported.includes("build-ios") && p.operations.supported.includes("build-android"));
    const c = w.expo("devcng", "devcng", { devClient: true });
    p = (await ctx(w, { focusedCwd: c })).project;
    assert.equal(p.operations.unsupported.find((x) => x.op === "build-ios").reason, "prebuild-required");
    assert.ok(p.operations.supported.includes("start-metro"));
    const d = w.expo("ionly", "ionly", { platforms: ["ios"] });
    p = (await ctx(w, { focusedCwd: d })).project;
    assert.equal(p.platforms.android.status, "absent"); assert.equal(p.platforms.ios.status, "prebuild-required");
  } finally { w.cleanup(); }
});

test("dev client declared but not installed: declared ≠ installed; a build on a device is never assumed", async () => {
  const w = world();
  try {
    const a = w.expo("app", "app", { devClient: true });
    rmSync(join(a, "node_modules/expo-dev-client"), { recursive: true });
    const p = (await ctx(w, { focusedCwd: a })).project;
    assert.deepEqual({ ...p.devClient }, { declared: true, installed: false, buildOnDevice: "unknown" });
  } finally { w.cleanup(); }
});

test("monorepo with several apps, a shared React Native library and non-mobile packages: explicit ambiguity at the root; nested terminals pick their app", async () => {
  const w = world();
  try {
    w.git("mono"); w.json("mono/package.json", { name: "mono", private: true, workspaces: ["apps/*", "packages/*"] }); w.put("mono/package-lock.json", "{}");
    const m = w.expo("mono/apps/mobile", "@mono/mobile", { devClient: true, install: false });
    const t = w.expo("mono/apps/tablet", "@mono/tablet", { install: false });
    w.installed("mono", "react-native", "0.81.5"); w.installed("mono", "expo", "54.0.33"); w.installed("mono", "expo-dev-client", "6.0.1");
    w.json("mono/packages/ui/package.json", { name: "@mono/ui", peerDependencies: { "react-native": "*" }, devDependencies: { "react-native": "0.81.5" } });
    w.json("mono/apps/web/package.json", { name: "@mono/web", dependencies: { next: "15.0.0" } });
    let r = await ctx(w, { focusedCwd: w.p("mono") });
    assert.equal(r.status, "choose"); assert.equal(r.reason, "several-candidates");
    assert.deepEqual(r.candidates.map((c) => c.dir).sort(), [m, t].sort());
    assert.deepEqual(Object.fromEntries(r.others.map((o) => [o.dir.slice(w.p("mono").length) || "/", o.kind])), { "/": "workspace", "/apps/web": "js", "/packages/ui": "rn-library" });
    assert.equal(r.ambiguities[0].what, "application");
    w.dir("mono/apps/mobile/app/(tabs)");
    r = await ctx(w, { focusedCwd: join(m, "app/(tabs)") });
    assert.equal(r.project.dir, m); assert.equal(r.reason, "focused-terminal-in-app"); assert.equal(r.project.repoRoot, w.p("mono"));
    assert.equal(r.project.versions["react-native"].installed, "0.81.5", "hoisted to the repository root");
    assert.equal(r.project.packageManager.name, "npm");
    r = await ctx(w, { focusedCwd: w.p("mono/packages/ui") });
    assert.equal(r.status, "choose", "a library is not an app: the person chooses");
    r = await ctx(w, { focusedCwd: w.p("mono/apps/web"), terminalCwds: [t] });
    assert.equal(r.project.dir, t); assert.equal(r.reason, "terminals-in-app");
    r = await ctx(w, { focusedCwd: m, terminalCwds: [t] });
    assert.equal(r.project.dir, m, "the focused terminal wins");
    r = await ctx(w, { terminalCwds: [m, t] });
    assert.equal(r.status, "choose"); assert.equal(r.reason, "terminals-disagree");
    const lib = await describeProject(w.p("mono/packages/ui"), io, { root: w.p("mono") });
    assert.equal(lib.kind, "rn-library"); assert.deepEqual([...lib.operations.supported], []); assert.equal(lib.operations.unsupported[0].reason, "library-not-app");
  } finally { w.cleanup(); }
});

test("pnpm + Re.Pack: bundler repack, catalog versions resolved as text, not installed, nothing managed", async () => {
  const w = world();
  try {
    w.git("sa"); w.json("sa/package.json", { name: "sa", private: true, packageManager: "pnpm@10.4.0" }); w.put("sa/pnpm-workspace.yaml", "packages:\n  - packages/*\ncatalog:\n  react-native: 0.86.3\n  \"expo\": ~57.0.26\n  '@callstack/repack': ^5.2.0\n");
    w.put("sa/pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    w.json("sa/packages/host/package.json", { name: "host", dependencies: { "react-native": "catalog:", expo: "catalog:", "@callstack/repack": "catalog:" } });
    w.json("sa/packages/host/app.json", { expo: { name: "host" } }); w.put("sa/packages/host/rspack.config.mjs", TRAP);
    const p = (await ctx(w, { focusedCwd: w.p("sa/packages/host") })).project;
    assert.equal(p.bundler.type, "repack"); assert.equal(p.packageManager.name, "pnpm"); assert.equal(p.packageManager.declared, "pnpm@10.4.0");
    assert.deepEqual({ ...p.versions["react-native"].declared }, { spec: "catalog:", peer: null, resolved: "0.86.3" }); assert.equal(p.versions.expo.declared.resolved, "~57.0.26");
    assert.equal(p.versions["react-native"].installed, null);
    assert.ok(p.diagnostics.some((d) => d.code === "dependencies-not-installed"));
    assert.deepEqual([...p.operations.supported], []);
    assert.equal(p.operations.unsupported.find((x) => x.op === "start-metro").reason, "bundler-repack");
    notExecuted(w);
  } finally { w.cleanup(); }
});

test("non-mobile JavaScript/TypeScript projects are not apps; a Flutter app is not React Native", async () => {
  const w = world();
  try {
    w.git("web"); w.json("web/package.json", { name: "web", dependencies: { react: "19.1.0", next: "15.0.0" } }); w.put("web/tsconfig.json", "{}");
    let r = await ctx(w, { focusedCwd: w.p("web") });
    assert.equal(r.status, "none"); assert.equal(r.reason, "no-app-found"); assert.equal(r.others[0].kind, "js");
    w.git("fl"); w.put("fl/pubspec.yaml", "name: fl\ndependencies:\n  flutter:\n    sdk: flutter\n");
    r = await ctx(w, { focusedCwd: w.p("fl") });
    assert.equal(r.status, "none"); assert.equal(r.reason, "no-app-found");
  } finally { w.cleanup(); }
});

test("duplicate application names get a folder label", async () => {
  const w = world();
  try {
    w.git("r"); w.json("r/package.json", { name: "r", workspaces: ["*/*"] });
    w.expo("r/client/app", "app", { install: false }); w.expo("r/admin/app", "app", { install: false });
    const r = await ctx(w, { focusedCwd: w.p("r") });
    assert.deepEqual(r.candidates.map((c) => c.label).sort(), ["app · admin/app", "app · client/app"]);
  } finally { w.cleanup(); }
});

test("several package managers: ambiguity unless packageManager decides; conflict reported", async () => {
  const w = world();
  try {
    const a = w.expo("x", "x"); w.put("x/yarn.lock", "");
    let p = (await ctx(w, { focusedCwd: a })).project;
    assert.equal(p.packageManager.name, "unknown"); assert.equal(p.ambiguities.find((x) => x.what === "package-manager").options.length, 2);
    w.json("x/package.json", { name: "x", packageManager: "yarn@4.5.0", dependencies: { expo: "~54.0.33", "react-native": "0.81.5" } });
    p = (await ctx(w, { focusedCwd: a })).project;
    assert.equal(p.packageManager.name, "yarn"); assert.ok(p.ambiguities.some((x) => x.what === "package-manager"));
    const b = w.expo("y", "y"); w.json("y/package.json", { name: "y", packageManager: "pnpm@9.0.0", dependencies: { expo: "~54.0.33", "react-native": "0.81.5" } });
    p = (await ctx(w, { focusedCwd: b })).project;
    assert.ok(p.diagnostics.some((d) => d.code === "package-manager-conflict"));
  } finally { w.cleanup(); }
});

test("missing dependencies, conflicting evidence and dynamic configuration: said, never guessed", async () => {
  const w = world();
  try {
    const a = w.expo("nm", "nm", { install: false, devClient: true });
    let p = (await ctx(w, { focusedCwd: a })).project;
    assert.ok(p.diagnostics.some((d) => d.code === "dependencies-not-installed")); assert.equal(p.operations.unsupported.find((x) => x.op === "start-metro").reason, "dependencies-not-installed");
    const b = w.expo("dyn", "dyn", { dynamic: true, devClient: true });
    p = (await ctx(w, { focusedCwd: b })).project;
    assert.equal(p.framework, "expo"); assert.equal(p.config.expo.valuesUnknown, true); assert.equal(p.config.expo.name, null);
    assert.ok(p.diagnostics.some((d) => d.code === "dynamic-config")); assert.equal(p.platforms.ios.unknownPlatforms, true);
    const c = w.rnCli("both", "both"); w.json("both/package.json", { name: "both", dependencies: { "react-native": "0.81.5", expo: "~54.0.0", "@callstack/repack": "5.0.0" }, devDependencies: { "@react-native-community/cli": "20.0.0" } }); w.json("both/app.json", { expo: { name: "both" } }); w.put("both/rspack.config.mjs", TRAP);
    p = (await ctx(w, { focusedCwd: c })).project;
    assert.equal(p.framework, "unknown"); assert.equal(p.bundler.type, "unknown");
    assert.deepEqual(p.ambiguities.map((x) => x.what).sort(), ["bundler", "framework"]);
    assert.deepEqual([...p.operations.supported], []);
    const d = w.rnCli("vars", "vars", { flavors: "  productFlavors {\n    flavors.each { name -> create(name) }\n  }\n" });
    p = (await ctx(w, { focusedCwd: d })).project;
    assert.equal(p.platforms.android.variants.flavorsUnknown, true, "a loop is not read as names");
    w.put("vars/ios/vars.xcodeproj/project.pbxproj", "isa = XCBuildConfiguration;\n name = Debug;\nPRODUCT_BUNDLE_IDENTIFIER = \"$(PRODUCT_NAME).app\";\n");
    p = (await ctx(w, { focusedCwd: d })).project;
    assert.equal(p.platforms.ios.bundleIdDynamic, true); assert.deepEqual([...p.platforms.ios.bundleIds], []);
    notExecuted(w);
  } finally { w.cleanup(); }
});

test("malformed package.json: an invalid project, nothing supported; a malformed app.json is said", async () => {
  const w = world();
  try {
    w.git("bad"); w.put("bad/package.json", "{ not json");
    let r = await ctx(w, { focusedCwd: w.p("bad") });
    assert.equal(r.status, "none"); assert.equal(r.others[0].kind, "invalid"); assert.ok(r.diagnostics.invalid.some((x) => x.problem === "malformed-json"));
    const p0 = await describeProject(w.p("bad"), io, {}); assert.equal(p0.kind, "invalid"); assert.equal(p0.operations.supported.length, 0);
    w.put("arr/package.json", "[1,2]");
    assert.equal((await describeProject(w.p("arr"), io, {})).kind, "invalid");
    const a = w.expo("ok", "ok"); w.put("ok/app.json", "{ broken");
    const p = (await ctx(w, { focusedCwd: a })).project;
    assert.ok(p.diagnostics.some((d) => d.code === "expo-config-unreadable"));
  } finally { w.cleanup(); }
});

test("symbolic links: a linked terminal folder resolves to its real app; links are never followed while scanning; a node_modules link leaving the repository is not read", async () => {
  const w = world();
  try {
    w.git("r"); w.json("r/package.json", { name: "r", workspaces: ["apps/*"] });
    const a = w.expo("r/apps/a", "a", { install: false });
    w.expo("outside/b", "b", { install: false });
    symlinkSync(w.p("outside/b"), w.p("r/apps/b-link"));
    symlinkSync(a, w.p("alias"));
    let r = await ctx(w, { focusedCwd: w.p("alias") });
    assert.equal(r.project.dir, a);
    r = await ctx(w, { focusedCwd: w.p("r") });
    assert.deepEqual(r.candidates.map((c) => c.dir), [a], "the linked app outside is not scanned");
    assert.ok(r.diagnostics.links.some((l) => l.endsWith("apps/b-link")));
    mkdirSync(join(a, "node_modules"), { recursive: true }); w.installed("elsewhere", "react-native", "9.9.9");
    symlinkSync(w.p("elsewhere/node_modules/react-native"), join(a, "node_modules/react-native"));
    const p = await describeProject(a, io, { root: w.p("r") });
    assert.equal(p.versions["react-native"].installed, null); assert.equal(p.versions["react-native"].linkedOutside, true);
  } finally { w.cleanup(); }
});

test("permission denied, missing and renamed folders: said, nothing invented", { skip: process.getuid?.() === 0 }, async () => {
  const w = world();
  try {
    w.git("r"); w.json("r/package.json", { name: "r", workspaces: ["apps/*"] });
    const a = w.expo("r/apps/a", "a", { install: false }); w.expo("r/apps/locked", "locked", { install: false });
    chmodSync(w.p("r/apps/locked"), 0o000);
    let r = await ctx(w, { focusedCwd: w.p("r") });
    assert.deepEqual(r.candidates.map((c) => c.dir), [a]); assert.ok(r.diagnostics.denied.some((d) => d.endsWith("apps/locked")));
    chmodSync(w.p("r/apps/locked"), 0o755);
    r = await ctx(w, { focusedCwd: w.p("gone/app") });
    assert.equal(r.status, "none"); assert.equal(r.diagnostics.sources[0].result, "missing");
    await fsp.rename(a, w.p("r/apps/renamed"));
    r = await ctx(w, { focusedCwd: a, terminalCwds: [w.p("r/apps/renamed")] });
    assert.equal(r.project.dir, w.p("r/apps/renamed")); assert.equal(r.reason, "terminals-in-app");
  } finally { try { chmodSync(join(w.home, "r/apps/locked"), 0o755); } catch {} w.cleanup(); }
});

test("collections and $HOME are never scanned; a space folder that is a collection decides nothing", async () => {
  const w = world();
  try {
    w.expo("Desktop/Projects/one", "one"); w.expo("Desktop/Projects/two", "two");
    let r = await ctx(w, { focusedCwd: w.p("Desktop/Projects"), space: w.p("Desktop/Projects") });
    assert.equal(r.status, "none"); assert.equal(r.reason, "collection-not-scanned"); assert.equal(r.diagnostics.dirs, 0);
    r = await ctx(w, { focusedCwd: w.home });
    assert.equal(r.reason, "collection-not-scanned"); assert.equal(r.diagnostics.dirs, 0);
    // A package.json (even a workspace) or a .git in $HOME itself never makes $HOME a repository.
    w.json("package.json", { name: "dotfiles", workspaces: ["*"] }); w.git(".");
    r = await ctx(w, { focusedCwd: w.p("Desktop/Projects") });
    assert.equal(r.status, "none"); assert.equal(r.diagnostics.dirs, 0, "$HOME is never scanned");
    r = await ctx(w, { focusedCwd: w.p("Desktop/Projects/one") });
    assert.equal(r.candidates.length, 1); assert.equal(r.project.repoRoot, null);
    r = await ctx(w, { focusedCwd: w.p("Desktop/Projects/one"), space: w.p("Desktop/Projects") });
    assert.equal(r.project.name, "one"); assert.equal(r.candidates.length, 1, "the collection is not scanned for siblings");
    r = await ctx(w, { project: w.p("Desktop/Projects/two"), focusedCwd: w.p("Desktop/Projects/one") });
    assert.equal(r.project.name, "two"); assert.equal(r.reason, "chosen");
  } finally { w.cleanup(); }
});

test("bounded: a large repository stops at the folder budget and says it was truncated", async () => {
  const w = world();
  try {
    w.git("big"); w.json("big/package.json", { name: "big", workspaces: ["*"] });
    for (let i = 0; i < 60; i++) for (let j = 0; j < 30; j++) w.dir(`big/p${i}/d${j}`);
    w.expo("big/zz-app", "zz", { install: false });
    const t0 = Date.now();
    const r = await ctx(w, { focusedCwd: w.p("big"), limits: { maxDirs: 300 } });
    assert.equal(r.diagnostics.truncated, true); assert.ok(r.diagnostics.dirs <= 300);
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(LIMITS.maxDirs, 1500);
    w.put("big2/package.json", JSON.stringify({ name: "big2", dependencies: { "react-native": "0.81.5" } }) + " ".repeat(LIMITS.maxFileBytes));
    const p = await describeProject(w.p("big2"), io, {});
    assert.equal(p.kind, "invalid"); // too large to read: not parsed
  } finally { w.cleanup(); }
});

test("the climb stops at the repository boundary: a workspace above a git checkout is not this project's", async () => {
  const w = world();
  try {
    w.json("outer/package.json", { name: "outer", workspaces: ["*"] });
    w.git("outer/inner"); const a = w.expo("outer/inner/app", "app", { install: false });
    w.expo("outer/sibling", "sibling", { install: false });
    const r = await ctx(w, { focusedCwd: a });
    assert.equal(r.project.repoRoot, w.p("outer/inner")); assert.deepEqual(r.candidates.map((c) => c.dir), [a]);
  } finally { w.cleanup(); }
});
