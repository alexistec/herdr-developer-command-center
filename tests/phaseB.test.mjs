// Phase B (patches 0008-0010): confirmed Git changes in an approved sandbox repository only.
// Real repositories in temporary folders, real git, the real policy.js exec (layer 3), the real
// ops.perform() (layer 2) and the real confirm-gate admit(). Run: node --test tests/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { functionsFrom, view } from "./mod-view.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const local = (p) => new URL(`../mods/${p}`, import.meta.url);
const top = realpathSync(mkdtempSync(join(tmpdir(), "phaseB-")));
// No GIT_* variable (preflight refuses them) and no user or system git config.
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([n]) => !n.startsWith("GIT_"))), HOME: top, XDG_CONFIG_HOME: top, GIT_CONFIG_NOSYSTEM: "1" };
const started = [];
const realExec = async (command, args, opts = {}) => {
  started.push([command, ...args]);
  const r = spawnSync(command, args, { cwd: opts.cwd, env, encoding: "utf8" });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

// policy.js with "herdr" pointed at the real-process mock.
const pdir = mkdtempSync(join(tmpdir(), "policyB-"));
let policyText = null;
globalThis.__herdrB = { exec: realExec, readTextFile: async () => policyText, appHome: () => pdir };
writeFileSync(join(pdir, "herdr.mjs"), "export const exec=(...a)=>globalThis.__herdrB.exec(...a);export const readTextFile=(...a)=>globalThis.__herdrB.readTextFile(...a);export const appHome=()=>globalThis.__herdrB.appHome();");
writeFileSync(join(pdir, "policy.mjs"), readFileSync(join(here, "..", "shared", "policy.js"), "utf8").replace('from "herdr"', 'from "./herdr.mjs"'));
const P = await import(join(pdir, "policy.mjs"));
let shift = 0;
async function setPolicy(o) {
  policyText = o === null ? null : JSON.stringify(o);
  shift += 60000;
  const now = Date.now; Date.now = () => now() + shift;
  try { await P.policy(); } finally { Date.now = now; }
  // Later reads stay on this value: readAt is in the (shifted) future.
}

const git = (cwd, ...a) => { const r = spawnSync("git", a, { cwd, env, encoding: "utf8" }); assert.equal(r.status, 0, `${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
const tryGit = (cwd, ...a) => spawnSync("git", a, { cwd, env, encoding: "utf8" });

let n = 0;
// A repository with a bare remote: one commit pushed, a staged change, two unstaged hunks,
// an untracked file.
function sandbox(name = `repo ${++n}`) {
  const dir = join(top, `case-${n}-${Math.random().toString(36).slice(2, 6)}`);
  mkdirSync(dir);
  const root = join(dir, name), remote = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "s@example.invalid"); git(root, "config", "user.name", "S");
  writeFileSync(join(root, "app.ts"), Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
  writeFileSync(join(root, "README.md"), "# r\n");
  git(root, "add", "."); git(root, "commit", "-q", "-m", "init");
  git(root, "remote", "add", "origin", remote); git(root, "push", "-q", "-u", "origin", "main");
  writeFileSync(join(root, "app.ts"), readFileSync(join(root, "app.ts"), "utf8").replace("v1 = 1", "v1 = 100").replace("v18 = 18", "v18 = 180"));
  writeFileSync(join(root, "README.md"), "# r\nstaged\n"); git(root, "add", "README.md");
  writeFileSync(join(root, "notes.txt"), "untracked\n");
  return { dir, root: realpathSync(root), remote: realpathSync(remote) };
}

function snapshot(root, remote) {
  const h = createHash("sha256");
  const g = (...a) => tryGit(root, ...a).stdout;
  for (const part of [g("rev-parse", "HEAD"), g("symbolic-ref", "-q", "HEAD"), g("for-each-ref"), g("stash", "list"),
    g("status", "--porcelain=v1", "-uall"), readFileSync(join(root, ".git", "index")).toString("base64"),
    g("diff", "--binary"), g("diff", "--cached", "--binary"),
    remote ? spawnSync("git", ["for-each-ref"], { cwd: remote, env, encoding: "utf8" }).stdout : ""]) h.update(part + "\0");
  return h.digest("hex");
}

const approve = (s, extra = {}) => setPolicy({ writes: true, github: false, aiMessage: false, htmlPreview: false,
  writeRepos: [{ root: s.root, remote: s.remote, disableHooks: true }], denyRepos: [join(top, "client-*")], ...extra });

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const sh = (args, options) => P.exec("sh", args, options);
const { parseStatus } = functionsFrom(local("git-panel/git.js"), {}, ["parseStatus"]);
const guardMod = functionsFrom(local("git-panel/git-guard.js"), { exec: P.exec, sh }, ["guard", "probe", "fingerprint"]);
const ops = functionsFrom(local("git-panel/ops.js"), {
  exec: P.exec, sh, READ, parseStatus, guard: guardMod.guard, probe: guardMod.probe, fingerprint: guardMod.fingerprint, home: () => "/nonexistent",
  policy: P.policy, writesAllowed: P.writesAllowed, writesAllowedFor: P.writesAllowedFor, repoCheck: P.repoCheck,
  notify() {}, shared() {}, setShared() {},
}, ["perform", "PHASE_B_OPS", "GIT_WRITE_OPS", "BLOCKED", "DISABLED", "refusedByPolicy", "COMMIT"]);
const overlays = [];
const gate = functionsFrom(local("git-panel/confirm-gate.js"), {
  openOverlay: (o) => overlays.push(o), exec: P.exec, policy: P.policy, repoCheck: P.repoCheck, READ, parseStatus,
  fingerprint: guardMod.fingerprint, ops,
}, ["admit"]);

const readGit = (root) => (args) => P.exec("git", [...READ, ...args], { cwd: root });
const fp = (root) => guardMod.fingerprint(readGit(root));
// What the dialog's Confirm does: admit() without a nonce opens it, with the nonce returns the request.
async function confirmed(root, r, answer = {}) {
  const panel = { busy: null, note: null, confirming: null };
  const cx = { notify() {} };
  overlays.length = 0;
  const first = await gate.admit(panel, { root, on: null, ...r }, cx);
  assert.equal(first, null);
  if (!overlays.length) return { refused: panel.note?.error, panel };
  const c = overlays[0].props.confirm;
  const run = await gate.admit(panel, { op: c.op, root: c.root, on: c.on, nonce: c.nonce, ...answer }, cx);
  return { run, dialog: c, panel, cx };
}
async function confirmAndPerform(root, r, answer) {
  const c = await confirmed(root, r, answer);
  if (!c.run) return { error: c.refused ?? c.panel.note?.error };
  return ops.perform(c.run);
}

test.after(() => { rmSync(top, { recursive: true, force: true }); rmSync(pdir, { recursive: true, force: true }); });

// ---------------------------------------------------------------------------------------------

test("L3 shapes: the allowed changes and nothing else, only in the approved repository", async () => {
  const s = sandbox();
  await approve(s);
  const p = P.current(), sha = git(s.root, "rev-parse", "HEAD");
  const ok = [
    ["git", ["--literal-pathspecs", "add", "--", "app.ts", "a b.txt"]],
    ["git", ["--literal-pathspecs", "reset", "-q", "--", "README.md"]], ["git", ["--literal-pathspecs", "reset", "-q"]],
    ["git", ["--literal-pathspecs", "commit", "-m", "msg"]],
    ["git", ["--literal-pathspecs", "switch", "--", "main"]], ["git", ["--literal-pathspecs", "switch", "--track", "--", "origin/x"]],
    ["git", ["--literal-pathspecs", "switch", "-c", "nb", sha]], ["git", ["--literal-pathspecs", "branch", "--", "nb", sha]],
    ["git", ["--literal-pathspecs", "stash", "push", "--include-untracked", "-m", "Discarded: app.ts", "--", "app.ts"]],
    ["git", ["stash", "push", "-m", "Discarded: all changes"]], ["git", ["stash", "push", "--include-untracked", "-m", "Discarded: all changes"]],
    ["git", ["--literal-pathspecs", "stash", "apply", "stash@{0}"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "fetch", "--all", "--prune"]], ["env", ["GIT_TERMINAL_PROMPT=0", "git", "pull", "--ff-only"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "origin", "refs/heads/main:refs/heads/main"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "--set-upstream", "origin", "refs/heads/f:refs/heads/f"]],
    ["sh", ["-c", 'patch=$1; shift; printf "%s" "$patch" | git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" -', "git-diff-apply", "P"]],
    ["sh", ["-c", 'patch=$1; shift; printf "%s" "$patch" | git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" -', "git-diff-apply", "P", "--reverse"]],
  ];
  for (const [c, a] of ok) assert.equal(P.verdict(c, a, p, s.root), null, `should allow in sandbox: ${c} ${a.join(" ")}`);
  const never = [
    ["git", ["--literal-pathspecs", "add", "-A"]], ["git", ["--literal-pathspecs", "add", "-A", "--", "a"]], ["git", ["--literal-pathspecs", "add", "--", "."]],
    ["git", ["--literal-pathspecs", "add", "--", "../x"]], ["git", ["--literal-pathspecs", "add", "--", "/etc/passwd"]], ["git", ["add", "--", "a"]],
    ["git", ["--literal-pathspecs", "add", "-f", "--", "a"]], ["git", ["--literal-pathspecs", "add", "--"]],
    ["git", ["--literal-pathspecs", "commit", "-a", "-m", "x"]], ["git", ["--literal-pathspecs", "commit", "--amend", "-m", "x"]],
    ["git", ["--literal-pathspecs", "commit", "-m", "x", "--", "a"]], ["git", ["--literal-pathspecs", "commit", "-m", " "]],
    ["git", ["--literal-pathspecs", "reset", "--hard"]], ["git", ["--literal-pathspecs", "reset", "-q", "HEAD~1"]], ["git", ["--literal-pathspecs", "reset", "--soft", "HEAD~1"]],
    ["git", ["clean", "-fd"]], ["git", ["--literal-pathspecs", "checkout", "--", "a"]], ["git", ["--literal-pathspecs", "restore", "--", "a"]],
    ["git", ["--literal-pathspecs", "switch", "-f", "--", "main"]], ["git", ["--literal-pathspecs", "switch", "--discard-changes", "--", "main"]],
    ["git", ["--literal-pathspecs", "switch", "-C", "x", sha]], ["git", ["--literal-pathspecs", "switch", "--orphan", "x"]],
    ["git", ["--literal-pathspecs", "branch", "-D", "--", "x"]], ["git", ["--literal-pathspecs", "branch", "-f", "--", "x", sha]],
    ["git", ["--literal-pathspecs", "tag", "--", "v1", sha]], ["git", ["--literal-pathspecs", "stash", "drop", "stash@{0}"]],
    ["git", ["--literal-pathspecs", "stash", "pop", "stash@{0}"]], ["git", ["stash", "clear"]], ["git", ["stash", "push", "-m", "other"]],
    ["git", ["merge", "x"]], ["git", ["rebase", "x"]], ["git", ["update-ref", "HEAD", sha]], ["git", ["gc"]],
    ["git", ["-C", "/tmp", "--literal-pathspecs", "add", "--", "a"]], ["git", ["--git-dir=/x", "--literal-pathspecs", "add", "--", "a"]],
    ["git", ["-c", "core.hooksPath=/tmp/h", "--literal-pathspecs", "commit", "-m", "x"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "--force", "origin", "refs/heads/main:refs/heads/main"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "-f", "origin", "refs/heads/main:refs/heads/main"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "--force-with-lease", "origin", "refs/heads/main:refs/heads/main"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "origin", "+refs/heads/main:refs/heads/main"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "origin", ":refs/heads/main"]], ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "--mirror", "origin"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "--delete", "origin", "main"]], ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "https://example.invalid/r.git", "refs/heads/main:refs/heads/main"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "origin", "refs/heads/main:refs/tags/x"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "pull"]], ["env", ["GIT_TERMINAL_PROMPT=0", "git", "pull", "--rebase"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "fetch", "origin", "refs/heads/a:refs/heads/b"]],
    ["env", ["GIT_DIR=/x", "git", "status"]], ["env", ["GIT_SSH_COMMAND=x", "GIT_TERMINAL_PROMPT=0", "git", "fetch", "--all", "--prune"]],
    ["sh", ["-c", "git add -A"]], ["sh", ["-c", "git commit -m x"]], ["sh", ["-c", "git push --force"]],
    ["sh", ["-c", 'patch=$1; shift; printf "%s" "$patch" | git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" -', "git-diff-apply", "P", "--index"]],
    ["gh", ["pr", "create"]], ["claude", ["-p"]], ["codex", ["exec"]], ["python3", ["x"]], ["npx", ["prettier", "--write", "."]],
  ];
  for (const [c, a] of never) assert.ok(P.verdict(c, a, p, s.root), `should refuse even in sandbox: ${c} ${a.join(" ")}`);
  // The same allowed shapes outside the approved folder: refused.
  for (const cwd of [dirname(s.root), `${s.root}/sub`, `${s.root}/`, join(top, "sample-app"), "/Users/x/Desktop/Projects/sample-app", null]) {
    for (const [c, a] of ok) assert.ok(P.verdict(c, a, p, cwd), `should refuse outside: ${cwd} ${c} ${a.join(" ")}`);
  }
  // A denied path stays denied even when listed.
  const said = join(top, "client-x");
  await setPolicy({ writes: true, writeRepos: [{ root: said, remote: s.remote }], denyRepos: [join(top, "client-*")] });
  assert.ok(P.verdict("git", ["--literal-pathspecs", "add", "--", "a"], P.current(), said));
});

test("success: stage, unstage, commit (staged only), branch, switch, push, fetch, pull", async () => {
  const s = sandbox();
  await approve(s);
  // stage the untracked file only
  let out = await confirmAndPerform(s.root, { op: "stage", paths: ["notes.txt"] });
  assert.equal(out.error, undefined, out.error);
  assert.match(git(s.root, "diff", "--cached", "--name-only"), /notes\.txt/);
  // unstage README
  out = await confirmAndPerform(s.root, { op: "unstage", paths: ["README.md"] });
  assert.equal(out.error, undefined, out.error);
  assert.doesNotMatch(git(s.root, "diff", "--cached", "--name-only"), /README/);
  // commit: only notes.txt; app.ts and README stay modified
  const c = await confirmed(s.root, { op: "commit", message: "Add notes" });
  assert.deepEqual([...c.dialog.files], ["A  notes.txt"]);
  assert.match(c.dialog.warnings.join(" "), /NOT included/);
  out = await ops.perform(c.run);
  assert.equal(out.error, undefined, out.error);
  assert.equal(git(s.root, "show", "--name-only", "--format=", "HEAD"), "notes.txt");
  assert.match(git(s.root, "status", "--porcelain"), / M README.md[\s\S]* M app.ts|M app.ts/);
  // branch + switch back
  const sha = git(s.root, "rev-parse", "HEAD");
  out = await confirmAndPerform(s.root, { op: "branch", name: "feature/x", at: sha, go: true });
  assert.equal(out.error, undefined, out.error);
  assert.equal(git(s.root, "symbolic-ref", "--short", "HEAD"), "feature/x");
  out = await confirmAndPerform(s.root, { op: "switch", branch: "main" });
  assert.equal(out.error, undefined, out.error);
  // push main (ahead 1) to its upstream on the bare remote
  const p = await confirmed(s.root, { op: "push", branch: "main", remote: "origin", remoteBranch: "main", track: false });
  assert.equal(p.dialog.files.length, 1);
  out = await ops.perform(p.run);
  assert.equal(out.error, undefined, out.error);
  assert.equal(git(s.remote, "rev-parse", "refs/heads/main"), sha);
  // push the new branch, tracking
  git(s.root, "stash", "push", "-q", "--include-untracked", "-m", "test-park");
  out = await confirmAndPerform(s.root, { op: "switch", branch: "feature/x" });
  assert.equal(out.error, undefined, out.error);
  out = await confirmAndPerform(s.root, { op: "push", branch: "feature/x", remote: "origin", remoteBranch: "feature/x", track: true });
  assert.match(String(out.error), /Nothing to push/); // same commit as main: refused before running
  // another clone advances main; fetch and pull bring it
  const other = join(s.dir, "other-clone");
  git(s.dir, "clone", "-q", s.remote, other); git(other, "config", "user.email", "o@x.invalid"); git(other, "config", "user.name", "O");
  writeFileSync(join(other, "new.txt"), "n\n"); git(other, "add", "."); git(other, "commit", "-q", "-m", "remote work"); git(other, "push", "-q", "origin", "main");
  out = await confirmAndPerform(s.root, { op: "switch", branch: "main" });
  assert.equal(out.error, undefined, out.error);
  out = await confirmAndPerform(s.root, { op: "fetch" });
  assert.equal(out.error, undefined, out.error);
  out = await confirmAndPerform(s.root, { op: "pull", expect: { branch: "main" } });
  assert.equal(out.error, undefined, out.error);
  assert.equal(git(s.root, "rev-parse", "HEAD"), git(s.remote, "rev-parse", "refs/heads/main"));
});

test("cancelled, unconfirmed, duplicate and expired confirmations change nothing", async () => {
  const s = sandbox();
  await approve(s);
  const before = snapshot(s.root, s.remote);
  // Cancel: the dialog is opened and never answered.
  const panel = { busy: null, note: null, confirming: null };
  overlays.length = 0;
  assert.equal(await gate.admit(panel, { op: "commit", message: "x", root: s.root, on: null }, { notify() {} }), null);
  assert.equal(overlays.length, 1);
  assert.equal(snapshot(s.root, s.remote), before);
  // A forged nonce, and a request with no confirmation straight to perform().
  assert.equal(await gate.admit(panel, { op: "commit", root: s.root, on: null, nonce: "forged" }, { notify() {} }), null);
  assert.match(panel.note.error, /no longer valid/);
  const direct = await ops.perform({ op: "commit", message: "x", root: s.root, on: null });
  assert.match(direct.error, /Not confirmed/);
  // A forged fingerprint.
  assert.match((await ops.perform({ op: "commit", message: "x", root: s.root, on: null, fp: "x" })).error, /changed after you confirmed/);
  assert.equal(snapshot(s.root, s.remote), before);
  // Duplicate: the same answer twice (double click, Enter held, a copied request).
  const c = await confirmed(s.root, { op: "commit", message: "once" });
  const again = await gate.admit(c.panel, { op: "commit", root: s.root, on: null, nonce: c.dialog.nonce }, c.cx);
  assert.equal(again, null);
  const first = await ops.perform(c.run), second = await ops.perform(c.run);
  assert.equal(first.error, undefined, first.error);
  assert.ok(second.error, "the same confirmed request can't run twice");
  assert.equal(git(s.root, "rev-list", "--count", "HEAD"), "2");
  // Expired.
  const e = await confirmed(s.root, { op: "stage", paths: ["notes.txt"] });
  const panel2 = { busy: null, note: null, confirming: null };
  overlays.length = 0;
  await gate.admit(panel2, { op: "stage", paths: ["notes.txt"], root: s.root, on: null }, { notify() {} });
  panel2.confirming.at -= 200000;
  assert.equal(await gate.admit(panel2, { op: "stage", root: s.root, on: null, nonce: overlays[0].props.confirm.nonce }, { notify() {} }), null);
  assert.match(panel2.note.error, /expired/);
  assert.ok(e.run);
});

test("stale state: a file edited twice (same status), staged content changed, branch switched → refused", async () => {
  const s = sandbox();
  await approve(s);
  // 1. Same status ( M app.ts), different content.
  let c = await confirmed(s.root, { op: "stage", paths: ["app.ts"] });
  const statusBefore = git(s.root, "status", "--porcelain");
  writeFileSync(join(s.root, "app.ts"), readFileSync(join(s.root, "app.ts"), "utf8").replace("v5 = 5", "v5 = 55"));
  assert.equal(git(s.root, "status", "--porcelain"), statusBefore);
  let before = snapshot(s.root, s.remote);
  let out = await ops.perform(c.run);
  assert.match(out.error, /changed after you confirmed/);
  assert.equal(snapshot(s.root, s.remote), before);
  // 2. Staged content changed after the commit was confirmed (an agent stages more of a file).
  c = await confirmed(s.root, { op: "commit", message: "only README" });
  writeFileSync(join(s.root, "README.md"), "# r\nstaged\nmore by an agent\n"); git(s.root, "add", "README.md");
  before = snapshot(s.root, s.remote);
  out = await ops.perform(c.run);
  assert.match(out.error, /changed after you confirmed/);
  assert.equal(snapshot(s.root, s.remote), before);
  // 3. Untracked file content changed.
  c = await confirmed(s.root, { op: "stage", paths: ["notes.txt"] });
  writeFileSync(join(s.root, "notes.txt"), "rewritten by an agent\n");
  out = await ops.perform(c.run);
  assert.match(out.error, /changed after you confirmed/);
  // 4. Branch switched by an agent.
  c = await confirmed(s.root, { op: "unstage", paths: ["README.md"] });
  git(s.root, "branch", "side"); git(s.root, "switch", "-q", "side");
  out = await ops.perform(c.run);
  assert.match(out.error, /changed after you confirmed/);
  assert.equal(git(s.root, "symbolic-ref", "--short", "HEAD"), "side");
});

test("commit refuses with nothing staged, with all:true, and stage refuses without explicit files", async () => {
  const s = sandbox();
  await approve(s);
  git(s.root, "reset", "-q");
  const before = snapshot(s.root, s.remote);
  const c = await confirmed(s.root, { op: "commit", message: "x" });
  assert.match(c.refused, /Nothing is staged/);
  const f = await fp(s.root);
  assert.match((await ops.perform({ op: "commit", message: "x", all: true, root: s.root, on: null, fp: f })).error, /unstaged changes is not allowed/);
  assert.match((await ops.perform({ op: "commit", message: "x", root: s.root, on: null, fp: f })).error, /Nothing is staged/);
  assert.match((await ops.perform({ op: "stage", root: s.root, on: null, fp: f })).error, /No explicit files/);
  assert.match((await ops.perform({ op: "stage", paths: ["."], root: s.root, on: null, fp: f })).error, /No explicit files/);
  assert.equal(snapshot(s.root, s.remote), before);
  // "Stage all" is confirmed as the explicit list of files, run with `add -- <files>`.
  started.length = 0;
  const all = await confirmed(s.root, { op: "stage" });
  assert.deepEqual([...all.run.paths].sort(), ["README.md", "app.ts", "notes.txt"]);
  assert.equal((await ops.perform(all.run)).error, undefined);
  const adds = started.filter((x) => x[0] === "git" && x.includes("add"));
  assert.ok(adds.length === 1 && !adds[0].includes("-A") && adds[0].includes("--literal-pathspecs"), JSON.stringify(adds));
});

test("wrong targets: unapproved repo, denied-project-like path, symlink to the repo, symlink escape, nested repo, gitfile", async () => {
  const s = sandbox();
  const o = sandbox();
  await approve(s);
  // An unapproved repository (with its own valid fingerprint).
  let before = snapshot(o.root, o.remote);
  let out = await ops.perform({ op: "stage", paths: ["notes.txt"], root: o.root, on: null, fp: await fp(o.root) });
  assert.match(out.error, /not approved/);
  assert.equal((await confirmed(o.root, { op: "stage", paths: ["notes.txt"] })).run, undefined);
  assert.equal(snapshot(o.root, o.remote), before);
  // Layer 3 alone in the unapproved repo.
  assert.equal((await P.exec("git", ["--literal-pathspecs", "add", "--", "notes.txt"], { cwd: o.root })).code, 126);
  // A symlink to the approved repository: not its canonical path.
  const link = join(s.dir, "link to repo");
  symlinkSync(s.root, link);
  out = await ops.perform({ op: "stage", paths: ["notes.txt"], root: link, on: null, fp: await fp(link) });
  assert.match(out.error, /not approved/);
  // The approved entry itself given as a symlink: preflight resolves it and refuses.
  await setPolicy({ writes: true, writeRepos: [{ root: link, remote: s.remote, disableHooks: true }] });
  assert.match(String(await P.repoCheck(link)), /not the approved repository's top folder/);
  assert.equal((await P.exec("git", ["--literal-pathspecs", "add", "--", "notes.txt"], { cwd: link })).code, 126);
  await approve(s);
  // A symlink inside the approved repository pointing at another repository.
  symlinkSync(o.root, join(s.root, "escape"));
  assert.equal((await P.exec("git", ["--literal-pathspecs", "add", "--", "notes.txt"], { cwd: join(s.root, "escape") })).code, 126);
  before = snapshot(o.root, o.remote);
  // A nested repository under the approved folder, approved by mistake as the parent's path.
  const nested = join(s.root, "nested");
  mkdirSync(nested); git(nested, "init", "-q");
  writeFileSync(join(nested, "n.txt"), "n\n");
  await setPolicy({ writes: true, writeRepos: [{ root: s.root, remote: s.remote }, { root: nested }] });
  assert.equal(await P.repoCheck(nested), null); // its own top folder and .git: a real repository
  await approve(s);
  assert.match(String(await P.repoCheck(nested)), /not approved/);
  // A gitfile (linked worktree) at an approved path: refused.
  const wt = join(s.dir, "worktree");
  git(s.root, "worktree", "add", "-q", wt, "-b", "wt");
  const wtReal = realpathSync(wt);
  await setPolicy({ writes: true, writeRepos: [{ root: wtReal, remote: s.remote }] });
  assert.match(String(await P.repoCheck(wtReal)), /unexpected Git folder/);
  assert.equal(snapshot(o.root, o.remote), before);
});

test("paths with spaces work; GIT_DIR-style variables are refused", async () => {
  const s = sandbox("repo with spaces");
  await approve(s);
  writeFileSync(join(s.root, "file with spaces.ts"), "export const a = 1;\n");
  let out = await confirmAndPerform(s.root, { op: "stage", paths: ["file with spaces.ts"] });
  assert.equal(out.error, undefined, out.error);
  out = await confirmAndPerform(s.root, { op: "commit", message: "spaces" });
  assert.equal(out.error, undefined, out.error);
  assert.match(git(s.root, "show", "--name-only", "--format=", "HEAD"), /file with spaces\.ts/);
  env.GIT_INDEX_FILE = "/tmp/elsewhere";
  try { assert.match(String(await P.repoCheck(s.root)), /Git variables are set/); } finally { delete env.GIT_INDEX_FILE; }
});

test("network: only the approved bare remote; extra or rewritten remotes and upload-pack settings refuse", async () => {
  const s = sandbox();
  await approve(s);
  const before = () => snapshot(s.root, s.remote);
  let b = before();
  // A second remote somewhere else.
  git(s.root, "remote", "add", "evil", join(s.dir, "elsewhere.git"));
  let out = await confirmAndPerform(s.root, { op: "fetch" });
  assert.match(String(out.error), /not approved/);
  git(s.root, "remote", "remove", "evil");
  // origin's push URL pointed elsewhere.
  git(s.root, "remote", "set-url", "--push", "origin", "https://example.invalid/r.git");
  out = await confirmAndPerform(s.root, { op: "push", branch: "main", remote: "origin", remoteBranch: "main", track: false });
  assert.ok(out.error);
  git(s.root, "remote", "set-url", "--push", "origin", s.remote);
  // insteadOf rewriting the approved URL.
  git(s.root, "config", `url.https://example.invalid/.insteadOf`, s.remote);
  assert.equal((await P.exec("env", ["GIT_TERMINAL_PROMPT=0", "git", "fetch", "--all", "--prune"], { cwd: s.root })).code, 126);
  git(s.root, "config", "--unset", `url.https://example.invalid/.insteadOf`);
  // A configured upload-pack program.
  git(s.root, "config", "remote.origin.uploadpack", "touch /tmp/pwned; git-upload-pack");
  assert.match((await P.exec("env", ["GIT_TERMINAL_PROMPT=0", "git", "fetch", "--all", "--prune"], { cwd: s.root })).stderr, /settings that could run programs/);
  git(s.root, "config", "--unset", "remote.origin.uploadpack");
  // An entry with no approved remote: no network at all.
  await setPolicy({ writes: true, writeRepos: [{ root: s.root }] });
  assert.equal((await P.exec("env", ["GIT_TERMINAL_PROMPT=0", "git", "fetch", "--all", "--prune"], { cwd: s.root })).code, 126);
  assert.equal(before(), b);
  // Back to normal: fetch works and runs with the file transport only.
  await approve(s);
  started.length = 0;
  out = await confirmAndPerform(s.root, { op: "fetch" });
  assert.equal(out.error, undefined, out.error);
  const f = started.find((x) => x.includes("fetch") && x[0] === "env");
  assert.ok(f.includes("protocol.allow=never") && f.includes("protocol.file.allow=always"), JSON.stringify(f));
});

test("hooks: off in the sandbox entry (a failing pre-commit hook does not run); on otherwise", async () => {
  const s = sandbox();
  const marker = join(s.dir, "hook-ran");
  writeFileSync(join(s.root, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
  chmodSync(join(s.root, ".git", "hooks", "pre-commit"), 0o755);
  await setPolicy({ writes: true, writeRepos: [{ root: s.root, remote: s.remote, disableHooks: false }] });
  let out = await confirmAndPerform(s.root, { op: "commit", message: "with hooks" });
  assert.ok(out.error, "the hook refuses the commit: hooks do run without disableHooks");
  assert.ok(existsSync(marker));
  rmSync(marker);
  await approve(s); // disableHooks: true
  out = await confirmAndPerform(s.root, { op: "commit", message: "hooks off" });
  assert.equal(out.error, undefined, out.error);
  assert.equal(existsSync(marker), false, "the hook did not run");
});

test("discard: typed confirmation, recovery stash verified, and the change brought back with stash-apply", async () => {
  const s = sandbox();
  await approve(s);
  const original = readFileSync(join(s.root, "app.ts"), "utf8");
  const wrong = await confirmed(s.root, { op: "discard", path: "app.ts" }, { typed: "app" });
  assert.equal(wrong.run, null);
  assert.match(wrong.panel.note.error, /did not match/);
  assert.equal(readFileSync(join(s.root, "app.ts"), "utf8"), original);
  const c = await confirmed(s.root, { op: "discard", path: "app.ts" }, { typed: "app.ts" });
  assert.equal(c.dialog.typed, "app.ts");
  const out = await ops.perform(c.run);
  assert.equal(out.error, undefined, out.error);
  assert.match(out.note, /Kept as a stash/);
  assert.notEqual(readFileSync(join(s.root, "app.ts"), "utf8"), original);
  assert.match(git(s.root, "stash", "list"), /Discarded: app.ts/);
  const back = await confirmAndPerform(s.root, { op: "stash-apply", ref: "stash@{0}" });
  assert.equal(back.error, undefined, back.error);
  assert.equal(readFileSync(join(s.root, "app.ts"), "utf8"), original);
  // Discard all, untracked included, typed DISCARD, and recovered.
  const d = await confirmed(s.root, { op: "discard-all" }, { typed: "DISCARD", includeUntracked: true });
  assert.equal(d.dialog.typed, "DISCARD");
  assert.equal((await ops.perform(d.run)).error, undefined);
  assert.equal(git(s.root, "status", "--porcelain"), "");
  assert.equal((await confirmAndPerform(s.root, { op: "stash-apply", ref: "stash@{0}" })).error, undefined);
  assert.equal(readFileSync(join(s.root, "notes.txt"), "utf8"), "untracked\n");
  assert.equal(readFileSync(join(s.root, "app.ts"), "utf8"), original);
});

test("disabled operations and destructive commands stay refused with writes on", async () => {
  const s = sandbox();
  await approve(s);
  const before = snapshot(s.root, s.remote);
  const sha = git(s.root, "rev-parse", "HEAD");
  for (const r of [{ op: "tag", name: "v1", at: sha }, { op: "tag-delete", name: "v1" }, { op: "tag-push", name: "v1", remote: "origin" },
    { op: "stash", message: "m" }, { op: "stash-pop", ref: "stash@{0}" }, { op: "stash-drop", ref: "stash@{0}" },
    { op: "branch-delete", name: "main" }, { op: "forward", branch: "x", remote: "origin", remoteBranch: "main" }]) {
    const c = await confirmed(s.root, r);
    assert.equal(c.run, undefined, r.op);
    assert.match(String(c.refused), /disabled/);
    assert.match((await ops.perform({ ...r, root: s.root, on: null, fp: await fp(s.root) })).error, /disabled/);
  }
  for (const [c, a] of [["git", ["--literal-pathspecs", "reset", "--hard"]], ["git", ["clean", "-fdx"]], ["git", ["--literal-pathspecs", "checkout", "--", "app.ts"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "--force", "origin", "refs/heads/main:refs/heads/main"]],
    ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "origin", "+refs/heads/main:refs/heads/main"]], ["git", ["--literal-pathspecs", "branch", "-D", "--", "main"]],
    ["git", ["--literal-pathspecs", "commit", "--amend", "-m", "x"]], ["git", ["--literal-pathspecs", "add", "-A"]]]) {
    assert.equal((await P.exec(c, a, { cwd: s.root })).code, 126, `${c} ${a.join(" ")}`);
  }
  assert.equal(snapshot(s.root, s.remote), before);
});

test("git-diff hunk staging: allowed in the sandbox only, and unstaging a hunk works", async () => {
  const s = sandbox();
  await approve(s);
  const src = readFileSync(local("git-diff/main.js"), "utf8");
  const APPLY = /const APPLY = '([^']*)';/.exec(src)[1];
  const diff = git(s.root, "diff", "-U3", "--", "app.ts") + "\n";
  const first = diff.split(/\n(?=@@)/);
  const hunk = `${first[0]}\n${first[1]}\n`;
  let r = await P.exec("sh", ["-c", APPLY, "git-diff-apply", hunk], { cwd: s.root });
  assert.equal(r.code, 0, r.stderr);
  assert.match(git(s.root, "diff", "--cached", "--", "app.ts"), /v1 = 100/);
  assert.doesNotMatch(git(s.root, "diff", "--cached", "--", "app.ts"), /v18 = 180/);
  r = await P.exec("sh", ["-c", APPLY, "git-diff-apply", hunk, "--reverse"], { cwd: s.root });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(s.root, "diff", "--cached", "--", "app.ts"), "");
  const o = sandbox();
  assert.equal((await P.exec("sh", ["-c", APPLY, "git-diff-apply", hunk], { cwd: o.root })).code, 126);
});

