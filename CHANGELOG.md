# Changelog

All notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1] - 2026-12-16

### Fixed
- Mobile Workspace (Flutter panel): when the device remembered for an app was not ready (for example a simulator that is shut down) and another device was connected (for example a physical Android phone), no device was selected and ▶ Run stayed disabled with "Choose a device", even after ⟳ Refresh. Now:
  - if exactly one compatible device is ready, it is proposed automatically, and the panel says so and why ("Chosen automatically: … (remembered) is not ready, and … is the only compatible device ready");
  - if several compatible devices are ready, none is proposed and the panel names the remembered device that is not ready, asking for a choice;
  - the remembered preference is replaced only by a person's click on a device or by ▶ Run, never by a proposal; when the remembered device is ready again, it is proposed again;
  - a device a person clicked still wins, and an attached running session always keeps its own device;
  - proposing a device starts nothing: no app, simulator, emulator or screen mirror (Devices only selects it, as before).
- The classic Flutter panel was not affected (it never selects a device by itself).
- Flutter supervisor: a session that ended by itself could be shown as stopped by a signal.
  - When Flutter ended by itself, for example because the device lost its connection or the app was closed, the supervisor retired its own launchd job. The SIGTERM that launchd then sent it reopened the session: the phase went back to "stopping", the reason became "SIGTERM received" and the time was overwritten. A lost device looked like an external stop.
  - Now a session that reached a final state (`stopped`, `ended`, `failed`) keeps its phase, reason and time. Later signals change nothing, including the one from its own bootout and repeated ones.
  - A SIGTERM or SIGINT received after the app stopped (closed, or its device went away), but before Flutter exited, keeps the app's reason and ends as `ended`.
  - Unchanged:
    - a SIGTERM to a live session still stops it once ("SIGTERM received", `stopped`);
    - Stop from the panel works as before;
    - the launchd job, its plist, the device lock, the socket and the panel key are removed as before.
  - Sessions that already ended under 0.1.0 keep the state they recorded.
- React Native (Metro Manager, iOS Run Manager, Metro Observer): with a locale that writes the day before the month, such as `en_NZ` or `es_AR`, a managed Metro never became ready and was shown as "inconsistent". Its pids were not verified, and cancelling an iOS build could not end it.
  - Cause: process start times come from `ps -o lstart`, which follows the locale ("Wed 16 Dec …", "mié. 16 dic. …"), while the parsers read the C format ("Wed Dec 16 …").
  - Now each of these `ps` calls runs with `LC_ALL=C` in its own environment. Inside Herdr, which takes no environment for a command, the Observer uses `/usr/bin/env LC_ALL=C /bin/ps …`.
  - Nothing else changes: not your `LANG` or `LC_*`, the session's environment, or how processes are identified and verified (pid, start time, group, command line, parent).
  - Flutter and Devices do not read start times and were not affected.

### Tests
- Flutter supervisor under real launchd, with the fake Flutter SDK:
  - Flutter ending by itself;
  - a lost device ("Lost connection to device.");
  - the SIGTERM of the job's own bootout;
  - repeated SIGTERM and SIGINT after the end;
  - SIGTERM while the session is live, sent twice;
  - SIGTERM between the app stopping and Flutter exiting;
  - the device check firing after the end;
  - Stop from the panel.

  Each test checks that the final phase, reason and time are kept, the log has no new "Stopping" line, and no job, plist, lock, socket, key or process is left. Five of them fail on 0.1.0 and all pass now. Each guard of the fix was mutation-checked.
- Locale (`tests/ps-locale.test.mjs`, and new tests in the Metro and iOS manager tests): each test forces its own locale, whatever the runner's.
  - The original problem is reproduced: under `en_NZ.UTF-8` and `es_AR.UTF-8`, raw `ps` output cannot be parsed.
  - Under `en_NZ`, `es_AR`, `en_US` and C, the process table and the Observer find their process with its start time, read the same in every locale, and the process's `LANG`/`LC_ALL` stay as they were.
  - Under `en_NZ` and `es_AR`, Metro starts, is listed as running with verified pids and stops gracefully, and an iOS build is one per project and cancels its whole process group.
  - Each `LC_ALL=C` call site was mutation-checked; the one in the supervisor's port-ownership check (`groupOf`) is only reached in a race that the tests do not reproduce.
  - The full suite passes under `LC_ALL=C`, `LANG=en_NZ.UTF-8`, `LANG=es_AR.UTF-8` and the default environment.
