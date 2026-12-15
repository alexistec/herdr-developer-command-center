// Local policy for the Power Tools mods (developer-command-center, Phase 7, patches 0004 + 0008).
// The same file is copied into git-panel, git-diff, file-editor and editor-links: a mod can't
// import another mod's code at run time. Keep the copies identical (POLICY.sha256).
//
// Layer 3 of 3: every program these mods run goes through `exec` below instead of Herdr's, so a
// Git change, a GitHub call or an LLM call is refused here whatever path reached it (button,
// key, palette command, menu, confirm dialog, hunk header, shell script). Layers 1 and 2 are the
// guards in ops.request()/act()/perform() (git-panel) and stageHunk() (git-diff).
//
// Fail closed: the flags come from ~/.config/herdr-app/powertools-policy.json and only a literal
// `true` there enables anything. A missing, unreadable or invalid file means everything off.
//
// Phase B (patch 0008): with `writes: true`, a change is still refused unless
//   - it runs on this machine, in the top folder of a repository listed in `writeRepos`
//     ({ root, remote?, disableHooks? }, canonical absolute paths) and not under `denyRepos`;
//   - that folder, resolved with `pwd -P`, is the repository's real top folder and its Git
//     folder is `<root>/.git` itself (no gitfile, worktree, GIT_DIR, symlink escape);
//   - it is one of the exact command shapes the panel and the diff pane send (writeShape());
//   - for fetch, pull and push: every URL of every remote is the entry's `remote`, a bare
//     repository on this disk, and only the file transport is allowed.
// Force push, reset --hard, clean, checkout/restore of files, branch -D, tags, stash drop/pop,
// merge, rebase, amend, `commit -a` and `add -A` have no allowed shape: refused even then.

import { exec as herdrExec, readTextFile, appHome } from "herdr";

const FILE = "powertools-policy.json";
const OFF = Object.freeze({ writes: false, github: false, aiMessage: false, htmlPreview: false, writeRepos: Object.freeze([]), denyRepos: Object.freeze([]) });
const TTL = 5000;
let cached = OFF, readAt = 0;

// A canonical absolute path: no `.`/`..` part, no doubled or trailing slash.
const canonical = (p) => typeof p === "string" && p.startsWith("/") && p.length > 1 && !p.endsWith("/")
  && !p.includes("//") && !p.split("/").some((s) => s === "." || s === "..") && !/[\0\n]/.test(p);

function parseRepo(e) {
  if (!e || typeof e !== "object" || !canonical(e.root)) return null;
  if (e.remote !== undefined && e.remote !== null && !canonical(e.remote)) return null;
  return Object.freeze({ root: e.root, remote: e.remote ?? null, disableHooks: e.disableHooks === true });
}

function parse(text) {
  try {
    const raw = JSON.parse(text ?? "null");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return OFF;
    return Object.freeze({
      writes: raw.writes === true,
      github: raw.github === true,
      aiMessage: raw.aiMessage === true,
      htmlPreview: raw.htmlPreview === true,
      writeRepos: Object.freeze(Array.isArray(raw.writeRepos) ? raw.writeRepos.map(parseRepo).filter(Boolean) : []),
      denyRepos: Object.freeze(Array.isArray(raw.denyRepos) ? raw.denyRepos.filter((d) => typeof d === "string" && d.startsWith("/")) : []),
    });
  } catch { return OFF; }
}

// The flags, read again at most every 5 s. Each caller reads for itself: a read is never shared.
// A shared one started by a copy that then closed (the confirmation dialog, whose last step
// asks for the policy) never settles, and every caller after it would wait for ever: the panel
// stayed "busy" and its buttons did nothing (Phase B fix 0011).
export async function policy() {
  if (Date.now() - readAt < TTL) return cached;
  let text = null;
  try { text = await readTextFile(`${appHome()}/${FILE}`); } catch { text = null; }
  cached = parse(text);
  readAt = Date.now();
  return cached;
}

