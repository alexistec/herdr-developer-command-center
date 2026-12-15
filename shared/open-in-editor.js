// Phase C (patch 0013): opens a file in its tab's File Editor, for the Files panel (`files-edit`)
// and for Cmd-clicks on terminal paths (`editor-links`). One copy, the same in both mods
// (OPEN_IN_EDITOR.sha256): a mod can't import another's files.
//
// The editor's own protocol, as `project-search` and `file-explorer` use it: the request in
// shared `file-editor.open` { tab, path, on, at, select?, temporary?, aside? }, then the tab's
// editor pane focused, or one split in beside a pane of that tab. The editor takes a request for
// its own tab only, empties the slot when it takes it, and keeps one tab per file (`on` + path).
//
// Here, before that:
//   - the path is made canonical on its own machine (links followed, `..` and linked folders
//     resolved), so one file is one editor tab whichever way it was reached;
//   - with `root` (the folder the Files panel shows), a file whose real place is outside it (a
//     link that leads out of the project) is not opened: "outside";
//   - the request goes only to the tab and space it was asked for, and only while they are still
//     the ones in front: a slow check that ends after a switch opens nothing ("moved");
//   - with `sleep` and `queue` (the Files panel), requests go one after the other, in the order
//     clicked, each once the editor has taken the one before: quick clicks don't overwrite each
//     other in the one shared slot, nor split in a second editor while the first is starting.
//     Each copy waits with its own `sleep` (cx.sleep), never on another copy's task.
//
// Resolves with "opened", or why not: "binary" (not a text file the editor opens), "missing"
// (not a regular file, or unreadable), "outside", "moved", "no-tab", "bad".

import { panes, focused, shared, setShared, run } from "herdr";
import { exec } from "./policy.js";

export const EDITOR = "file-editor";
const OPEN = `${EDITOR}.open`;
// What the editor can't show as text, by name; images and PDFs it previews itself.
export const BINARY = /\.(psd|sketch|fig|zip|gz|tgz|bz2|xz|zst|7z|rar|dmg|pkg|iso|exe|dll|so|dylib|a|o|class|jar|wasm|pyc|woff2?|ttf|otf|eot|mp3|mp4|m4a|mov|avi|mkv|webm|wav|flac|ogg|sqlite3?|db)$/i;
const CHECK_FOR = 5000;
// The editor drops a request older than this (its FRESH); a slot this old is free.
const FRESH = 10000;
// How long a request waits for the one before it, then goes anyway.
const WAIT_FOR = 3000;
const STEP = 40;

// $1 the file, $2 the folder it must be under (or ""). Prints the file's real path, NUL, the
// folder's real path. Exit 3: not a regular file; 5: a loop of links; 4, 6: unreadable.
// Only reads: no file is made, changed or opened for writing.
export const CANONICAL = `unset CDPATH
p=$1; n=0
while [ -L "$p" ]; do
  n=$((n+1)); [ "$n" -gt 40 ] && exit 5
  t=$(readlink -- "$p") || exit 4
  case $t in /*) p=$t ;; *) p=$(dirname -- "$p")/$t ;; esac
done
[ -f "$p" ] || exit 3
d=$(cd -P -- "$(dirname -- "$p")" && pwd -P) || exit 4
f=$(basename -- "$p")
if [ -n "$2" ]; then r=$(cd -P -- "$2" && pwd -P) || exit 6; else r=; fi
printf '%s/%s\\0%s' "\${d%/}" "$f" "$r"`;

const usable = (p) => typeof p === "string" && p.startsWith("/") && !/[\0\n\r]/.test(p);
export const within = (path, root) => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

// The file's real path on `on`, and the root's: { path, root } or { error }.
export async function canonical(path, on, root = null) {
  if (!usable(path) || (root !== null && !usable(root))) return { error: "bad" };
  let r;
  try { r = await exec("sh", ["-c", CANONICAL, "open-in-editor", path, root ?? ""], { on: on ?? null, timeout: CHECK_FOR }); }
  catch { return { error: "missing" }; }
  if (r.code !== 0) return { error: "missing" };
  const [real, top] = r.stdout.split("\0");
  if (!usable(real)) return { error: "missing" };
  return { path: real, root: top || null };
}

// Still the space and tab in front, the tab still there, and still what the caller wants.
function current(space, tab, still) {
  const f = focused();
  if (!f || f.tab !== tab || (space && f.space !== space)) return false;
  if (!panes().some((p) => p.tab === tab)) return false;
  return still ? still() !== false : true;
}

// { path, on, tab, space, pane?, root?, temporary?, aside?, select?, still?, sleep?, queue? }
export async function openInEditor(o) {
  const tab = o?.tab ?? null, space = o?.space ?? null, on = o?.on ?? null;
  if (!tab) return "no-tab";
  if (!usable(o.path)) return "bad";
  if (BINARY.test(o.path)) return "binary";
  // A place in the queue now, in the order of the clicks.
  const q = o.queue ?? null, turn = q ? ++q.asked : 0;
  try {
    const real = await canonical(o.path, on, o.root ?? null);
    if (real.error) return real.error;
    if (BINARY.test(real.path)) return "binary";
    if (o.root && !(real.root && within(real.path, real.root))) return "outside";
    if (q && o.sleep) {
      // The ones clicked before go first, then the slot is waited for: one request at a time.
      for (let waited = 0; q.done < turn - 1 && waited < WAIT_FOR; waited += STEP) await o.sleep(STEP);
      for (let waited = 0; waited < WAIT_FOR; waited += STEP) {
        const s = shared(OPEN);
        if (!s || typeof s.at !== "number" || Date.now() - s.at >= FRESH) break;
        await o.sleep(STEP);
      }
    }
    if (!current(space, tab, o.still)) return "moved";
    const here = panes().filter((p) => p.tab === tab);
    const editor = here.find((p) => p.mod === EDITOR);
    const beside = here.find((p) => p.pane === (o.pane ?? focused()?.pane)) ?? here.find((p) => !p.mod) ?? here[0];
    if (!editor && !beside) return "no-tab";
    setShared(OPEN, {
      tab, path: real.path, on, at: Date.now(), select: o.select ?? null,
      ...(o.temporary === true ? { temporary: true } : {}), ...(o.aside === true ? { aside: true } : {}),
    });
    if (editor) run("pane.focus", { pane: editor.pane });
    else run("pane.split", { pane: beside.pane, direction: "right", mod: EDITOR, props: { tab } });
    return "opened";
  } finally {
    // `done`: every turn up to it has ended, whatever order they ended in.
    if (q) { (q.ended ??= new Set()).add(turn); while (q.ended.has(q.done + 1)) q.ended.delete(++q.done); }
  }
}
