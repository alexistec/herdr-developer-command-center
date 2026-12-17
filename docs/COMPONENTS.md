# Component status

As of 0.1.1 (2026-12-16), with Herdr 0.1.21 on macOS 27 (Apple silicon).

| Status | Meaning |
|---|---|
| **Accepted** | Used on real projects with the real tools, or passed a written acceptance test with them. |
| **Partially accepted** | Main paths accepted with real tools; some acceptance tests still open. |
| **Simulated validation only** | Automated tests pass against simulated tools (fake `xcodebuild`, `simctl`, `pod`, Metro…); not yet accepted with the real tools. |
| **Experimental** | Optional, early or proof-of-concept. |
| **Planned** | Roadmap only; not in this repository. |

Every component, whatever its status, is covered by the automated tests in `tests/` (they use
simulated tools and temporary folders only).

| Component | Status | Evidence and open points |
|---|---|---|
| Developer Command Center layout | Accepted | Daily use. |
| Git Panel, Git Diff | Accepted | Daily use, read-only; confirmed writes used in approved repositories. |
| File Editor, Files panel, editor links, editor shortcuts | Accepted | Daily use. Shortcuts are added to `keys.json` without overwriting yours. |
| Agent Ask | Accepted | Daily use with Claude Code and Codex, local classifier. The optional external classifier is off by default and not part of the acceptance. |
| Skills | Accepted | Used by Claude Code and Codex. |
| Skillshare panel | Third-party, optional | Install Skillshare and its Herdr mod separately. |
| Devices: iOS simulators | Partially accepted | Daily use; some manual tests open. |
| Devices: Android devices and emulators (scrcpy) | Partially accepted | Real device mirroring used; some manual tests open. Requires scrcpy 3.3.4. |
| Devices: live iOS view and control (AXe) | Experimental | Optional; proof of concept accepted, manual tests open. |
| Flutter Manager, supervisor, `flutterctl` | Accepted | Real app sessions on a simulator and, from 0.1.1, on a physical Android phone; Hot Reload and Restart through `flutterctl`. |
| Flutter sessions under launchd | Accepted | A real session survived Herdr quitting and being force-quit; the panel reconnected. Not a guarantee: quitting Herdr from its Dock icon after closing it ends sessions (see [TROUBLESHOOTING.md](TROUBLESHOOTING.md#a-flutter-session-ended-while-herdr-was-closed)). From 0.1.1, a session that ended keeps its real end reason and time. |
| Flutter structured logs and diagnostics | Partially accepted | In use; some acceptance tests open. |
| Mobile Workspace, Devices following the Flutter device | Partially accepted | Partial acceptance, daily use; several manual tests open. |
| React Native project discovery | Accepted | Read-only, on real projects. |
| Metro Observer | Accepted | Read-only, on a real machine with real and absent Metro servers. |
| Metro Manager, Expo strategy | Accepted | Real acceptance with an Expo project (start, logs, file watching, port conflicts, external server detection, stop). Not yet tested: Metro surviving Herdr quitting or being force-quit. |
| Metro Manager, React Native Community CLI strategy | Simulated validation only | Not yet run against a real React Native Community CLI project. |
| React Native iOS Run Manager | Simulated validation only | Prebuild, CocoaPods, build, install and run validated against simulated tools; real acceptance pending. |
| Re.Pack / Module Federation | Planned | Re.Pack projects are detected and refused by the Metro Manager. |
| Maestro E2E runner, agent device control, unified agents workspace | Planned | Roadmap. |

## Manual acceptance of 0.1.1

On 2026-12-16, with a real Flutter app on a physical Android phone (USB), Herdr 0.1.21 and
macOS 27 (Apple silicon):

| Step | Result |
|---|---|
| A session left over from an earlier run | Recovered with **Clean up** in the Flutter panel |
| Device selection in the Mobile Workspace | The phone was selected; ▶ Run enabled |
| ▶ Run from the Mobile Workspace | The app started; its screen shown inside Herdr by Devices |
| Hot Reload from Claude Code (`herdr-flutter-workflow` skill, `flutterctl reload`) | 412 ms, no errors, no process restarted |
| ■ Stop from the panel | 481 ms; final phase `stopped`, recovery `finished`, reason kept as "Stopped from the panel" |
| Session log | 215 entries, no gaps |
| Afterwards | No orphan process, no launchd job left, no other session affected |

Later the same day, a second session of the same app on the same phone ended unexpectedly. Flutter
reported "Lost connection to device." after about a minute without output. The supervisor recorded
it correctly: phase `ended`, with the original reason "The app stopped (closed, or its device went
away)", which was not overwritten. Its launchd job retired itself and left nothing behind. The cause
of the disconnection was not determined. Investigating unexpected Android disconnections is planned
for 0.1.2.

Not covered by this acceptance (planned for 0.1.2): quitting Herdr from its Dock icon after closing
it, and the `adb` server's lifecycle when Herdr quits. See
[TROUBLESHOOTING.md](TROUBLESHOOTING.md#a-flutter-session-ended-while-herdr-was-closed).