// The last flags read, for synchronous callers (a button). OFF until the file has been read.
export const current = () => cached;
export const writesAllowed = () => current().writes === true;

// `denyRepos`: "/a/b" is that folder and everything under it; "/a/client-*" every folder whose
// path starts with "/a/client-". Checked on the path given and, in preflight(), on the real one.
function denied(path, p) {
  return p.denyRepos.some((d) => d.endsWith("*") ? path.startsWith(d.slice(0, -1)) : path === d || path.startsWith(`${d}/`));
}
// The approved repository a command runs in: its folder is the entry's root, exactly.
export function repoEntry(cwd, p = current()) {
  if (!p.writes || !canonical(cwd) || denied(cwd, p)) return null;
  return p.writeRepos.find((e) => e.root === cwd) ?? null;
}
export const writesAllowedFor = (root) => Boolean(repoEntry(root));

// --- Git commands --------------------------------------------------------------------------

// Global options that take the next argument as their value.
const GLOBAL_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const ALWAYS_READ = new Set([
  "status", "diff", "log", "show", "rev-parse", "rev-list", "ls-files", "ls-tree", "cat-file",
  "for-each-ref", "merge-base", "name-rev", "describe", "blame", "shortlog", "check-ignore",
  "grep", "var", "version", "count-objects", "diff-tree", "diff-index", "diff-files", "show-ref",
  "cherry", "range-diff", "whatchanged", "check-ref-format", "check-attr", "help",
]);
// Contact a remote: never while writes are off (they are also changes to refs or the index).
const NETWORK = new Set(["fetch", "pull", "push", "ls-remote", "clone", "remote-update", "submodule"]);

const positional = (args) => args.filter((a) => !a.startsWith("-"));
const has = (args, ...flags) => args.some((a) => flags.some((f) => a === f || a.startsWith(`${f}=`)));

// Whether `git <sub> <args>` only reads.
function readOnly(sub, args) {
  if (ALWAYS_READ.has(sub)) return true;
  switch (sub) {
    case "branch":
      if (has(args, "-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "-u", "--set-upstream-to",
        "--unset-upstream", "--edit-description", "-f", "--force", "-t", "--track", "--no-track", "--create-reflog")) return false;
      return positional(args).length === 0 || has(args, "-l", "--list");
    case "tag":
      if (has(args, "-d", "--delete", "-a", "--annotate", "-s", "--sign", "-u", "--local-user", "-f", "--force", "-m", "--message", "-F", "--file", "-e", "--edit")) return false;
      return positional(args).length === 0 || has(args, "-l", "--list");
    case "hash-object": return !has(args, "-w", "--stdin-paths");
    case "stash": return ["list", "show"].includes(positional(args)[0]);
    case "worktree": return positional(args)[0] === "list";
    case "notes": return ["list", "show"].includes(positional(args)[0] ?? "list");
    case "reflog": return [undefined, "show"].includes(positional(args)[0]);
    case "remote": return positional(args).length === 0 || positional(args)[0] === "get-url";
    case "symbolic-ref": return !has(args, "-d", "--delete", "-m") && positional(args).length <= 1;
    case "config":
      if (has(args, "--add", "--unset", "--unset-all", "--replace-all", "--rename-section", "--remove-section", "-e", "--edit")) return false;
      return has(args, "--get", "--get-all", "--get-regexp", "--get-urlmatch", "-l", "--list");
    default: return false;
  }
}

// { sub, args } of a git command line, after its global options; sub null for `git --exec-path`
// and other option-only calls.
function splitGit(argv) {
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-")) {
    const a = argv[i];
    i += GLOBAL_VALUE.has(a) ? 2 : 1;
  }
  return { sub: argv[i] ?? null, args: argv.slice(i + 1), globals: argv.slice(0, i) };
}

// Whether a git command line changes something or reaches a remote.
const gitWrites = (argv) => { const { sub, args } = splitGit(argv); return sub !== null && (NETWORK.has(sub) || !readOnly(sub, args)); };

