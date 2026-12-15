# mods/asks-dock — Agent Ask button + engine host (herdr-local)

Upstream: https://github.com/sachin-philip/herdr-agent-ask @ d6e2c3a4e81012af256dde5e2b8e833c2c8fa1f4, folder mods/tabs-asks
(only the engine; upstream's tab bar `tabs-asks/main.js` and `spaces-asks` are NOT used).

| File | Origin |
|---|---|
| upstream/engine.js | upstream + patches/0001-no-raw-screen-text.patch + patches/0002-scope-hook.patch |
| upstream/parse.js, upstream/state.js, asks.svg | upstream, unchanged |
| local-engine.js | herdr-local: scope filter (inScope) and classifier gate (classify) |
| local-classify.js | herdr-local: offline question detector for finished turns |
| decisions.js | herdr-local: decision log (metadata by default, redacted optional) |
| main.js, mod.json | herdr-local: button, pending counter, panel toggle, exclusivity with skillshare-panel |

Upstream sha256 (before patches):
84c4e442a4e723be84f0e86344fe79b4d5c75d202951fb0a1df2749489196312  mods/tabs-asks/engine.js
f86556f5b849736e8ce53491723e7db2061e42a9559f5afc7781bc17e41c1db2  mods/tabs-asks/parse.js
89dfcc8e99cacfab8e2ec96a15bf4637340effb45bd070935c442efc3c76db8e  mods/tabs-asks/state.js
463f841ff39ee1e86b916a3f8575bc4466a2560ec54bb88ba95fad9dbcb783ae  mods/tabs-asks/asks.svg

0001: `raw` stays empty (no terminal text in shared.json). 0002: `terminals()` in tick()/recheck()
filtered through `this.inScope(t)` when defined.
Config: ~/.config/herdr-app/asks.json (example: config/examples/asks.example.json in the repository).