test("emergency switch: writes:false (or no policy file) refuses everything again within the cache time", async () => {
  const s = sandbox();
  await approve(s);
  const c = await confirmed(s.root, { op: "stage", paths: ["notes.txt"] });
  await setPolicy({ writes: false, writeRepos: [{ root: s.root, remote: s.remote, disableHooks: true }] });
  const before = snapshot(s.root, s.remote);
  assert.match((await ops.perform(c.run)).error, /writes:false/);
  assert.equal((await P.exec("git", ["--literal-pathspecs", "add", "--", "notes.txt"], { cwd: s.root })).code, 126);
  await setPolicy(null);
  assert.equal((await P.exec("git", ["--literal-pathspecs", "add", "--", "notes.txt"], { cwd: s.root })).code, 126);
  assert.equal(snapshot(s.root, s.remote), before);
});

// ---------------------------------------------------------------------------------------------
// Fix 0011: consecutive operations from the panel. The confirmation dialog's last step
// (ops.request -> refusedByPolicy -> policy()) may start the policy read in the dialog's own
// copy, which closes at once: that read never settles. It must not hold up anyone else.

const realRead = globalThis.__herdrB.readTextFile;
// Past the policy's 5 s cache, for the rest of a test.
function later(ms) { shift += ms; const at = shift, now = Date.now; Date.now = () => now() + at; return () => { Date.now = now; }; }
// The read the closing dialog starts: it never answers.
function dyingRead() { globalThis.__herdrB.readTextFile = () => { globalThis.__herdrB.readTextFile = realRead; return new Promise(() => {}); }; }
const within = (p, ms, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`${what}: still waiting after ${ms} ms`)), ms))]);

