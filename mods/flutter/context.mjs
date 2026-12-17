// Flutter (M4.4.1): which mobile app a development workspace is about. Read-only and deterministic:
// it reads folder listings, file types and pubspec.yaml text; it never runs project code, flutter,
// dart, pub or git, and starts nothing. Every disk access goes through `io` (see nodeIo / herdrIo),
// so the tests use real synthetic folders and the panel uses Herdr's exec.
//
// resolveContext(input, io) → {status, project, candidates, session, device, reason, diagnostics}
//
// Sources, strongest first: the last focused terminal of the space, its other terminals, the
// space's folder, what was remembered for the space; managed sessions only confirm or break ties.
// From a folder: up to the nearest pubspec.yaml (never above $HOME); an app holding the folder is
// "direct". A package, a workspace root or a git checkout leads to its repository root, which is
// scanned down, bounded, for apps. A folder with nothing above it (a collection such as ~ or
// ~/Desktop/Projects) is never scanned. Symbolic links are resolved for the sources, never followed
// while scanning. Paths are compared only after realpath.

import { parsePubspec, SKIP } from "./discover.mjs";

export const LIMITS = Object.freeze({ maxUp: 12, maxDepth: 4, maxDirs: 1500, maxCandidates: 40 });
const MOBILE = ["ios", "android"];
const OTHER = ["web", "macos", "linux", "windows"];

const parentOf = (p) => (p === "/" ? null : p.replace(/\/[^/]+\/?$/, "") || "/");
const inside = (child, dir) => child === dir || child.startsWith(dir.endsWith("/") ? dir : dir + "/");
const absolute = (p) => typeof p === "string" && p.startsWith("/") && !p.includes("\0") && !p.includes("\n");

/** What one pubspec.yaml folder is: app (runnable on a phone), other (Flutter app without iOS or
 *  Android), package, plugin, workspace (a pub/melos workspace root) or dart (no Flutter). */
async function describe(dir, io, diag) {
  const text = await io.readText(`${dir}/pubspec.yaml`);
  if (text === null) return null;
  if (text === undefined) { diag.denied.push(`${dir}/pubspec.yaml`); return null; }
  const p = parsePubspec(text);
  const names = (await io.list(dir)) ?? [];
  const melos = names.includes("melos.yaml");
  const platforms = [...MOBILE, ...OTHER].filter((x) => names.includes(x));
  let targets = [];
  if (p.flutter && names.includes("lib")) targets = ((await io.list(`${dir}/lib`)) ?? []).filter((x) => /^main[\w-]*\.dart$/.test(x)).sort((a, b) => (a === "main.dart" ? -1 : b === "main.dart" ? 1 : a.localeCompare(b))).map((x) => `lib/${x}`);
  const kind = p.workspace || melos ? (p.flutter && platforms.some((x) => MOBILE.includes(x)) && targets.length ? "app" : "workspace")
    : !p.flutter ? "dart"
    : p.plugin ? "plugin"
    : !targets.length || !platforms.length ? "package"
    : platforms.some((x) => MOBILE.includes(x)) ? "app" : "other";
  return { dir, name: p.name ?? dir.split("/").pop(), kind, platforms, targets, workspace: p.workspace || melos };
}

/** Up from `start` (inclusive) to $HOME (exclusive): the nearest project folder and the repository
 *  root above it (highest workspace root, else the nearest git checkout). */
async function climb(start, home, io, diag, limits) {
  let nearest = null, repo = null, git = null;
  let d = start;
  for (let i = 0; d && i < limits.maxUp; i++, d = parentOf(d)) {
    if (d === home || inside(home, d)) break; // never at or above $HOME
    const names = await io.list(d);
    if (names === undefined) { diag.denied.push(d); continue; }
    if (names === null) continue;
    if (names.includes("pubspec.yaml")) {
      const info = await describe(d, io, diag);
      if (info && !nearest) nearest = info;
      if (info?.workspace) repo = d; // keeps the highest
    }
    if (!git && names.includes(".git")) git = d;
  }
  return { nearest, root: repo ?? git ?? null };
}