// A branch name as git.js nameError() accepts it.
const NAME = (n) => typeof n === "string" && n.length > 0 && n.length < 250 && !/\s/.test(n) && !/[\x00-\x1f\x7f~^:?*[\\]/.test(n)
  && !n.startsWith("-") && !n.startsWith("/") && !n.endsWith("/") && !n.includes("//") && !n.includes("..")
  && !n.endsWith(".") && !n.endsWith(".lock") && !n.includes("@{");
const SHA = (s) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s ?? "");
// A file in the repository, relative to its top folder. Never the whole tree (".", ""), never
// out of it (".."), never absolute: with --literal-pathspecs it is that file and no other.
const PATH = (p) => typeof p === "string" && p.length > 0 && p.length < 4096 && !p.startsWith("/") && !/[\0\n]/.test(p)
  && !p.replace(/\/$/, "").split("/").some((s) => s === "" || s === "." || s === "..");
const paths = (list) => list.length > 0 && list.every(PATH);

// The only shapes of a change that run, and only in an approved repository. Each is what
// ops.js perform() or git-diff's hunk staging sends; anything else is refused.
function writeShape(sub, args, globals, entry) {
  const literal = globals.length === 1 && globals[0] === "--literal-pathspecs";
  const plain = globals.length === 0;
  const a = args;
  switch (sub) {
    case "add": return literal && a[0] === "--" && paths(a.slice(1));
    case "reset": return literal && a[0] === "-q" && (a.length === 1 || (a[1] === "--" && paths(a.slice(2))));
    case "commit": return literal && a.length === 2 && a[0] === "-m" && typeof a[1] === "string" && a[1].trim().length > 0;
    case "switch":
      if (!literal) return false;
      if (a.length === 2 && a[0] === "--") return NAME(a[1]);
      if (a.length === 3 && a[0] === "--track" && a[1] === "--") return NAME(a[2]);
      return a.length === 3 && a[0] === "-c" && NAME(a[1]) && SHA(a[2]);
    case "branch": return literal && a.length === 3 && a[0] === "--" && NAME(a[1]) && SHA(a[2]);
    case "stash":
      if (a[0] === "apply") return literal && a.length === 2 && /^stash@\{\d{1,4}\}$/.test(a[1]);
      if (a[0] !== "push") return false;
      if (literal) return a.length === 6 && a[1] === "--include-untracked" && a[2] === "-m" && /^Discarded: /.test(a[3]) && a[4] === "--" && PATH(a[5]);
      return plain && ((a.length === 3 && a[1] === "-m") || (a.length === 4 && a[1] === "--include-untracked" && a[2] === "-m"))
        && /^Discarded: all changes$/.test(a[a.length - 1]);
    case "apply":
      return globals.length === 2 && globals[0] === "-c" && globals[1] === "apply.ignoreWhitespace=no"
        && a[0] === "--cached" && a[1] === "--whitespace=nowarn" && a[a.length - 1] === "-"
        && (a.length === 3 || (a.length === 4 && a[2] === "--reverse"));
    case "fetch": return plain && entry.remote !== null && a.length === 2 && a[0] === "--all" && a[1] === "--prune";
    case "pull": return plain && entry.remote !== null && a.length === 1 && a[0] === "--ff-only";
    case "push": {
      if (!plain || entry.remote === null) return false;
      const rest = a[0] === "--set-upstream" ? a.slice(1) : a;
      const m = rest.length === 2 && NAME(rest[0]) && !rest[0].includes("/") ? /^refs\/heads\/([^:+]+):refs\/heads\/([^:+]+)$/.exec(rest[1]) : null;
      return Boolean(m && NAME(m[1]) && NAME(m[2]));
    }
    default: return false;
  }
}

