// Tests for policy.js (patch 0004). Run: node --test tests/  (from the powertools folder)
// policy.js imports "herdr"; it is loaded here with that import pointed at a mock.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "policy-test-"));
const calls = [];
let policyText = null;
globalThis.__herdrMock = {
  exec: async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; },
  readTextFile: async () => policyText,
  appHome: () => "/H",
};
writeFileSync(join(dir, "herdr.mjs"), "export const exec=(...a)=>globalThis.__herdrMock.exec(...a);export const readTextFile=(...a)=>globalThis.__herdrMock.readTextFile(...a);export const appHome=()=>globalThis.__herdrMock.appHome();");
writeFileSync(join(dir, "policy.mjs"), readFileSync(join(here, "..", "shared", "policy.js"), "utf8").replace('from "herdr"', 'from "./herdr.mjs"'));
const P = await import(join(dir, "policy.mjs"));
const OFF = { writes: false, github: false, aiMessage: false, htmlPreview: false };
const ON = { writes: true, github: true, aiMessage: true, htmlPreview: true };

// Every mutation Power Tools can issue (ops.js perform(), git-diff stageHunk(), write.js, hub.js).
const WRITES = [
  ["git", ["--literal-pathspecs", "add", "-A", "--", "a.txt"]],
  ["git", ["--literal-pathspecs", "add", "-A"]],
  ["git", ["--literal-pathspecs", "reset", "-q", "--", "a.txt"]],
  ["git", ["--literal-pathspecs", "commit", "-m", "x"]],
  ["git", ["--literal-pathspecs", "switch", "--", "main"]],
  ["git", ["--literal-pathspecs", "switch", "--track", "--", "origin/x"]],
  ["git", ["--literal-pathspecs", "switch", "-c", "new", "abc"]],
  ["git", ["--literal-pathspecs", "branch", "--", "new", "abc"]],
  ["git", ["--literal-pathspecs", "branch", "-d", "--", "old"]],
  ["git", ["--literal-pathspecs", "tag", "--", "v1", "abc"]],
  ["git", ["--literal-pathspecs", "tag", "-d", "--", "v1"]],
  ["git", ["stash", "push", "--include-untracked"]],
  ["git", ["--literal-pathspecs", "stash", "apply", "stash@{0}"]],
  ["git", ["--literal-pathspecs", "stash", "pop", "stash@{0}"]],
  ["git", ["--literal-pathspecs", "stash", "drop", "stash@{0}"]],
  ["git", ["--literal-pathspecs", "restore", "--", "a"]],
  ["git", ["--literal-pathspecs", "checkout", "--", "a"]],
  ["git", ["--literal-pathspecs", "apply", "--cached", "-"]],
  ["git", ["--literal-pathspecs", "rm", "a"]],
  ["git", ["--literal-pathspecs", "clean", "-fd"]],
  ["git", ["merge", "x"]], ["git", ["rebase", "x"]], ["git", ["cherry-pick", "x"]], ["git", ["revert", "x"]],
  ["git", ["update-index", "--add", "a"]], ["git", ["update-ref", "HEAD", "x"]], ["git", ["gc"]],
  ["git", ["symbolic-ref", "HEAD", "refs/heads/x"]], ["git", ["config", "user.name", "x"]],
  ["git", ["-c", "alias.x=!rm -rf /", "x"]], ["git", ["hash-object", "-w", "f"]],
  ["git", ["worktree", "add", "../x"]], ["git", ["notes", "add", "-m", "x"]],
  ["env", ["GIT_TERMINAL_PROMPT=0", "git", "fetch", "--all", "--prune"]],
  ["env", ["GIT_TERMINAL_PROMPT=0", "git", "pull", "--ff-only"]],
  ["env", ["GIT_TERMINAL_PROMPT=0", "git", "push", "origin", "refs/heads/a:refs/heads/a"]],
  ["env", ["GIT_TERMINAL_PROMPT=0", "git", "fetch", "origin", "refs/heads/a:refs/heads/b"]],
  ["sh", ["-c", 'patch=$1; shift; printf "%s" "$patch" | git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" -', "git-diff-apply", "P"]],
  ["sh", ["-c", 'f=$1; shift; git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" - < "$f"', "git-diff-apply", "/f"]],
  ["sh", ["-c", "cd x && git commit -m y"]], ["sh", ["-c", "git status; git push"]], ["sh", ["-c", "x=$(git add .)"]],
  ["gh", ["pr", "list"]], ["gh", ["api", "x"]],
  ["sh", ["-c", "{\n  gh run view --job \"$1\" --repo \"$2\" --log-failed 2>&1\n} | tail -c 32768", "gh-log", "1", "o/r"]],
  ["claude", ["-p", "--model", "haiku"]], ["codex", ["exec", "--model", "x"]],
  ["python3", ["/H/mods/file-editor/html-preview.py"]],
  ["rm", ["-rf", "--", "/Users/me/project"]], ["find", ["/", "-exec", "rm", "{}", "+"]],
  ["mktemp", ["-d", "/tmp/x.XXXX"]], ["curl", ["https://x"]], ["open", ["https://x"]], ["node", ["x.js"]],
  ["npx", ["prettier"]], ["prettier", ["--write", "a"]], ["bash", ["x.sh"]],
];