/** Breadth-first under a repository root: pubspec.yaml folders, bounded by depth and a shared budget.
 *  Symbolic links and build/cache folders are skipped. */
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
      if (names.includes("pubspec.yaml")) { const info = await describe(dir, io, diag); if (info) found.push(info); }
      if (depth === limits.maxDepth) continue;
      for (const n of names.sort()) {
        if (n.startsWith(".") || SKIP.includes(n) || MOBILE.includes(n) || OTHER.includes(n) || n === "lib" || n === "test") continue;
        const kind = await io.kind(`${dir}/${n}`);
        if (kind === "link") { diag.links.push(`${dir}/${n}`); continue; }
        if (kind === "dir") next.push(`${dir}/${n}`);
      }
    }
    level = next;
  }
  return found;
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
 * input: {
 *   home,                                  absolute; never scanned, nor anything above it
 *   space: {id, folder} | null,            null or {ambiguous: true}: the workspace is not identified
 *   project: string | null,                a person's explicit choice (an app, or a folder to look in): it wins
 *   focusedCwd, terminalCwds: string[],    terminals of this space (most recent first)
 *   remembered: {project, device} | null,  what was chosen for this space
 *   sessions: [{session, project, device, deviceName, alive, phase}],  flutterctl list
 *   device: string | null,                 a device already chosen in the panel
 *   devices: [{id, platform}] | null,      devices available now (null: not known)
 *   limits }
 */
