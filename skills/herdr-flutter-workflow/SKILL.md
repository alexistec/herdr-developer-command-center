---
name: herdr-flutter-workflow
description: >-
  Work with a Flutter app that a person started from Herdr's Flutter panel: find
  the managed session for this project and device, read its status and logs
  (filtered, searched, incrementally), inspect errors and diagnostics, request
  Hot Reload or Hot Restart through flutterctl, and find the exact Flutter/Dart
  SDK to run flutter test, flutter analyze and dart format. Use when editing a
  Flutter app and the user wants to see changes on the simulator/device, asks to
  hot reload/restart, asks what the running app logged or why it failed, or
  when tests, analysis or formatting must run with the project's SDK. Never
  starts, stops or duplicates a Flutter run.
compatibility: >-
  Claude Code and Codex, macOS, any Flutter project. Needs Herdr's Flutter mod
  (~/.config/herdr-app/mods/flutter). Read-only except reload/restart requests.
---

# Herdr Flutter workflow

A person runs the app with **▶ Run** in Herdr's Flutter panel (or in the Flutter side of a
**Mobile Workspace** tab, see section 0). Each run is a *managed session*:
a supervisor that owns `flutter run --machine` and outlives agents, panels and Herdr itself.
You talk to it only through `flutterctl`, which answers with one JSON object.

```sh
node ~/.config/herdr-app/mods/flutter/flutterctl.mjs list
```
Run it as a plain command like this (no shell variables, no `&&` chains): agents' permission rules
then recognise it. Below, `$FCTL` stands for `~/.config/herdr-app/mods/flutter/flutterctl.mjs`
(or `$HERDR_APP_HOME/mods/flutter/flutterctl.mjs` if `HERDR_APP_HOME` is set); write the path
out. If that file does not exist, Herdr's Flutter panel is not installed: say so and stop. Do not fall
back to running Flutter yourself.

**Sandboxes.** flutterctl must list processes (`ps`) and connect to a local Unix socket. Agent
sandboxes (Codex's default one, Claude Code's Bash sandbox) usually block both, and flutterctl then
answers `"code":"sandboxed"`. Re-run the same flutterctl command outside the sandbox (in Codex,
request escalated permissions; in Claude Code, without the sandbox), which asks the person to
approve. It never uses the network. Never conclude from a sandboxed answer that the app stopped.

## Rules (always)

- **Never hardcode or remember a session id.** Find it with `list` every time a task starts; ids
  change on every Run, and old ones become stale.
- **Never start or stop the app.** No `flutter run`, `flutter attach`, `flutter drive`, no `kill`,
  and **never run `flutterctl stop`, not even to "try"**: it is the panel's button. When asked to
  stop, answer with the session and device and ask the person to press ■ Stop (■ Stop app in a
  Mobile Workspace) in the Flutter panel. If the app is not running or must be restarted from scratch, ask the person to press
  ▶ Run or ■ Stop in the Flutter panel. Only do something else if the person explicitly tells you
  to, in this conversation, for this case.
- **Never read or touch** anything in `~/.config/herdr-app/mods/flutter-runs/` directly
  (`panel.key`, `vm.json`, `ctl.sock`, `state.json`, `tail.json`, locks). `flutterctl` is the interface.
- **Name the session, project and device on every action**: `--session`, `--project`, `--device`.
  flutterctl then refuses to act on anything else (`mismatch`).
- **Never install or fetch anything without asking**: no `flutter pub get`, `pub upgrade`, SDK
  installs or PATH changes. See section 8.
- One request at a time; wait for each answer.

## 0. Mobile Workspace (the person's tab)

The person usually works in a **Mobile Workspace** tab, «📱 <app>», opened with the palette
command *Open Mobile Workspace*. It holds the Flutter panel on the left and Devices («following
Flutter») on the right. It is theirs; for you it changes nothing:

- **`list` stays the only authority.** The workspace shows a session id, but you find it with
  `list` (section 1) every time. The tab's name says nothing: tabs can be renamed.
