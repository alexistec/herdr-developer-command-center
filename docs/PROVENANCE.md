# Provenance

| Path | Origin | License | Changes |
|---|---|---|---|
| `mods/git-panel`, `mods/git-diff`, `mods/file-editor`, `mods/editor-links` | [herdr-powertools](https://github.com/stefanoginella/herdr-powertools) commit `5c4ca4aebff7ef007c71aecf755876189eeec397` | Apache-2.0 | 16 files modified (each starts with a line saying so), 2 brand-logo icons (`claude.svg`, `codex.svg`) replaced by original neutral icons, 6 files added (`policy.js` ×4, `confirm-gate.js`, `open-in-editor.js`), 43 unchanged. Upstream's own `*.test.mjs` files are not included (they run in the upstream repository). |
| `mods/files-edit` | Herdr 0.1.21 built-in `files` mod (cloned with `mod.clone`) | Apache-2.0 | `main.js` modified (see its header); `policy.js` and `open-in-editor.js` added. The original is `upstream/herdr-files/main.js`. |
| `mods/asks`, `mods/asks-dock` | [herdr-agent-ask](https://github.com/sachin-philip/herdr-agent-ask) commit `d6e2c3a4e81012af256dde5e2b8e833c2c8fa1f4` | MIT (`LICENSE` in each folder); icons from Lucide, ISC/MIT (`LICENSE-lucide`) | Upstream files under `upstream/`, patched as described in `UPSTREAM.md` and `patches/`; the rest is new. |
| `mods/devices`, `mods/devices-frames`, `mods/flutter`, `mods/react-native` | Original | Apache-2.0 | Devices implements the scrcpy 3.3.4 protocol and starts the official `scrcpy-server` that the user installed; no scrcpy code or binary is included. `install-axe.sh` downloads AXe from its official release when the user runs it; AXe is not included. |
| `layouts/developer-command-center.json` | Original, derived from Herdr's `main` layout | Apache-2.0 | |
| `skills/` | Original | Apache-2.0 | |
| `shared/` | Original (`policy.js`, `open-in-editor.js` master copies) | Apache-2.0 | |
| `tests/` | Original | Apache-2.0 | Fixtures are synthetic. `tests/agent-ask/` uses its own stubs of the `herdr` and `gpui` modules. |

## Updating an upstream

Copy the new upstream files over the `upstream/` copies (or the mod folder for herdr-powertools),
reapply the documented changes, keep the modification notices, run `scripts/test.sh` and record the
new commit here and in `NOTICE`.