export async function resolveContext(input, io) {
  const t0 = Date.now();
  const limits = { ...LIMITS, ...(input?.limits ?? {}) };
  const diag = { sources: [], denied: [], links: [], missing: [], truncated: false, dirs: 0, ms: 0, identity: "ok" };
  const budget = { dirs: 0 };
  const home = absolute(input?.home) ? ((await io.realpath(input.home)) ?? input.home) : null;
  const identified = Boolean(input?.space?.id) && !input.space.ambiguous;
  if (!identified) diag.identity = input?.space?.ambiguous ? "ambiguous" : "missing";

  const sources = [];
  if (input?.project) sources.push({ source: "chosen", path: input.project });
  if (input?.focusedCwd) sources.push({ source: "focused", path: input.focusedCwd });
  for (const p of input?.terminalCwds ?? []) sources.push({ source: "terminal", path: p });
  if (input?.space?.folder) sources.push({ source: "space", path: input.space.folder });
  const remembered = identified ? input?.remembered ?? null : null;

  const apps = new Map(); // canonical dir → candidate
  const add = (info, via) => {
    if (info.kind !== "app") return;
    const c = apps.get(info.dir) ?? { ...info, via: [], holds: [] };
    if (!c.via.includes(via)) c.via.push(via);
    apps.set(info.dir, c);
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
    if (!home || real === home || inside(home, real)) { entry.result = "collection"; continue; } // $HOME or above
    const { nearest, root } = await climb(real, home, io, diag, limits);
    if (nearest?.kind === "app") {
      const c = add(nearest, s.source);
      c.holds.push(s.source);
      entry.result = "app"; entry.project = nearest.dir;
    } else if (nearest) entry.result = nearest.kind; // package, plugin, workspace, other, dart
    const scanRoot = root ?? (nearest && nearest.kind !== "app" ? nearest.dir : null);
    if (scanRoot) {
      entry.root = scanRoot;
      if (!roots.has(scanRoot)) {
        roots.add(scanRoot);
        for (const info of await scan(scanRoot, io, diag, limits, budget)) add(info, s.source);
      }
      if (!entry.result) entry.result = "repository";
    } else if (!nearest) entry.result = "collection"; // nothing above: never scanned
  }

  // The remembered project: kept only if it still is an app.
  let rememberedDir = null;
  if (remembered?.project && absolute(remembered.project)) {
    const real = await io.realpath(remembered.project);
    const info = real && (await describe(real, io, diag));
    if (info?.kind === "app") { rememberedDir = real; add(info, "remembered"); }
    else diag.missing.push(remembered.project), diag.sources.push({ source: "remembered", path: remembered.project, canonical: real ?? null, result: real ? "not-an-app" : "missing" });
  }

  // Managed sessions, canonical; only live ones count. Unknown liveness (a sandbox) never counts.
  const sessions = [];
  for (const s of input?.sessions ?? []) {
    if (!s || s.alive !== true || !absolute(s.project)) continue;
    const real = await io.realpath(s.project);
    if (!real) { diag.sources.push({ source: "session", path: s.project, session: s.session, result: "stale" }); continue; }
    sessions.push({ ...s, project: real });
  }

  let cands = [...apps.values()];
  const ses = (c) => sessions.some((s) => s.project === c.dir);
  const rank = (c) => [c.holds.includes("chosen") ? 0 : 1, c.holds.includes("focused") ? 0 : 1, c.holds.length ? 0 : 1, ses(c) ? 0 : 1, c.dir === rememberedDir ? 0 : 1, c.dir.split("/").length];
  cands.sort((a, b) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return a.dir.localeCompare(b.dir); });
  if (cands.length > limits.maxCandidates) { cands = cands.slice(0, limits.maxCandidates); diag.truncated = true; }
  label(cands);

  // Selection: only when one answer is clearly right.
  let project = null, reason;
  const chosen = cands.find((c) => c.holds.includes("chosen"));
  const focused = cands.find((c) => c.holds.includes("focused"));
  const held = cands.filter((c) => c.holds.length);
  const withSession = cands.filter(ses);
  const chosenFolder = !chosen && diag.sources.find((x) => x.source === "chosen" && x.root);
  const inChosen = chosenFolder ? cands.filter((c) => c.via.includes("chosen")) : [];
  if (chosen) { project = chosen; reason = "chosen"; }
  else if (chosenFolder && inChosen.length === 1) { project = inChosen[0]; reason = "chosen-folder"; }
  else if (chosenFolder && inChosen.length > 1) { cands = inChosen; reason = "chosen-folder-several"; }
  else if (focused) { project = focused; reason = "focused-terminal-in-app"; }
  else if (held.length === 1) { project = held[0]; reason = held[0].holds.some((x) => x !== "space") ? "terminals-in-app" : "space-in-app"; }
  else if (held.length > 1) reason = "terminals-disagree";
  else if (cands.length === 1) { project = cands[0]; reason = "single-candidate"; }
  else if (!cands.length) reason = diag.sources.some((s) => s.result === "collection") ? "collection-not-scanned" : diag.sources.length ? "no-app-found" : "no-sources";
  else if (withSession.length === 1) { project = withSession[0]; reason = "managed-session"; }
  else if (rememberedDir && cands.some((c) => c.dir === rememberedDir)) { project = cands.find((c) => c.dir === rememberedDir); reason = "remembered"; }
  else reason = "several-candidates";

  // Session and device, for the selected project only.
  let session = { status: "none", match: null, options: [] };
  if (project) {
    const mine = sessions.filter((s) => s.project === project.dir);
    const pick = input?.device ? mine.filter((s) => s.device === input.device) : mine;
    if (pick.length === 1) session = { status: "attach", match: pick[0], options: [] };
    else if (pick.length > 1) session = { status: "choose", match: null, options: pick };
    else if (mine.length) session = { status: "other-device", match: null, options: mine };
    const unrelated = sessions.filter((s) => s.project !== project.dir);
    if (unrelated.length) diag.unrelatedSessions = unrelated.map((s) => ({ session: s.session, project: s.project, device: s.device }));
  }
  let device = { id: null, source: null };
  const present = (id) => !input?.devices || input.devices.some((d) => d.id === id);
  const fits = (d) => !project || (d.platform === "ios" ? project.platforms.includes("ios") : d.platform === "android" ? project.platforms.includes("android") : false);
  // The device remembered for this space and app, if any. When it is not ready, the only compatible
  // device ready is proposed instead (source "only-device", `instead` naming the remembered one); with
  // several, none is (source "remembered-absent"): a person chooses. Proposing never starts anything,
  // and the remembered device is not replaced: it is proposed again when it is back.
  const rememberedHere = project && remembered?.device && rememberedDir === project.dir ? remembered.device : null;
  if (session.status === "attach") device = { id: session.match.device, source: "session" };
  else if (input?.device && present(input.device)) device = { id: input.device, source: "chosen" };
  else if (rememberedHere && present(rememberedHere)) device = { id: rememberedHere, source: "remembered" };
  else if (project) {
    const ok = input?.devices ? input.devices.filter(fits) : [];
    if (ok.length === 1) device = { id: ok[0].id, source: "only-device", ...(rememberedHere ? { instead: rememberedHere } : {}) };
    else if (rememberedHere) device = { id: null, source: "remembered-absent", instead: rememberedHere, compatible: ok.length };
  }

  diag.dirs = budget.dirs; diag.ms = Date.now() - t0;
  const status = project ? "selected" : cands.length ? "choose" : "none";
  const out = (c) => c && { dir: c.dir, name: c.name, label: c.label, platforms: c.platforms, targets: c.targets, via: c.via, holds: c.holds, session: ses(c) };
  return { status, reason, project: out(project), candidates: cands.map(out), session: { status: session.status, match: session.match, options: session.options }, device, diagnostics: diag };
}

