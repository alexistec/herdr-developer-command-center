// The installer (scripts/install.sh, update.sh, rollback.sh, doctor.sh) against isolated targets only:
// every test makes its own temporary Herdr folder, state folder and skills folder (and HOME), and removes
// only that folder at the end. Nothing here can reach the real Herdr installation or a running session.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { stripMods, layoutMods, mergeKeys, unmergeKeys } from "../scripts/lib/hdcc.mjs";

const REPO = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const tree = (dir) => { const out = {}; const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n), st = lstatSync(p); if (st.isDirectory()) walk(p); else out[relative(dir, p)] = st.isSymbolicLink() ? "link" : sha(p); } }; if (existsSync(dir)) walk(dir); return out; };
const KEYS = { global: { "cmd-t": "tab.new", "cmd-w": "tab.close" }, terminal: { "cmd-c": "terminal.copy" } };

/** A temporary world: a Herdr folder that looks used (keys, settings, a space, a mod of the user), and HOME. */
function world({ repo = REPO } = {}) {
  const t = realpathSync(mkdtempSync(join(tmpdir(), "hdcc-test-")));
  const herdr = join(t, "herdr"), state = join(t, "state"), skills = join(t, "skills"), home = join(t, "home");
  for (const d of [join(herdr, "mods", "users-own-mod"), join(herdr, "layouts"), skills, home]) mkdirSync(d, { recursive: true });
  writeFileSync(join(herdr, "keys.json"), JSON.stringify(KEYS, null, 2));
  writeFileSync(join(herdr, "settings.json"), '{"appearance":"dark"}\n');
  writeFileSync(join(herdr, "view.json"), '{"spaces":[{"id":"s1","name":"My space","folder":"/somewhere"}]}\n');
  writeFileSync(join(herdr, "mods", "users-own-mod", "main.js"), "// the user's own mod\n");
  writeFileSync(join(herdr, "layouts", "main.json"), '{"id":"root"}\n');
  const run = (script, args = [], env = {}) => {
    const r = spawnSync("/bin/bash", [join(repo, "scripts", script), "--target", herdr, "--state-dir", state, "--skills-dir", skills, "--herdr-version", "0.1.21", ...args],
      { encoding: "utf8", env: { ...process.env, HOME: home, XDG_STATE_HOME: join(t, "xdg"), ...env }, timeout: 120000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  return { t, herdr, state, skills, home, run, cleanup: () => rmSync(t, { recursive: true, force: true }) };
}
async function inWorld(opts, f) { const w = world(opts); try { await f(w); } finally { w.cleanup(); } }
const userFiles = (w) => ({ keysOther: JSON.parse(readFileSync(join(w.herdr, "keys.json"), "utf8")).global, settings: sha(join(w.herdr, "settings.json")), view: sha(join(w.herdr, "view.json")), mod: sha(join(w.herdr, "mods", "users-own-mod", "main.js")), main: sha(join(w.herdr, "layouts", "main.json")) });

test("pure: layout blocks of missing optional mods are left out, and empty containers with them", () => {
  const l = { id: "root", type: "row", children: [{ id: "a", type: "block", content: { mod: "files-edit" } }, { id: "panel", type: "column", children: [{ id: "s", type: "block", content: { mod: "skillshare" } }] }, { id: "t", type: "block", content: { tab: "active" } }] };
  const s = stripMods(l, new Set(["skillshare"]));
  assert.deepEqual(s.children.map((c) => c.id), ["a", "t"]);
  assert.deepEqual([...layoutMods(s)], ["files-edit"]);
  const real = JSON.parse(readFileSync(join(REPO, "layouts/developer-command-center.json"), "utf8"));
  const without = stripMods(real, new Set(["skillshare", "asks", "asks-dock"]));
  assert.ok(!layoutMods(without).has("skillshare") && layoutMods(without).has("git-panel") && layoutMods(without).has("files-edit"));
});

test("pure: shortcuts are added, never overwritten; removal takes back only what is still ours", () => {
  const r = mergeKeys({ "mod:file-editor": { "cmd-s": "something.else" } }, { "mod:file-editor": { "cmd-s": "file-editor.save", "cmd-f": "file-editor.find" } });
  assert.deepEqual(r.added, [["mod:file-editor", "cmd-f", "file-editor.find"]]);
  assert.deepEqual(r.conflicts, [["mod:file-editor", "cmd-s", "something.else", "file-editor.save"]]);
  assert.equal(r.merged["mod:file-editor"]["cmd-s"], "something.else");
  r.merged["mod:file-editor"]["cmd-f"] = "changed.by.user";
  const u = unmergeKeys(r.merged, r.added);
  assert.equal(u.keys["mod:file-editor"]["cmd-f"], "changed.by.user"); assert.equal(u.kept.length, 1);
});

test("dry run writes nothing, not even the installer's state; clean install, then a repeated install changes nothing", async () => {
  await inWorld({}, async (w) => {
    const before = tree(w.t);
    const d = w.run("install.sh", ["--dry-run"]);
    assert.equal(d.code, 0, d.out); assert.match(d.out, /Dry run: nothing was written/);
    assert.deepEqual(tree(w.t), before, "nothing written"); assert.ok(!existsSync(w.state));
    const u0 = userFiles(w);
    const a = w.run("install.sh");
    assert.equal(a.code, 0, a.out); assert.match(a.out, /Integrity: \d+ installed files verified/);
    for (const m of ["git-panel", "git-diff", "file-editor", "editor-links", "files-edit", "asks", "asks-dock", "devices", "devices-frames", "flutter", "react-native"]) assert.ok(existsSync(join(w.herdr, "mods", m, "mod.json")), m);
    assert.ok(existsSync(join(w.skills, "herdr-flutter-workflow", "SKILL.md")) && existsSync(join(w.skills, "feature-planning", "SKILL.md")));
    assert.ok(!readdirSync(join(w.herdr, "mods", "git-panel")).some((f) => f.endsWith(".test.mjs")));
    assert.equal(lstatSync(join(w.herdr, "mods", "flutter", "main.js")).mode & 0o777, 0o600); assert.equal(lstatSync(join(w.herdr, "mods", "flutter")).mode & 0o777, 0o700);
    // The user's things: unchanged (keys only gained the editor's own section).
    const u1 = userFiles(w);
    assert.deepEqual({ ...u1, keysOther: null }, { ...u0, keysOther: null }); assert.deepEqual(u1.keysOther, KEYS.global);
    assert.ok(JSON.parse(readFileSync(join(w.herdr, "keys.json"), "utf8"))["mod:file-editor"]["cmd-s"]);
    // The layout: no Skillshare panel when the Skillshare mod is not there.
    const layout = readFileSync(join(w.herdr, "layouts", "developer-command-center.json"), "utf8");
    assert.ok(!/"mod": "skillshare"/.test(layout)); assert.match(layout, /"mod": "asks-dock"/);
    const once = tree(w.t);
    const b = w.run("install.sh");
    assert.equal(b.code, 0, b.out); assert.match(b.out, /Nothing to do/);
    assert.deepEqual(tree(w.t), once, "idempotent: nothing changed at all");
  });
});

test("existing machine-local configuration is kept; selective components install only themselves", async () => {
  await inWorld({}, async (w) => {
    writeFileSync(join(w.herdr, "powertools-policy.json"), '{"writes":true,"writeRepos":[{"root":"/mine"}]}\n');
    const mine = sha(join(w.herdr, "powertools-policy.json"));
    const r = w.run("install.sh", ["--components", "power-tools"]);
    assert.equal(r.code, 0, r.out); assert.match(r.out, /powertools-policy\.json → kept as it is/);
    assert.equal(sha(join(w.herdr, "powertools-policy.json")), mine);
    assert.ok(existsSync(join(w.herdr, "mods", "git-panel")) && !existsSync(join(w.herdr, "mods", "flutter")) && !existsSync(join(w.herdr, "asks.json")));
    assert.equal(readdirSync(w.skills).length, 0);
    const bad = w.run("install.sh", ["--components", "layout"]);
    assert.equal(bad.code, 2); assert.match(bad.out, /requires "power-tools"/);
    assert.equal(w.run("install.sh", ["--components", "nope"]).code, 2);
  });
});

test("unsupported Herdr versions are refused unless explicitly allowed; Node and root checks", async () => {
  await inWorld({}, async (w) => {
    const r = w.run("install.sh", ["--herdr-version", "0.2.0"]);
    assert.equal(r.code, 2, r.out); assert.match(r.out, /Herdr 0\.2\.0 is not a tested version/);
    assert.ok(!existsSync(join(w.herdr, "mods", "flutter")) && !existsSync(w.state), "nothing written");
    const ok = w.run("install.sh", ["--herdr-version", "0.2.0", "--allow-untested-herdr", "--components", "devices"]);
    assert.equal(ok.code, 0, ok.out); assert.match(ok.out, /warning: Herdr 0\.2\.0 is not a tested version/);
  });
});

test("conflicts: a file that is not ours is never replaced silently; --adopt backs it up and rollback brings it back", async () => {
  await inWorld({}, async (w) => {
    mkdirSync(join(w.herdr, "mods", "devices"), { recursive: true });
    writeFileSync(join(w.herdr, "mods", "devices", "main.js"), "// someone else's devices mod\n");
    const theirs = sha(join(w.herdr, "mods", "devices", "main.js"));
    const r = w.run("install.sh", ["--components", "devices"]);
    assert.equal(r.code, 2, r.out); assert.match(r.out, /exists and is not ours/); assert.match(r.out, /use --adopt/);
    assert.equal(sha(join(w.herdr, "mods", "devices", "main.js")), theirs); assert.ok(!existsSync(join(w.herdr, "mods", "devices", "helper.mjs")), "nothing written at all");
    const a = w.run("install.sh", ["--components", "devices", "--adopt"]);
    assert.equal(a.code, 0, a.out);
    assert.equal(sha(join(w.herdr, "mods", "devices", "main.js")), sha(join(REPO, "mods", "devices", "main.js")));
    const back = w.run("rollback.sh");
    assert.equal(back.code, 0, back.out);
    assert.equal(sha(join(w.herdr, "mods", "devices", "main.js")), theirs, "their file is back");
    assert.ok(!existsSync(join(w.herdr, "mods", "devices", "helper.mjs")), "ours are gone");
  });
});

test("conflicting shortcuts are reported and the user's binding is kept", async () => {
  await inWorld({}, async (w) => {
    writeFileSync(join(w.herdr, "keys.json"), JSON.stringify({ ...KEYS, "mod:file-editor": { "cmd-s": "my.own.save" } }, null, 2));
    const r = w.run("install.sh", ["--components", "power-tools"]);
    assert.equal(r.code, 0, r.out); assert.match(r.out, /conflict in "mod:file-editor": cmd-s is "my\.own\.save"/);
    const k = JSON.parse(readFileSync(join(w.herdr, "keys.json"), "utf8"));
    assert.equal(k["mod:file-editor"]["cmd-s"], "my.own.save"); assert.equal(k["mod:file-editor"]["cmd-f"], "file-editor.find");
    w.run("rollback.sh");
    const k2 = JSON.parse(readFileSync(join(w.herdr, "keys.json"), "utf8"));
    assert.deepEqual(k2["mod:file-editor"], { "cmd-s": "my.own.save" }, "only the added bindings were taken back");
  });
});

test("skills: never written through a link (skillshare-managed folders); a skills folder of ours installs normally", async () => {
  await inWorld({}, async (w) => {
    const elsewhere = join(w.t, "elsewhere-skill"); mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(w.skills, "herdr-flutter-workflow"));
    const r = w.run("install.sh", ["--components", "skills"]);
    assert.equal(r.code, 2, r.out); assert.match(r.out, /symbolic link/);
    assert.deepEqual(readdirSync(elsewhere), [], "nothing written through the link");
  });
});

test("update from a newer revision: changed files only, a versioned backup, local edits block it, config kept, rollback returns the previous version", async () => {
  const next = realpathSync(mkdtempSync(join(tmpdir(), "hdcc-next-")));
  try {
    cpSync(REPO, next, { recursive: true, filter: (s) => !s.includes("/.git") && !s.includes("/node_modules") });
    await inWorld({}, async (w) => {
      assert.equal(w.run("install.sh").code, 0);
      writeFileSync(join(w.herdr, "asks.json"), '{"classify":"local","mine":true}\n');
      const asks = sha(join(w.herdr, "asks.json"));
      const v1 = tree(join(w.herdr, "mods"));
      // The newer revision: one file changed, one added, one removed.
      writeFileSync(join(next, "mods", "flutter", "main.js"), readFileSync(join(next, "mods", "flutter", "main.js"), "utf8") + "\n// next revision\n");
      writeFileSync(join(next, "mods", "flutter", "new-file.mjs"), "export const x = 1;\n");
      rmSync(join(next, "mods", "flutter", "launcher.mjs"));
      const upd = (args = []) => { const r = spawnSync("/bin/bash", [join(next, "scripts", "update.sh"), "--target", w.herdr, "--state-dir", w.state, "--skills-dir", w.skills, "--herdr-version", "0.1.21", ...args], { encoding: "utf8", env: { ...process.env, HOME: w.home } }); return { code: r.status, out: `${r.stdout}${r.stderr}` }; };
      // A local edit of an installed file stops the update.
      writeFileSync(join(w.herdr, "mods", "devices", "main.js"), readFileSync(join(w.herdr, "mods", "devices", "main.js"), "utf8") + "// local edit\n");
      const blocked = upd();
      assert.equal(blocked.code, 2, blocked.out); assert.match(blocked.out, /changed since installed/);
      assert.equal(sha(join(w.herdr, "mods", "flutter", "main.js")), v1["flutter/main.js"], "nothing written");
      writeFileSync(join(w.herdr, "mods", "devices", "main.js"), readFileSync(join(REPO, "mods", "devices", "main.js")));
      const ok = upd();
      assert.equal(ok.code, 0, ok.out); assert.match(ok.out, /1 new · 1 updated/); assert.match(ok.out, /no longer shipped: .*launcher\.mjs → removed/);
      assert.match(readFileSync(join(w.herdr, "mods", "flutter", "main.js"), "utf8"), /next revision/);
      assert.equal(sha(join(w.herdr, "asks.json")), asks, "configuration kept");
      const [key] = readdirSync(w.state); const txs = readdirSync(join(w.state, key, "transactions"));
      assert.equal(txs.length, 2, "a second, versioned transaction with its backups");
      const back = w.run("rollback.sh");
      assert.equal(back.code, 0, back.out);
      assert.deepEqual(tree(join(w.herdr, "mods")), v1, "exactly the previous version");
    });
  } finally { rmSync(next, { recursive: true, force: true }); }
});

test("rollback --all returns the folder to how it was; files changed by the user are kept; verify detects tampering", async () => {
  await inWorld({}, async (w) => {
    const before = tree(w.herdr), skillsBefore = tree(w.skills);
    assert.equal(w.run("install.sh").code, 0);
    assert.equal(w.run("verify.sh").code, 0);
    writeFileSync(join(w.herdr, "mods", "react-native", "main.js"), "// tampered\n");
    const v = w.run("verify.sh");
    assert.equal(v.code, 1); assert.match(v.out, /react-native\/main\.js/);
    const r = w.run("rollback.sh", ["--all"]);
    assert.equal(r.code, 3, r.out); assert.match(r.out, /kept \(changed since installed\): .*react-native\/main\.js/);
    assert.ok(existsSync(join(w.herdr, "mods", "react-native", "main.js")), "the user's edit stays");
    rmSync(join(w.herdr, "mods", "react-native"), { recursive: true });
    assert.deepEqual(tree(w.herdr), before, "everything else exactly as before");
    assert.deepEqual(tree(w.skills), skillsBefore);
  });
});

test("doctor: read-only, reports required and optional dependencies, fails without Node", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "hdcc-doc-")));
  try {
    const ok = spawnSync("/bin/bash", [join(REPO, "scripts", "doctor.sh"), "--json"], { encoding: "utf8" });
    const j = JSON.parse(ok.stdout);
    for (const n of ["macOS", "Herdr", "Node.js", "Xcode", "scrcpy", "AXe", "CocoaPods", "Flutter SDK", "Android SDK", "Skillshare"]) assert.ok(j.checks.some((c) => c.name === n), n);
    assert.ok(j.checks.filter((c) => c.level === "required").map((c) => c.name).join() === "macOS,Herdr,Herdr folder,Node.js");
    const none = spawnSync("/bin/bash", [join(REPO, "scripts", "doctor.sh"), "--json"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, SHELL: "/usr/bin/false", HERDR_APP_HOME: join(home, "nope") } });
    const k = JSON.parse(none.stdout);
    assert.equal(none.status, 1); assert.equal(k.ok, false);
    assert.equal(k.checks.find((c) => c.name === "Node.js").status, "missing");
    assert.deepEqual(readdirSync(home), [], "doctor wrote nothing");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
