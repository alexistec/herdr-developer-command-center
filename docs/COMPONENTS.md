# Component status

As of 0.1.0 (2026-12-15), with Herdr 0.1.21 on macOS 27 (Apple silicon).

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
| Flutter Manager, supervisor, `flutterctl` | Accepted | Real app sessions on a simulator; Hot Reload and Restart through `flutterctl`. |
| Flutter sessions under launchd | Accepted | A real session survived Herdr quitting and being force-quit; the panel reconnected. |
| Flutter structured logs and diagnostics | Partially accepted | In use; some acceptance tests open. |
| Mobile Workspace, Devices following the Flutter device | Partially accepted | Partial acceptance, daily use; several manual tests open. |
| React Native project discovery | Accepted | Read-only, on real projects. |
| Metro Observer | Accepted | Read-only, on a real machine with real and absent Metro servers. |
| Metro Manager, Expo strategy | Accepted | Real acceptance with an Expo project (start, logs, file watching, port conflicts, external server detection, stop). Not yet tested: Metro surviving Herdr quitting or being force-quit. |
| Metro Manager, React Native Community CLI strategy | Simulated validation only | Not yet run against a real React Native Community CLI project. |
| React Native iOS Run Manager | Simulated validation only | Prebuild, CocoaPods, build, install and run validated against simulated tools; real acceptance pending. |
| Re.Pack / Module Federation | Planned | Re.Pack projects are detected and refused by the Metro Manager. |
| Maestro E2E runner, agent device control, unified agents workspace | Planned | Roadmap. |