// Reads Power Tools needs (git.js, main.js, git-guard.js, checkout.js, ops.js, preview.js, link.js).
const READS = [
  ["git", ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "diff", "--no-ext-diff", "HEAD", "--", "a"]],
  ["git", ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--branch"]],
  ["git", ["for-each-ref", "--format=%(refname)"]], ["git", ["stash", "list", "-z"]], ["git", ["remote"]],
  ["git", ["log", "--format=%H", "-n", "100"]], ["git", ["show", "abc"]], ["git", ["rev-parse", "--show-toplevel", "--show-prefix"]],
  ["git", ["symbolic-ref", "-q", "HEAD"]], ["git", ["hash-object", "-t", "tree", "/dev/null"]], ["git", ["ls-tree", "-r", "-z", "--name-only", "x^3"]],
  ["git", ["merge-base", "a", "b"]], ["git", ["cat-file", "blob", "x"]], ["git", ["--exec-path"]], ["git", ["ls-files", "--unmerged"]],
  ["git", ["branch", "--list"]], ["git", ["config", "--get", "core.ignorecase"]],
  ["sh", ["-c", 'export LC_ALL=C\nunset CDPATH\ntop=$(git -C "$1" rev-parse --show-toplevel) || exit 3\ncd -P "$1" || exit 1\ndir=$(git rev-parse --absolute-git-dir) || exit 1\ncommon=$(git rev-parse --git-common-dir) || exit 1', "git-probe", "/r"]],
  ["sh", ["-c", 'ref=$1\nshift\ncommon=$(git rev-parse --path-format=absolute --git-common-dir) || exit 1\nfor dir do\n  if [ "$(git -C "$dir" symbolic-ref -q HEAD 2>/dev/null)" = "$ref" ] &&\n     [ "$(git -C "$dir" rev-parse --is-inside-work-tree 2>/dev/null)" = true ]; then\n    other=$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)\n  fi\ndone', "checkouts"]],
  ["sh", ["-c", `git cat-file blob "$1" | LC_ALL=C awk -v first="$2" -v last="$3" 'NR >= first {print substr($0, 1, 8004)} NR == last {exit}'`, "ctx", "x", "1", "2"]],
  ["sh", ["-c", 'find "$1" -maxdepth "$2" \\( -name node_modules \\) -prune -o -name .git -print -prune 2>/dev/null | head -n 80', "git-panel", "/r", "2"]],
  ["test", ["-f", "/r/a.ts"]], ["rm", ["-f", "--", "/H/data/file-editor-preview/x"]],
  ["find", ["/H/data/file-editor-preview", "-mindepth", "1", "-exec", "rm", "-rf", "--", "{}", "+"]],
  ["mktemp", ["-d", "/H/data/file-editor-preview/preview.XXXXXXXX"]], ["sips", ["-g", "pixelWidth", "x"]],
];

test("with everything off, every mutation, network and program path is refused", () => {
  for (const [cmd, args] of WRITES) assert.ok(P.verdict(cmd, args, OFF), `should block: ${cmd} ${args.join(" ")}`);
});

test("with everything off, every read Power Tools needs is allowed", () => {
  for (const [cmd, args] of READS) assert.equal(P.verdict(cmd, args, OFF), null, `should allow: ${cmd} ${args.join(" ")}`);
});

test("data-folder escapes are refused even with every flag on", () => {
  assert.ok(P.verdict("rm", ["-rf", "/H/data/../layouts"], ON));
  assert.ok(P.verdict("rm", ["-rf", "/Users/me"], ON));
  assert.ok(P.verdict("curl", ["x"], ON));
  assert.ok(P.verdict("git", ["-c", "alias.x=!sh", "x"], ON));
});

test("exec() refuses without starting anything and fails closed without a policy file", async () => {
  policyText = null; calls.length = 0;
  const r = await P.exec("git", ["commit", "-m", "x"]);
  assert.equal(r.code, 126);
  assert.match(r.stderr, /blocked by local policy/);
  assert.equal(calls.length, 0);
  assert.equal(P.writesAllowed(), false);
});

test("an invalid or truthy-but-not-true policy file is still all off", async () => {
  for (const text of ["{", '{"writes":"true","github":1}', "[]", '"yes"']) {
    policyText = text;
    // Expire the 5 s cache.
    const now = Date.now; Date.now = () => now() + 60000;
    try { await P.policy(); } finally { Date.now = now; }
    const c = P.current();
    assert.deepEqual({ writes: c.writes, github: c.github, aiMessage: c.aiMessage, htmlPreview: c.htmlPreview }, OFF, text);
    assert.equal(c.writeRepos.length, 0, text);
  }
});

test("allowed git reads run with fsmonitor off and no optional locks", async () => {
  policyText = JSON.stringify(OFF); calls.length = 0;
  await P.exec("git", ["status", "--porcelain=v2"]);
  assert.deepEqual(calls[0], ["git", "--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2"]);
});
