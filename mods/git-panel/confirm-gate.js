// Phase B (patch 0009): every Git change the panel makes is confirmed first, in a dialog that
// says what will happen. A request for a change that reaches act() (a button, Cmd+Enter, a menu,
// a palette command, a request left in shared state) is never run as it is: admit() reads the
// repository, describes the change, takes the state's fingerprint (git-guard.js) and opens the
// dialog (confirm.js). The dialog answers with a one-time nonce; only the request kept here for
// that nonce runs, once, and ops.perform() compares the fingerprint again just before it.

import { openOverlay } from "herdr";
import { exec, policy, repoCheck } from "./policy.js";
import { READ, parseStatus } from "./git.js";
import { fingerprint } from "./git-guard.js";
import * as ops from "./ops.js";

const MOD = "git-panel";
// A confirmation not answered in time is dropped: the state it showed is old.
const VALID = 120000;
const LIMIT = 200;

const nonce = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
const base = (path) => path.replace(/\/$/, "").slice(path.replace(/\/$/, "").lastIndexOf("/") + 1);

// What the dialog shows, and the exact request that will run: { request, title, rows, files,
// warnings, button, typed?, message? } or { error }.
async function describe(r, git) {
  const st = await git(["status", "--porcelain=v2", "-z", "--branch", "--no-renames", "--untracked-files=all"]);
  if (st.code !== 0) return { error: st.stderr.trim() || "The repository could not be read" };
  const s = parseStatus(st.stdout);
  const head = s.oid ? s.oid.slice(0, 7) : "(no commit yet)";
  const dirty = s.staged.length + s.unstaged.length;
  const rows = [["Repository", r.root], ["Branch", `${s.branch ?? "(detached)"} · ${head}`]];
  const keep = { root: r.root, on: r.on ?? null, op: r.op };
  const uncommitted = dirty ? [`${dirty} uncommitted change${dirty === 1 ? "" : "s"} in this checkout.`] : [];
  const list = (files) => files.map((f) => `${f.mark}  ${f.path}`);
  const pick = (files, wanted, what) => {
    const known = new Set(files.map((f) => f.path));
    const paths = wanted?.length ? wanted : files.map((f) => f.path);
    const missing = paths.find((p) => !known.has(p));
    return missing ? { error: `“${missing}” is not ${what} now: refresh and try again` } : { paths };
  };
  switch (r.op) {
    case "stage": {
      const files = s.unstaged.filter((f) => f.mark !== "!");
      const got = pick(files, r.paths, "an unstaged file");
      if (got.error) return got;
      if (!got.paths.length) return { error: "Nothing to stage" };
      return { request: { ...keep, paths: got.paths }, title: `Stage ${got.paths.length} file${got.paths.length === 1 ? "" : "s"}?`, rows,
        files: list(files.filter((f) => got.paths.includes(f.path))), warnings: [], button: "Stage" };
    }
    case "unstage": {
      const got = pick(s.staged, r.paths, "a staged file");
      if (got.error) return got;
      if (!got.paths.length) return { error: "Nothing to unstage" };
      return { request: { ...keep, paths: got.paths }, title: `Unstage ${got.paths.length} file${got.paths.length === 1 ? "" : "s"}?`, rows,
        files: list(s.staged.filter((f) => got.paths.includes(f.path))), warnings: ["The changes stay in the files; only the index changes."], button: "Unstage" };
    }
    case "commit": {
      if (!s.staged.length) return { error: "Nothing is staged: stage the files to commit first" };
      const message = String(r.message ?? "").trim();
      if (!message) return { error: "Write a commit message first" };
      const left = s.unstaged.length;
      return { request: { ...keep, message }, title: `Commit ${s.staged.length} staged file${s.staged.length === 1 ? "" : "s"}?`, rows, message,
        files: list(s.staged), warnings: left ? [`${left} unstaged or untracked change${left === 1 ? " is" : "s are"} NOT included.`] : [], button: "Commit" };
    }
    case "switch": case "track": {
      const name = r.op === "switch" ? r.branch : r.name;
      return { request: { ...keep, ...(r.op === "switch" ? { branch: r.branch } : { name: r.name }) },
        title: r.op === "switch" ? `Switch to “${name}”?` : `Switch to “${name}” as a new local branch?`, rows: [...rows, ["Target", name]], files: [],
        warnings: uncommitted.length ? [...uncommitted, "They are carried to the other branch, or Git refuses if they would be overwritten."] : [], button: "Switch" };
    }
    case "branch": {
      // Fix 0012: the start is a full id of a commit in this repository, shown with its subject.
      if (!ops.COMMIT(r.at)) return { error: "The commit the branch starts at is not known: refresh and try again" };
      const start = await git(["log", "-1", "--format=%H%x1f%s", `${r.at}^{commit}`, "--"]);
      const [sha, subject] = start.stdout.trim().split("");
      if (start.code !== 0 || sha !== r.at) return { error: "The commit the branch starts at is not in this repository: refresh and try again" };
      return { request: { ...keep, name: r.name, at: r.at, go: Boolean(r.go) }, title: `Create the branch “${r.name}”${r.go ? " and switch to it" : ""}?`,
        rows: [...rows, ["Starts at", `${r.at.slice(0, 7)} · ${subject ?? ""}`]], files: [],
        warnings: r.go && uncommitted.length ? [...uncommitted, "They are carried to the new branch."] : [], button: "Create" };
    }
    case "fetch": case "pull": case "push": {
      const remotes = (await git(["remote"])).stdout.split("\n").filter(Boolean);
      const urls = [];
      for (const name of remotes) urls.push(`${name} → ${(await git(["remote", "get-url", name])).stdout.trim()}`);
      if (r.op === "fetch") {
        return { request: keep, title: "Fetch from every remote?", rows: [...rows, ...urls.map((u) => ["Remote", u])], files: [],
          warnings: ["--prune: remote branches deleted on the remote are removed here. Local branches and files are not touched."], button: "Fetch" };
      }
      if (r.op === "pull") {
        if (!s.upstream) return { error: "This branch has no upstream to pull from" };
        if (r.expect?.branch !== undefined && r.expect.branch !== s.branch) return { error: "The branch changed: refresh and try again" };
        return { request: { ...keep, expect: { branch: s.branch } }, title: `Pull ${s.upstream} into ${s.branch}?`, rows: [...rows, ["Upstream", s.upstream], ...urls.map((u) => ["Remote", u])],
          files: [], warnings: [`Fast-forward only (${s.behind} commit${s.behind === 1 ? "" : "s"} known behind; a fetch runs first).`, ...uncommitted], button: "Pull" };
      }
      return pushTarget(r, s, rows, urls, keep, git);
    }
    case "discard": {
      const f = s.unstaged.find((x) => x.path === r.path);
      if (!f || f.mark === "!") return { error: `“${r.path}” has no change to discard now` };
      const both = s.staged.some((x) => x.path === r.path);
      return { request: { ...keep, path: r.path }, title: f.mark === "U" ? `Remove the untracked “${base(r.path)}”?` : `Discard the changes to “${base(r.path)}”?`, rows,
        files: list([f]), typed: base(r.path), button: f.mark === "U" ? "Remove" : "Discard",
        warnings: [`${both ? "Its staged changes go too. " : ""}Everything is kept as a recovery stash (Stashes → Apply).`] };
    }
    case "discard-all": {
      if (!dirty) return { error: "No changes to discard" };
      return { request: { ...keep, includeUntracked: false }, title: "Discard ALL changes in this repository?", rows,
        files: list([...s.staged.map((f) => ({ ...f, mark: `${f.mark}+` })), ...s.unstaged]), typed: "DISCARD", button: "Discard All", untrackedOption: true,
        warnings: ["Staged and unstaged changes go into one recovery stash (Stashes → Apply). Untracked files stay unless included below."] };
    }
    case "stash-apply": {
      const list = (await git(["stash", "list", "--format=%gd%x1f%H%x1f%gs"])).stdout.split("\n").map((l) => l.split("\x1f"));
      const found = list.find((l) => l[0] === r.ref);
      if (!found) return { error: "That stash is gone: refresh and try again" };
      const files = (await git(["stash", "show", "--include-untracked", "--name-only", r.ref])).stdout.split("\n").filter(Boolean);
      return { request: { ...keep, ref: r.ref, expect: { refs: [[r.ref, found[1]]] } }, title: `Apply the stash “${found[2] ?? r.ref}”?`, rows: [...rows, ["Stash", `${r.ref} · ${found[1].slice(0, 7)}`]],
        files, warnings: ["The stash is kept. Git refuses if it would overwrite changes here.", ...uncommitted], button: "Apply" };
    }
    default: return { error: ops.DISABLED };
  }
}

