#!/bin/bash
# herdr-developer-command-center: doctor. Reports what this Mac has for each component. Read-only: it
# installs nothing, changes nothing and never prints environment values that could be secrets.
#   scripts/doctor.sh            human-readable report
#   scripts/doctor.sh --json     one JSON object (for scripts and tests)
# Exit code: 0 when every required dependency is present, 1 otherwise. Optional ones never fail it.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd -P)
REPO=$(cd "$HERE/.." && pwd -P)
JSON=0; [ "${1:-}" = "--json" ] && JSON=1
TESTED_HERDR=$(sed -n 's/.*"tested": *\[\([^]]*\)\].*/\1/p' "$REPO/components.json" | tr -d ' "')
NODE_MIN=$(sed -n 's/.*"node": *{ *"min": *\([0-9]*\).*/\1/p' "$REPO/components.json")

ROWS=()     # status|name|level|detail   (status: ok, missing, warn; level: required or the feature)
row() { ROWS+=("$1|$2|$3|$4"); }
# det VALUE FOUND MISSING: FOUND when VALUE is set, else MISSING.
det() { if [ -n "$1" ]; then printf %s "$2"; else printf %s "$3"; fi; }
first_line() { "$@" 2>/dev/null | head -n 1 | tr -d '\r' | cut -c1-120; }
# A tool from PATH, else the login shell's PATH (GUI apps such as Herdr see that one), else known places.
find_tool() {
  local t="$1"; shift
  local p; p=$(command -v "$t" 2>/dev/null || true)
  if [ -z "$p" ]; then p=$("${SHELL:-/bin/zsh}" -lic "command -v $t" 2>/dev/null | tail -n 1 || true); fi
  if [ -z "$p" ] || [ ! -x "$p" ]; then for c in "$@"; do [ -x "$c" ] && { p="$c"; break; }; done; fi
  case "$p" in /*) [ -x "$p" ] && echo "$p" ;; esac
}

# --- required ---------------------------------------------------------------------------------------------
OS=$(sw_vers -productVersion 2>/dev/null || echo "?")
ARCH=$(uname -m)
if [ "$(uname -s)" = "Darwin" ]; then row ok "macOS" required "$OS ($ARCH)"; else row missing "macOS" required "this is $(uname -s): macOS is required"; fi

HERDR_VERSION=""
for cli in "${HERDR_APP_CLI:-}" "$HOME/.local/bin/herdr-app" "/Applications/Herdr.app/Contents/MacOS/herdr-app"; do
  [ -n "$cli" ] && [ -x "$cli" ] && HERDR_VERSION=$("$cli" --version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1) && [ -n "$HERDR_VERSION" ] && break
done
[ -z "$HERDR_VERSION" ] && HERDR_VERSION=$(defaults read /Applications/Herdr.app/Contents/Info.plist CFBundleShortVersionString 2>/dev/null || true)
HERDR_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
if [ -z "$HERDR_VERSION" ]; then row missing "Herdr" required "not found (https://herdr.dev)"
elif printf ',%s,' "$TESTED_HERDR" | grep -q ",$HERDR_VERSION,"; then row ok "Herdr" required "$HERDR_VERSION (tested; mod API compatible)"
else row warn "Herdr" required "$HERDR_VERSION: not a tested version (tested: $TESTED_HERDR); the installer refuses it unless --allow-untested-herdr"; fi
if [ -d "$HERDR_HOME/mods" ]; then row ok "Herdr folder" required "${HERDR_HOME/#$HOME/~}"; else row missing "Herdr folder" required "${HERDR_HOME/#$HOME/~}/mods not found: open Herdr once"; fi

NODE=$(find_tool node)
if [ -n "$NODE" ]; then
  NV=$("$NODE" -v 2>/dev/null | tr -d v); NMAJ=${NV%%.*}
  if [ "${NMAJ:-0}" -ge "${NODE_MIN:-20}" ]; then row ok "Node.js" required "$NV (${NODE/#$HOME/~})"; else row missing "Node.js" required "$NV: $NODE_MIN or newer is required"; fi
else row missing "Node.js" required "not found: $NODE_MIN or newer is required (installer, Flutter and Metro supervisors)"; fi

# --- optional, by feature -----------------------------------------------------------------------------------
PMS=""; for pm in npm pnpm yarn bun; do [ -n "$(find_tool $pm)" ] && PMS="$PMS $pm"; done
row "$([ -n "$PMS" ] && echo ok || echo warn)" "Package managers" "React Native" "${PMS:- none found}"
for a in claude codex; do P=$(find_tool $a); row "$([ -n "$P" ] && echo ok || echo warn)" "$([ $a = claude ] && echo "Claude Code" || echo Codex)" "agents, skills" "$(det "$P" "$(first_line "$P" --version)" "not found")"; done
P=$(find_tool skillshare); row "$([ -n "$P" ] && echo ok || echo warn)" "Skillshare" "skills panel, skill sync" "$(det "$P" "$(first_line "$P" --version)" "not found (optional: https://github.com/runkids/skillshare)")"
if [ -d "$HERDR_HOME/mods/skillshare" ]; then row ok "Skillshare Herdr mod" "layout panel" "installed"; else row warn "Skillshare Herdr mod" "layout panel" "not installed: the layout is installed without its Skillshare panel"; fi

P=$(find_tool flutter "$HOME/develop/flutter/bin/flutter" "$HOME/flutter/bin/flutter" "$HOME/fvm/default/bin/flutter" "/opt/homebrew/share/flutter/bin/flutter")
row "$([ -n "$P" ] && echo ok || echo warn)" "Flutter SDK" "Flutter" "$(det "$P" "$(cd "$(dirname "$P")/.." 2>/dev/null && pwd -P | sed "s|^$HOME|~|")" "not found")"
SDK=""; for c in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk"; do [ -n "$c" ] && [ -d "$c/platform-tools" ] && { SDK="$c"; break; }; done
row "$([ -n "$SDK" ] && echo ok || echo warn)" "Android SDK" "Devices (Android), Flutter" "$(det "$SDK" "${SDK/#$HOME/~}" "not found (ANDROID_HOME or ~/Library/Android/sdk)")"
P=$(find_tool adb ${SDK:+"$SDK/platform-tools/adb"}); row "$([ -n "$P" ] && echo ok || echo warn)" "adb" "Devices (Android)" "$(det "$P" "$(first_line "$P" version)" "not found")"
P=$(find_tool java ${JAVA_HOME:+"$JAVA_HOME/bin/java"}); JV=""; [ -n "$P" ] && JV=$("$P" -version 2>&1 | head -n 1); [ -n "$P" ] && ! /usr/libexec/java_home >/dev/null 2>&1 && [ -z "${JAVA_HOME:-}" ] && JV="$JV (macOS stub: no JDK)"
row "$([ -n "$JV" ] && ! printf %s "$JV" | grep -q stub && echo ok || echo warn)" "Java (JDK)" "Android builds" "${JV:-not found}"
XS=$(xcode-select -p 2>/dev/null || true)
if [ -n "$XS" ] && [ -x "$XS/usr/bin/xcodebuild" ]; then row ok "Xcode" "iOS (Devices, Flutter, React Native)" "$(first_line "$XS/usr/bin/xcodebuild" -version) (${XS})"
else row warn "Xcode" "iOS (Devices, Flutter, React Native)" "${XS:-not found}: full Xcode is needed (Command Line Tools alone are not enough)"; fi
if [ -n "$XS" ] && [ -x "$XS/usr/bin/simctl" ]; then row ok "simctl" "iOS simulators" "available"; else row warn "simctl" "iOS simulators" "not found"; fi
P=$(find_tool pod /opt/homebrew/bin/pod /usr/local/bin/pod); row "$([ -n "$P" ] && echo ok || echo warn)" "CocoaPods" "React Native iOS" "$(det "$P" "$(first_line "$P" --version) (${P})" "not found")"
P=$(find_tool watchman /opt/homebrew/bin/watchman /usr/local/bin/watchman); row "$([ -n "$P" ] && echo ok || echo warn)" "Watchman" "Metro (recommended)" "$(det "$P" "$(first_line "$P" --version)" "not found")"
P=$(find_tool scrcpy /opt/homebrew/bin/scrcpy /usr/local/bin/scrcpy); SV=""; [ -n "$P" ] && SV=$("$P" --version 2>/dev/null | head -n 1 | grep -Eo '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1)
if [ -z "$P" ]; then row warn "scrcpy" "Devices (Android mirroring)" "not found (3.3.4 is the supported version)"
elif [ "$SV" = "3.3.4" ]; then row ok "scrcpy" "Devices (Android mirroring)" "$SV"
else row warn "scrcpy" "Devices (Android mirroring)" "$SV: Devices supports scrcpy 3.3.4 only and refuses other versions"; fi
P=$(find_tool ffmpeg /opt/homebrew/bin/ffmpeg /usr/local/bin/ffmpeg); row "$([ -n "$P" ] && echo ok || echo warn)" "ffmpeg" "Devices (Android mirroring)" "$(det "$P" "$(first_line "$P" -version | cut -d' ' -f1-3)" "not found")"
AXE="$HOME/Library/Application Support/herdr-devices/axe/v2.2.0/axe"
if [ -x "$AXE" ]; then row ok "AXe" "Devices (live iOS, optional)" "v2.2.0 (private install)"; else row warn "AXe" "Devices (live iOS, optional)" "not installed (optional: sh mods/devices/install-axe.sh, after reading it)"; fi
P=$(find_tool maestro "$HOME/.maestro/bin/maestro"); row "$([ -n "$P" ] && echo ok || echo warn)" "Maestro" "not used yet (roadmap)" "${P:-not found}"

# --- output ------------------------------------------------------------------------------------------------
FAIL=0
for r in "${ROWS[@]}"; do IFS='|' read -r st _ lvl _ <<<"$r"; [ "$lvl" = required ] && [ "$st" = missing ] && FAIL=1; done
if [ $JSON = 1 ]; then
  printf '{"ok":%s,"checks":[' "$([ $FAIL = 0 ] && echo true || echo false)"
  i=0; for r in "${ROWS[@]}"; do IFS='|' read -r st name lvl detail <<<"$r"; [ $i -gt 0 ] && printf ','; i=1
    printf '{"status":"%s","name":"%s","level":"%s","detail":"%s"}' "$st" "$name" "$lvl" "$(printf %s "$detail" | sed 's/\\/\\\\/g; s/"/\\"/g')"; done
  printf ']}\n'
else
  echo "herdr-developer-command-center doctor"
  for r in "${ROWS[@]}"; do IFS='|' read -r st name lvl detail <<<"$r"
    case $st in ok) m="✓";; missing) m="✗";; *) m="·";; esac
    printf '  %s %-22s %-38s %s\n' "$m" "$name" "[$lvl]" "$detail"; done
  [ $FAIL = 0 ] && echo "Required dependencies: present." || echo "Required dependencies: MISSING (see ✗). Nothing was installed."
fi
exit $FAIL
