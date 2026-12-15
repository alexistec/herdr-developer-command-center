// React Native (M5.1): static project discovery. Read-only and deterministic: it reads folder
// listings, file kinds and the TEXT of a few files (JSON, YAML, Gradle, pbxproj, scheme names); it
// never loads or runs JavaScript/TypeScript/Gradle configuration, package scripts, npx, npm, bun,
// node_modules code, Metro, Expo, pods or devices. Everything it reads is treated as untrusted text.
// Every disk access goes through `io` (nodeIo for tests and tools, herdrIo for a panel).
//
//   describeProject(dir, io, opts)   → ProjectInfo for one folder holding a package.json
//   resolveRnContext(input, io)      → {v, status, reason, project, candidates, others, ambiguities, diagnostics}
//
// Context rules are those validated in M4.4.1 (flutter/context.mjs): sources strongest first
// (chosen, focused terminal, other terminals, the space's folder); up from a folder to the nearest
// package.json, never at or above $HOME, never above the nearest git checkout (the repository
// boundary); a workspace root or a git checkout is scanned down, bounded, for apps; a folder with
// no project above it (a collection) is never scanned; symbolic links are resolved for the sources
// and never followed while scanning; paths are compared after realpath; ambiguity is returned, never
// resolved by guessing. Declared capabilities (package.json) are kept apart from installed ones
// (node_modules/<pkg>/package.json); whether a development build is installed on a device is never
// known statically ("unknown").

export const V = 1;
export const LIMITS = Object.freeze({ maxUp: 12, maxDepth: 4, maxDirs: 1500, maxCandidates: 40, maxFileBytes: 1048576, maxPbxBytes: 4194304, maxSchemes: 50 });
export const SKIP = ["node_modules", "ios", "android", "build", "dist", "out", "web-build", "coverage", "Pods", "DerivedData", "vendor", "tmp"];
const TRACKED = ["react-native", "expo", "expo-dev-client", "metro", "@expo/cli", "@react-native-community/cli", "@react-native/community-cli-plugin", "@callstack/repack"];
const LOCKS = [["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"], ["yarn.lock", "yarn"], ["pnpm-lock.yaml", "pnpm"], ["bun.lock", "bun"], ["bun.lockb", "bun"]];
const EXPO_DYNAMIC = ["app.config.js", "app.config.ts", "app.config.mjs", "app.config.cjs", "app.config.mts", "app.config.cts"];
const EXPO_STATIC = ["app.json", "app.config.json"];
const METRO_FILES = ["metro.config.js", "metro.config.cjs", "metro.config.mjs", "metro.config.json", "metro.config.ts", "metro.config.cts", "metro.config.mts"];
const REPACK_FILES = ["rspack.config.js", "rspack.config.mjs", "rspack.config.cjs", "rspack.config.ts", "webpack.config.js", "webpack.config.mjs", "webpack.config.cjs", "webpack.config.ts"];
export const OPERATIONS = ["observe-metro", "start-metro", "build-ios", "build-android", "native-logs", "reload"];

const parentOf = (p) => (p === "/" ? null : p.replace(/\/[^/]+\/?$/, "") || "/");
const inside = (child, dir) => child === dir || child.startsWith(dir.endsWith("/") ? dir : dir + "/");
const absolute = (p) => typeof p === "string" && p.startsWith("/") && !p.includes("\0") && !p.includes("\n");
const isMap = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const str = (x) => (typeof x === "string" && x.length <= 300 && !/[\0\n]/.test(x) ? x : null);
const NAME = /^[A-Za-z0-9 ._+()-]{1,100}$/;
const IDENT = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function newDiag() { return { sources: [], denied: [], links: [], missing: [], invalid: [], truncated: false, dirs: 0, files: 0, ms: 0, identity: "ok" }; }

async function readText(io, f, max, diag) {
  const r = await io.read(f, max);
  if (r === undefined) { diag.denied.push(f); return undefined; }
  if (r === null) return null;
  diag.files++;
  if (r.truncated) { diag.invalid.push({ file: f, problem: "too-large" }); return undefined; }
  return r.text;
}
async function readJson(io, f, max, diag) {
  const t = await readText(io, f, max, diag);
  if (t == null) return t; // null (missing) / undefined (denied, too large)
  try { const v = JSON.parse(t); return isMap(v) ? v : (diag.invalid.push({ file: f, problem: "not-an-object" }), undefined); }
  catch { diag.invalid.push({ file: f, problem: "malformed-json" }); return undefined; }
}

