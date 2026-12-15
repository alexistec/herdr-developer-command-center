# License review

Date: 2026-12-15, completed for the 0.1.0 release. Not legal advice.

## Third-party code in the repository

| Source | License | Obligations | How they are met |
|---|---|---|---|
| herdr-powertools (commit `5c4ca4a…`) | Apache-2.0 | Include the license (§4a); state changes in modified files (§4b); keep notices (§4c); include the NOTICE (§4d) | `upstream/herdr-powertools/LICENSE`; a notice line at the top of each of the 16 modified files; upstream headers kept; `upstream/herdr-powertools/NOTICE` reproduced and summarised in `NOTICE` |
| Herdr 0.1.21 `files` mod, `main` layout | Apache-2.0 | Same | Root `LICENSE` (identical Apache-2.0 text); `files-edit/main.js` header states it was cloned and changed; `NOTICE` |
| herdr-agent-ask (commit `d6e2c3a…`) | MIT | Keep the copyright and permission notice | Verbatim text from the pinned commit in `mods/asks/LICENSE` and `mods/asks-dock/LICENSE`; `NOTICE`; `THIRD_PARTY_NOTICES.md` |
| Lucide icons inside Agent Ask (5 icons; `x`, `check` and `terminal` derived from Feather) | ISC (Lucide), MIT (Feather) | Keep the copyright and permission notices | Verbatim Lucide license (with its Feather section) in `mods/asks/LICENSE-lucide` and `mods/asks-dock/LICENSE-lucide`; `NOTICE`; `THIRD_PARTY_NOTICES.md` |
| Claude and Codex logos shipped by herdr-powertools | Third-party trademarks, not licensed by the upstream | Not redistributable on the upstream's license alone | Replaced with original neutral icons |

Apache-2.0, MIT and ISC are compatible with each other for the combined work. The other icons in
the herdr-powertools mods are distributed by that project under its Apache-2.0 license. Some match
Lucide icons (for example `git-panel/fetch.svg` is Lucide "rotate-cw") although the upstream does
not say so; to be safe, Lucide's license is included in `mods/git-panel/LICENSE-lucide` and
`mods/git-diff/LICENSE-lucide`.

## Third-party software not included

scrcpy (Apache-2.0), AXe (GPL-3.0), Skillshare (MIT), ffmpeg, Flutter, Android SDK, Xcode, Node.js and
the React Native tools are run as separate programs that the user installs. No binary, source or
asset of them is included. AXe being GPL-3.0 does not affect this project's license: it is
downloaded by the user (`install-axe.sh`) and run as a separate process, not linked. The Skillshare
Herdr mod is not vendored; the layout only references it by name.

## License of our original code

**Apache License 2.0** (`LICENSE`), copyright "The herdr-developer-command-center contributors"
(`NOTICE`):

- the same license as Herdr and herdr-powertools, which most of the modified files carry anyway, so
  one license covers the repository except the MIT/ISC files named above;
- an explicit patent grant and contribution terms (`CONTRIBUTING.md`: contributions are under
  Apache-2.0).

## Name and trademarks

The project is titled "Developer Command Center for Herdr" and says in its README that it is an
independent community project, not affiliated with or endorsed by Herdr's makers. "Herdr" is used
only to name the app the mods run in. No third-party logo is included.

## Result

Every included third-party file has a license that allows redistribution with modifications, and
its notices are kept. Nothing with unresolved licensing restrictions is included.
