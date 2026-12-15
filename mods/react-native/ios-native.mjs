// iOS Run Manager (M5.4): the pure part. What the project's native iOS side looks like and exactly what
// each step would run, decided from files only (nothing is run to find out). Shared by the supervisor
// (Node) and the tests. Simulators only (M5.4 scope); never a physical device, never code signing.
//
// Steps, each a separate operation a person starts and confirms in the panel:
//   prebuild  <node> <expo>/bin/cli prebuild --platform ios --no-install       (only when ios/ is absent:
//             never on an existing native project, never --clean; Expo's local template expo/template.tgz,
//             no download; CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1)
//   pods      <pod> install   in ios/   (network: CocoaPods CDN and Maven Central for React Native's
//             prebuilt core and Hermes; runs the Podfile, which runs node; COCOAPODS_DISABLE_STATS)
//   build     <xcodebuild> -workspace W -scheme S -configuration Debug -sdk iphonesimulator
//             -destination id=<UDID> -derivedDataPath <private> CODE_SIGNING_ALLOWED=NO build
//             (runs the project's build scripts: Xcode script phases, CocoaPods, Expo, React Native)
//   open      simctl launch <UDID> <bundleId>, then simctl openurl <UDID> <devScheme>://expo-development-client/
//             ?url=http://[::1]:<port>  — O1: Metro listens on ::1 only, and Expo rewrites a "localhost"
//             request host to 127.0.0.1 in every URL of the manifest (UrlCreator getDefaultHostname), so
//             the dev client must ask for [::1], which Expo keeps (stripPort) — verified in its code.

export const SID = /^[0-9a-f]{8}$/;
export const UDID = (s) => typeof s === "string" && /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(s);
export const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
export const XC_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.+-]{0,63}$/;   // workspace, project, scheme, product
export const URL_SCHEME = /^[a-z][a-z0-9+.-]{0,63}$/;
export const OPS = ["prebuild", "pods", "build"];
export const PODS_NETWORK = ["cdn.cocoapods.org (CocoaPods specs)", "repo1.maven.org (React Native prebuilt core and Hermes)", "github.com (pods hosted there, if any)"];

const MARKERS = {
  prebuildNoInstall: "'--no-install': Boolean",
  prebuildPlatform: "'--platform': String",
  localTemplate: /resolvefrom\(\)\.default\)\(projectRoot,\s*'expo\/template\.tgz'\)/,
  manifestHostFromRequest: /hostname:\s*\(0,\s*_url\.stripPort\)\(req\.headers\['host'\]\)/,
  localhostTo127: /options\.hostname === 'localhost'\)\s*\{[\s\S]{0,200}?return '127\.0\.0\.1'/,
};

const strings = (s) => [...String(s).matchAll(/<string>([^<]{0,256})<\/string>/g)].map((m) => m[1]);

/** Info.plist (XML) URL schemes: [scheme]. */
export function urlSchemes(plist) {
  const out = [];
  for (const m of String(plist ?? "").matchAll(/<key>CFBundleURLSchemes<\/key>\s*<array>([\s\S]*?)<\/array>/g)) out.push(...strings(m[1]));
  return out.filter((s) => URL_SCHEME.test(s));
}