test("0011: a policy read that never settles does not hold up later callers", async () => {
  const s = sandbox(); await approve(s);
  const back = later(10 * 60000);
  try {
    dyingRead();
    P.policy().catch(() => {}); // the dialog's, abandoned
    const p = await within(P.policy(), 2000, "policy()");
    assert.equal(p.writes, true);
    assert.equal(P.repoEntry(s.root, p)?.root, s.root);
  } finally { back(); }
});

function panelFor(s) {
  const panel = view(local("git-panel/main.js"), { ops, gate, policy: P.policy, openOverlay: (o) => overlays.push(o), Date, JSON, Map, Set });
  Object.assign(panel, { root: s.root, on: null, drafts: new Map(), writers: new Map(), pending: {}, busy: null, job: null, note: null, index: new Map(),
    input: { value: () => "", set_value() {} }, refresh() {}, status: { branch: "main", staged: [], unstaged: [] } });
  panel.showDraft(JSON.stringify([null, s.root]));
  return panel;
}
// A click on a row's button, then the dialog's Confirm as confirm.js sends it: its copy closes
// and its last policy() read never answers. `cancel` closes the dialog instead.
async function click(panel, r, { cancel = false, before } = {}) {
  const cx = { notify() {} };
  overlays.length = 0;
  await within(panel.act({ root: panel.root, on: null, expect: { branch: "main" }, ...r }, cx), 3000, `${r.op} click`);
  const c = overlays[0]?.props.confirm;
  if (!c || cancel) return { dialog: c, note: panel.note };
  before?.();
  const back = later(10 * 60000);
  try {
    dyingRead();
    ops.refusedByPolicy({ op: c.op, root: c.root }); // what ops.request() runs in the dialog's copy
    await within(panel.act({ op: c.op, root: c.root, on: c.on, nonce: c.nonce }, cx), 3000, `${r.op} confirmed`);
  } finally { back(); }
  return { dialog: c, note: panel.note };
}

