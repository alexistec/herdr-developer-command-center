// Modified by the herdr-developer-command-center contributors from herdr-powertools 5c4ca4a (Apache-2.0); see docs/PROVENANCE.md.
// What the panel does to a repository, and how its menu and dialogs ask for it.
//
// A menu or a dialog is a short-lived copy of this mod: it is gone before a program it started
// could answer. So it leaves a request in shared state, and the panel, which stays, takes it,
// runs it and reports what went wrong. Every request has { op, root, on }, and may have
// `expect`: what must still be true when it runs (below). A request is one of:
//   { op: "fetch" }                              every remote, pruning branches gone from them
//   { op: "pull" }                               the current branch, fast-forward only
//   { op: "push", branch, remote, remoteBranch?, track }   never forced; track: also set the
//                                                upstream; remoteBranch: when its name differs
//   { op: "forward", branch, remote, remoteBranch }  a branch that is not the current one, up to
//                                                its remote's: git refuses unless it is a fast-forward
//   { op: "switch", branch }                     a local branch
//   { op: "track", name }                        a remote branch ("origin/x"), as a local one
//   { op: "branch", name, at, go }               a new branch at `at`; go: switch to it
//   { op: "branch-delete", name }                only one that is merged (`-d`)
//   { op: "tag", name, at }   { op: "tag-delete", name }   { op: "tag-push", name, remote }
//   { op: "stash", message? }                    everything uncommitted, untracked files too
//   { op: "stash-apply", ref }   { op: "stash-pop", ref }   { op: "stash-drop", ref }
//   { op: "stage", paths }  { op: "unstage", paths }     paths under root; none: everything
//   { op: "discard", path }                      the file's changes, staged ones too, kept as a stash
//   { op: "discard-all", includeUntracked }      both tracked groups, optionally untracked, kept as one stash
//   { op: "commit", message, all }               all: stage everything first
//   { op: "copy", text }   { op: "url", url }   { op: "edit", path }   { op: "show", sha }
//   { op: "failure", run }                        opens the failed run's read-only inspector
//   { op: "repo", to }   { op: "writer", id }    the panel's own (main.js): no program is run,
//                                                or none on the repository
//   { op: "open-checkout", branch, space? }      navigate to a terminal already on that branch
//
// `expect` is { branch?, refs?: [[name, sha]] }: the branch HEAD is on (null: detached) and
// what names must still lead to. The panel shows what was true a moment ago, and an agent may
// have switched branch, or a stash may have moved down the list, between the click and the
// run: then the request is refused and nothing is touched.

import { shared, setShared, home, notify } from "herdr";
// Phase 7 patch 0004: every program goes through the local policy (policy.js).
import { exec, policy, writesAllowed, writesAllowedFor, repoCheck } from "./policy.js";
import { READ, parseStatus } from "./git.js";
import { guard, probe, fingerprint } from "./git-guard.js";
import { sh } from "./sh.js";
export { probe };

const KEY = "git-panel.request";
// A request older than this was left by a window that closed before taking it.
const FRESH = 10000;
// A push or a fetch waits for the network, and a commit for the repository's hooks.
const LONG = 120000;

// Phase 7 patch 0005: the ops that change the repository or reach a remote.
export const GIT_WRITE_OPS = new Set(["fetch", "pull", "push", "forward", "switch", "track", "branch", "branch-delete",
  "tag", "tag-delete", "tag-push", "stash", "stash-apply", "stash-pop", "stash-drop", "stage", "unstage", "discard",
  "discard-all", "commit"]);
export const BLOCKED = "Read-only: Git changes are off by local policy (writes:false)";
export const NOT_APPROVED = "Read-only: this repository is not approved for Git changes";
// Phase B (patch 0009): the changes that may run, each only after the panel's confirmation.
// Stash, stash pop/drop, tags, branch deletion and fast-forwarding another branch stay off.
// `stash-apply` (keeps the stash) is how a discard is brought back.
export const PHASE_B_OPS = new Set(["stage", "unstage", "commit", "switch", "track", "branch", "fetch", "pull", "push",
  "discard", "discard-all", "stash-apply"]);