/** pbxproj: the one concrete PRODUCT_BUNDLE_IDENTIFIER, else null (none, several, or a variable). */
export function bundleIdOf(pbxproj) {
  const ids = new Set([...String(pbxproj ?? "").matchAll(/PRODUCT_BUNDLE_IDENTIFIER = "?([^";\n]+)"?;/g)].map((m) => m[1].trim()));
  const list = [...ids];
  return list.length === 1 && BUNDLE_ID.test(list[0]) ? list[0] : null;
}

/**
 * The native iOS side of an app folder. fsx: {exists(p), list(d) -> names|null, read(f) -> text|null}.
 * state: absent · pods-needed · ready · unsupported
 */
export function nativeState(dir, fsx) {
  const ios = `${dir}/ios`;
  if (!fsx.exists(ios)) return { state: "absent", ios };
  const names = fsx.list(ios) ?? [];
  const projects = names.filter((n) => n.endsWith(".xcodeproj"));
  if (projects.length !== 1 || !XC_NAME.test(projects[0].slice(0, -10))) return { state: "unsupported", ios, why: projects.length ? "several Xcode projects in ios/" : "no Xcode project in ios/" };
  const productName = projects[0].slice(0, -10);
  const project = `${ios}/${projects[0]}`;
  const schemes = (fsx.list(`${project}/xcshareddata/xcschemes`) ?? []).filter((n) => n.endsWith(".xcscheme")).map((n) => n.slice(0, -9)).filter((n) => XC_NAME.test(n));
  const scheme = schemes.includes(productName) ? productName : schemes.length === 1 ? schemes[0] : null;
  const bundleId = bundleIdOf(fsx.read(`${project}/project.pbxproj`));
  const schemesUrl = urlSchemes(fsx.read(`${ios}/${productName}/Info.plist`));
  const devScheme = schemesUrl.find((s) => s.startsWith("exp+")) ?? null;
  const base = { ios, project, productName, schemes, scheme, bundleId, urlSchemes: schemesUrl, devScheme };
  if (!fsx.exists(`${ios}/Podfile`)) return { ...base, state: "unsupported", why: "ios/ has no Podfile" };
  const workspace = names.includes(`${productName}.xcworkspace`) ? `${ios}/${productName}.xcworkspace` : null;
  const lock = fsx.read(`${ios}/Podfile.lock`), manifest = fsx.read(`${ios}/Pods/Manifest.lock`);
  const synced = Boolean(lock && manifest && lock === manifest);
  if (!workspace || !synced) return { ...base, workspace, state: "pods-needed", why: !lock ? "CocoaPods were never installed" : !synced ? "Pods are not in sync with Podfile.lock" : "no workspace" };
  if (!scheme) return { ...base, workspace, state: "unsupported", why: "no shared scheme to build (or several: none chosen)" };
  if (!bundleId) return { ...base, workspace, state: "unsupported", why: "the bundle identifier cannot be read from the Xcode project" };
  return { ...base, workspace, state: "ready" };
}

/** Prebuild: only an Expo development build, only without ios/, only Expo's local template. */
export function prebuildPlan(project, nat, { node, expoDir, cliIndex, resolveTemplateJs, localTemplate }) {
  const no = (reason, detail = null) => ({ ok: false, op: "prebuild", reason, detail });
  if (project?.runtime !== "expo-dev-client") return no("not-expo-dev-client", "prebuild is offered for Expo development builds only");
  if (nat.state !== "absent") return no("native-exists", "ios/ already exists: Herdr never runs prebuild on an existing native project");
  if (!cliIndex?.includes(MARKERS.prebuildNoInstall) || !cliIndex.includes(MARKERS.prebuildPlatform)) return no("cli-options-unverified", "--no-install / --platform not found in the installed Expo CLI");
  if (!localTemplate || !MARKERS.localTemplate.test(resolveTemplateJs ?? "")) return no("template-unverified", "Expo's local template (expo/template.tgz) was not found: Herdr does not download one");
  return { ok: true, op: "prebuild", cwd: project.dir, program: [node, `${expoDir}/bin/cli`, "prebuild", "--platform", "ios", "--no-install"],
    env: { CI: "1", EXPO_OFFLINE: "1", EXPO_NO_TELEMETRY: "1" }, creates: "ios/", network: [] };
}

/** pod install in ios/: only when the Pods are missing or out of sync. */
export function podPlan(nat, pod) {
  const no = (reason, detail = null) => ({ ok: false, op: "pods", reason, detail });
  if (nat.state !== "pods-needed") return no(nat.state === "absent" ? "native-absent" : "pods-not-needed", nat.state === "absent" ? "run prebuild first" : `native state is ${nat.state}`);
  if (!pod) return no("pod-not-found", "CocoaPods (pod) was not found: Herdr installs nothing globally");
  return { ok: true, op: "pods", cwd: nat.ios, program: [pod, "install"], env: { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", COCOAPODS_DISABLE_STATS: "true" }, network: PODS_NETWORK };
}

/** xcodebuild for one simulator, Debug, unsigned, into a private derived-data folder. */
export function buildPlan(nat, { xcodebuild, udid, derived }) {
  const no = (reason, detail = null) => ({ ok: false, op: "build", reason, detail });
  if (nat.state !== "ready") return no("native-not-ready", nat.why ?? `native state is ${nat.state}`);
  if (!UDID(udid)) return no("no-simulator", "choose a simulator first");
  if (!xcodebuild) return no("xcode-not-found", "Xcode was not found");
  return { ok: true, op: "build", cwd: nat.ios, udid, program: [xcodebuild, "-workspace", nat.workspace, "-scheme", nat.scheme, "-configuration", "Debug", "-sdk", "iphonesimulator",
    "-destination", `id=${udid}`, "-derivedDataPath", derived, "CODE_SIGNING_ALLOWED=NO", "build"], env: {}, network: [],
    artifact: `${derived}/Build/Products/Debug-iphonesimulator/${nat.productName}.app`, bundleId: nat.bundleId };
}

/** O1: the dev client asks Metro on [::1], so every URL in the manifest stays on [::1]. */
export function devClientUrl(devScheme, port) {
  if (!URL_SCHEME.test(devScheme ?? "") || !Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return `${devScheme}://expo-development-client/?url=${encodeURIComponent(`http://[::1]:${port}`)}`;
}
/** The installed Expo CLI behaves as O1 assumes (manifest host from the request; localhost -> 127.0.0.1). */
export function o1Verified({ manifestJs, urlCreatorJs }) {
  return MARKERS.manifestHostFromRequest.test(manifestJs ?? "") && MARKERS.localhostTo127.test(urlCreatorJs ?? "");
}

/** `simctl spawn <udid> launchctl list`: the app's pid, or null. */
export function appPid(out, bundleId) {
  for (const line of String(out ?? "").split("\n")) {
    const [pid, , label] = line.split("\t");
    if (label?.startsWith(`UIKitApplication:${bundleId}[`) && /^\d+$/.test(pid)) return Number(pid);
  }
  return null;
}

/** xcodebuild output: the lines worth showing when it fails (first errors), and its current step. */
export function buildDiag(line) {
  if (/(^|\s)error:\s/.test(line) || /\*\* BUILD FAILED \*\*/.test(line) || /^xcodebuild: error:/.test(line)) return "error";
  if (/^(CompileC|SwiftCompile|CompileSwift|Ld|PhaseScriptExecution|ProcessInfoPlistFile|CodeSign|CopySwiftLibs|GenerateAssetSymbols|CompileAssetCatalog|ProcessProductPackaging)\s/.test(line)) return "step";
  return null;
}

/** Files of a tree: {rel: "size:mtimeMs"}; diff of two. */
export function treeDiff(before, after) {
  const created = [], modified = [], deleted = [];
  for (const [k, v] of Object.entries(after)) if (!(k in before)) created.push(k); else if (before[k] !== v) modified.push(k);
  for (const k of Object.keys(before)) if (!(k in after)) deleted.push(k);
  return { created: created.sort(), modified: modified.sort(), deleted: deleted.sort() };
}