/** One package.json folder, quickly: enough to classify it while climbing or scanning. */
async function sketch(dir, names, io, diag, limits) {
  const pkg = await readJson(io, `${dir}/package.json`, limits.maxFileBytes, diag);
  if (pkg === null) return null;
  if (pkg === undefined) return { dir, name: dir.split("/").pop(), kind: "invalid", workspace: false };
  const dep = (k) => str(pkg.dependencies?.[k]) ?? str(pkg.devDependencies?.[k]);
  const peer = (k) => str(pkg.peerDependencies?.[k]);
  const workspace = Array.isArray(pkg.workspaces) || Array.isArray(pkg.workspaces?.packages) || names.includes("pnpm-workspace.yaml");
  const rnDep = str(pkg.dependencies?.["react-native"]), rnAny = dep("react-native"), rnPeer = peer("react-native");
  const expo = str(pkg.dependencies?.expo) ?? str(pkg.devDependencies?.expo);
  const expoConfig = [...EXPO_STATIC, ...EXPO_DYNAMIC].filter((f) => names.includes(f));
  const native = names.includes("ios") || names.includes("android");
  let kind;
  if (rnDep || (expo && (expoConfig.length || native))) kind = "app";
  else if ((rnPeer || rnAny) && !rnDep) kind = "rn-library";
  else if (expo) kind = "unknown"; // expo declared, nothing says app or library
  else if (workspace) kind = "workspace";
  else kind = "js";
  if (kind === "app" && !expoConfig.length && !native && !expo) kind = rnDep && (names.includes("index.js") || names.includes("index.ts") || names.includes("index.tsx")) ? "app" : "unknown";
  return { dir, name: str(pkg.name) ?? dir.split("/").pop(), kind, workspace, pkg, names };
}

/** Up from `start` (inclusive): the nearest package.json folder and the repository root above it
 *  (the highest workspace root inside the repository, else the git checkout). Never at or above
 *  $HOME, never above the nearest .git. */
async function climb(start, home, io, diag, limits) {
  let nearest = null, ws = null, git = null;
  let d = start;
  for (let i = 0; d && i < limits.maxUp; i++, d = parentOf(d)) {
    if (d === home || inside(home, d)) break;
    const names = await io.list(d);
    if (names === undefined) { diag.denied.push(d); continue; }
    if (names === null) continue;
    if (names.includes("package.json")) {
      const s = await sketch(d, names, io, diag, limits);
      if (s && !nearest) nearest = s;
      if (s?.workspace) ws = d; // keeps the highest
    }
    if (names.includes(".git")) { git = d; break; } // the repository boundary
  }
  return { nearest, root: ws ?? git ?? null };
}

/** Breadth-first under a repository root, bounded; symbolic links and build/vendor folders skipped. */
async function scan(root, io, diag, limits, budget) {
  const found = [];
  let level = [root];
  for (let depth = 0; depth <= limits.maxDepth && level.length; depth++) {
    const next = [];
    for (const dir of level) {
      if (budget.dirs >= limits.maxDirs) { diag.truncated = true; return found; }
      budget.dirs++;
      const names = await io.list(dir);
      if (names === undefined) { diag.denied.push(dir); continue; }
      if (!names) continue;
      if (names.includes("package.json")) { const s = await sketch(dir, names, io, diag, limits); if (s) found.push(s); }
      if (depth === limits.maxDepth) continue;
      for (const n of [...names].sort()) {
        if (n.startsWith(".") || SKIP.includes(n)) continue;
        const kind = await io.kind(`${dir}/${n}`);
        if (kind === "link") { diag.links.push(`${dir}/${n}`); continue; }
        if (kind === "dir") next.push(`${dir}/${n}`);
      }
    }
    level = next;
  }
  return found;
}

