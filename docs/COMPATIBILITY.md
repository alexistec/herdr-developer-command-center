# Compatibility

## Herdr

- **Tested version: 0.1.21.** The installer refuses other versions unless `--allow-untested-herdr`.
  Herdr's mod API is young; a different version may change or remove what these mods use.
- Herdr must have been opened once, so that its folder (`~/.config/herdr-app`, or `$HERDR_APP_HOME`)
  and its `mods/` folder exist.
- Herdr writes `gpui-kit.d.ts` and `jsconfig.json` (type stubs) into mods on its own; they are not
  part of this repository and the installer ignores them.

### Mod API used

Functions of the `herdr` module: `agents`, `appHome`, `checking`, `closeOverlay`, `exec`, `focused`,
`hc`, `home`, `keys`, `layout`, `nextCommand`, `notify`, `openOverlay`, `panes`, `pickFolder`,
`props`, `readTextFile`, `run`, `settings`, `setShared`, `shared`, `spaces`, `terminals`, `theme`,
`watchFolder`, `window`, `writeTextFile`. User interface from `gpui-kit` and `gpui-base`.

Commands sent with `run`: `agent.focus`, `layout.hide`, `layout.select`, `layout.show`,
`pane.close`, `pane.focus`, `pane.rename`, `pane.split`, `pane.swap`, `pane.zoom`, `tab.close`,
`tab.new`, `tab.select`.

The Files panel (`files-edit`) is a clone of Herdr 0.1.21's `files` mod, and the layout is derived
from Herdr's `main` layout: both follow Herdr's built-ins of that version.

To check the mods against your Herdr after installing:

```sh
for m in git-panel git-diff file-editor editor-links files-edit asks asks-dock devices devices-frames flutter react-native; do
  ~/.local/bin/herdr-app check ~/.config/herdr-app/mods/$m
done
```

### Herdr Core

- Terminals run under Herdr Core's holder process (`herdr-core hold`), and macOS checks privacy
  access against it. These mods do not use or change Herdr Core.
- With Herdr Core 0.1.23, terminals were seen getting "Operation not permitted" on Desktop,
  Documents or Downloads even with the permission granted. `hc server restart` keeps the holder and
  does not clear it; `hc server stop` followed by `hc server start` does, but ends the programs
  running in terminals. Tracked upstream in
  [herdrdev/herdr-core#83](https://github.com/herdrdev/herdr-core/issues/83). See
  [TROUBLESHOOTING.md](TROUBLESHOOTING.md#operation-not-permitted-on-desktop-documents-or-downloads-in-a-herdr-terminal).

### Background sessions and macOS

- Flutter sessions, Metro servers and React Native iOS runs are launchd jobs of your user, each in
  its own process coalition. macOS still links them to Herdr, the app that started them. Quitting
  Herdr leaves them running, and acceptance testing saw them survive a force quit. Quitting Herdr's
  Dock icon after the app was closed ends them. Persistence is a design goal, not a guarantee; see
  [TROUBLESHOOTING.md](TROUBLESHOOTING.md#a-flutter-session-ended-while-herdr-was-closed).

## macOS and tools

- Tested on macOS 27 on Apple silicon. Older macOS versions and Intel Macs are not tested.
- Node.js 20 or newer runs the installer and the supervisors. The mods find Node.js, adb, the
  Android SDK, Flutter, Xcode (`xcode-select -p`), CocoaPods, scrcpy, ffmpeg and AXe at run time
  through your `PATH`, your login shell's `PATH` and their usual locations; nothing is configured
  by hand.
- Devices supports exactly scrcpy 3.3.4 (its server's sha256 is checked) and AXe 2.2.0.
