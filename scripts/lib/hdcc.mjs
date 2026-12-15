#!/usr/bin/env node
// herdr-developer-command-center installer core: plan, install, update, rollback, verify.
// Used by scripts/install.sh, update.sh and rollback.sh; plain Node, no dependencies, no network, no sudo.
//
// Ownership: every file the installer writes is recorded in a manifest (path, sha256, component, whether
// something was there before and where its backup is). Only those files are ever changed again, restored
// or removed, and only while they still hold exactly what the installer wrote: a file someone changed
// since is reported and left alone. Nothing outside the target Herdr folder and the chosen skills folders
// is written, apart from the installer's own state folder.
//
// State: <state>/<key>/manifest.json and <state>/<key>/transactions/<id>/ (backups and the log of one
// run), where <state> is $XDG_STATE_HOME/herdr-developer-command-center (or ~/.local/state/...) and <key>
// identifies the target folder. A dry run writes nothing at all, not even the state folder.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const SKIP = new Set(["gpui-kit.d.ts", "jsconfig.json", ".DS_Store"]);   // Herdr writes the first two itself
const FILE_MODE = 0o600, DIR_MODE = 0o700;

// --- small helpers ------------------------------------------------------------------------------------
export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const hashFile = (p) => { try { return sha256(readFileSync(p)); } catch { return null; } };
const readJson = (p, dflt = null) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; } };
function writeAtomic(p, data, mode = FILE_MODE) {
  const t = `${p}.hdcc-tmp-${process.pid}`;
  writeFileSync(t, data, { mode });
  chmodSync(t, mode);
  renameSync(t, p);
}
const isDir = (p) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
const exists = (p) => { try { lstatSync(p); return true; } catch { return false; } };
function walk(dir, base = dir) {
  const out = [];
  for (const n of readdirSync(dir).sort()) {
    if (SKIP.has(n)) continue;
    const p = path.join(dir, n), st = lstatSync(p);
    if (st.isSymbolicLink()) throw new Error(`refusing a symbolic link in the repository: ${path.relative(REPO, p)}`);
    if (st.isDirectory()) out.push(...walk(p, base));
    else if (!n.endsWith(".test.mjs")) out.push(path.relative(base, p));
  }
  return out;
}
/** A symbolic link anywhere from root (excluded) down to dest: the installer never writes through one. */
function linkedAncestor(root, dest) {
  const rel = path.relative(root, dest);
  if (rel.startsWith("..")) return true;
  let p = root;
  for (const part of rel.split(path.sep)) { p = path.join(p, part); try { if (lstatSync(p).isSymbolicLink()) return true; } catch { return false; } }
  return false;
}
const tilde = (p) => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);

