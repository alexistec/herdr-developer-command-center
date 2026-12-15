# Third-party notices

## Included in this repository

### herdr-powertools — Apache License 2.0
Copyright 2026 Stefano Ginella. https://github.com/stefanoginella/herdr-powertools (commit
`5c4ca4aebff7ef007c71aecf755876189eeec397`). Modified copies of the `git-panel`, `git-diff`,
`file-editor` and `editor-links` mods. License: `upstream/herdr-powertools/LICENSE`; its NOTICE,
reproduced as required: `upstream/herdr-powertools/NOTICE` (it describes the whole upstream
repository, much of which is not included here: none of its Material Icon Theme icons, Spotify Mini,
Back and Forward, or Quick Actions are part of this project).

### Herdr — Apache License 2.0
https://herdr.dev. `mods/files-edit/main.js` is a modified copy of Herdr 0.1.21's `files` mod, and
`upstream/herdr-files/main.js` the unmodified original. The layout is derived from Herdr's `main`
layout. Herdr itself is not included: install it from herdr.dev. Herdr's own third-party notices ship
inside the app (`Herdr.app/Contents/Resources/THIRD-PARTY-NOTICES`).

### Lucide icons — ISC License (some icons MIT, from Feather)
Copyright (c) 2026 Lucide Icons and Contributors; Feather-derived icons Copyright (c) 2013-present
Cole Bemis. https://lucide.dev. The Agent Ask icons (`mods/asks/*.svg`, `mods/asks-dock/asks.svg`),
as included in herdr-agent-ask, and some icons of the herdr-powertools mods (for example
`mods/git-panel/fetch.svg`). Full license text: `LICENSE-lucide` in `mods/asks`, `mods/asks-dock`,
`mods/git-panel` and `mods/git-diff`.

### Brand logos removed
herdr-powertools ships the Claude and Codex logos in `git-panel` (used by its optional AI commit
message feature). Third-party trademarks are not covered by its Apache-2.0 license, so this project
replaces them with original, neutral icons under the same file names.

### herdr-agent-ask — MIT License
Copyright (c) 2026 sachin-philip. https://github.com/sachin-philip/herdr-agent-ask (commit
`d6e2c3a4e81012af256dde5e2b8e833c2c8fa1f4`). Files under `mods/asks/upstream/`,
`mods/asks-dock/upstream/` and the icons listed in each `UPSTREAM.md`. Full license text:
`mods/asks/LICENSE` and `mods/asks-dock/LICENSE`.

## Used but not included (install them yourself)

| Software | License | How this project uses it |
|---|---|---|
| scrcpy 3.3.4 (Genymobile) | Apache-2.0 | Devices starts the official `scrcpy-server` from your scrcpy installation and speaks its protocol; the server's sha256 is checked. No scrcpy code or binary is included. |
| AXe 2.2.0 (cameroncooke) | GPL-3.0 | Optional live iOS view. `mods/devices/install-axe.sh` downloads the official release into a private folder after verifying its sha256 and code signature, only when you run it. AXe runs as a separate program; it is not included or linked. |
| Skillshare (runkids) | MIT | Optional. Its Herdr mod is installed with `skillshare plugin add`; the layout shows its panel only when that mod is present. |
| ffmpeg | LGPL/GPL (depending on the build) | Separate program used by Devices to decode Android video. |
| Android SDK platform-tools (adb, emulator) | Android SDK license | Separate programs. |
| Xcode, simctl, xcodebuild | Apple license | Separate programs. |
| Flutter SDK, Dart | BSD-3-Clause | Separate programs. |
| Node.js | MIT | Runs the supervisors and the installer. |
| CocoaPods, Watchman, Metro, Expo CLI, React Native CLI | MIT | Separate programs run inside your projects. |
| Claude Code, Codex | Their own terms | The agents this project is built around. |