export const DISABLED = "This Git operation stays disabled by local policy";
// Layer 1: refused before it is handed to the panel. Fails closed until the policy file is read.
export function refusedByPolicy(r) {
  if (!GIT_WRITE_OPS.has(r?.op)) return false;
  policy().catch(() => {});
  const why = !writesAllowed() ? BLOCKED : !PHASE_B_OPS.has(r.op) ? DISABLED : !writesAllowedFor(r.root) ? NOT_APPROVED : null;
  if (!why) return false;
  notify({ title: "Git panel: read-only", body: `${r.op}: ${why}`, level: "warning" });
  return why;
}

export function request(r) {
  if (refusedByPolicy(r)) return;
  // Phase B fix 0012: when it was left goes in `sentAt`. `at` is a request's own field (the
  // commit a new branch or tag starts at), which this used to overwrite with the time.
  setShared(KEY, { ...r, sentAt: Date.now() });
}

export const waiting = () => Boolean(shared(KEY));

// The waiting request, taken: nobody else gets it. `mine` says whether it is for the copy
// that asks (its repository): another copy's is left for that one, until it is too old.
export function take(mine) {
  const r = shared(KEY);
  if (!r) return null;
  const fresh = Date.now() - (r.sentAt ?? 0) < FRESH;
  if (fresh && !mine(r)) return null;
  setShared(KEY, null);
  return fresh ? r : null;
}

// The repositories under a folder: the folders that hold a `.git`, as deep as $2 says, without
// going into one that was found, into the folders of installed packages or into a site's
// uploaded files (`uploads`: half a million of them in one WordPress site here, five seconds
// to walk). The script has no values in it: the folder and the depth are its arguments.
const BELOW = 'find "$1" -maxdepth "$2" \\( -name node_modules -o -name .venv -o -name venv -o -name target -o -name vendor -o -name uploads -o -name Library -o -name .cache -o -name .Trash \\) -prune -o -name .git -print -prune 2>/dev/null | head -n 80';
// A folder that is not searched: a home folder, or the top of a disk, is too much to read.
// On Windows that is a drive (`C:`), `C:/Users/<name>` or a share (`//server/share`). Compared
// with `/` between the parts, no `/` at the end, in lower case.
const plain = (p) => p.replace(/\\/g, "/").replace(/(.)\/+$/, "$1").toLowerCase();
const tooWide = (dir) => {
  const d = plain(dir);
  return d === "/" || d === "/root" || d === plain(home() ?? "") || /^\/(users|home)\/[^/]+$/.test(d)
    || /^[a-z]:(\/users\/[^/]+)?$/.test(d) || /^\/\/[^/]+(\/[^/]+)?$/.test(d);
};

// The repositories inside `dir` (not `dir` itself), as their top folders, sorted.
export async function below(dir, on, depth) {
  if (tooWide(dir)) return [];
  try {
    const r = await sh(["-c", BELOW, "git-panel", dir, String(depth)], { on, timeout: 10000 });
    return r.stdout.split("\n").filter((l) => l.endsWith("/.git")).map((l) => l.slice(0, -5)).filter((d) => d && d !== dir).sort();
  } catch { return []; }
}

// The repositories a repository is inside of, the outermost first: at most three.
export async function around(root, on) {
  const out = [];
  let dir = root;
  for (let i = 0; i < 3; i++) {
    const up = dir.slice(0, dir.lastIndexOf("/"));
    if (!up || tooWide(up)) break;
    const r = await exec("git", [...READ, "rev-parse", "--show-toplevel"], { cwd: up, on }).catch(() => null);
    const top = r?.code === 0 ? r.stdout.trim() : "";
    if (!top || top === dir || out.includes(top)) break;
    out.unshift(top);
    dir = top;
  }
  return out;
}

