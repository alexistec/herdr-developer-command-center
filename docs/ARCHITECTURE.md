# Architecture

## Pieces

```
Herdr window ── layout "developer-command-center"
 ├─ sidebar: spaces · Files (files-edit) · Git Panel (git-panel) · Agent Ask (asks, asks-dock) · [Skillshare]
 ├─ terminals (agents: Claude Code, Codex)  ── editor pane (file-editor) · diff pane (git-diff)
 └─ panels opened from tabs/menus: Devices · Flutter · React Native (Metro, iOS)

Herdr mods (JavaScript run inside Herdr; UI and short-lived commands only)
 └─ long-running work is handed to Node.js programs that outlive the panel:
      flutter/supervisor.mjs         one per Flutter session   launchd job dev.herdr.flutter.<id>
      react-native/metro-supervisor  one per Metro session     launchd job dev.herdr.metro.<id>
      react-native/ios-supervisor    one per iOS run           launchd job dev.herdr.ios.<id>
      devices/helper.mjs             one per mirrored Android device (adb, scrcpy-server, ffmpeg)
```

## Mods

| Mod | Role | Main files |
|---|---|---|
| `git-panel`, `git-diff` | Repository history and diffs. `policy.js` wraps every `exec`: read-only Git allow-list; writes need `writes:true` and an approved repository, then a confirmation dialog bound to a fingerprint of the repository state. | `main.js`, `ops.js`, `policy.js`, `confirm-gate.js`, `git-guard.js` |
| `file-editor`, `editor-links`, `files-edit` | Editor pane; Cmd-click on terminal paths and Files-panel clicks open files in it through `open-in-editor.js` (canonical paths, no escaping the folder through links). | `open-in-editor.js` |
| `asks`, `asks-dock` | Agent Ask. Detection engine and parser from herdr-agent-ask under `upstream/`; local scope filter, offline classifier, privacy scrubbing, decision log. | `local-engine.js`, `local-classify.js`, `privacy.js`, `decisions.js` |
| `devices`, `devices-frames` | Device list (adb, emulator, simctl), Android mirroring (helper process), iOS simulator view (simctl screenshots, or AXe for live video). | `providers.mjs`, `helper.mjs`, `protocol.mjs`, `axe.mjs` |
| `flutter` | Flutter panel, session supervisor (`flutter run --machine`), `flutterctl` for agents, Mobile Workspace resolver and launcher. | `supervisor.mjs`, `jobs.mjs`, `flutterctl.mjs`, `context.mjs`, `launcher.mjs` |
| `react-native` | Project discovery, Metro observer (lsof/ps/HTTP on loopback), Metro manager, iOS Run Manager. | `discovery.mjs`, `observer.mjs`, `metro-*.mjs`, `ios-*.mjs` |

## Sessions and ownership

- A session gets a random 8-hex id, a private folder under `<herdr>/mods/<feature>-runs/<id>/` (0700),
  a launchd job registered with the user's own `launchctl` (never system-wide) and an owner-only
  Unix socket. Panels and `flutterctl` talk to it only through that socket.
- The supervisor owns its child process group. Stop asks the supervisor; nothing is killed by name
  or by wildcard. Before acting on a process, its identity (PID, start time, command line, working
  folder) is verified; an unverifiable process is left alone.
- launchd jobs keep a session alive when Herdr quits or is force-quit; on reopen the panels
  reconnect. This is not a guarantee: macOS links the jobs to Herdr, the app that started them, so
  quitting Herdr from its Dock icon after it was closed still ends them
  ([TROUBLESHOOTING.md](TROUBLESHOOTING.md#a-flutter-session-ended-while-herdr-was-closed)).
- Jobs are removed when their session ends. Stale jobs are retired only when their ownership is
  proven. A supervisor retires its own job last, after its final state is written. The SIGTERM
  that launchd then sends it, and any later signal, cannot change that state (phase, reason,
  time).
- Stop from `flutterctl` needs a key that only the panel holds: agents can reload, never stop.

## Data that stays on the machine

Session state, logs (bounded, tokens redacted), locks and sockets live in the runtime folders above
and are never part of this repository. Configuration that is machine-specific
(`powertools-policy.json`, `asks.json`) is created from `config/examples/` and kept local.

## Installer

`scripts/lib/hdcc.mjs` (no dependencies) does the work for `install.sh`, `update.sh`, `rollback.sh`
and `verify.sh`. `components.json` lists the components, their mods, layouts, skills, shortcuts and
example configuration. The state (manifest with sha256 per file, and one folder per transaction with
backups and a log) lives in `~/.local/state/herdr-developer-command-center/<target key>/`.
