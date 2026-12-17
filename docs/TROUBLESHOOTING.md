# Troubleshooting

Known problems, what causes them and what to do. Nothing here needs `sudo`, and nothing here
changes your macOS privacy settings for you.

- [Flutter is installed, but the panel says "No Flutter SDK found"](#flutter-is-installed-but-the-panel-says-no-flutter-sdk-found)
- [Run stays disabled with "Choose a device"](#run-stays-disabled-with-choose-a-device)
- ["Operation not permitted" on Desktop, Documents or Downloads in a Herdr terminal](#operation-not-permitted-on-desktop-documents-or-downloads-in-a-herdr-terminal)
- [How Herdr Core's holder works, and why `hc server restart` is not always enough](#how-herdr-cores-holder-works-and-why-hc-server-restart-is-not-always-enough)
- [Stopping and starting Herdr Core](#stopping-and-starting-herdr-core)
- [Android: the scrcpy window or the panel](#android-the-scrcpy-window-or-the-panel)
- [A Flutter session ended while Herdr was closed](#a-flutter-session-ended-while-herdr-was-closed)
- [Reporting a problem](#reporting-a-problem)

## Flutter is installed, but the panel says "No Flutter SDK found"

Herdr is usually opened from the Dock or Finder, so it does not get the `PATH` of your terminal.
The Flutter panel looks for the SDK in this order and shows every place it tried:

1. the folder you chose with **Choose…** in the panel;
2. the project's FVM link (`.fvm/flutter_sdk`);
3. `flutter` on the `PATH` of your login shell (`$SHELL -lic 'command -v flutter'`, at most 15 s);
4. the usual places: `~/develop/flutter`, `~/flutter`, `~/fvm/default`, `~/.flutter`,
   `/opt/homebrew/share/flutter` and `/usr/local/share/flutter`.

**What to do**

- Click **Choose…** and select the SDK folder, the one that contains `bin/flutter`. The panel
  remembers it.
- Or make `flutter` available to login shells: add the SDK's `bin` folder to `PATH` in
  `~/.zprofile` (or `~/.zshrc`), not only in a terminal app's own settings. Check it with
  `zsh -lic 'command -v flutter'`.
- If your shell takes longer than 15 seconds to start, the `PATH` lookup gives up. Choose the folder
  instead.

Each session records the SDK it was started with. Agents get it from `flutterctl` (see the
`herdr-flutter-workflow` skill), so `flutter test` and `flutter analyze` use the same SDK as the
running app.

## Run stays disabled with "Choose a device"

**In 0.1.0:** the Mobile Workspace remembers the last device used for each app. If that device
was not ready (for example a simulator that is shut down) while another one was connected (for
example an Android phone), no device was selected. **▶ Run** stayed disabled, even after
**⟳ Refresh**. To work around it in 0.1.0, click the connected device in the list.

**From 0.1.1:**

- If exactly one compatible device is ready, the panel proposes it and says why, for example
  "Chosen automatically: … (remembered) is not ready, and … is the only compatible device ready".
- If several compatible devices are ready, the panel names the remembered device that is not ready
  and asks you to choose one.
- The remembered device changes only when you click a device or press **▶ Run**. When the remembered
  device is ready again, it is proposed again.
- Proposing a device starts nothing: no app, simulator, emulator or screen mirror.

If no compatible device is listed at all, boot a simulator or connect a phone in **Devices**
first. The Flutter panel never boots devices.

## "Operation not permitted" on Desktop, Documents or Downloads in a Herdr terminal

**Symptoms**

- In a Herdr terminal, `ls`, `git` or a coding agent cannot read a folder in `~/Desktop`,
  `~/Documents` or `~/Downloads` and gets `EPERM` / "Operation not permitted".
- Herdr and Herdr Core are allowed in **System Settings › Privacy & Security › Files and Folders**.
- The same command works in Terminal.app and through `hc exec`.
- New Herdr terminals fail too, and `hc server restart` does not help.

**Why it happens**

Programs in Herdr terminals run under Herdr Core's *holder* process (see the
[next section](#how-herdr-cores-holder-works-and-why-hc-server-restart-is-not-always-enough)), and
macOS checks privacy access against it. In this failure, macOS keeps denying access to everything
that runs under the holder, even though the permission is on. Only a new holder clears it.

One trigger has been observed: a program running in a Herdr terminal (a coding agent's CLI) was
updated by a package manager while it was still running, so its executable no longer existed on
disk. The first privacy check after that failed, and access stayed denied for the whole holder.
macOS does not document why the denial persists, so there may be other triggers.

Herdr Core's identity and privacy handling is tracked upstream in
[herdrdev/herdr-core#83](https://github.com/herdrdev/herdr-core/issues/83).

**How to confirm it**, in Terminal.app:

```sh
/usr/bin/log show --last 30m --style compact \
  --predicate 'sender == "Sandbox" AND eventMessage CONTAINS "System Policy"'
```

Many `deny(1) file-read-data` lines for shells and tools started in Herdr terminals point to this
problem.

**What to do:** stop and start Herdr Core as described in
[Stopping and starting Herdr Core](#stopping-and-starting-herdr-core). This is a workaround that
worked in practice, not a documented fix. Changing the permission in System Settings does not help
while the same holder is running.

**How to avoid it:** quit coding agents and other long-running CLI tools before you update them.
If you updated one while it was running, quit it and start the new version in a new terminal.

This is not caused by these mods. Managed Flutter sessions are launchd jobs, and macOS checks them
against their own Node.js executable (see
[A Flutter session cannot open a project on Desktop](#a-flutter-session-cannot-open-a-project-on-desktop)).

## How Herdr Core's holder works, and why `hc server restart` is not always enough

Herdr Core (`hc`) keeps the terminals outside the Herdr app, so they survive when you quit the app.
Two processes are involved:

- the **core**, which serves Herdr and `hc` commands;
- the **holder** (`herdr-core hold`), which owns the terminals and the programs running in them.

What each command does to them:

| Command | Core | Holder and the programs in terminals |
|---|---|---|
| Quit Herdr | keeps running | keep running |
| `hc server restart` | replaced | **kept**: running programs stay alive (`hc server --help`) |
| `hc server stop` | stopped | stopped; the terminals are parked and the programs in them end |
| `hc server start` | started | a new holder; parked terminals are resumed or reopened as shells |
| `hc exec …` | runs the command from the core | not involved |

So `hc server restart` cannot fix anything that is tied to the holder, such as the privacy problem
above. Only `stop` followed by `start` replaces the holder.

## Stopping and starting Herdr Core

> **Warning:** `hc server stop` ends every program running in Herdr terminals: shells, servers,
> builds, and coding agents such as Claude Code or Codex in the middle of a task. Agents may lose
> work in progress. The terminals themselves are parked and come back after `hc server start`, but
> their programs do not.

1. Finish or save the work in every Herdr terminal, and let your agents reach a stopping point.
2. Quit Herdr.
3. In **Terminal.app** (not in a Herdr terminal), run:

   ```sh
   hc server stop
   hc server start
   ```

4. Open Herdr again.

Managed Flutter sessions, Metro servers and iOS runs are launchd jobs of your user, outside Herdr
Core. Stopping Herdr Core is not expected to end them, and the panels reconnect when Herdr reopens.
This has not yet been validated for every platform, so check the
[known persistence limits](#a-flutter-session-ended-while-herdr-was-closed) before relying on it.

## Android: the scrcpy window or the panel

Devices can show an Android device in two places:

- **In the panel** (the default): the picture is drawn inside Herdr, view-only unless you choose
  **Control**. Herdr's zoom, the Mobile Workspace and **Maximize** apply to it.
- **Window (scrcpy):** the official scrcpy window, outside Herdr. In Control mode, clicks and keys
  in that window go to the device. The clipboard is not synced. Closing that window ends the
  mirroring, and the panel says so.

Each device is shown in one place at a time. **Window (scrcpy)** and **Show in panel** move the
same device between the two places through the same helper, and the lock and cleanup stay the same.
Use the window when you want the device on another display or outside Herdr's layout. Use the panel
when you want it beside the Flutter session.

Both use the official scrcpy server (exactly version 3.3.4) over `adb`. If the device disappears
from both, check `adb devices` and the USB authorization prompt on the phone.

## A Flutter session ended while Herdr was closed

Managed Flutter sessions run as launchd jobs of your user, each with its own process coalition.
They are designed to keep running when Herdr quits or is force-quit, and when Herdr Core
restarts. **This is not a guarantee.** macOS can still end a
session in these cases:

| What happened | What you see | Why |
|---|---|---|
| You quit Herdr, its Dock icon stayed visible as still running, and you chose **Quit** or **Force Quit** from that icon | The session stops with "SIGTERM received" | macOS links the session's launchd job to Herdr, the app that started it. Quitting an app that is still "running in background" removes the services linked to it. |
| macOS restarted, shut down or logged out | "Ended by a macOS restart, shutdown or logout" | launchd stops every user job. |
| Something ran `launchctl bootout` or `launchctl kill` on the job | "SIGTERM received" | An explicit stop from outside the panel. |
| The app on the device was closed or killed, the cable was pulled, or the device slept and dropped the connection | "The app stopped (closed, or its device went away)" | Flutter lost the app. Before 0.1.1, such a session could wrongly end up shown as "stopping" with "SIGTERM received". |

**What to do**

- While sessions are running, do not quit Herdr from its Dock icon after you have already closed
  it. To stop a session, use **Stop** in the Flutter panel.
- To see who ended a session, look at the launchd log soon after it happened, because the log
  rotates. Replace `<sid>` with the session id shown in the panel:

  ```sh
  /usr/bin/log show --last 1h --style compact \
    --predicate 'process == "launchd" AND eventMessage CONTAINS "dev.herdr.flutter.<sid>"'
  ```

  - `removing job: caller = Dock` means the Dock quit Herdr's icon.
  - `bootout initiated by: launchctl[…]<-node[…]` right after the session ended is the session
    retiring itself, which is normal.
  - In the session log, a final line that repeats the reason (for example `SIGTERM received`) is
    the closing status line, not a second signal.

**Android:** Flutter on Android depends on the shared `adb` server. If Herdr (for example the
Devices panel) was the first to start that server, it belongs to Herdr, and force quitting Herdr
ends it. The session's supervisor can survive while its log stream and Hot Reload connection are
lost. If that happens, stop the session and press **Run** again. Making the `adb` server independent
of Herdr is planned.

### A Flutter session cannot open a project on Desktop

A session runs with the Node.js executable that started it, and macOS asks for access in that
executable's name, not Herdr's. If the panel says that macOS did not let Node open the project,
allow that Node in **Privacy & Security › Files and Folders**, or move the project out of
Desktop, Documents or Downloads. A different Node version (for example another nvm version) asks
again.

## Reporting a problem

Include:

- the macOS version, the Herdr version and `hc --version`;
- what you did, in order, with approximate times;
- the relevant `log show` lines.

Before sharing, remove user names, paths in your home folder, project names, device serial
numbers, simulator UDIDs and session ids.