- **Do not open, close, split or rearrange tabs or panels**, and do not run the palette command.
  Opening or reopening a workspace never starts the app: it attaches to the running session.
- **The device screen is not the app.** In Devices, *Stop mirroring* only hides the device's
  screen and Flutter keeps running; *■ Stop app* in the Flutter panel ends the session. Never
  suggest one for the other. If the person asks to "stop" and it is ambiguous, ask which.
- **Never drive the device**: Devices' *Control* mode sends real taps and keys to the simulator
  or phone. Only the person switches it on and uses it. Do not ask for it to test your change.
- **Closing Herdr or the tab does not stop the app.** Sessions run under launchd: `list`, `status`,
  `logs`, `reload` keep working with Herdr closed. Reopening the workspace attaches again.
- After a Hot Reload, the person sees the result in Devices (or in the Simulator). Say what to
  look at; do not ask them to restart anything unless section 4 says so.

## 1. Find the session

1. Find this project's root: the nearest folder upward from the files you edit that holds a
   `pubspec.yaml` with a `flutter:` SDK dependency. Resolve it (`realpath` / `pwd -P`): sessions
   store resolved paths. In a monorepo, it is the app's folder, not the repository root.
2. `node "$FCTL" list` and keep the sessions with `"alive": true` whose `project` equals that root.
3. Decide:

| Matches | Do |
|---|---|
| 0 alive | Tell the person no managed session runs this app; ask them to press ▶ Run in the Flutter panel (and choose the device). Do not run Flutter. Ended sessions (`alive:false`) may still have useful logs. |
| 1 | Use it. Note its `session` and `device` for the commands below. |
| 2+ (several devices) | If the person named a device (name or id), take the one whose `deviceName`/`device` matches. Otherwise list them (`deviceName`, `device`, `phase`) and ask which. Never pick one silently. |

A session in another project is never yours, even if it is the only one running.

## 2. Status

```sh
node "$FCTL" status --session <id> --project <root> --device <device>
```
`result.phase`: `starting` · `building` (see `progress`) · `running` · `reloading` · `restarting`
· `stopping`, then terminal `stopped` (a person stopped it) · `ended` (app or device went away)
· `failed` (build/launch failed or Flutter crashed; see `reason`) · `gone` (supervisor died).
`result.last` is the last reload/restart: `{what, ok, ms, message}`. `counts.errors` counts errors.

`result.recovery` says what launchd and the process table see (never a pid file alone):
`running` · `legacy` (started before M4.3; still fine) · `inconsistent` (treated as running; tell
the person) · `crashed`/`lost` (its supervisor died: the person uses Clean up in the panel) ·
`system` (a macOS restart, shutdown or logout ended it: it never comes back by itself; the person
presses ▶ Run again) · `finished`. Sessions run as launchd jobs: they normally survive closing or even
force-quitting Herdr, so after Herdr reopens just run `list` again; never start a new run yourself.
If the session ended meanwhile, its `phase` and `reason` say why; tell the person, who presses ▶ Run.

Only `running` accepts reload/restart. If `building`, wait: `logs --wait` (section 5) instead of
polling `status` in a loop.

## 3. Hot Reload (after saving Dart changes)

```sh
node "$FCTL" reload --session <id> --project <root> --device <device>
```
Success: `{"ok":true,"result":{"what":"reload","ms":105,"message":"Reloaded 3 of 1490 libraries"}}`.
Before reloading, note `seq` from `logs --tail 1`; afterwards read what came since (section 5).

## 4. Hot Restart (when reload is not enough)

Use `restart` instead of `reload` (same options) when the change touches: `main()`, code that runs
once at startup (root widget `initState`, providers/singletons created at start), global or static
fields and their initializers, enums or generic type changes, or when reload reports it cannot
apply the change. Restart loses app state; say so.

Neither can apply native or dependency changes (`pubspec.yaml` dependencies, `ios/`, `android/`,
assets added for the first time, plugins, Info.plist, Gradle): ask the person to ■ Stop and ▶ Run
in the panel.

