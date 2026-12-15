# Tests

```sh
scripts/test.sh
```

- Every test works in its own temporary folder and removes only that folder.
- External tools (Flutter, Metro, xcodebuild, simctl, adb, scrcpy, lsof) are simulated by the
  fixtures in `fixtures/` and the `*-fixtures.mjs` helpers; no test starts a real build, simulator or
  device.
- Tests that use launchd register only jobs with unique test identifiers and remove only those.
- `agent-ask/` runs with its own stubs of Herdr's `herdr`, `gpui-kit` and `gpui-base` modules
  (`node --import ./agent-ask/register.mjs`).
- `installer.test.mjs` runs the installer against temporary Herdr folders and a temporary `HOME`.