// A push of the current branch, only to its upstream (or, with none yet, to the same name on the
// remote the panel offers, which then becomes the upstream).
async function pushTarget(r, s, rows, urls, keep, git) {
  if (r.branch !== s.branch) return { error: "Only the current branch can be pushed" };
  const target = s.upstream ? s.upstream : `${r.remote}/${r.branch}`;
  if (s.upstream && (r.track || `${r.remote}/${r.remoteBranch ?? r.branch}` !== s.upstream)) return { error: "The push target is not this branch's upstream" };
  if (!s.upstream && (r.remoteBranch ?? r.branch) !== r.branch) return { error: "A new upstream must have the branch's own name" };
  const range = s.upstream ? `${s.upstream}..HEAD` : "HEAD";
  const log = await git(["log", "--format=%h %s", `-n${LIMIT}`, range, ...(s.upstream ? [] : ["--not", "--remotes"])]);
  const commits = log.stdout.split("\n").filter(Boolean);
  if (!commits.length) return { error: "Nothing to push" };
  return { request: { ...keep, branch: r.branch, remote: r.remote, remoteBranch: r.remoteBranch ?? r.branch, track: Boolean(r.track) }, title: `Push ${s.branch} to ${target}?`,
    rows: [...rows, ["Target", `${target}${r.track ? " (becomes the upstream)" : ""}`], ...urls.map((u) => ["Remote", u])],
    files: commits, filesLabel: "Commits", warnings: ["Never forced: the remote refuses if it has commits this branch lacks."], button: "Push" };
}