## 5. Logs: filter, search, read incrementally

```sh
node "$FCTL" logs --session <id> --tail 100                      # the latest entries
node "$FCTL" logs --session <id> --cursor <seq> --tail 200       # everything after <seq>, oldest first
node "$FCTL" logs --session <id> --cursor <seq> --wait 15        # wait up to 15 s (max 25) for something new
node "$FCTL" logs --session <id> --source flutter-tool,supervisor --level problem --grep "reload"
```
Each entry: `{seq, t, kind, text, source, stream, level, phase}` (`t` in Unix ms).

- `source` says **who** wrote it, only when that is certain: `flutter-tool` (Flutter's protocol
  events: build progress, warnings), `app` (only Flutter's own `app.log` event), `supervisor`
  (Herdr's lines: the command, "Hot reload done…", stops), or **`unattributed`**.
- `stream`: how it arrived (`protocol`, `stdout`, `stderr`, `supervisor`). `level`: `error`,
  `warning`, `info`, or `null` when nothing explicit said so. `phase`: the session's phase then
  (`--phase build` = while starting/building).
- `--level problem` = errors, warnings and stderr lines (what `--errors` returned before).
- `--grep` is plain text, case-insensitive (not a regular expression).

**To see what the app printed, never filter with `--source app` alone**: Flutter rarely marks
anything as the app's, so its prints are almost always `unattributed`. Use
`--source app,unattributed` (or no `--source`). An empty answer from `--source app` does not mean
the app printed nothing.

**Unattributed entries.** Flutter sends the app's `print`/`debugPrint`, the device's log (on iOS
this can include test drivers such as XCTest/Maestro: "Running tests..."), pub and
"Reloaded N of M libraries" as the same plain text. Such entries are `unattributed`: they *may* be
the app's. Never claim that one came from the app, the test driver or the system because of its
wording; say "unattributed output" and quote it. Exceptions and stack traces of the app usually
appear there too: read them, and report them as unattributed output that looks like an exception.

**Incremental reading.** Keep `result.next` and pass it as `--cursor` next time: you get every
entry once, in order. `more: true` means another page waits (call again with the new `next`).
If `result.gap` is set (`{from, to, lost, inFile}`), entries after your cursor are no longer held:
say so ("N entries were rotated out"), and do not assume nothing happened then. `--since` keeps
its old meaning (the latest `--tail` entries after a seq).

`--wait` answers as soon as a matching entry arrives (`timedOut:false`) or after the limit
(`timedOut:true`, no entries). It never blocks the session. Use it to wait for a build or a reload
result instead of repeated calls.

Sessions started before this version report `legacy:true`: their entries carry only `kind`, so
most are unattributed and `phase` is null. Filters still work (flutterctl applies them).

VM service tokens and obvious credentials (`Bearer …`, `password=…`, API keys) are replaced by
`‹token›`/`‹redacted›`: never try to recover them. Prefer these commands over reading `log` files.

## 6. Errors and diagnostics (read-only)

```sh
node "$FCTL" errors   --session <id> --cursor <seq>     # problems since <seq>, with a summary
node "$FCTL" diagnose --session <id>                    # state, processes, log statistics, hints
```
`errors` → `{count, summary:{error, warning, unleveled}, entries, next, …}`. `unleveled` are
stderr lines without an explicit level: read them, they may or may not be errors.
`diagnose` changes nothing and asks Flutter nothing: supervisor/flutter process liveness, log
counts by source, dropped lines, recent problems and `hints`. Use it when something looks wrong
(no answer, a stuck build, a missing reload result) before asking the person anything.

Inspecting a failure: `errors --cursor <seq before your change>`, find the first problem (stack
traces span several entries: read neighbours with `logs --cursor <its seq - 1> --tail 30`), fix,
reload, read again from the new `next`.

## 7. SDK commands: flutter test, flutter analyze, dart format

`flutter` is often not on the agent's PATH. Never guess a path and never change PATH; ask flutterctl
(it reads files only; it never runs flutter):

```sh
node "$FCTL" sdk --session <id>          # the SDK the running session uses (preferred)
node "$FCTL" sdk --project <root>        # no session: the project's (FVM, then usual places)
```
`result`: `{flutter, dart, version, how, problems, commands:{cwd, test, analyze, format}}`.
Run the absolute paths it gives, from the project root (`commands.cwd`):

```sh
/abs/flutter test --no-pub                                  # all tests, or add test/some_test.dart
/abs/flutter analyze --no-pub
/abs/dart format lib/a.dart test/a_test.dart                # only the files you changed
```
- Always `--no-pub` for test/analyze: without it Flutter runs `pub get` by itself.
- `dart format` only on the `.dart` files you modified in this task, never on a folder or `.`:
  formatting other files creates unrelated changes. Same for `dart fix`: do not run it unasked.
- Report `problems` (e.g. several SDK versions, a session using a different SDK than FVM).
- `ambiguous-sdk` (the project is set for more than one SDK) or `no-sdk`: ask the person; do not
  pick one, install one or edit FVM files.

## 8. Missing dependencies: ask first

If test/analyze fail because packages are missing or stale (`Could not find package`,
`.dart_tool/package_config.json` missing, "run flutter pub get"), **stop and ask** the person
before running `flutter pub get` (it changes `pubspec.lock`/`.dart_tool` and uses the network).
Never run `pub upgrade`, `pub add` or `pub outdated --fix`. A running session already resolved its
dependencies when it started; after `pubspec.yaml` changes the person must ■ Stop and ▶ Run.

## 9. Answers and what to do

Every answer: `{"ok":true,"op":…,"session":…,"result":{…}}` or
`{"ok":false,"op":…,"session":…,"error":{"code":…,"message":…}}`. Exit code 0 ok, 1 refused or
failed, 64 bad usage. Read `error.code`, not the message text.

| `error.code` | Meaning | Do |
|---|---|---|
| `no-session` | `--session` missing | Run `list`, choose (section 1) |
| `invalid-session` | Not 8 lowercase hex characters | Use an id exactly as `list` returned it |
| `unknown-session` | No such session | Run `list` again; never guess |
| `stale-session` | It ended, or its supervisor died | Do not retry. `status`/`logs`/`errors`/`diagnose` still work for its history. Ask the person to ▶ Run again (or Clean up in the panel if `phase` is `gone`) |
| `mismatch` | Project or device differ from the session | You chose the wrong session: back to section 1 |
| `not-running` | Not in phase `running` (e.g. building) | `logs --wait` until it runs, then retry |
| `busy` | Another reload/restart in progress, or too many waiting `logs --wait` | Wait a few seconds, retry once |
| `flutter` | Flutter refused the reload/restart (e.g. compile error) | Read `message` and `errors`, fix the code, retry. The session keeps running |
| `timeout`, `unreachable`, `bad-answer` | Supervisor did not answer (`error.recovery: "unresponsive"` when it is known to run) | Run `diagnose`; if `alive:false`, treat as stale. If it stays unresponsive, tell the person: the panel has a confirmed Force stop. Never stop it yourself |
| `not-allowed` | Stop attempted | Stop is a person's action in the panel. Do not look for the key |
| `sandboxed` | A sandbox blocks `ps`/the socket; nothing is known | Re-run outside the sandbox (with approval). Do not treat the session as ended |
| `ambiguous-sdk`, `no-sdk` | SDK not determinable | Show `error.candidates`/`problems`; ask the person |
| `usage` | Wrong command or option | Fix the command |

## Not for agents

`stop` exists in flutterctl only for the panel's ■ Stop button and needs a key the panel keeps.
That key prevents accidental stops; it is not a security boundary against programs of the same
macOS user, so respecting it is your responsibility: do not read it, pass it or stop sessions
another way (signals, `kill`, `launchctl bootout`, deleting files) without the person's explicit
authorization. The same goes for `stop --force`, `supervisor.mjs --launch`, `--cleanup`,
`--reconcile` and `--retire`: they are the panel's, never an agent's.
