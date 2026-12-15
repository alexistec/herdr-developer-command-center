# mods/asks — Agent Ask panel (adapted)

Upstream: https://github.com/sachin-philip/herdr-agent-ask @ d6e2c3a4e81012af256dde5e2b8e833c2c8fa1f4 (2026-11-20), folder mods/asks.

| File | Origin |
|---|---|
| upstream/main.js | upstream mods/asks/main.js + patches/0003-preflight-and-no-accept.patch |
| upstream/state.js, mod.json, *.svg | upstream, unchanged |
| main.js | herdr-local: subclass with duplicate guard and preflight() |

Upstream sha256 (before patches):
c0fb8714e5f31eaa516a929a18f8f796795fc8ff8fbb59c3c3c7349891613d65  mods/asks/main.js
89dfcc8e99cacfab8e2ec96a15bf4637340effb45bd070935c442efc3c76db8e  mods/asks/state.js
f49da7f6aceb70676e4596f013bfa90c3c06ebce347cbb66b9c3b4a3f9ce3242  mods/asks/mod.json
463f841ff39ee1e86b916a3f8575bc4466a2560ec54bb88ba95fad9dbcb783ae  mods/asks/asks.svg
34d5f35561a8f9d2952fb579d7a97db67c46c0dfb8fce025200945760ed00f77  mods/asks/check.svg
968ff663fc93ed7cdcd81a6619a847a7c2d11895eac238fbc1400e0129f93656  mods/asks/send.svg
1739d0c7b5bf07f1ea11f46550ae34dfb5948546a52bf1b1777af77699a8e148  mods/asks/terminal.svg
3bfde5660f68acb8e7f4a530a9e2e67d47022d4240d1faa9aa2fc86251e046ca  mods/asks/x.svg

Patch 0003: calls `this.preflight?.(...)` right before every `hc keys` / `hc send`; a preflight
failure (`e.notSent`) marks the card stale ("Not sent: … Nothing was typed."); `asks.accept`
only runs when `this.allowAccept === true` (never set), so no answer is sent without a click.
To update: copy the new upstream files, re-apply the patch, run the upstream tests and tests/local.test.mjs.