// --- io adapters -------------------------------------------------------------------------------------
// io.realpath(p) → canonical path | null (missing, loop, denied)
// io.list(dir)   → names | null (missing / not a folder) | undefined (permission denied)
// io.readText(f) → text | null (missing) | undefined (permission denied)
// io.kind(p)     → "dir" | "file" | "link" | null      (without following a link)

/** Node's fs (tests, command-line tools). */
export function nodeIo(fs) {
  const denied = (e) => e?.code === "EACCES" || e?.code === "EPERM";
  return {
    realpath: (p) => fs.realpath(p).catch(() => null),
    list: (d) => fs.readdir(d).catch((e) => (denied(e) ? undefined : null)),
    readText: (f) => fs.readFile(f, "utf8").catch((e) => (denied(e) ? undefined : null)),
    kind: (p) => fs.lstat(p).then((s) => (s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "file")).catch(() => null),
  };
}

/** Herdr's host (the panel): system tools by absolute path, no shell, short timeouts. */
export function herdrIo({ exec, readTextFile }) {
  const run = (cmd, args) => exec(cmd, args, { timeout: 3000 }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  const deniedText = (r) => /Permission denied|Operation not permitted/i.test(r.stderr ?? "");
  return {
    realpath: async (p) => { const r = await run("/bin/realpath", [p]); const out = (r.stdout ?? "").trim(); return r.code === 0 && out.startsWith("/") && !out.includes("\n") ? out : null; },
    list: async (d) => { const r = await run("/bin/ls", ["-1A", d]); if (r.code !== 0) return deniedText(r) ? undefined : null; return (r.stdout ?? "").split("\n").filter(Boolean); },
    readText: async (f) => { const r = await run("/bin/test", ["-r", f]); if (r.code !== 0) { const e = await run("/bin/test", ["-e", f]); return e.code === 0 ? undefined : null; } return readTextFile(f).catch(() => null); },
    kind: async (p) => { const r = await run("/usr/bin/stat", ["-f", "%HT", p]); const t = (r.stdout ?? "").trim(); return r.code !== 0 ? null : t === "Symbolic Link" ? "link" : t === "Directory" ? "dir" : "file"; },
  };
}