/** pnpm catalog (top-level `catalog:` block only), as text. */
function pnpmCatalog(text) {
  const out = {};
  if (typeof text !== "string") return out;
  const lines = text.split("\n");
  let on = false;
  for (const raw of lines) {
    if (/^catalog:\s*$/.test(raw)) { on = true; continue; }
    if (on && /^\S/.test(raw)) break;
    if (!on) continue;
    const m = raw.match(/^\s+["']?([@A-Za-z0-9._/-]+)["']?\s*:\s*["']?([^"'\s#]+)["']?/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Installed version of a package: node_modules/<name>/package.json from `dir` up to `root`. A link
 *  that leaves the repository is not followed. */
async function installed(name, dir, root, io, diag, limits) {
  let d = dir;
  for (let i = 0; d && i < limits.maxUp; i++, d = parentOf(d)) {
    const f = `${d}/node_modules/${name}/package.json`;
    const k = await io.kind(`${d}/node_modules/${name}`);
    if (k === "dir" || k === "link") {
      if (k === "link") {
        const real = await io.realpath(`${d}/node_modules/${name}`);
        if (!real || !inside(real, root ?? d)) return { version: null, at: d, linked: true };
      }
      const p = await readJson(io, f, limits.maxFileBytes, diag);
      if (isMap(p)) return { version: str(p.version), at: d, linked: k === "link" };
      return { version: null, at: d, linked: k === "link" };
    }
    if (d === root || !root) break;
  }
  return null;
}

/** Names in a Gradle block such as productFlavors { a { } b { } } or create("a"); unknown when the
 *  block is not plainly declarative (loops, variables, string templates). Text only. */
function gradleBlock(text, block) {
  const at = text.search(new RegExp(`\\b${block}\\s*\\{`));
  if (at < 0) return { present: false, names: [] };
  let i = text.indexOf("{", at) + 1, depth = 1, body = "";
  for (; i < text.length && depth > 0; i++) { const c = text[i]; if (c === "{") depth++; else if (c === "}") depth--; if (depth > 0) body += c; }
  if (depth !== 0) return { present: true, names: null };
  if (/\b(each|forEach|for\s*\(|if\s*\()|\$\{|\$[A-Za-z]/.test(body)) return { present: true, names: null };
  const names = new Set();
  let d = 0, word = "";
  for (let j = 0; j < body.length; j++) {
    const c = body[j];
    if (c === "{") { if (d === 0 && IDENT.test(word.trim().split(/\s+/).pop() ?? "")) names.add(word.trim().split(/\s+/).pop()); d++; word = ""; continue; }
    if (c === "}") { d--; word = ""; continue; }
    if (d === 0) { word += c; if (c === "\n") word = ""; }
  }
  for (const m of body.matchAll(/\b(?:create|register|getByName|maybeCreate)\s*\(\s*["']([A-Za-z][A-Za-z0-9_]{0,63})["']\s*\)/g)) names.add(m[1]);
  return { present: true, names: [...names].sort() };
}

async function androidInfo(dir, names, io, diag, limits) {
  if (!names.includes("android")) return { status: "absent" };
  const a = `${dir}/android`;
  const an = await io.list(a);
  if (an === undefined) { diag.denied.push(a); return { status: "unknown", dir: a, problem: "denied" }; }
  if (!an || !an.some((f) => /^(settings|build)\.gradle(\.kts)?$/.test(f))) return { status: "unknown", dir: a, problem: "no-gradle-project" };
  const appDir = `${a}/app`;
  const appNames = (await io.list(appDir)) ?? [];
  const gf = appNames.find((f) => f === "build.gradle") ?? appNames.find((f) => f === "build.gradle.kts");
  const text = gf ? await readText(io, `${appDir}/${gf}`, limits.maxFileBytes, diag) : null;
  const src = ((await io.list(`${appDir}/src`)) ?? []).filter((x) => !["main", "test", "androidTest"].includes(x) && IDENT.test(x)).sort();
  let applicationId = null, flavors = { present: false, names: [] }, buildTypes = { present: false, names: [] };
  if (typeof text === "string") {
    const ids = [...text.matchAll(/\bapplicationId\s*(?:=\s*)?["']([A-Za-z][\w.]{0,150})["']/g)].map((m) => m[1]);
    applicationId = ids.length === 1 ? ids[0] : ids.length > 1 ? { several: [...new Set(ids)] } : /\bapplicationId\b/.test(text) ? "dynamic" : null;
    flavors = gradleBlock(text, "productFlavors");
    buildTypes = gradleBlock(text, "buildTypes");
  }
  return {
    status: "native", dir: a, gradleFile: gf ? `${appDir}/${gf}` : null, applicationId,
    // Static hints only: Gradle decides the real variants. debug/release always exist in Android builds.
    variants: { sourceSets: src, buildTypes: buildTypes.names, flavors: flavors.present ? flavors.names : [], flavorsUnknown: flavors.names === null, buildTypesUnknown: buildTypes.names === null },
  };
}

async function iosInfo(dir, names, io, diag, limits) {
  if (!names.includes("ios")) return { status: "absent" };
  const i = `${dir}/ios`;
  const inames = await io.list(i);
  if (inames === undefined) { diag.denied.push(i); return { status: "unknown", dir: i, problem: "denied" }; }
  const projs = (inames ?? []).filter((f) => f.endsWith(".xcodeproj")).sort();
  const wss = (inames ?? []).filter((f) => f.endsWith(".xcworkspace")).sort();
  if (!projs.length) return { status: "unknown", dir: i, problem: "no-xcodeproj" };
  const schemes = new Set(), configurations = new Set(), bundleIds = new Set();
  let dynamicId = false;
  for (const c of [...projs, ...wss]) {
    const s = await io.list(`${i}/${c}/xcshareddata/xcschemes`);
    for (const f of s ?? []) { const n = f.replace(/\.xcscheme$/, ""); if (f.endsWith(".xcscheme") && NAME.test(n) && schemes.size < limits.maxSchemes) schemes.add(n); }
  }
  for (const p of projs) {
    const text = await readText(io, `${i}/${p}/project.pbxproj`, limits.maxPbxBytes, diag);
    if (typeof text !== "string") continue;
    for (const m of text.matchAll(/isa = XCBuildConfiguration;[\s\S]*?\n\s*name = "?([^";\n]{1,100})"?;/g)) if (NAME.test(m[1])) configurations.add(m[1]);
    for (const m of text.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = "?([^";\n]{1,200})"?;/g)) { if (/\$/.test(m[1])) dynamicId = true; else bundleIds.add(m[1]); }
  }
  const pods = (inames ?? []).includes("Podfile");
  return {
    status: "native", dir: i, projects: projs, workspaces: wss, schemes: [...schemes].sort(), configurations: [...configurations].sort(),
    bundleIds: [...bundleIds].sort(), bundleIdDynamic: dynamicId, podfile: pods, podsInstalled: pods ? (inames ?? []).includes("Pods") : null,
  };
}

/**
 * Everything statically knowable about one package.json folder. `root` is the repository root (or
 * null). Returns null when there is no package.json.
 */
export async function describeProject(dir, io, { root = null, limits: lim, diag: shared } = {}) {
  const limits = { ...LIMITS, ...(lim ?? {}) };
  const diag = shared ?? newDiag();
  const names = await io.list(dir);
  if (names === undefined) { diag.denied.push(dir); return null; }
  if (!names?.includes("package.json")) return null;
  const sk = await sketch(dir, names, io, diag, limits);
  if (!sk) return null;
  const out = {
    v: V, dir, name: sk.name, label: sk.name, repoRoot: root, kind: sk.kind, framework: null,
    versions: {}, packageManager: { name: "unknown", lockfiles: [], declared: null }, bundler: { type: null, evidence: [], configFiles: [] },
    platforms: { ios: { status: "absent" }, android: { status: "absent" } },
    devClient: { declared: false, installed: null, buildOnDevice: "unknown" }, runtime: null,
    config: { expo: null, reactNativeConfig: null, metro: [], repack: [], typescript: names.includes("tsconfig.json"), entry: null },
    reasons: [], operations: { supported: [], unsupported: [] }, diagnostics: [], ambiguities: [],
  };
  if (sk.kind === "invalid") { out.reasons.push("package.json is malformed or unreadable"); out.operations.unsupported = OPERATIONS.map((op) => ({ op, reason: "invalid-package-json" })); return out; }
  const pkg = sk.pkg;
  out.config.entry = str(pkg.main);

  // Versions: declared (spec, catalog resolved as text) and installed (node_modules).
  let catalog = {};
  if (root) { const y = await readText(io, `${root}/pnpm-workspace.yaml`, limits.maxFileBytes, diag); if (typeof y === "string") catalog = pnpmCatalog(y); }
  for (const name of TRACKED) {
    const spec = str(pkg.dependencies?.[name]) ?? str(pkg.devDependencies?.[name]) ?? null;
    const peer = str(pkg.peerDependencies?.[name]);
    if (!spec && !peer) continue;
    const declared = { spec: spec ?? null, peer: peer ?? null, resolved: spec && /^catalog:/.test(spec) ? catalog[name] ?? null : null };
    const inst = await installed(name, dir, root, io, diag, limits);
    out.versions[name] = { declared, installed: inst ? inst.version : null, installedAt: inst?.at ?? null, linkedOutside: inst?.linked && inst.version === null ? true : undefined };
  }
  const has = (n) => Boolean(out.versions[n]?.declared.spec);
  const inst = (n) => Boolean(out.versions[n]?.installed);

  // Package manager: lockfiles from the app up to the repository root; packageManager field.
  const lockDirs = [];
  for (let d = dir, i = 0; d && i < limits.maxUp; i++, d = parentOf(d)) { lockDirs.push(d); if (!root || d === root) break; }
  const locks = [];
  for (const d of lockDirs) {
    const ln = d === dir ? names : (await io.list(d)) ?? [];
    for (const [f, pm] of LOCKS) if (ln.includes(f)) locks.push({ file: `${d}/${f}`, pm });
  }
  let rootPkg = null;
  if (root && root !== dir) rootPkg = await readJson(io, `${root}/package.json`, limits.maxFileBytes, diag);
  const field = str(pkg.packageManager) ?? (isMap(rootPkg) ? str(rootPkg.packageManager) : null);
  const declaredPm = field?.match(/^(npm|yarn|pnpm|bun)@/)?.[1] ?? null;
  const pms = [...new Set(locks.map((l) => l.pm))];
  out.packageManager = { name: declaredPm ?? (pms.length === 1 ? pms[0] : "unknown"), lockfiles: locks.map((l) => l.file), declared: field };
  if (pms.length > 1) out.ambiguities.push({ what: "package-manager", options: pms, note: declaredPm ? `packageManager field says ${declaredPm}` : "several lockfiles and no packageManager field" });
  if (declaredPm && pms.length && !pms.includes(declaredPm)) out.diagnostics.push({ code: "package-manager-conflict", detail: `packageManager ${declaredPm}, lockfiles ${pms.join(", ")}` });
  if (!pms.length && !declaredPm) out.diagnostics.push({ code: "no-lockfile" });

  // Configuration files: present, never loaded.
  const expoStatic = EXPO_STATIC.filter((f) => names.includes(f)), expoDyn = EXPO_DYNAMIC.filter((f) => names.includes(f));
  out.config.metro = METRO_FILES.filter((f) => names.includes(f));
  if (names.includes(".config")) { const c = (await io.list(`${dir}/.config`)) ?? []; for (const f of c) if (/^metro\.(config\.)?[cm]?[jt]s$|^metro\.json$/.test(f)) out.config.metro.push(`.config/${f}`); }
  if (isMap(pkg.metro)) out.config.metro.push("package.json#metro");
  out.config.repack = REPACK_FILES.filter((f) => names.includes(f));
  out.config.reactNativeConfig = ["react-native.config.js", "react-native.config.ts", "react-native.config.cjs", "react-native.config.mjs"].find((f) => names.includes(f)) ?? null;

  // Expo app config: static JSON is read; dynamic files only noted (values unknown).
  let expoCfg = null;
  if (expoStatic.length || expoDyn.length) {
    expoCfg = { static: expoStatic, dynamic: expoDyn, name: null, slug: null, platforms: null, iosBundleId: null, androidPackage: null, plugins: [], expoKey: null, valuesUnknown: expoDyn.length > 0 };
    if (expoStatic.length) {
      const j = await readJson(io, `${dir}/${expoStatic[0]}`, limits.maxFileBytes, diag);
      if (isMap(j)) {
        const e = isMap(j.expo) ? j.expo : j;
        expoCfg.expoKey = isMap(j.expo);
        expoCfg.name = str(e.name); expoCfg.slug = str(e.slug);
        expoCfg.platforms = Array.isArray(e.platforms) ? e.platforms.filter((x) => ["ios", "android", "web"].includes(x)) : null;
        expoCfg.iosBundleId = str(e.ios?.bundleIdentifier); expoCfg.androidPackage = str(e.android?.package);
        expoCfg.plugins = Array.isArray(e.plugins) ? e.plugins.map((p) => (Array.isArray(p) ? str(p[0]) : str(p))).filter(Boolean).slice(0, 50) : [];
      } else if (j === undefined) out.diagnostics.push({ code: "expo-config-unreadable", file: expoStatic[0] });
    }
    if (expoDyn.length) out.diagnostics.push({ code: "dynamic-config", file: expoDyn[0], detail: "app config is code: its values are unknown (never executed)" });
    out.config.expo = expoCfg;
  }

  // Native projects.
  out.platforms.android = await androidInfo(dir, names, io, diag, limits);
  out.platforms.ios = await iosInfo(dir, names, io, diag, limits);

  // Framework.
  const expoDep = has("expo"), rnDep = has("react-native");
  const cliDep = has("@react-native-community/cli");
  if (sk.kind === "app") {
    const expoApp = expoDep && (expoCfg?.expoKey === true || expoDyn.length > 0 || (expoStatic.length > 0 && expoCfg?.expoKey !== false && !cliDep) || (!expoStatic.length && !expoDyn.length && !cliDep && !out.config.reactNativeConfig));
    if (expoApp && cliDep) { out.framework = "unknown"; out.ambiguities.push({ what: "framework", options: ["expo", "rn-cli"], note: "expo app config and @react-native-community/cli are both declared" }); }
    else if (expoApp) out.framework = "expo";
    else if (rnDep) { out.framework = "rn-cli"; if (expoDep) out.diagnostics.push({ code: "expo-modules", detail: "expo is declared without an Expo app config: treated as a React Native CLI app using Expo modules" }); }
    else out.framework = "unknown";
  }

  // Platforms of an Expo app without native folders (Continuous Native Generation).
  if (out.framework === "expo") {
    for (const p of ["ios", "android"]) {
      if (out.platforms[p].status !== "absent") continue;
      const listed = expoCfg?.platforms;
      out.platforms[p] = listed && !listed.includes(p) ? { status: "absent", by: "expo-config" } : { status: "prebuild-required", unknownPlatforms: !listed && Boolean(expoCfg?.valuesUnknown) };
    }
  }

  // Bundler: explicit, never assumed beyond the evidence.
  const repackEv = [...(has("@callstack/repack") ? ["dependency @callstack/repack"] : []), ...out.config.repack.map((f) => `file ${f}`)];
  const metroEv = [...out.config.metro.map((f) => `file ${f}`), ...(has("metro") ? ["dependency metro"] : [])];
  if (sk.kind === "app" || sk.kind === "unknown") {
    if (repackEv.length && out.config.metro.length) { out.bundler = { type: "unknown", evidence: [...repackEv, ...metroEv], configFiles: [...out.config.repack, ...out.config.metro] }; out.ambiguities.push({ what: "bundler", options: ["metro", "repack"], note: "Metro and Re.Pack configuration are both present" }); }
    else if (repackEv.length) out.bundler = { type: "repack", evidence: repackEv, configFiles: out.config.repack };
    else if (metroEv.length) out.bundler = { type: "metro", evidence: metroEv, configFiles: out.config.metro };
    else if (out.framework === "expo" || out.framework === "rn-cli") out.bundler = { type: "metro", evidence: ["framework default (no other bundler declared)"], configFiles: [], implicit: true };
    else out.bundler = { type: "unknown", evidence: [], configFiles: [] };
  }

  // Development client: declared ≠ installed ≠ built on a device.
  out.devClient = { declared: has("expo-dev-client") || (expoCfg?.plugins ?? []).includes("expo-dev-client"), installed: out.versions["expo-dev-client"] ? inst("expo-dev-client") : null, buildOnDevice: "unknown" };
  out.runtime = out.framework === "expo" ? (out.devClient.declared ? "expo-dev-client" : "expo-go") : out.framework === "rn-cli" ? "rn-cli" : out.kind === "app" ? "unknown" : null;

  // Missing dependencies.
  const depsMissing = (rnDep && !inst("react-native")) || (expoDep && !inst("expo"));
  if (depsMissing) out.diagnostics.push({ code: "dependencies-not-installed", detail: "node_modules lacks declared packages: installing them needs explicit approval" });
  if (out.platforms.ios.status === "native" && out.platforms.ios.podfile && !out.platforms.ios.podsInstalled) out.diagnostics.push({ code: "pods-not-installed", detail: "pod install needs explicit approval" });

  // Reasons and operations (what Herdr could do in later phases; nothing here runs).
  out.reasons = reasonsOf(out, sk);
  out.operations = operationsOf(out, { depsMissing, cliDep, cliInstalled: inst("@react-native-community/cli") || inst("@react-native/community-cli-plugin") });
  return out;
}

function reasonsOf(o, sk) {
  const r = [];
  if (o.versions["react-native"]?.declared.spec) r.push(`react-native ${o.versions["react-native"].declared.spec} in dependencies`);
  else if (o.versions["react-native"]?.declared.peer) r.push(`react-native ${o.versions["react-native"].declared.peer} as a peer dependency`);
  if (o.versions.expo?.declared.spec) r.push(`expo ${o.versions.expo.declared.spec} in dependencies`);
  if (o.config.expo) r.push(`Expo app config: ${[...o.config.expo.static, ...o.config.expo.dynamic].join(", ")}`);
  if (o.platforms.ios.status === "native") r.push("ios/ with an Xcode project");
  if (o.platforms.android.status === "native") r.push("android/ with a Gradle project");
  if (sk.workspace) r.push("workspace root (workspaces or pnpm-workspace.yaml)");
  if (o.kind === "js") r.push("no react-native or expo dependency");
  if (o.kind === "unknown") r.push("not enough static evidence to tell app from library");
  return r;
}

function operationsOf(o, { depsMissing, cliDep, cliInstalled }) {
  const sup = [], uns = [];
  const no = (op, reason) => uns.push({ op, reason });
  if (o.kind !== "app") { for (const op of OPERATIONS) no(op, o.kind === "rn-library" ? "library-not-app" : o.kind === "workspace" ? "workspace-root" : o.kind === "js" ? "not-react-native" : "unknown-project"); return { supported: sup, unsupported: uns }; }
  const metro = o.bundler.type === "metro";
  const managed = o.runtime === "expo-dev-client" || o.runtime === "rn-cli";
  if (metro) sup.push("observe-metro"); else no("observe-metro", o.bundler.type === "repack" ? "bundler-repack" : "bundler-unknown");
  const why = !metro ? (o.bundler.type === "repack" ? "bundler-repack" : "bundler-unknown")
    : o.framework === "unknown" ? "framework-unknown"
    : o.runtime === "expo-go" ? "expo-go-not-managed"
    : depsMissing ? "dependencies-not-installed"
    : o.runtime === "rn-cli" && !cliInstalled ? (cliDep ? "cli-not-installed" : "cli-not-declared")
    : null;
  if (why) no("start-metro", why); else sup.push("start-metro");
  for (const p of ["ios", "android"]) {
    const st = o.platforms[p];
    const w = why ?? (st.status === "prebuild-required" ? "prebuild-required" : st.status !== "native" ? `no-${p}-project` : p === "ios" && st.podfile && !st.podsInstalled ? "pods-not-installed" : null);
    if (w) no(`build-${p}`, w); else sup.push(`build-${p}`);
  }
  // Native logs need a managed runtime (the app's identity and process are then Herdr's to know).
  const plat = ["native", "prebuild-required"].includes(o.platforms.ios.status) || ["native", "prebuild-required"].includes(o.platforms.android.status);
  if (why) no("native-logs", why); else if (plat) sup.push("native-logs"); else no("native-logs", "no-platform");
  no("reload", metro && managed ? "disabled-experimental (D-RN5)" : "not-available");
  return { supported: sup, unsupported: uns };
}

/** Shortest distinguishing label for apps that share a name: "name · parent/folder". */
function label(cands) {
  const byName = new Map();
  for (const c of cands) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  for (const group of byName.values()) {
    if (group.length === 1) { group[0].label = group[0].name; continue; }
    for (let n = 1; n <= 8; n++) {
      const tails = group.map((c) => c.dir.split("/").slice(-n).join("/"));
      if (new Set(tails).size === group.length || n === 8) { group.forEach((c, i) => { c.label = `${c.name} · ${tails[i]}`; }); break; }
    }
  }
}

/**
 * input: { home, space: {id, folder} | null | {ambiguous:true}, project (a person's choice: app or
 *          folder), focusedCwd, terminalCwds[], limits }
 */
export async function resolveRnContext(input, io) {
  const t0 = Date.now();
  const limits = { ...LIMITS, ...(input?.limits ?? {}) };
  const diag = newDiag();
  const budget = { dirs: 0 };
  const home = absolute(input?.home) ? ((await io.realpath(input.home)) ?? input.home) : null;
  if (!(input?.space?.id && !input.space.ambiguous)) diag.identity = input?.space?.ambiguous ? "ambiguous" : "missing";

  const sources = [];
  if (input?.project) sources.push({ source: "chosen", path: input.project });
  if (input?.focusedCwd) sources.push({ source: "focused", path: input.focusedCwd });
  for (const p of input?.terminalCwds ?? []) sources.push({ source: "terminal", path: p });
  if (input?.space?.folder) sources.push({ source: "space", path: input.space.folder });

  const apps = new Map(), others = new Map(), rootOf = new Map();
  const add = (s, via, root) => {
    if (!s) return null;
    if (s.kind !== "app") { if (!others.has(s.dir)) others.set(s.dir, { dir: s.dir, name: s.name, kind: s.kind }); return null; }
    const c = apps.get(s.dir) ?? { dir: s.dir, name: s.name, via: [], holds: [] };
    if (!c.via.includes(via)) c.via.push(via);
    apps.set(s.dir, c);
    if (root && !rootOf.has(s.dir)) rootOf.set(s.dir, root);
    return c;
  };
  const roots = new Set();
  for (const s of sources) {
    const entry = { source: s.source, path: s.path, canonical: null, result: null };
    diag.sources.push(entry);
    if (!absolute(s.path)) { entry.result = "invalid"; continue; }
    const real = await io.realpath(s.path);
    if (!real) { entry.result = "missing"; diag.missing.push(s.path); continue; }
    entry.canonical = real;
    if (!home || real === home || inside(home, real)) { entry.result = "collection"; continue; }
    const { nearest, root } = await climb(real, home, io, diag, limits);
    if (nearest?.kind === "app") { const c = add(nearest, s.source, root); c.holds.push(s.source); entry.result = "app"; entry.project = nearest.dir; }
    else if (nearest) { add(nearest, s.source, root); entry.result = nearest.kind; }
    const scanRoot = root ?? (nearest && nearest.kind !== "app" && nearest.workspace ? nearest.dir : null);
    if (scanRoot) {
      entry.root = scanRoot;
      if (!roots.has(scanRoot)) { roots.add(scanRoot); for (const f of await scan(scanRoot, io, diag, limits, budget)) add(f, s.source, scanRoot); }
      if (!entry.result) entry.result = "repository";
    } else if (!nearest) entry.result = "collection";
  }

  let cands = [...apps.values()];
  const rank = (c) => [c.holds.includes("chosen") ? 0 : 1, c.holds.includes("focused") ? 0 : 1, c.holds.length ? 0 : 1, c.dir.split("/").length];
  cands.sort((a, b) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return a.dir.localeCompare(b.dir); });
  if (cands.length > limits.maxCandidates) { cands = cands.slice(0, limits.maxCandidates); diag.truncated = true; }
  label(cands);

  let pick = null, reason;
  const chosen = cands.find((c) => c.holds.includes("chosen"));
  const focused = cands.find((c) => c.holds.includes("focused"));
  const held = cands.filter((c) => c.holds.length);
  const chosenFolder = !chosen && diag.sources.find((x) => x.source === "chosen" && x.root);
  const inChosen = chosenFolder ? cands.filter((c) => c.via.includes("chosen")) : [];
  if (chosen) { pick = chosen; reason = "chosen"; }
  else if (chosenFolder && inChosen.length === 1) { pick = inChosen[0]; reason = "chosen-folder"; }
  else if (chosenFolder && inChosen.length > 1) { cands = inChosen; reason = "chosen-folder-several"; }
  else if (focused) { pick = focused; reason = "focused-terminal-in-app"; }
  else if (held.length === 1) { pick = held[0]; reason = held[0].holds.some((x) => x !== "space") ? "terminals-in-app" : "space-in-app"; }
  else if (held.length > 1) reason = "terminals-disagree";
  else if (cands.length === 1) { pick = cands[0]; reason = "single-candidate"; }
  else if (!cands.length) {
    const looked = diag.sources.some((s) => s.root || (s.result && !["collection", "missing", "invalid"].includes(s.result)));
    reason = looked ? "no-app-found" : diag.sources.some((s) => s.result === "collection") ? "collection-not-scanned" : diag.sources.length ? "no-app-found" : "no-sources";
  }
  else reason = "several-candidates";

  const project = pick ? await describeProject(pick.dir, io, { root: rootOf.get(pick.dir) ?? null, limits, diag }) : null;
  if (project) project.label = pick.label;
  const ambiguities = [];
  if (!pick && cands.length > 1) ambiguities.push({ what: "application", options: cands.map((c) => c.dir), note: reason });
  diag.dirs = budget.dirs; diag.ms = Date.now() - t0;
  return {
    v: V, status: pick ? "selected" : cands.length ? "choose" : "none", reason, project,
    candidates: cands.map((c) => ({ dir: c.dir, name: c.name, label: c.label, via: c.via, holds: c.holds, repoRoot: rootOf.get(c.dir) ?? null })),
    others: [...others.values()].sort((a, b) => a.dir.localeCompare(b.dir)),
    ambiguities, diagnostics: diag,
  };
}

// --- io adapters -------------------------------------------------------------------------------------
// io.realpath(p)  → canonical path | null
// io.list(dir)    → names | null (missing / not a folder) | undefined (permission denied)
// io.read(f, max) → {text, truncated} | null (missing) | undefined (permission denied)
// io.kind(p)      → "dir" | "file" | "link" | null   (without following a link)

/** Node's fs/promises (tests, command-line tools). Reads at most `max` bytes. */
export function nodeIo(fs) {
  const denied = (e) => e?.code === "EACCES" || e?.code === "EPERM";
  return {
    realpath: (p) => fs.realpath(p).catch(() => null),
    list: (d) => fs.readdir(d).catch((e) => (denied(e) ? undefined : null)),
    read: async (f, max) => {
      let h;
      try {
        const st = await fs.stat(f);
        if (!st.isFile()) return null;
        if (st.size > max) return { text: "", truncated: true };
        h = await fs.open(f, "r");
        const buf = Buffer.alloc(st.size);
        await h.read(buf, 0, st.size, 0);
        return { text: buf.toString("utf8"), truncated: false };
      } catch (e) { return denied(e) ? undefined : null; } finally { await h?.close().catch(() => {}); }
    },
    kind: (p) => fs.lstat(p).then((s) => (s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "file")).catch(() => null),
  };
}

/** Herdr's host (a future panel): system tools by absolute path, no shell, short timeouts. */
export function herdrIo({ exec, readTextFile }) {
  const run = (cmd, args) => exec(cmd, args, { timeout: 3000 }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  const deniedText = (r) => /Permission denied|Operation not permitted/i.test(r.stderr ?? "");
  return {
    realpath: async (p) => { const r = await run("/bin/realpath", [p]); const out = (r.stdout ?? "").trim(); return r.code === 0 && out.startsWith("/") && !out.includes("\n") ? out : null; },
    list: async (d) => { const r = await run("/bin/ls", ["-1A", d]); if (r.code !== 0) return deniedText(r) ? undefined : null; return (r.stdout ?? "").split("\n").filter(Boolean); },
    read: async (f, max) => {
      const s = await run("/usr/bin/stat", ["-f", "%z %HT", f]);
      if (s.code !== 0) return null;
      const [size, ...t] = (s.stdout ?? "").trim().split(" ");
      if (t.join(" ") !== "Regular File") return null;
      if (Number(size) > max) return { text: "", truncated: true };
      const r = await run("/bin/test", ["-r", f]);
      if (r.code !== 0) return undefined;
      const text = await readTextFile(f).catch(() => null);
      return text === null ? null : { text, truncated: false };
    },
    kind: async (p) => { const r = await run("/usr/bin/stat", ["-f", "%HT", p]); const t = (r.stdout ?? "").trim(); return r.code !== 0 ? null : t === "Symbolic Link" ? "link" : t === "Directory" ? "dir" : "file"; },
  };
}