- Test safety: tests that create real launchd jobs (Flutter, Metro, React Native iOS) record the jobs that already existed when they start. They never pick a session id whose label already exists, and they refuse to boot out a job they did not create (`tests/launchd-guard.mjs`).
  - Run the suite with no managed session active: a session of yours that ends during the run makes the guard's checks fail, by design (see CONTRIBUTING.md).
- New resolver and Mobile Workspace tests for a remembered device that is not ready (iOS → Android, Android → iOS, the device coming back, several devices, a device row click, an active session). They fail on 0.1.0 and pass now; mutation-checked.

### Documentation
- New [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) covers:
  - Flutter installed but not found, because the app gets no terminal `PATH`;
  - Run disabled because the remembered device is not ready;
  - "Operation not permitted" on Desktop in Herdr terminals, and Herdr Core's holder ([herdrdev/herdr-core#83](https://github.com/herdrdev/herdr-core/issues/83));
  - `hc server stop` + `start` as a workaround, which ends the programs in terminals, agents included;
  - Android in the scrcpy window vs in the panel;
  - why a Flutter session can end while Herdr is closed.
- README, COMPATIBILITY, ARCHITECTURE, COMPONENTS and the `herdr-flutter-workflow` skill no longer present Flutter persistence as a guarantee.

### Manual acceptance
- On a physical Android phone with a real Flutter app:
  - a leftover session was recovered with Clean up, and the phone was selected in the Mobile Workspace;
  - the app was started with ▶ Run and shown inside Herdr;
  - Hot Reload from Claude Code through `herdr-flutter-workflow` took 412 ms, with no errors and no restart;
  - Stop from the panel took 481 ms and ended `stopped`, with its reason "Stopped from the panel" kept and 215 log entries without gaps;
  - no orphan process or launchd job was left. See [docs/COMPONENTS.md](docs/COMPONENTS.md#manual-acceptance-of-011).
- A later session on the same phone ended unexpectedly with "Lost connection to device.". The cause was not determined. The supervisor recorded it correctly: `ended`, with the original reason kept, and nothing left behind.

### Known issues
- Quitting Herdr from its Dock icon after Herdr was closed ends the managed sessions. macOS links their launchd jobs to Herdr. Planned for 0.1.2.
- On Android, an `adb` server first started by Herdr can end with Herdr. The supervisor survives, but its log stream and Hot Reload connection may not. Planned for 0.1.2.
- "Operation not permitted" in Herdr terminals: upstream, see Documentation.

### Planned for 0.1.2
- Find out how macOS links managed launchd jobs to Herdr, and avoid it.
- Keep the `adb` server's lifecycle independent of Herdr.
- Validate quitting Herdr from its Dock icon after closing it, with Flutter, Metro and iOS sessions.
- Investigate unexpected Android disconnections ("Lost connection to device.") during managed Flutter sessions. The cause is not yet determined.
- More `scripts/doctor.sh` checks: the holder's privacy state, the `adb` server's owner, background items.

## [0.1.0] - 2026-12-15

First public release of Developer Command Center for Herdr, tested with Herdr 0.1.21.

### Added
- Mods: Git Panel, Git Diff, File Editor, Editor Links and Files (Power Tools); Agent Ask (`asks`, `asks-dock`); Devices and its frames; Flutter Manager (`flutter`, supervisor, `flutterctl`, launchd sessions, Mobile Workspace); React Native (project discovery, Metro observer and manager, iOS Run Manager).
- The Developer Command Center layout (installed without the Skillshare panel when the Skillshare mod is absent).
- Skills `herdr-flutter-workflow` and `feature-planning` for Claude Code and Codex.
- `scripts/doctor.sh`, `install.sh`, `update.sh`, `rollback.sh` and `verify.sh`: manifest-based, idempotent, with backups, dry runs and conflict detection; no sudo, no global installs, no PATH changes.
- `scripts/check-sensitive.mjs`: a pre-publication scan for secrets and machine-specific data.
- Licensing: Apache-2.0 for original code; upstream notices kept (herdr-powertools Apache-2.0, herdr-agent-ask MIT, Lucide ISC); brand logos replaced by neutral icons.
- Tests: 337 tests for the mods and the installer and 19 for Agent Ask, all against isolated folders and simulated tools.
