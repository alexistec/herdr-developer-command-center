# Developer Command Center for Herdr

A set of mods, a layout and agent skills for the [Herdr](https://herdr.dev) desktop app. Together
they turn one Herdr window into a workspace for mobile and web development with coding agents:
Git history and diffs, a file editor, a panel to answer your agents' questions, Android devices and
iOS simulators, Flutter sessions that keep running when Herdr quits, and React Native Metro servers
and iOS runs.
All of it sits beside the terminals where Claude Code or Codex work.

> **Independent community project.** It is not affiliated with, endorsed by or supported by the
> makers of Herdr. "Herdr" names the app these mods run in.

- **Version:** 0.1.1 (2026-12-16; see [CHANGELOG.md](CHANGELOG.md)).
- **Tested with:** Herdr 0.1.21 on macOS (Apple silicon).
- **Author and maintainer:** Alexis Quiñonez ([@alexistec](https://github.com/alexistec)).
- **License:** Apache-2.0 (some included third-party files keep their MIT or ISC license; see
  [License](#license)).

## Contents

[Overview](#overview) · [Features and status](#features-and-status) · [Architecture](#architecture) ·
[Requirements](#requirements) · [Install](#install) · [Update](#update) · [Rollback](#rollback) ·
[Security model](#security-model) · [Known limitations](#known-limitations) ·
[Troubleshooting](docs/TROUBLESHOOTING.md) · [Roadmap](#roadmap) · [Contributing](#contributing) · [License](#license)

## Overview

Herdr is a terminal-centred desktop app that you can extend with mods: small JavaScript programs
that draw panels and react to what happens in your terminals. Coding agents work in those
terminals, but a mobile developer also has to keep an eye on:

- the repository;
- the running app and its logs;
- the device or simulator;
- the bundler.

This project brings these into the same window and gives agents a narrow, safe way in. For example,
`flutterctl` lets an agent ask a running Flutter app for a Hot Reload without being able to start,
stop or kill it.

You don't need to know how any particular machine was set up. Install Herdr, then run
`scripts/install.sh`. It installs the mods into Herdr's folder (`~/.config/herdr-app`) and adds a
layout named `developer-command-center` that arranges everything around the terminals. Each part is
optional: you can install only what you need.

## Features and status

How each component has been validated:

- **Accepted:** used on real projects with real tools, or passed a written acceptance test with
  them.
- **Partially accepted:** the main paths are accepted; some acceptance tests are still open.
- **Simulated validation only:** automated tests pass against simulated tools, but the component
  has not been accepted with the real tools yet.
- **Experimental:** optional, early or proof-of-concept.
- **Planned:** on the roadmap only; not in this repository.

| Component | What it does | Status |
|---|---|---|
| Layout `developer-command-center` | All panels arranged around the terminals | Accepted |
| Git Panel and Git Diff | Commit graph, branches, stashes and changes, with diffs beside the terminals. Read-only by default; writes only in repositories you approve, each one confirmed in a dialog. | Accepted |
| File Editor, Files panel, editor links | An editor pane. The Files panel and Cmd-click on file paths in terminals open files in it. | Accepted |
| Agent Ask | Every question your agents are waiting on, in one panel, answered with a click. Detection runs locally and nothing is sent without your click. | Accepted |
| Skills | `herdr-flutter-workflow` (how an agent uses `flutterctl`) and `feature-planning` (spec-driven feature planning) | Accepted |
| Devices: iOS simulators | List, boot and view simulators (simctl) | Partially accepted |
| Devices: Android | Devices and emulators; mirroring through the official scrcpy server, view-only by default | Partially accepted |
| Devices: live iOS view (AXe) | Live video and control of a simulator, using the optional AXe tool | Experimental |
| Flutter Manager | `flutter run` sessions owned by a supervisor; logs and errors; Hot Reload and Hot Restart; `flutterctl` for agents | Accepted |
| Flutter sessions under launchd | Sessions keep running when Herdr quits or is force-quit, and the panels reconnect when it reopens. This is not a guarantee: macOS can still end a session in some cases ([Troubleshooting](docs/TROUBLESHOOTING.md#a-flutter-session-ended-while-herdr-was-closed)) | Accepted |
| Flutter structured logs and diagnostics | Filtered logs, errors, SDK information | Partially accepted |
| Mobile Workspace | Opens a project's Flutter session and its device side by side; Devices follows the session's device | Partially accepted |
| React Native project discovery | Finds Expo and React Native Community CLI apps (read-only) | Accepted |
| Metro Observer | Detects running Metro servers (read-only, loopback only) | Accepted |
| Metro Manager, Expo strategy | Starts and stops a managed Metro server for an Expo app (loopback only) | Accepted with a real Expo project; surviving a Herdr restart not yet tested |
| Metro Manager, React Native Community CLI strategy | The same, for React Native Community CLI apps | Simulated validation only |
| React Native iOS Run Manager | Prebuild, CocoaPods, build, install and run on a chosen simulator | Simulated validation only |
| Re.Pack / Module Federation | Detected and politely refused by the Metro Manager | Planned |

[docs/COMPONENTS.md](docs/COMPONENTS.md) has the detail behind each status.

## Architecture

Each feature is a Herdr mod, written in JavaScript and run by Herdr. Work that must outlive a panel
runs in small Node.js programs:

- **Flutter sessions:** one supervisor per session, as a launchd job of your user.
- **Metro servers:** one supervisor per server.
- **React Native iOS runs:** one supervisor per run.
- **Android mirroring:** one helper per mirrored device.

Panels and agents talk to supervisors only through owner-only Unix sockets in private folders. Only
a supervisor stops the processes it owns, and only after verifying them.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and, for the Herdr API used,
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Requirements

**Required:**
- macOS.
- [Herdr](https://herdr.dev) **0.1.21**, opened at least once.
- Node.js **20 or newer** (for example via nvm or Homebrew).

**Optional, by feature.** None of these is bundled; install the ones you need yourself:

| Tool | Needed for |
|---|---|
| Xcode (the full app) and its simulators | iOS: Devices, Flutter, React Native |
| Android SDK platform-tools (adb), a JDK | Android: Devices, Flutter |
| scrcpy **3.3.4** and ffmpeg | Android mirroring in Devices |
| AXe 2.2.0 | Live iOS view (read `mods/devices/install-axe.sh` first, then run it) |
| Flutter SDK | Flutter Manager |
| npm, pnpm, yarn or bun; CocoaPods; Watchman | React Native |
| Claude Code and/or Codex | Agents and the skills |
| [Skillshare](https://github.com/runkids/skillshare) and its Herdr mod | Optional: the Skillshare panel in the layout and skill syncing |

`scripts/doctor.sh` checks all of this. It only reads and never installs anything.

## Install

```sh
git clone https://github.com/alexistec/herdr-developer-command-center.git
cd herdr-developer-command-center
scripts/doctor.sh              # what this Mac has (read-only)
scripts/install.sh --dry-run   # what would be written, and where
scripts/install.sh             # install everything
```

You can also install a subset, for example
`scripts/install.sh --components power-tools,agent-ask,layout`. The components are `power-tools`,
`agent-ask`, `devices`, `flutter`, `react-native`, `layout` and `skills`.

Then, in Herdr, reload the mods (or reopen Herdr) and choose the **developer-command-center**
layout. If you use Skillshare, run `skillshare sync` to link the skills for your agents.

Two settings files are created from safe examples:

- **`~/.config/herdr-app/asks.json`:** Agent Ask watches only the Herdr spaces you list under
  `scope.spaces`, so it watches nothing until you add yours.
- **`~/.config/herdr-app/powertools-policy.json`:** Git writes are off until you approve
  repositories there.

See [examples/](examples/README.md).

How the installer behaves:

- It records every file it writes, with its sha256, and backs up anything it replaces.
- It never overwrites files it did not install (`--adopt` lets it, after a backup) or files you
  edited (`--force`).
- It adds keyboard shortcuts without replacing yours, and keeps your settings, spaces and other
  layouts.
- It never uses `sudo`, never installs global packages and never changes your `PATH` or shell
  configuration.

Every option is in [docs/INSTALL.md](docs/INSTALL.md).

## Update

```sh
git pull
scripts/update.sh --dry-run
scripts/update.sh
scripts/verify.sh
```

An update:

- writes only the files that changed and removes files that are no longer shipped;
- stops if you edited an installed file, and lists it;
- keeps your configuration;
- never stops or restarts running Flutter, Metro or iOS sessions. They keep their code; new
  sessions use the new code once Herdr reloads the mods.

## Rollback

```sh
scripts/rollback.sh            # undo the last install or update
scripts/rollback.sh --all      # remove everything the installer put there, restoring what it replaced
```

Rollback only restores or removes files that are still as the installer left them, and reports the
rest. It never stops processes and never touches your projects.

## Security model

- **Local only.** Supervisors listen on owner-only Unix sockets in private folders. Metro binds to
  loopback; LAN access is never enabled for you. No debugging service is exposed to the network.
- **No arbitrary commands.** Only a fixed set of programs runs, with validated arguments. No `npx`
  or other implicit package downloads, and no `package.json` scripts.
- **Ownership first.** A process is stopped only by the supervisor that started it, after checking
  its identity. Nothing is stopped to free a port. Jobs are never cleaned up by wildcard.
- **Agents get narrow access.** They can read status and logs and ask for a reload; they cannot
  stop sessions. Agent Ask never answers without your click.
- **Bounded, private data.** Logs are size-limited and tokens are redacted. Runtime files are
  readable only by you.

Report vulnerabilities privately: [SECURITY.md](SECURITY.md).

## Known limitations

- Tested only with Herdr 0.1.21, on macOS 27, on Apple silicon. Other Herdr versions are refused
  unless you pass `--allow-untested-herdr`, because Herdr's mod API still changes between versions.
- The React Native iOS Run Manager and the React Native Community CLI strategy have been validated
  only with simulated tools.
- Metro surviving a Herdr restart is implemented but not yet accepted.
- Flutter sessions usually keep running when Herdr quits, but this is not guaranteed. If Herdr's
  Dock icon is quit or force-quit after Herdr was closed, macOS ends the session, because it links
  the session's launchd job to Herdr. A macOS restart, shutdown or logout also ends sessions. On
  Android, an `adb` server that Herdr started can end with Herdr. See
  [Troubleshooting](docs/TROUBLESHOOTING.md#a-flutter-session-ended-while-herdr-was-closed).
- Herdr terminals can get "Operation not permitted" on Desktop, Documents or Downloads, even with
  the permission granted. This comes from Herdr Core and macOS, not from these mods
  ([herdrdev/herdr-core#83](https://github.com/herdrdev/herdr-core/issues/83)). The workaround is
  in [Troubleshooting](docs/TROUBLESHOOTING.md#operation-not-permitted-on-desktop-documents-or-downloads-in-a-herdr-terminal).
- Devices supports exactly scrcpy 3.3.4 (it checks the server's sha256).
- Some manual acceptance tests of Devices and the Mobile Workspace are still open.
- Re.Pack projects are detected but not managed.
- If a mod with the same name is already installed, the installer stops until you pass `--adopt`.

## Roadmap

- **0.1.2 (planned):** find out how macOS links managed sessions to Herdr and avoid it; keep
  the Android `adb` server independent of Herdr; validate quitting Herdr from its Dock icon after
  closing it; more checks in `scripts/doctor.sh`.
- Real acceptance of the React Native iOS Run Manager, of the React Native Community CLI strategy,
  and of Metro surviving Herdr restarts.
- A Maestro end-to-end test runner panel.
- Controlled agent access to devices; a unified agents workspace; accumulated UX improvements.
- **Re.Pack support (planned, not implemented):** host and micro-frontend discovery, Webpack/Rspack
  dev servers, Module Federation, several independent dev servers on their own ports with their own
  logs, and device and agent integration.

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Run `scripts/test.sh`
(every test uses temporary folders and simulated tools) and `node scripts/check-sensitive.mjs`
before sending changes. Run the tests with no Flutter, Metro or iOS session active: some tests
create real launchd jobs and check that yours are left as they were.

## License

Apache License 2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)). Some included files keep their own
license:

- The Git Panel, Git Diff, File Editor and Editor links mods are modified from
  [herdr-powertools](https://github.com/stefanoginella/herdr-powertools) by Stefano Ginella
  (Apache-2.0).
- The Files panel is modified from Herdr's `files` mod (Apache-2.0).
- Agent Ask is adapted from [herdr-agent-ask](https://github.com/sachin-philip/herdr-agent-ask) by
  sachin-philip (MIT).
- Agent Ask's icons are from [Lucide](https://lucide.dev) (ISC; some derived from Feather, MIT).

Details: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and
[docs/PROVENANCE.md](docs/PROVENANCE.md).