// The ops that only look, or change nothing but what a remote already has.
const HARMLESS = new Set(["fetch"]);

// Why a request can't run now: a message, or null.
async function refused(r, git) {
  const reason = await guard(r.root, r.on, git, r.expect, !HARMLESS.has(r.op));
  if (reason) return reason;
  // A stash applied over other changes leaves files in conflict with nothing "under way":
  // staging or committing everything would commit the conflict marks.
  if ((r.op === "commit" && r.all) || (r.op === "stage" && !r.paths?.length)) {
    const unmerged = await git(["ls-files", "--unmerged"]);
    if (unmerged.stdout.trim()) return "Some files are in conflict: resolve them, and stage each one, first";
  }
  return null;
}

// What git said went wrong, without the hints it adds for someone at a terminal.
function complaint(r, fallback) {
  const lines = `${r.stderr}\n${r.stdout}`.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("hint:"));
  if (lines.some((l) => l.includes("would be overwritten"))) return "Uncommitted changes would be overwritten: commit or stash them first";
  const said = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.find((l) => l.includes("rejected")) ?? lines[0];
  return said ? said.replace(/^(fatal|error): /, "") : fallback;
}

// Stash restores deleted tracked paths. Git can overwrite an untracked or ignored
// replacement at the same path (or with a file/directory collision). An included
// replacement can also collide with the tracked copy when recovering the stash.
function discardCollision(deleted, entries, ignoreCase) {
  const normalize = (path) => ignoreCase ? path.toLowerCase() : path;
  const tracked = new Set(deleted.map(normalize)), parents = new Set();
  for (const path of tracked) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) parents.add(path.slice(0, slash));
  }
  for (const entry of entries.split("\0")) {
    if (!entry.startsWith("? ") && !entry.startsWith("! ")) continue;
    const name = entry.slice(2).replace(/\/$/, ""), path = normalize(name);
    if (tracked.has(path) || parents.has(path)) return name;
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      if (tracked.has(path.slice(0, slash))) return name;
    }
  }
  return null;
}

// Phase B: a discard is only done when its recovery stash is there: one more stash than before,
// on top, with the discard's message, holding the file.
async function kept(git, before, message, path) {
  const after = await git(["stash", "list", "--format=%H%x1f%gs"]);
  const rows = after.stdout.split("\n").filter(Boolean).map((l) => l.split("\x1f"));
  const old = before.split("\n").filter(Boolean);
  const top = rows[0];
  if (after.code !== 0 || rows.length !== old.length + 1 || !top || old.includes(top[0]) || !top[1]?.endsWith(message)) {
    return { error: "The discard ran but its recovery stash could not be verified: check the Stashes list" };
  }
  if (path) {
    const files = await git(["stash", "show", "--include-untracked", "--name-only", "-z", "stash@{0}"]);
    if (files.code !== 0 || !files.stdout.split("\0").some((f) => f === path || f.startsWith(path.endsWith("/") ? path : `${path}/`))) {
      return { error: "The discard ran but its recovery stash does not list the file: check the Stashes list" };
    }
  }
  return { note: `Kept as a stash (${top[0].slice(0, 7)}): Stashes → Apply brings it back` };
}

// Runs a request. Resolves with { error }, or with {} or { note } (something to say).
// Phase B (patch 0009): what a confirmed request may hold, checked again whatever asked.
export const COMMIT = (s) => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s);
const PATH = (p) => typeof p === "string" && p.length > 0 && !p.startsWith("/") && !/[\0\n]/.test(p)
  && !p.replace(/\/$/, "").split("/").some((s) => s === "" || s === "." || s === "..");