function gitVerdict(argv, p, cwd) {
  const { sub, args, globals } = splitGit(argv);
  // Option-only calls (`git --exec-path`, `git --version`) run nothing.
  if (sub === null) return null;
  // An alias could run anything: `-c alias.x=!cmd` given here, or one in a config.
  if (globals.some((g, i) => globals[i - 1] === "-c" && /^alias\./i.test(g))) return "git alias";
  if (!NETWORK.has(sub) && readOnly(sub, args)) return null;
  if (!p.writes) return NETWORK.has(sub) ? `git ${sub} (network, writes:false)` : `git ${sub} (writes:false)`;
  const entry = repoEntry(cwd, p);
  if (!entry) return `git ${sub} outside an approved repository (read-only here)`;
  return writeShape(sub, args, globals, entry) ? null : `git ${sub} with these options is not allowed`;
}

// --- Shell scripts -------------------------------------------------------------------------

// git-diff's hunk scripts (APPLY, APPLY_FILE): the only scripts that may change anything.
const WRITE_SCRIPTS = new Set([
  'patch=$1; shift; printf "%s" "$patch" | git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" -',
  'f=$1; shift; git -c apply.ignoreWhitespace=no apply --cached --whitespace=nowarn "$@" - < "$f"',
]);

// Every `git ...` in a script, as its words up to the end of that command.
function scriptGitCalls(script) {
  const out = [];
  const re = /(^|[\s;|&(`$])git((?:[ \t]+[^\s;|&)`]+)*)/g;
  for (let m; (m = re.exec(script)); ) {
    const words = (m[2].match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
    // Redirections are the shell's, not git's: `2>/dev/null`, `< "$f"`, `> out`.
    const kept = [];
    for (let i = 0; i < words.length; i++) {
      if (/^\d*[<>]+&?$/.test(words[i])) { i++; continue; }
      if (/^\d*[<>]/.test(words[i])) continue;
      kept.push(words[i]);
    }
    out.push(kept);
  }
  return out;
}

function scriptVerdict(args, p, cwd) {
  const at = args.indexOf("-c");
  const script = String(args[at + 1] ?? "");
  if (WRITE_SCRIPTS.has(script)) {
    if (!p.writes) return "git apply (writes:false) in a script";
    if (!repoEntry(cwd, p)) return "git apply outside an approved repository (read-only here)";
    // sh -c SCRIPT git-diff-apply <patch|file> [--reverse]
    const extra = args.slice(at + 4);
    return at === 0 && args[at + 2] === "git-diff-apply" && typeof args[at + 3] === "string" && (extra.length === 0 || (extra.length === 1 && extra[0] === "--reverse"))
      ? null : "hunk script with unexpected arguments";
  }
  if (!p.github && /(^|[\s;|&(`$])gh[ \t]/.test(script)) return "gh in a script (github:false)";
  if (!p.aiMessage && /(^|[\s;|&(`$])(claude|codex)[ \t]/.test(script)) return "agent CLI in a script (aiMessage:false)";
  if (!p.htmlPreview && /(^|[\s;|&(`$])python3?[ \t]/.test(script)) return "python in a script (htmlPreview:false)";
  // Any other script only reads: a change in it is refused even with writes on.
  const readOnlyPolicy = { ...p, writes: false };
  for (const words of scriptGitCalls(script)) {
    const why = gitVerdict(words, readOnlyPolicy, cwd);
    if (why) return `${why} in a script`;
  }
  return null;
}

// --- Programs ------------------------------------------------------------------------------

const DATA = () => `${appHome()}/data/`;
const underData = (path) => typeof path === "string" && path.startsWith(DATA()) && !path.includes("/../");
// Programs the four mods run that read or only touch their own data folder.
const PLAIN = new Set(["test", "od", "sips", "pdfinfo", "pdftoppm", "magick"]);

// The git command line inside `env VAR=… git …`, or null.
function envGit(args) {
  const i = args.findIndex((a) => !a.includes("="));
  return i >= 0 && String(args[i]).split("/").pop() === "git" ? { at: i, argv: args.slice(i + 1) } : null;
}

// Why `command args` (run in `cwd`) is refused under `p`, or null.
export function verdict(command, args = [], p = current(), cwd = null) {
  const name = String(command ?? "").split("/").pop();
  switch (name) {
    case "git": return gitVerdict(args, p, cwd);
    case "env": {
      const i = args.findIndex((a) => !a.includes("="));
      if (i < 0) return "env without a program";
      // Only the variables the panel sets: anything else could point git somewhere else.
      if (!args.slice(0, i).every((a) => a === "GIT_TERMINAL_PROMPT=0")) return "env with unexpected variables";
      return verdict(args[i], args.slice(i + 1), p, cwd);
    }
    case "sh": case "bash": case "zsh": {
      if (args.indexOf("-c") < 0) return `${name} without -c`;
      return scriptVerdict(args, p, cwd);
    }
    case "gh": return p.github ? null : "gh (github:false)";
    case "claude": case "codex": return p.aiMessage ? null : `${name} (aiMessage:false)`;
    case "python3": case "python": return p.htmlPreview ? null : "python3 (htmlPreview:false)";
    case "rm": return args.filter((a) => !a.startsWith("-")).every(underData) ? null : "rm outside the mods' data folder";
    case "mktemp": return args.filter((a) => !a.startsWith("-")).every(underData) ? null : "mktemp outside the mods' data folder";
    case "find": return underData(args[0]) ? null : "find outside the mods' data folder";
    default: return PLAIN.has(name) ? null : `${name} (not on the policy's list)`;
  }
}

// What a command changes: { net } when it is a change (allowed by verdict()), else null.
function change(command, args) {
  const name = String(command ?? "").split("/").pop();
  if (name === "git") return gitWrites(args) ? { net: NETWORK.has(splitGit(args).sub) } : null;
  if (name === "env") { const g = envGit(args); return g && gitWrites(g.argv) ? { net: NETWORK.has(splitGit(g.argv).sub) } : null; }
  if (["sh", "bash", "zsh"].includes(name)) return WRITE_SCRIPTS.has(String(args[args.indexOf("-c") + 1] ?? "")) ? { net: false } : null;
  return null;
}

// --- Checks on the real repository, just before a change ----------------------------------

// Read-only. Prints: the folder resolved, git's top folder, its Git folder, its common folder,
// then marked sections: the Git variables set, the repository's own risky settings, every
// remote's fetch and push URLs (insteadOf applied), and the approved remote, resolved.
const PREFLIGHT = `
export LC_ALL=C
unset CDPATH
G="git --no-optional-locks -c core.fsmonitor=false"
cd -P -- "$1" || exit 3
pwd -P
$G rev-parse --show-toplevel || exit 4
$G rev-parse --absolute-git-dir || exit 4
$G rev-parse --path-format=absolute --git-common-dir || exit 4
if [ -d .git ] && [ ! -L .git ]; then echo "gitdir:directory"; else echo "gitdir:other"; fi
echo "--env"
env | grep -E '^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_PARAMETERS|CONFIG_COUNT|EXEC_PATH|SSH|SSH_COMMAND|PROXY_COMMAND|ASKPASS|NAMESPACE)=' | cut -d= -f1
echo "--config"
$G config --local --get-regexp '^(filter\\..*\\.(clean|smudge|process)|remote\\..*\\.(uploadpack|receivepack|proxy|vcs)|core\\.(sshcommand|gitproxy|askpass)|credential\\..*)$' 2>/dev/null
echo "--remotes"
for r in $($G remote); do
  printf 'R %s\\n' "$r"
  $G remote get-url --all "$r" | sed 's/^/F /'
  $G remote get-url --push --all "$r" | sed 's/^/P /'
done
echo "--approved"
if [ -n "$2" ]; then
  (cd -P -- "$2" 2>/dev/null && pwd -P && git --no-optional-locks rev-parse --is-bare-repository) || echo "missing"
fi`;

// Why the repository at `cwd` can't be changed now (by `net`: a fetch, pull or push), or null.
async function preflight(cwd, entry, net, options) {
  if (options?.on) return "changes run on this computer only";
  let r;
  try { r = await herdrExec("sh", ["-c", PREFLIGHT, "pt-preflight", cwd, net ? entry.remote : ""], { cwd }); }
  catch (e) { return `the repository could not be checked: ${String(e?.message ?? e)}`; }
  if (r.code !== 0) return "the repository could not be checked";
  const lines = r.stdout.split("\n");
  const [real, top, dir, common, kind] = lines;
  const p = current();
  if (real !== entry.root || top !== entry.root || denied(real, p)) return "the folder is not the approved repository's top folder (symlink or nested checkout)";
  if (dir !== `${entry.root}/.git` || common !== `${entry.root}/.git` || kind !== "gitdir:directory") return "unexpected Git folder (gitfile, worktree or GIT_DIR)";
  const section = (name) => { const s = lines.indexOf(`--${name}`); if (s < 0) return null; const e = lines.findIndex((l, i) => i > s && l.startsWith("--")); return lines.slice(s + 1, e < 0 ? undefined : e).filter(Boolean); };
  const env = section("env"), config = section("config"), remotes = section("remotes"), approved = section("approved");
  if (!env || !config || !remotes || !approved) return "the repository could not be checked";
  if (env.length) return `Git variables are set (${env.join(", ")})`;
  if (config.length) return `the repository has settings that could run programs (${config.map((l) => l.split(" ")[0]).join(", ")})`;
  if (net) {
    if (approved[0] !== entry.remote || approved[1] !== "true") return "the approved remote is missing or is not a bare repository on this disk";
    const urls = remotes.filter((l) => l.startsWith("F ") || l.startsWith("P ")).map((l) => l.slice(2));
    if (!remotes.some((l) => l.startsWith("R "))) return "the repository has no remote";
    const strange = urls.filter((u) => u !== entry.remote && u !== `file://${entry.remote}`);
    if (strange.length || !urls.length) return `a remote points somewhere not approved (${strange[0] ?? "no URL"})`;
  }
  return null;
}

// For layer 2: why `root` can't be changed now (any change), or null.
export async function repoCheck(root, on = null) {
  const p = await policy();
  if (!p.writes) return "Read-only: Git changes are off by local policy (writes:false)";
  const entry = repoEntry(root, p);
  if (!entry) return "Read-only: this repository is not approved for changes";
  const why = await preflight(root, entry, false, { on });
  return why ? `Refused: ${why}` : null;
}

// Read-only Git always runs without fsmonitor (a configured program) and without optional locks.
const SAFE_GIT = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
// A change also runs without the repository's hooks when its entry says so (sandbox validation),
// and a fetch, pull or push may use the file transport only.
const extra = (entry, net) => [...(entry.disableHooks ? ["-c", "core.hooksPath=/dev/null"] : []), ...(net ? ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always"] : [])];

// Herdr's exec, through the policy. A refused call resolves like a failed program (code 126),
// so each caller shows its usual error; nothing is started.
export async function exec(command, args = [], options) {
  const p = await policy();
  const cwd = options?.cwd ?? null;
  let why = verdict(command, args, p, cwd);
  const c = why ? null : change(command, args);
  const entry = c ? repoEntry(cwd, p) : null;
  if (!why && c) why = entry ? await preflight(cwd, entry, c.net, options) : "outside an approved repository";
  if (why) {
    blocked.push({ at: Date.now(), command: String(command), why });
    if (blocked.length > 50) blocked.shift();
    return { code: 126, stdout: "", stderr: `error: blocked by local policy: ${why}` };
  }
  const name = String(command).split("/").pop();
  let run = args;
  if (name === "git") run = [...SAFE_GIT, ...(c ? extra(entry, c.net) : []), ...args];
  else if (name === "env" && c) { const g = envGit(args); run = [...args.slice(0, g.at + 1), ...SAFE_GIT, ...extra(entry, c.net), ...g.argv]; }
  return herdrExec(command, run, options);
}

// The last refusals, newest last (in memory only, for checks).
export const blocked = [];
