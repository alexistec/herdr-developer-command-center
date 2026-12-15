// Integration: git-panel's real ops.perform() and git-diff's real hunk scripts, against a real
// throwaway repository, with every program going through the real policy.js exec.
// Run: node --test tests/*.test.mjs   (from the powertools folder; uses only temp folders)
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { functionsFrom } from "./mod-view.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const local = (p) => new URL(`../mods/${p}`, import.meta.url);
const own = Object.fromEntries(Object.entries(process.env).filter(([n]) => !n.startsWith("GIT_")));
// No user or system config, and no GIT_* variable (Phase B preflight refuses them).
const fakeHome = mkdtempSync(join(tmpdir(), "int-home-"));
const env = { ...own, HOME: fakeHome, XDG_CONFIG_HOME: fakeHome, GIT_CONFIG_NOSYSTEM: "1" };
const started = [];
const realExec = async (command, args, opts = {}) => {
  started.push([command, ...args]);
  const r = spawnSync(command, args, { cwd: opts.cwd, env, encoding: "utf8" });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

// policy.js with "herdr" pointed at the real-process mock. No policy file: all off.
const pdir = mkdtempSync(join(tmpdir(), "policy-int-"));
let policyText = null;
globalThis.__herdrInt = { exec: realExec, readTextFile: async () => policyText, appHome: () => pdir };
writeFileSync(join(pdir, "herdr.mjs"), "export const exec=(...a)=>globalThis.__herdrInt.exec(...a);export const readTextFile=(...a)=>globalThis.__herdrInt.readTextFile(...a);export const appHome=()=>globalThis.__herdrInt.appHome();");
writeFileSync(join(pdir, "policy.mjs"), readFileSync(join(here, "..", "shared", "policy.js"), "utf8").replace('from "herdr"', 'from "./herdr.mjs"'));
const P = await import(join(pdir, "policy.mjs"));

function repo(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gp-int-")));
  const bare = realpathSync(mkdtempSync(join(tmpdir(), "gp-remote-")));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(bare, { recursive: true, force: true }); });
  const git = (...a) => { const r = spawnSync("git", a, { cwd: root, env, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  spawnSync("git", ["init", "--bare", "-b", "main", bare], { env });
  git("init", "-b", "main"); git("config", "user.email", "t@t"); git("config", "user.name", "t");
  writeFileSync(join(root, "a.txt"), "one\n"); git("add", "."); git("commit", "-m", "init");
  git("branch", "other"); git("tag", "v0"); git("remote", "add", "origin", bare);
  writeFileSync(join(root, "a.txt"), "one\ntwo\n"); writeFileSync(join(root, "b.txt"), "new\n");
  writeFileSync(join(root, "s.txt"), "staged\n"); git("add", "s.txt");
  writeFileSync(join(root, "t.txt"), "tmp\n"); git("stash", "push", "--include-untracked", "-m", "keep", "--", "t.txt");
  return { root, bare, git };
}

// Everything git-panel could change: HEAD, refs, index, stash, the files, the remote.
function snapshot({ root, bare, git }) {
  const h = createHash("sha256");
  for (const part of [git("rev-parse", "HEAD"), git("symbolic-ref", "-q", "HEAD"), git("for-each-ref"), git("stash", "list"),
    git("status", "--porcelain=v1", "-uall"), readFileSync(join(root, ".git", "index")).toString("base64"),
    readFileSync(join(root, "a.txt"), "utf8"), readFileSync(join(root, "b.txt"), "utf8"),
    spawnSync("git", ["for-each-ref"], { cwd: bare, env, encoding: "utf8" }).stdout]) h.update(part + "\0");
  return h.digest("hex");
}

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const gitMod = functionsFrom(local("git-panel/git.js"), {}, ["parseStatus"]);
const sh = (args, options) => P.exec("sh", args, options);
// Phase B: layer 2 also checks the approved repository and the confirmed fingerprint.
// `open` forces both open (with the policy), to test layer 3 alone.
function perform(layer2Policy, open = false) {
  const { guard, probe, fingerprint } = functionsFrom(local("git-panel/git-guard.js"), { exec: P.exec, sh }, ["guard", "probe", "fingerprint"]);
  const GIT_WRITE_OPS = new Set(["fetch", "pull", "push", "forward", "switch", "track", "branch", "branch-delete", "tag", "tag-delete",
    "tag-push", "stash", "stash-apply", "stash-pop", "stash-drop", "stage", "unstage", "discard", "discard-all", "commit"]);
  return functionsFrom(local("git-panel/ops.js"), {
    exec: P.exec, sh, READ, parseStatus: gitMod.parseStatus, guard, probe, home: () => "/nonexistent",
    policy: layer2Policy, writesAllowed: P.writesAllowed, writesAllowedFor: P.writesAllowedFor,
    repoCheck: open ? async () => null : P.repoCheck, fingerprint: open ? async () => "F" : fingerprint,
    notify() {}, shared() {}, setShared() {}, Date, Set, JSON,
  }, ["perform", "GIT_WRITE_OPS"]);
}

const OPS = (root, git) => [
  { op: "stage", paths: ["a.txt"] }, { op: "stage", paths: [] }, { op: "unstage", paths: ["s.txt"] }, { op: "unstage", paths: [] },
  { op: "commit", message: "x", all: true }, { op: "commit", message: "x", all: false },
  { op: "switch", branch: "other" }, { op: "track", name: "origin/main" }, { op: "branch", name: "nb", at: git("rev-parse", "HEAD"), go: true },
  { op: "branch", name: "nb2", at: git("rev-parse", "HEAD"), go: false }, { op: "branch-delete", name: "other" },
  { op: "tag", name: "v9", at: git("rev-parse", "HEAD") }, { op: "tag-delete", name: "v0" }, { op: "tag-push", name: "v0", remote: "origin" },
  { op: "stash", message: "m" }, { op: "stash-apply", ref: "stash@{0}" }, { op: "stash-pop", ref: "stash@{0}" }, { op: "stash-drop", ref: "stash@{0}" },
  { op: "discard", path: "a.txt" }, { op: "discard-all", includeUntracked: true },
  { op: "fetch" }, { op: "pull" }, { op: "push", branch: "main", remote: "origin", track: true }, { op: "forward", branch: "other", remote: "origin", remoteBranch: "main" },
].map((r) => ({ ...r, root, on: null, fp: "F" }));

test("layers 2+3: every git-panel op is refused and the repository, index, stash and remote are unchanged", async (t) => {
  const R = repo(t); policyText = null;
  const { perform: run } = perform(P.policy);
  const before = snapshot(R);
  for (const r of OPS(R.root, R.git)) {
    const out = await run(r);
    assert.ok(out?.error, `${r.op} should be refused`);
    assert.match(out.error, /writes:false/, `${r.op}: refused by the policy, not by a bug`);
  }
  assert.equal(snapshot(R), before);
});

test("layer 3 alone: with layer 2 forced open, policy.js exec still refuses every mutation", async (t) => {
  const R = repo(t); policyText = null; started.length = 0;
  const { perform: run } = perform(async () => ({ writes: true }), true); // layer 2 bypassed on purpose
  const before = snapshot(R);
  for (const r of OPS(R.root, R.git)) await run(r);
  assert.equal(snapshot(R), before);
  const mutating = started.filter((c) => c[0] === "git" && /\b(add|commit|reset|switch|branch|tag|stash|push|pull|fetch|apply|restore|checkout)\b/.test(c.join(" ")) && !/stash list|symbolic-ref|rev-parse|for-each-ref|ls-files|status|diff/.test(c.join(" ")));
  assert.deepEqual(mutating, [], "no mutating git process may start");
});

test("git-diff hunk staging scripts are refused by layer 3 and the index is unchanged", async (t) => {
  const R = repo(t); policyText = null;
  const src = readFileSync(local("git-diff/main.js"), "utf8");
  const APPLY = /const APPLY = '([^']*)';/.exec(src)[1];
  const before = snapshot(R);
  const patch = R.git("diff", "--", "a.txt") + "\n";
  const r = await P.exec("sh", ["-c", APPLY, "git-diff-apply", patch], { cwd: R.root });
  assert.equal(r.code, 126);
  assert.equal(snapshot(R), before);
});

test("writes:true plus this repository approved (control: proves the test can see a change)", async (t) => {
  const R = repo(t); policyText = JSON.stringify({ writes: true, writeRepos: [{ root: R.root }] });
  const now = Date.now; Date.now = () => now() + 60000;
  try {
    const { perform: run } = perform(P.policy, true); // the fingerprint check is phaseB.test.mjs's
    const before = snapshot(R);
    const out = await run({ op: "stage", paths: ["a.txt"], root: R.root, on: null, fp: "F" });
    assert.equal(out?.error, undefined);
    assert.notEqual(snapshot(R), before);
  } finally { Date.now = now; policyText = null; }
});
