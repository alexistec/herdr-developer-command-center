// Modified by the herdr-developer-command-center contributors from herdr-powertools 5c4ca4a (Apache-2.0); see docs/PROVENANCE.md.
// Shared with git-diff. Check the checkout and any refs a write was based on.
// Phase 7 patch 0004: every program goes through the local policy (policy.js).
import { exec } from "./policy.js";
import { sh } from "./sh.js";

// Start the shell on the target machine even when the checkout has disappeared.
// Git's C-locale discovery error distinguishes a missing folder from a denied chdir.
const PROBE = `
export LC_ALL=C
unset CDPATH
top=$(git -C "$1" rev-parse --show-toplevel) || exit 3
cd -P "$1" || exit 1
dir=$(git rev-parse --absolute-git-dir) || exit 1
common=$(git rev-parse --git-common-dir) || exit 1
common=$(cd -P "$common" && pwd -P) || exit 1
# Git for Windows' shell names it /c/Users/..., which a Windows program can't open: as Git does.
if command -v cygpath >/dev/null 2>&1; then common=$(cygpath -m "$common") || exit 1; fi
printf '%s\\n' "$top" "$dir" "$common"
for f in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG; do
  if [ -e "$dir/$f" ]; then echo "$f"; fi
done`;
const UNDER_WAY = { "rebase-merge": "Rebase", "rebase-apply": "Rebase", MERGE_HEAD: "Merge", CHERRY_PICK_HEAD: "Cherry-pick", REVERT_HEAD: "Revert", BISECT_LOG: "Bisect" };

export async function probe(cwd, on) {
  if (!cwd) return null;
  const r = await sh(["-c", PROBE, "git-probe", cwd], { on });
  if (r.code !== 0) {
    const message = r.stderr.trim();
    if (r.code === 3 && (
      message === `fatal: cannot change to '${cwd}': No such file or directory` ||
      message === `fatal: cannot change to '${cwd}': Not a directory` ||
      /^fatal: not a git repository(?: \(|:|$)/.test(message) ||
      message === "fatal: this operation must be run in a work tree"
    )) return null;
    throw new Error(message || "Could not read the Git checkout");
  }
  const [root, dir, common, ...rest] = r.stdout.split("\n");
  if (!root) return null;
  return { root, dir, common, state: UNDER_WAY[rest.find((line) => UNDER_WAY[line])] ?? null };
}

export async function guard(root, on, git, expect, checkOperation = true) {
  if (checkOperation) {
    const at = await probe(root, on);
    if (!at || at.root !== root) return "This is no longer the same Git checkout";
    if (at.state) return `${at.state} in progress: finish or abort it in a terminal first`;
  }
  if (!expect) return null;
  if ("branch" in expect) {
    // --short can say "heads/main" when a tag is called main too.
    const head = await git(["symbolic-ref", "-q", "HEAD"]);
    const branch = head.code === 0 ? head.stdout.trim().replace(/^refs\/heads\//, "") : null;
    if (branch !== (expect.branch ?? null)) return `The branch changed (now ${branch ?? "no branch"}): nothing was done`;
  }
  for (const [name, sha] of expect.refs ?? []) {
    const now = await git(["rev-parse", "-q", "--verify", name]);
    const found = now.code === 0 ? now.stdout.trim() : null;
    if (found !== sha) return `${name} is not what it was a moment ago: nothing was done`;
  }
  return null;
}

// Phase B (patch 0009): what a confirmation was based on. Taken when the dialog opens and taken
// again just before the change runs: any difference and nothing is done. It holds HEAD and the
// branch, every ref, the stash list, the status (untracked files one by one), the content of
// every unstaged and staged change (`diff --binary`, so a file edited twice with the same status
// differs) and the content of every untracked file (`hash-object`, nothing written). Read-only:
// no external diff or textconv program runs.
const MOST_UNTRACKED = 2000;
export async function fingerprint(git) {
  const DIFF = ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--full-index"];
  const [head, branch, refs, stash, status, work, index] = await Promise.all([
    git(["rev-parse", "-q", "--verify", "HEAD"]),
    git(["symbolic-ref", "-q", "HEAD"]),
    git(["for-each-ref", "--format=%(refname) %(objectname)"]),
    git(["stash", "list", "--format=%H"]),
    git(["status", "--porcelain=v2", "-z", "--branch", "--no-renames", "--untracked-files=all"]),
    git(DIFF),
    git([...DIFF, "--cached"]),
  ]);
  for (const r of [refs, stash, status, work, index]) if (r.code !== 0) throw new Error(r.stderr.trim() || "The repository could not be read");
  const untracked = status.stdout.split("\0").filter((e) => e.startsWith("? ")).map((e) => e.slice(2));
  if (untracked.length > MOST_UNTRACKED) throw new Error(`Too many untracked files to verify (${untracked.length})`);
  let contents = "";
  if (untracked.length) {
    const r = await git(["hash-object", "--no-filters", "--", ...untracked]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || "Untracked files could not be read");
    contents = r.stdout;
  }
  return [head.stdout, branch.stdout, refs.stdout, stash.stdout, status.stdout, work.stdout, index.stdout, untracked.join("\0"), contents].join("\0\x01\0");
}