function malformed(r) {
  switch (r.op) {
    case "stage": case "unstage": return Array.isArray(r.paths) && r.paths.length > 0 && r.paths.every(PATH) ? null : "No explicit files: nothing was done";
    case "commit": return r.all ? "Committing unstaged changes is not allowed" : typeof r.message === "string" && r.message.trim() ? null : "No commit message";
    case "discard": return PATH(r.path) ? null : "No file to discard";
    // A full commit id (fix 0012): never a time or an abbreviation that could name another object.
    case "branch": return COMMIT(r.at) ? null : "The commit the branch starts at is not known: nothing was done";
    default: return null;
  }
}

// Layer 2 for a change: policy, approved repository (real path), operation, request and the
// state the user confirmed. Resolves with a message, or null.
async function unconfirmed(r, git) {
  if (!(await policy()).writes) return BLOCKED;
  if (!PHASE_B_OPS.has(r.op)) return DISABLED;
  const repo = await repoCheck(r.root, r.on);
  if (repo) return repo;
  const bad = malformed(r);
  if (bad) return bad;
  if (typeof r.fp !== "string") return "Not confirmed: nothing was done";
  let now;
  try { now = await fingerprint(git); } catch (e) { return String(e?.message ?? e); }
  if (now !== r.fp) return "The repository changed after you confirmed: nothing was done. Review it and try again.";
  if (r.op === "commit") {
    const staged = await git(["diff", "--cached", "--quiet"]);
    if (staged.code === 0) return "Nothing is staged: nothing was committed";
  }
  if (r.op === "push") {
    const head = await git(["symbolic-ref", "-q", "--short", "HEAD"]);
    if (head.code !== 0 || head.stdout.trim() !== r.branch) return "Only the current branch can be pushed";
    const up = await git(["rev-parse", "-q", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    const upstream = up.code === 0 ? up.stdout.trim() : null;
    if (upstream ? upstream !== `${r.remote}/${r.remoteBranch ?? r.branch}` || r.track : (r.remoteBranch ?? r.branch) !== r.branch)
      return "The push target is not this branch's upstream: nothing was done";
  }
  return null;
}

export async function perform(r) {
  const at = { cwd: r.root, on: r.on };
  const git = (args) => exec("git", [...READ, ...args], at);
  // Layer 2 (patches 0005, 0009): the policy file is read again here, whatever asked.
  if (GIT_WRITE_OPS.has(r.op)) {
    const why = await unconfirmed(r, git).catch((e) => String(e?.message ?? e));
    if (why) return { error: why };
  }
  // A path is that file and no other: without this git reads `*`, `[` and a first `:` in a
  // name as a pattern, and "x*" would be every file that starts with x.
  const write = (args) => exec("git", ["--literal-pathspecs", ...args], { ...at, timeout: LONG });
  // Whole-worktree stashes have no path arguments. With --literal-pathspecs, Git can
  // save untracked files but leave them in the worktree when it cleans up.
  const stash = (args) => exec("git", ["stash", "push", ...args], { ...at, timeout: LONG });
  // A prompt for a password would wait for ever: nobody is there to answer it.
  const net = (args) => exec("env", ["GIT_TERMINAL_PROMPT=0", "git", ...args], { ...at, timeout: LONG });
  const done = (result, fallback, note) => (result.code === 0 ? (note ? { note } : {}) : { error: complaint(result, fallback) });
  try {
    const why = await refused(r, git);
    if (why) return { error: why };
    switch (r.op) {
      case "fetch": return done(await net(["fetch", "--all", "--prune"]), "The fetch failed");
      case "pull": return done(await net(["pull", "--ff-only"]), "The pull failed");
      case "push": return done(await net(["push", ...(r.track ? ["--set-upstream"] : []), r.remote, `refs/heads/${r.branch}:refs/heads/${r.remoteBranch ?? r.branch}`]), "The push failed");
      case "forward": return done(await net(["fetch", r.remote, `refs/heads/${r.remoteBranch}:refs/heads/${r.branch}`]), "It could not be fast-forwarded");
      case "switch": return done(await write(["switch", "--", r.branch]), "The branch could not be switched to");
      case "track": return done(await write(["switch", "--track", "--", r.name]), "The branch could not be switched to");
      case "branch": return done(await write(r.go ? ["switch", "-c", r.name, r.at] : ["branch", "--", r.name, r.at]), "The branch could not be made");
      case "branch-delete": {
        const result = await write(["branch", "-d", "--", r.name]);
        if (result.code !== 0 && result.stderr.includes("not fully merged")) {
          return { error: `“${r.name}” has commits that are in no other branch. To delete it anyway: git branch -D ${r.name}` };
        }
        return done(result, "The branch could not be deleted");
      }
      case "tag": return done(await write(["tag", "--", r.name, r.at]), "The tag could not be made");
      case "tag-delete": return done(await write(["tag", "-d", "--", r.name]), "The tag could not be deleted");
      case "tag-push": return done(await net(["push", r.remote, `refs/tags/${r.name}:refs/tags/${r.name}`]), "The push failed");
      case "stash": return done(await stash(["--include-untracked", ...(r.message ? ["-m", r.message] : [])]), "Nothing could be stashed");
      case "stash-apply": return done(await write(["stash", "apply", r.ref]), "The stash could not be applied");
      case "stash-pop": return done(await write(["stash", "pop", r.ref]), "The stash could not be applied");
      case "stash-drop": return done(await write(["stash", "drop", r.ref]), "The stash could not be dropped");
      // Phase B: the files listed and confirmed, never `add -A`.
      case "stage": return done(await write(["add", "--", ...r.paths]), "It could not be staged");
      // `reset` and not `restore --staged`: it also works before the first commit.
      case "unstage": return done(await write(["reset", "-q", "--", ...r.paths]), "It could not be unstaged");
      case "discard": {
        // Nothing is thrown away: the file's changes become a stash, which can be applied
        // again. All of them, what is staged too: the file is as the last commit has it. Not
        // `--keep-index`, which would leave the staged part: that stash can't be applied
        // again over the staged part without a conflict.
        const before = await git(["stash", "list", "--format=%H"]);
        const result = await write(["stash", "push", "--include-untracked", "-m", `Discarded: ${r.path}`, "--", r.path]);
        if (result.code !== 0) return done(result, "It could not be discarded");
        return kept(git, before.stdout, `Discarded: ${r.path}`, r.path);
      }
      case "discard-all": {
        const untracked = r.includeUntracked === true;
        const statusArgs = ["status", "--porcelain=v2", "-z", "--no-renames"];
        const status = await git([...statusArgs, untracked ? "--untracked-files=normal" : "--untracked-files=no"]);
        if (status.code !== 0) return { error: complaint(status, "The changes could not be checked") };
        if (!status.stdout) return { note: "No changes to discard" };
        const { staged, unstaged } = parseStatus(status.stdout);
        const deleted = [...staged, ...unstaged].filter((file) => file.mark === "D").map((file) => file.path);
        if (deleted.length) {
          const [current, caseSetting] = await Promise.all([
            git([...statusArgs, "--untracked-files=normal", "--ignored=matching"]),
            git(["config", "--type=bool", "--get", "core.ignoreCase"]),
          ]);
          if (current.code !== 0) return { error: complaint(current, "Untracked and ignored files could not be checked") };
          const collision = discardCollision(deleted, current.stdout, caseSetting.stdout.trim() === "true");
          if (collision) return { error: `Restoring a tracked file would overwrite “${collision}”. Move it out of the way first.` };
        }
        const before = await git(["stash", "list", "--format=%H"]);
        const result = await stash([...(untracked ? ["--include-untracked"] : []), "-m", "Discarded: all changes"]);
        if (result.code !== 0) return done(result, "The changes could not be discarded");
        return kept(git, before.stdout, "Discarded: all changes", null);
      }
      // Phase B: only what is staged; nothing is staged for it.
      case "commit": return done(await write(["commit", "-m", r.message]), "The commit failed");
      default: return { error: `Unknown request “${r.op}”` };
    }
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}