// --- versions -------------------------------------------------------------------------------------------
export function components() { return readJson(path.join(REPO, "components.json")); }
/** Herdr's version: the herdr-app CLI, else the app bundle; null when neither answers. */
export function herdrVersion() {
  for (const cli of [process.env.HERDR_APP_CLI, path.join(homedir(), ".local/bin/herdr-app"), "/Applications/Herdr.app/Contents/MacOS/herdr-app"].filter(Boolean)) {
    try { const m = /(\d+\.\d+\.\d+)/.exec(execFileSync(cli, ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] })); if (m) return m[1]; } catch { /* next */ }
  }
  try { const m = /(\d+\.\d+\.\d+)/.exec(execFileSync("/usr/bin/defaults", ["read", "/Applications/Herdr.app/Contents/Info.plist", "CFBundleShortVersionString"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] })); if (m) return m[1]; } catch { /* none */ }
  return null;
}
export function repoVersion() {
  const v = components().version;
  try { const sha = execFileSync("git", ["-C", REPO, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); return `${v}+${sha}`; } catch { return v; }
}

// --- layout: blocks of mods that are not installed are left out -----------------------------------------
export function stripMods(node, missing) {
  if (Array.isArray(node)) return node.map((n) => stripMods(n, missing)).filter((n) => n !== null);
  if (!node || typeof node !== "object") return node;
  if (node.content && typeof node.content === "object" && missing.has(node.content.mod)) return null;
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = k === "children" ? stripMods(v, missing) : v;
  if (Array.isArray(out.children) && out.children.length === 0 && ["row", "column", "stack"].includes(out.type)) return null;
  return out;
}
export function layoutMods(node, acc = new Set()) {
  if (Array.isArray(node)) { node.forEach((n) => layoutMods(n, acc)); return acc; }
  if (node && typeof node === "object") { if (typeof node.content?.mod === "string") acc.add(node.content.mod); Object.values(node).forEach((v) => layoutMods(v, acc)); }
  return acc;
}

// --- keys: added, never overwritten -----------------------------------------------------------------------
/** Merge `ours` into `theirs` (keys.json). Returns {merged, added:[[ctx,key,cmd]], conflicts:[[ctx,key,theirs,ours]]}. */
export function mergeKeys(theirs, ours) {
  const merged = JSON.parse(JSON.stringify(theirs ?? {}));
  const added = [], conflicts = [];
  for (const [ctx, binds] of Object.entries(ours)) {
    merged[ctx] ??= {};
    for (const [key, cmd] of Object.entries(binds)) {
      const cur = merged[ctx][key];
      if (cur === undefined) { merged[ctx][key] = cmd; added.push([ctx, key, cmd]); }
      else if (cur !== cmd) conflicts.push([ctx, key, cur, cmd]);
    }
  }
  return { merged, added, conflicts };
}
export function unmergeKeys(theirs, added) {
  const out = JSON.parse(JSON.stringify(theirs ?? {})), kept = [];
  for (const [ctx, key, cmd] of added) {
    if (out[ctx]?.[key] === cmd) { delete out[ctx][key]; if (!Object.keys(out[ctx]).length) delete out[ctx]; }
    else kept.push([ctx, key, cmd]);
  }
  return { keys: out, kept };
}

// --- options ----------------------------------------------------------------------------------------------
export function parseArgs(argv) {
  const o = { dryRun: false, components: null, skillsDirs: [], adopt: false, force: false, allowUntestedHerdr: false, herdrVersion: null, yes: false, all: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => { const x = argv[++i]; if (x === undefined || x.startsWith("--")) throw new Error(`${a} needs a value`); return x; };
    switch (a) {
      case "--dry-run": o.dryRun = true; break;
      case "--target": o.target = path.resolve(v()); break;
      case "--state-dir": o.stateDir = path.resolve(v()); break;
      case "--components": o.components = v().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--skills-dir": o.skillsDirs.push(path.resolve(v())); break;
      case "--no-skills-default": o.noSkillsDefault = true; break;
      case "--adopt": o.adopt = true; break;
      case "--force": o.force = true; break;
      case "--allow-untested-herdr": o.allowUntestedHerdr = true; break;
      case "--herdr-version": o.herdrVersion = v(); break;
      case "--all": o.all = true; break;
      case "--json": o.json = true; break;
      case "--config": o.config = path.resolve(v()); break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

/** Everything the installer needs to know about this machine and run, checked. */
export function context(o, { mode }) {
  const comps = components();
  const local = readJson(o.config ?? path.join(REPO, "config/hdcc.local.json"), {}) ?? {};
  const target = o.target ?? (local.herdrHome ? path.resolve(local.herdrHome.replace(/^~(?=\/)/, homedir())) : null) ?? process.env.HERDR_APP_HOME ?? path.join(homedir(), ".config/herdr-app");
  const isolated = Boolean(o.target);
  const errors = [], warnings = [];
  const major = Number(process.versions.node.split(".")[0]);
  if (major < comps.node.min) errors.push(`Node.js ${comps.node.min} or newer is required (this is ${process.versions.node})`);
  if (process.platform !== "darwin") errors.push("macOS is required");
  if (process.getuid?.() === 0) errors.push("do not run the installer as root (no sudo)");
  const herdr = o.herdrVersion ?? herdrVersion();
  if (!herdr) (isolated ? warnings : errors).push("Herdr was not found (install Herdr and open it once)");
  else if (!comps.herdr.tested.includes(herdr)) (o.allowUntestedHerdr ? warnings : errors).push(`Herdr ${herdr} is not a tested version (tested: ${comps.herdr.tested.join(", ")})${o.allowUntestedHerdr ? "" : "; use --allow-untested-herdr to continue anyway"}`);
  if (!isolated && !isDir(path.join(target, "mods"))) errors.push(`${tilde(target)}/mods does not exist: open Herdr once before installing`);
  const all = Object.keys(comps.components);
  const chosen = o.components ?? local.components ?? all;
  for (const c of chosen) if (!all.includes(c)) errors.push(`unknown component "${c}" (known: ${all.join(", ")})`);
  for (const c of chosen) for (const r of comps.components[c]?.requires ?? []) if (!chosen.includes(r)) errors.push(`component "${c}" requires "${r}"`);
  for (const c of chosen) for (const r of comps.components[c]?.recommends ?? []) if (!chosen.includes(r)) warnings.push(`component "${c}" works best with "${r}"`);
  const stateRoot = o.stateDir ?? path.join(process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local/state"), "herdr-developer-command-center");
  const key = createHash("sha256").update(path.resolve(target)).digest("hex").slice(0, 12);
  let skillsDirs = o.skillsDirs.length ? o.skillsDirs : (local.skillsDirs ?? []).map((d) => path.resolve(d.replace(/^~(?=\/)/, homedir())));
  let skillshare = false;
  if (!skillsDirs.length && !o.noSkillsDefault && !isolated) {
    const ss = path.join(homedir(), ".config/skillshare/skills");
    if (isDir(ss)) { skillsDirs = [ss]; skillshare = true; }
    else skillsDirs = [path.join(homedir(), ".claude/skills"), path.join(homedir(), ".agents/skills")];
  }
  if (chosen.includes("skills") && !skillsDirs.length) warnings.push("no skills folder: the skills component installs nothing (use --skills-dir)");
  return { comps, target, isolated, herdr, errors, warnings, chosen, stateDir: path.join(stateRoot, key), skillsDirs, skillshare, o, mode };
}

// --- the plan ---------------------------------------------------------------------------------------------
/** What the chosen components put where: [{dest, data|src, component, kind}] plus keys and config work. */
export function desired(cx) {
  const { comps, target, chosen } = cx;
  const files = [], keys = [], configs = [];
  const installedMods = new Set(isDir(path.join(target, "mods")) ? readdirSync(path.join(target, "mods")) : []);
  const ourMods = new Set(chosen.flatMap((c) => comps.components[c].mods ?? []));
  for (const c of chosen) {
    const def = comps.components[c];
    for (const m of def.mods ?? []) for (const rel of walk(path.join(REPO, "mods", m))) files.push({ root: target, dest: path.join(target, "mods", m, rel), src: path.join(REPO, "mods", m, rel), component: c, kind: "mod" });
    for (const l of def.layouts ?? []) {
      const layout = readJson(path.join(REPO, "layouts", `${l}.json`));
      const missing = new Set([...layoutMods(layout)].filter((m) => (def.optionalMods ?? []).includes(m) && !ourMods.has(m) && !installedMods.has(m)));
      const data = `${JSON.stringify(missing.size ? stripMods(layout, missing) : layout, null, 2)}\n`;
      files.push({ root: target, dest: path.join(target, "layouts", `${l}.json`), data: Buffer.from(data), component: c, kind: "layout", note: missing.size ? `without ${[...missing].join(", ")} (not installed)` : null });
    }
    for (const s of def.skills ?? []) for (const dir of cx.skillsDirs) for (const rel of walk(path.join(REPO, "skills", s))) files.push({ root: dir, dest: path.join(dir, s, rel), src: path.join(REPO, "skills", s, rel), component: c, kind: "skill" });
    if (def.keys) keys.push({ component: c, ours: readJson(path.join(REPO, def.keys)) });
    for (const k of def.configs ?? []) configs.push({ component: c, src: path.join(REPO, k.example), dest: path.join(target, k.target) });
  }
  return { files, keys, configs };
}

/** Each desired file against the disk and the manifest: create · same · update · modified · foreign. */
export function plan(cx) {
  const man = readJson(path.join(cx.stateDir, "manifest.json"), { v: 1, files: {}, keys: [], configs: {} });
  const want = desired(cx);
  const actions = [];
  for (const f of want.files) {
    const data = f.data ?? readFileSync(f.src), h = sha256(data), cur = hashFile(f.dest), owned = man.files[f.dest];
    let action;
    if (linkedAncestor(f.root, f.dest)) action = "linked";
    else if (cur === null) action = exists(f.dest) ? "foreign" : "create";
    else if (cur === h) action = owned ? "same" : "same-unowned";
    else if (owned && cur === owned.sha256) action = "update";
    else if (owned) action = "modified";
    else action = "foreign";
    actions.push({ ...f, data, sha256: h, current: cur, action, owned: Boolean(owned) });
  }
  // Files owned by an earlier install that this version no longer has (an update removes them, unless changed).
  const wanted = new Set(want.files.map((f) => f.dest));
  const stale = Object.entries(man.files).filter(([p, e]) => !wanted.has(p) && cx.chosen.includes(e.component)).map(([p, e]) => ({ dest: p, ...e, action: hashFile(p) === e.sha256 ? "remove" : hashFile(p) === null ? "gone" : "modified-stale" }));
  // Keys: merged into keys.json, never overwritten.
  const keysFile = path.join(cx.target, "keys.json");
  const theirs = readJson(keysFile, null);
  const keyWork = want.keys.map((k) => ({ ...k, ...mergeKeys(theirs ?? {}, k.ours) }));
  const keysMissing = theirs === null && want.keys.length > 0;
  // Machine-local configuration: created from the example only when absent, never overwritten.
  const configs = want.configs.map((c) => ({ ...c, action: exists(c.dest) ? "keep" : "create" }));
  return { man, actions, stale, keysFile, keyWork, keysMissing, configs };
}

export function summarize(cx, p) {
  const count = (a) => p.actions.filter((x) => x.action === a).length;
  const lines = [];
  lines.push(`Target:     ${tilde(cx.target)}${cx.isolated ? " (isolated target)" : ""}`);
  lines.push(`Herdr:      ${cx.herdr ?? "not found"}   Node: ${process.versions.node}   Components: ${cx.chosen.join(", ")}`);
  if (cx.skillsDirs.length && cx.chosen.includes("skills")) lines.push(`Skills to:  ${cx.skillsDirs.map(tilde).join(", ")}${cx.skillshare ? " (skillshare source: run `skillshare sync` afterwards)" : ""}`);
  lines.push(`Files:      ${count("create")} new · ${count("update")} updated · ${count("same") + count("same-unowned")} unchanged · ${count("modified")} changed locally · ${count("foreign")} not ours`);
  for (const a of p.actions.filter((x) => x.note)) lines.push(`Layout:     ${tilde(a.dest)} ${a.note}`);
  for (const a of p.actions.filter((x) => x.action === "modified")) lines.push(`  changed since installed (kept unless --force): ${tilde(a.dest)}`);
  for (const a of p.actions.filter((x) => x.action === "foreign")) lines.push(`  exists and is not ours (kept unless --adopt): ${tilde(a.dest)}`);
  for (const s of p.stale) lines.push(`  no longer shipped: ${tilde(s.dest)} → ${s.action === "remove" ? "removed" : s.action === "gone" ? "already gone" : "changed locally, kept"}`);
  for (const k of p.keyWork) {
    lines.push(`Shortcuts:  ${k.added.length} to add, ${k.conflicts.length} conflicting (${k.component})`);
    for (const [ctx, key, theirs, ours] of k.conflicts) lines.push(`  conflict in "${ctx}": ${key} is "${theirs}", ours would be "${ours}" → kept yours`);
  }
  if (p.keysMissing) lines.push("Shortcuts:  keys.json does not exist yet: open Herdr once, then run install again to add the editor shortcuts");
  for (const c of p.configs) lines.push(`Config:     ${tilde(c.dest)} → ${c.action === "create" ? "created from the example" : "kept as it is"}`);
  return lines;
}

// --- running a plan -----------------------------------------------------------------------------------------
function blockers(cx, p) {
  const b = [];
  if (p.actions.some((a) => a.action === "modified") && !cx.o.force) b.push("some installed files were changed since they were installed: review them, then use --force to replace them (they are backed up first)");
  if (p.actions.some((a) => a.action === "foreign") && !cx.o.adopt) b.push("some files exist and were not installed by this installer: use --adopt to back them up and replace them");
  const linked = [...new Set(p.actions.filter((a) => a.action === "linked").map((a) => tilde(path.dirname(a.dest))))];
  if (linked.length) b.push(`a destination is reached through a symbolic link (another tool, such as skillshare, manages it): ${linked.slice(0, 3).join(", ")}; nothing is written through links`);
  if (p.actions.some((a) => a.action === "foreign" && exists(a.dest) && !lstatSync(a.dest).isFile())) b.push("a destination exists and is not a regular file (a folder or a link): nothing is replaced");
  return b;
}

export function run(cx) {
  if (cx.errors.length) return { lines: [], plan: null, written: [], transaction: null, verified: null, blocked: cx.errors };
  const p = plan(cx);
  const out = { lines: summarize(cx, p), plan: p, written: [], transaction: null, verified: null, blocked: [] };
  if (cx.errors.length) { out.blocked = cx.errors; return out; }
  out.blocked = blockers(cx, p);
  if (out.blocked.length) return out;
  if (cx.mode === "update" && !Object.keys(p.man.files).length) { out.blocked = ["nothing was installed in this target yet: use install.sh"]; return out; }
  const writes = p.actions.filter((a) => a.action === "create" || a.action === "update" || (a.action === "modified" && cx.o.force) || (a.action === "foreign" && cx.o.adopt) || a.action === "same-unowned");
  const removes = p.stale.filter((s) => s.action === "remove");
  const keyAdds = p.keyWork.filter((k) => k.added.length && !p.keysMissing);
  const configs = p.configs.filter((c) => c.action === "create");
  if (cx.o.dryRun) { out.lines.push("Dry run: nothing was written."); return out; }
  if (!writes.length && !removes.length && !keyAdds.length && !configs.length) { out.lines.push("Nothing to do: everything is installed and unchanged."); return out; }

  // One transaction: its backups first, then the writes, then the manifest.
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
  const tdir = path.join(cx.stateDir, "transactions", id), bdir = path.join(tdir, "backup");
  mkdirSync(bdir, { recursive: true, mode: DIR_MODE });
  for (const d of [path.dirname(cx.stateDir), cx.stateDir, path.join(cx.stateDir, "transactions"), tdir, bdir]) { try { chmodSync(d, DIR_MODE); } catch { /* not ours */ } }
  const log = { v: 1, id, mode: cx.mode, at: Date.now(), repoVersion: repoVersion(), herdr: cx.herdr, target: cx.target, components: cx.chosen, files: [], removed: [], keys: null, configs: [], dirs: [] };
  const backup = (p) => { const b = path.join(bdir, `${log.files.length + log.removed.length}-${path.basename(p)}`); copyFileSync(p, b); chmodSync(b, FILE_MODE); return b; };
  const mkdirs = (dir) => {
    const made = [];
    let d = dir;
    while (!exists(d)) { made.unshift(d); d = path.dirname(d); }
    for (const m of made) { mkdirSync(m, { mode: DIR_MODE }); log.dirs.push(m); }
  };
  const man = p.man;
  try {
    for (const a of writes) {
      const before = exists(a.dest) ? { sha256: a.current, backup: a.action === "same-unowned" ? null : backup(a.dest) } : null;
      mkdirs(path.dirname(a.dest));
      if (a.action !== "same-unowned") writeAtomic(a.dest, a.data);
      log.files.push({ dest: a.dest, sha256: a.sha256, component: a.component, kind: a.kind, before, action: a.action });
      // A file that was there before keeps its pre-install backup across later updates: rollback --all restores it.
      const prev = man.files[a.dest];
      man.files[a.dest] = { sha256: a.sha256, component: a.component, kind: a.kind, firstBefore: prev ? prev.firstBefore : before, tx: id };
    }
    for (const s of removes) { log.removed.push({ dest: s.dest, sha256: s.sha256, component: s.component, backup: backup(s.dest), entry: man.files[s.dest] }); rmSync(s.dest); delete man.files[s.dest]; }
    if (keyAdds.length) {
      const theirs = readJson(p.keysFile, {});
      let merged = theirs; const added = [];
      for (const k of keyAdds) { const r = mergeKeys(merged, k.ours); merged = r.merged; added.push(...r.added.map((x) => [...x, k.component])); }
      log.keys = { file: p.keysFile, backup: backup(p.keysFile), added };
      writeAtomic(p.keysFile, `${JSON.stringify(merged, null, 2)}\n`, statSync(p.keysFile).mode & 0o777);
      log.keys.after = hashFile(p.keysFile);
      man.keys = [...(man.keys ?? []), ...added];
    }
    for (const c of configs) {
      mkdirs(path.dirname(c.dest));
      writeAtomic(c.dest, readFileSync(c.src));
      log.configs.push({ dest: c.dest, sha256: hashFile(c.dest), component: c.component });
      man.configs = { ...(man.configs ?? {}), [c.dest]: { sha256: hashFile(c.dest), component: c.component, tx: id } };
    }
  } finally {
    writeAtomic(path.join(tdir, "transaction.json"), JSON.stringify(log, null, 1));
    man.transactions = [...(man.transactions ?? []), id];
    man.repoVersion = log.repoVersion; man.herdr = cx.herdr; man.at = Date.now();
    writeAtomic(path.join(cx.stateDir, "manifest.json"), JSON.stringify(man, null, 1));
  }
  out.transaction = id;
  out.written = log.files.map((f) => f.dest);
  out.verified = verify(cx, man);
  out.lines.push(`Transaction ${id}: ${log.files.length} files written, ${log.removed.length} removed${log.keys ? `, ${log.keys.added.length} shortcuts added` : ""}${log.configs.length ? `, ${log.configs.length} config files created` : ""}.`);
  out.lines.push(out.verified.bad.length ? `Integrity: ${out.verified.bad.length} file(s) differ from what was written!` : `Integrity: ${out.verified.ok} installed files verified (sha256).`);
  if (cx.skillshare && log.files.some((f) => f.kind === "skill")) out.lines.push("Skills were added to skillshare's source folder: run `skillshare sync` to link them for your agents.");
  return out;
}

/** Every file the manifest owns still has the sha256 it was installed with. */
export function verify(cx, man = readJson(path.join(cx.stateDir, "manifest.json"), { files: {} })) {
  const bad = [];
  let ok = 0;
  for (const [p, e] of Object.entries(man.files ?? {})) { const h = hashFile(p); if (h === e.sha256) ok++; else bad.push({ path: p, expected: e.sha256, actual: h }); }
  return { ok, bad };
}

// --- rollback ----------------------------------------------------------------------------------------------
/** Undo the latest transaction (or all of them, newest first). Only files still as the installer left them. */
export function rollback(cx) {
  const manPath = path.join(cx.stateDir, "manifest.json");
  const man = readJson(manPath, null);
  const lines = [];
  if (!man?.transactions?.length) return { lines: ["Nothing to roll back: no installation by this installer in this target."], kept: [] };
  const ids = cx.o.all ? [...man.transactions].reverse() : [man.transactions.at(-1)];
  const kept = [];
  for (const id of ids) {
    const tdir = path.join(cx.stateDir, "transactions", id);
    const log = readJson(path.join(tdir, "transaction.json"));
    if (!log) { lines.push(`Transaction ${id}: its record is missing; stopped.`); break; }
    let restored = 0, removed = 0;
    const act = (fn) => { if (!cx.o.dryRun) fn(); };
    for (const f of [...log.files].reverse()) {
      const cur = hashFile(f.dest);
      if (cur !== f.sha256) { if (cur !== null || f.before) { kept.push(f.dest); lines.push(`  kept (changed since installed): ${tilde(f.dest)}`); } continue; }
      if (f.before?.backup) { act(() => writeAtomic(f.dest, readFileSync(f.before.backup), FILE_MODE)); restored++; }
      else if (f.before && !f.before.backup) { /* identical file adopted: it stays */ }
      else { act(() => rmSync(f.dest, { force: true })); removed++; }
      act(() => {
        const prior = findPrior(cx, man, f.dest, id);
        if (prior) man.files[f.dest] = prior; else delete man.files[f.dest];
      });
    }
    for (const r of log.removed ?? []) { if (!exists(r.dest)) { act(() => { mkdirSync(path.dirname(r.dest), { recursive: true, mode: DIR_MODE }); writeAtomic(r.dest, readFileSync(r.backup)); man.files[r.dest] = r.entry; }); restored++; } }
    if (log.keys) {
      const theirs = readJson(log.keys.file, null);
      if (theirs && log.keys.after && hashFile(log.keys.file) === log.keys.after) {
        // Untouched since: the original comes back byte for byte.
        act(() => { writeAtomic(log.keys.file, readFileSync(log.keys.backup), statSync(log.keys.file).mode & 0o777); man.keys = (man.keys ?? []).filter((x) => !log.keys.added.some((y) => y[0] === x[0] && y[1] === x[1] && y[2] === x[2])); });
      } else if (theirs) {
        const { keys, kept: kk } = unmergeKeys(theirs, log.keys.added.map(([c, k, cmd]) => [c, k, cmd]));
        for (const [c, k] of kk) lines.push(`  shortcut kept (changed since installed): "${c}" ${k}`);
        act(() => { writeAtomic(log.keys.file, `${JSON.stringify(keys, null, 2)}\n`, statSync(log.keys.file).mode & 0o777); man.keys = (man.keys ?? []).filter((x) => !log.keys.added.some((y) => y[0] === x[0] && y[1] === x[1] && y[2] === x[2])); });
      }
    }
    for (const c of log.configs ?? []) {
      if (hashFile(c.dest) === c.sha256) { act(() => { rmSync(c.dest, { force: true }); delete man.configs?.[c.dest]; }); removed++; }
      else lines.push(`  kept your configuration (changed since created): ${tilde(c.dest)}`);
    }
    for (const d of [...(log.dirs ?? [])].reverse()) act(() => { try { rmdirSync(d); } catch { /* not empty: something else is there */ } });
    act(() => { man.transactions = man.transactions.filter((x) => x !== id); writeAtomic(manPath, JSON.stringify(man, null, 1)); });
    lines.push(`Transaction ${id}: ${restored} restored, ${removed} removed${cx.o.dryRun ? " (dry run: nothing changed)" : ""}.`);
  }
  return { lines, kept };
}
/** The manifest entry a file had before transaction `id` (from the newest earlier transaction that wrote it). */
function findPrior(cx, man, dest, id) {
  const ids = man.transactions.slice(0, man.transactions.indexOf(id));
  for (const t of [...ids].reverse()) {
    const log = readJson(path.join(cx.stateDir, "transactions", t, "transaction.json"));
    const f = log?.files.find((x) => x.dest === dest);
    if (f) return { sha256: f.sha256, component: f.component, kind: f.kind, firstBefore: f.before, tx: t };
  }
  return null;
}

// --- main ----------------------------------------------------------------------------------------------------
const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname);
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  let o;
  try { o = parseArgs(rest); } catch (e) { console.error(`error: ${e.message}`); process.exit(64); }
  const mode = cmd === "update" ? "update" : cmd === "rollback" ? "rollback" : cmd === "verify" ? "verify" : "install";
  if (!["install", "update", "rollback", "verify", "plan"].includes(cmd)) { console.error("usage: hdcc.mjs install|update|rollback|verify|plan [options]"); process.exit(64); }
  const cx = context(o, { mode });
  if (cmd === "plan") o.dryRun = true;
  for (const w of cx.warnings) console.log(`warning: ${w}`);
  if (cmd === "rollback") {
    const r = rollback(cx);
    for (const l of r.lines) console.log(l);
    process.exit(r.kept.length ? 3 : 0);
  }
  if (cmd === "verify") {
    const r = verify(cx);
    console.log(r.bad.length ? `${r.bad.length} installed file(s) differ:\n${r.bad.map((b) => `  ${tilde(b.path)}`).join("\n")}` : `${r.ok} installed files verified (sha256).`);
    process.exit(r.bad.length ? 1 : 0);
  }
  const r = run(cx);
  for (const l of r.lines) console.log(l);
  if (r.blocked.length) { for (const b of r.blocked) console.error(`error: ${b}`); process.exit(2); }
  if (o.json) console.log(JSON.stringify({ transaction: r.transaction, written: r.written.length, verified: r.verified }));
  process.exit(r.verified?.bad.length ? 1 : 0);
}
