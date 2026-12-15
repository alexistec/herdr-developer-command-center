# Sourced by the scripts: sets NODE to a Node.js binary (PATH first, then the login shell's PATH).
# Never installs anything and never changes the PATH.
find_node() {
  NODE=$(command -v node 2>/dev/null || true)
  if [ -z "$NODE" ]; then
    case "${SHELL:-/bin/zsh}" in
      /bin/zsh|/bin/bash|/bin/sh|/usr/bin/zsh|/usr/bin/bash|/opt/homebrew/bin/zsh|/opt/homebrew/bin/bash|/opt/homebrew/bin/fish|/usr/local/bin/fish)
        NODE=$("${SHELL:-/bin/zsh}" -lic 'command -v node' 2>/dev/null | tail -n 1 || true) ;;
    esac
  fi
  case "$NODE" in /*) [ -x "$NODE" ] && return 0 ;; esac
  echo "error: Node.js was not found. Install Node.js 20 or newer (for example with nvm or Homebrew) and try again." >&2
  return 1
}