test("0011: stage then unstage at once from the panel, each confirmed; busy is released every time", async () => {
  const s = sandbox(); await approve(s);
  const panel = panelFor(s);
  let r = await click(panel, { op: "stage", paths: ["notes.txt"] });
  assert.equal(r.dialog.title, "Stage 1 file?");
  assert.equal(panel.busy, null);
  assert.match(git(s.root, "status", "--porcelain", "--", "notes.txt"), /^A  notes.txt/);
  r = await click(panel, { op: "unstage", paths: ["notes.txt"] });
  assert.equal(r.dialog.title, "Unstage 1 file?");
  assert.deepEqual([...r.dialog.files], ["A  notes.txt"]);
  assert.equal(panel.busy, null);
  assert.match(git(s.root, "status", "--porcelain", "--", "notes.txt"), /^\?\? notes.txt/);
  // And again, the other way round: the panel keeps answering.
  await click(panel, { op: "stage", paths: ["notes.txt"] });
  await click(panel, { op: "unstage", paths: ["notes.txt"] });
  assert.equal(panel.busy, null);
  assert.match(git(s.root, "status", "--porcelain", "--", "notes.txt"), /^\?\? notes.txt/);
});

test("0011: busy is released after a refused run and after a cancel; a click while busy says so", async () => {
  const s = sandbox(); await approve(s);
  const panel = panelFor(s);
  // Refused: the repository changes between the dialog and Confirm.
  const before = snapshot(s.root, s.remote);
  const r = await click(panel, { op: "stage", paths: ["notes.txt"] }, { before: () => writeFileSync(join(s.root, "notes.txt"), "changed\n") });
  assert.match(r.note.error, /changed after you confirmed/);
  assert.equal(panel.busy, null);
  assert.match(git(s.root, "status", "--porcelain", "--", "notes.txt"), /^\?\? notes.txt/);
  // Cancelled: nothing runs, nothing is held.
  const c = await click(panel, { op: "stage", paths: ["notes.txt"] }, { cancel: true });
  assert.ok(c.dialog);
  assert.equal(panel.busy, null);
  assert.match(git(s.root, "status", "--porcelain", "--", "notes.txt"), /^\?\? notes.txt/);
  // The next one still works.
  await click(panel, { op: "stage", paths: ["notes.txt"] });
  assert.match(git(s.root, "status", "--porcelain", "--", "notes.txt"), /^A  notes.txt/);
  assert.notEqual(snapshot(s.root, s.remote), before);
  // While something runs: the gate refuses with a message, nothing is opened.
  panel.busy = "stage"; overlays.length = 0;
  await panel.act({ root: s.root, on: null, op: "unstage", paths: ["notes.txt"] }, { notify() {} });
  assert.equal(overlays.length, 0);
  assert.match(panel.note.error, /still running/);
  // And a row button clicked while busy leaves the same message (it used to do nothing).
  const src = readFileSync(local("git-panel/main.js"), "utf8");
  assert.match(src, /else if \(this\.busy && !o\.off\) this\.note = \{ error: "Something is still running/);
});

// ---------------------------------------------------------------------------------------------
// Fix 0012: a request left in shared state kept its own `at` (the commit a new branch starts
// at) only until ops.request() stamped the time over it: the dialog showed "Starts at 1796860"
// (Date.now()) and the command would have named that number.

// ops.js with a real shared store, as the dialog's copy and the panel use it.
function sharedOps() {
  let stored = null;
  const o = functionsFrom(local("git-panel/ops.js"), {
    exec: P.exec, sh, READ, parseStatus, guard: guardMod.guard, probe: guardMod.probe, fingerprint: guardMod.fingerprint, home: () => "/nonexistent",
    policy: P.policy, writesAllowed: P.writesAllowed, writesAllowedFor: P.writesAllowedFor, repoCheck: P.repoCheck,
    notify() {}, shared: () => stored, setShared: (_k, v) => { stored = v; }, Date: { now: () => Date.now() },
  }, ["request", "take"]);
  return o;
}

test("0012: a branch request keeps the commit it starts at through ops.request() and take()", async () => {
  const s = sandbox(); await approve(s);
  const head = git(s.root, "rev-parse", "HEAD");
  const q = sharedOps();
  // What naming.js sends for "New Branch…" on the current commit.
  q.request({ op: "branch", root: s.root, on: null, name: "test/herdr-branch", at: head, go: true, expect: { refs: [["HEAD", head]] } });
  const r = q.take(() => true);
  assert.equal(r.at, head, "at is still the commit, not the time");
  assert.equal(typeof r.sentAt, "number");
  // A stale request is still dropped (freshness reads sentAt).
  q.request({ op: "branch", root: s.root, on: null, name: "x", at: head });
  const back = later(10 * 60000);
  try { assert.equal(q.take(() => true), null); } finally { back(); }
});

test("0012: New Branch from the panel shows and creates the branch at the right commit", async () => {
  const s = sandbox(); await approve(s);
  git(s.root, "commit", "-q", "-m", "Remote work"); // README.md was staged: HEAD moves
  const head = git(s.root, "rev-parse", "HEAD"), parent = git(s.root, "rev-parse", "HEAD~1");
  const panel = panelFor(s), q = sharedOps(), cx = { notify() {} };
  for (const [name, at, go] of [["test/herdr-branch", head, true], ["from-parent", parent, false]]) {
    q.request({ op: "branch", root: s.root, on: null, name, at, go, ...(go ? { expect: { refs: [["HEAD", at]] } } : {}) });
    overlays.length = 0;
    await panel.act(q.take(() => true), cx);
    const c = overlays[0]?.props.confirm;
    assert.ok(c, panel.note?.error);
    const starts = c.rows.find(([k]) => k === "Starts at")[1];
    assert.equal(starts, `${at.slice(0, 7)} · ${git(s.root, "log", "-1", "--format=%s", at)}`);
    await panel.act({ op: c.op, root: c.root, on: c.on, nonce: c.nonce }, cx);
    assert.equal(panel.note?.error, undefined, panel.note?.error);
    assert.equal(git(s.root, "rev-parse", `refs/heads/${name}`), at);
  }
  assert.equal(git(s.root, "symbolic-ref", "--short", "HEAD"), "test/herdr-branch");
  assert.equal(panel.busy, null);
});

test("0012: a start that is not a full commit id is refused by every layer", async () => {
  const s = sandbox(); await approve(s);
  const before = snapshot(s.root, s.remote), head = git(s.root, "rev-parse", "HEAD");
  for (const at of [String(Date.now()), head.slice(0, 7), "main", "HEAD", "1796860804692", "0".repeat(40)]) {
    // The dialog does not open.
    const d = await confirmed(s.root, { op: "branch", name: "nb", at, go: false });
    assert.ok(d.refused, `${at}: dialog refused`);
    // Layer 2, with a confirmed fingerprint.
    const out = await ops.perform({ op: "branch", root: s.root, on: null, name: "nb", at, go: false, fp: await fp(s.root) });
    assert.ok(out.error, `${at}: layer 2 refused`);
  }
  // Layer 3 alone.
  const p = P.current();
  assert.ok(P.verdict("git", ["--literal-pathspecs", "switch", "-c", "nb", "1796860804692"], p, s.root));
  assert.ok(P.verdict("git", ["--literal-pathspecs", "branch", "--", "nb", "1796860804692"], p, s.root));
  assert.equal(snapshot(s.root, s.remote), before);
});