// The panel's gate. Resolves with the request to run, or null (a dialog was opened, or refused).
export async function admit(panel, r, cx) {
  const git = (args) => exec("git", [...READ, ...args], { cwd: r.root, on: r.on });
  const refuse = (error) => { panel.note = { error, at: Date.now() }; cx.notify(); return null; };
  if (r.nonce) {
    const c = panel.confirming;
    // Used once: a second Enter, click or copy of the reply finds nothing.
    if (!c || c.nonce !== r.nonce) return refuse("This confirmation is no longer valid: nothing was done");
    panel.confirming = null;
    if (Date.now() - c.at > VALID) return refuse("The confirmation expired: nothing was done");
    if (c.typed && r.typed !== c.typed) return refuse("The confirmation text did not match: nothing was done");
    const run = { ...c.request, fp: c.fp };
    if (run.op === "discard-all") run.includeUntracked = r.includeUntracked === true;
    return run;
  }
  if (panel.busy) return refuse("Something is still running: try again in a moment");
  if (!(await policy()).writes) return refuse(ops.BLOCKED);
  if (!ops.PHASE_B_OPS.has(r.op)) return refuse(ops.DISABLED);
  const repo = await repoCheck(r.root, r.on);
  if (repo) return refuse(repo);
  let d, fp;
  try {
    // The fingerprint first: what is described can only be newer, and a change in between makes
    // the run refuse.
    fp = await fingerprint(git);
    d = await describe(r, git);
  } catch (e) { return refuse(String(e?.message ?? e)); }
  if (d.error || !d.request) return refuse(d.error ?? "Nothing to do");
  const id = nonce();
  panel.confirming = { nonce: id, at: Date.now(), request: d.request, fp, typed: d.typed ?? null };
  const shown = Math.min(d.files.length, 10);
  const height = Math.min(640, 170 + d.rows.length * 20 + (shown ? 26 + shown * 18 : 0) + (d.files.length > shown ? 18 : 0)
    + d.warnings.length * 34 + (d.message ? 60 : 0) + (d.typed ? 70 : 0) + (d.untrackedOption ? 30 : 0));
  openOverlay({ mod: MOD, kind: "dialog", width: 560, height, props: { confirm: {
    gate: true, nonce: id, root: r.root, on: r.on ?? null, op: d.request.op, title: d.title, rows: d.rows, files: d.files,
    filesLabel: d.filesLabel ?? "Files", warnings: d.warnings, message: d.message ?? null, typed: d.typed ?? null,
    untrackedOption: Boolean(d.untrackedOption), button: d.button,
  } } });
  return null;
}
