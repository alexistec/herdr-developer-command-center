# Installing, updating and rolling back

Everything here runs as your own user. Nothing needs `sudo`, nothing is installed globally, and no
shell configuration or `PATH` is changed. Every script that writes accepts `--dry-run`.

## Quick start

```sh
git clone <this repository> herdr-developer-command-center
cd herdr-developer-command-center
scripts/doctor.sh                 # what this Mac has; installs nothing
scripts/install.sh --dry-run      # what would be written, and where
scripts/install.sh                # install
```

Then open Herdr (or reload its mods) and choose the **developer-command-center** layout.

Requirements: macOS, Herdr 0.1.21 opened at least once (so `~/.config/herdr-app/mods` exists), and
Node.js 20 or newer. Every other tool is optional and only needed by the features that use it
(see `scripts/doctor.sh`).

## `doctor.sh`

```
scripts/doctor.sh [--json]
```

Reports macOS and the architecture, Herdr and whether its version is tested, Node.js, package managers,
Claude Code, Codex, Skillshare, Flutter, the Android SDK and adb, Java, Xcode and simctl, CocoaPods,
Watchman, scrcpy, ffmpeg, AXe and Maestro. Required dependencies are marked `[required]`; the rest
show the feature that needs them. It only reads: it installs nothing and writes no file. Exit
code 0 when every required dependency is present, 1 otherwise.

## `install.sh`

```
scripts/install.sh [--dry-run] [--components LIST] [--target DIR] [--skills-dir DIR]...
                   [--adopt] [--force] [--allow-untested-herdr] [--state-dir DIR] [--config FILE]
```

| Option | Meaning |
|---|---|
| `--dry-run` | Print the plan; write nothing at all (not even the installer's state). |
| `--components LIST` | Comma-separated subset of `power-tools, agent-ask, devices, flutter, react-native, layout, skills` (default: all). `layout` requires `power-tools`. |
| `--target DIR` | The Herdr folder to install into (default `$HERDR_APP_HOME` or `~/.config/herdr-app`). With `--target`, the folder does not need to be a real Herdr installation: useful for trying the installer on an empty folder. |
| `--skills-dir DIR` | Where to put the skills (repeatable). Default: Skillshare's source folder `~/.config/skillshare/skills` when it exists (then run `skillshare sync`), otherwise `~/.claude/skills` and `~/.agents/skills`. |
| `--adopt` | Replace files that exist but were not installed by this installer. They are backed up first and come back with `rollback.sh`. Without it, the installer stops and lists them. |
| `--force` | Replace installed files that were changed since they were installed (backed up first). |
| `--allow-untested-herdr` | Continue on a Herdr version that is not in the tested list. |
| `--state-dir DIR` | Where the installer keeps its manifest and backups (default `~/.local/state/herdr-developer-command-center`). |
| `--config FILE` | Machine-local options (default `config/hdcc.local.json`; see `config/hdcc.local.example.json`). |

What it does:

1. Checks macOS, Node.js, that it is not root, the Herdr version, the target folder and the
   components. Any failure stops it before anything is written.
2. Plans each file: **new**, **updated** (installed earlier, unchanged since), **unchanged**,
   **changed locally** (installed earlier, edited since) or **not ours** (exists, never installed by
   this installer). The last two stop the install unless `--force` / `--adopt`.
3. Writes nothing through a symbolic link (for example a skill folder managed by Skillshare).
4. Backs up every file it will replace, then writes atomically (owner-only permissions: files 0600,
   folders 0700), then records each file's sha256 in its manifest, then verifies them all.
5. Keyboard shortcuts (the File Editor's) are **added** to `keys.json`: a key that is already bound to
   something else is reported and left as it is. Nothing else in `keys.json` changes.
6. Machine-local configuration (`powertools-policy.json`, `asks.json`) is created from the examples
   only when absent, and never overwritten.
7. The layout is installed without the blocks of optional mods that are not installed (Skillshare,
   Agent Ask).
8. `settings.json`, spaces, other layouts and other mods are never touched.

Running it again with nothing changed does nothing.

## `update.sh`

```
scripts/update.sh [same options as install.sh]
```

Run it after `git pull`. Only files that changed are written; files this version no longer ships are
removed (when unchanged since installed). It stops if any installed file was edited locally, listing
them (use `--force` after reviewing them). Every update is its own transaction with its own backups.
Local configuration is kept. It never stops or restarts running sessions: running Flutter, Metro or
iOS sessions keep the code they started with; new sessions use the new code (reload the mods in
Herdr, or reopen it, to load the new panels).

## `rollback.sh`

```
scripts/rollback.sh [--all] [--dry-run] [--target DIR] [--state-dir DIR]
```

Undoes the latest transaction (`--all`: every transaction, newest first): files it replaced come
back from its backup, files it created are removed, shortcuts it added are taken out, config files it
created are removed. Only while they are still exactly as the installer left them: anything you
changed since is kept and reported (exit code 3). It never stops processes, never removes running
sessions' data and never touches projects.

## `verify.sh`

```
scripts/verify.sh [--target DIR] [--state-dir DIR]
```

Checks every installed file against the sha256 recorded when it was installed. Exit code 1 lists the
files that differ.

## Second Mac: step by step

```sh
# 1. Herdr 0.1.21 installed and opened once; Node.js 20+ (nvm or Homebrew).
# 2. Get the repository (any folder):
git clone <repository URL> ~/src/herdr-developer-command-center
cd ~/src/herdr-developer-command-center
# 3. See what is there, and what would be installed:
scripts/doctor.sh
scripts/install.sh --dry-run
# 4. Install (all components), or a subset:
scripts/install.sh
#    scripts/install.sh --components power-tools,agent-ask,layout
# 5. If Skillshare is installed, link the skills for your agents:
skillshare sync
# 6. In Herdr: reload mods (or reopen Herdr) and pick the "developer-command-center" layout.
#    Agent Ask watches no space until you list yours in ~/.config/herdr-app/asks.json ("scope": {"spaces": [...]}).
# 7. Optional, per feature: scrcpy 3.3.4 + ffmpeg + Android platform-tools (Android mirroring),
#    Xcode (iOS), AXe (read mods/devices/install-axe.sh first, then run it), Flutter SDK, CocoaPods.
```

If a mod of the same name is already installed on that Mac (for example an older copy of Agent Ask),
the installer lists it and stops; review it, then use `--adopt` (it is backed up and
`rollback.sh` restores it).
