#!/bin/bash
# herdr-developer-command-center: rollback. Run with --help for the options; see README.md.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd -P)
. "$HERE/lib/find-node.sh"
if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then sed -n '/^## `rollback.sh`/,/^## /p' "$HERE/../docs/INSTALL.md" | sed '$d'; exit 0; fi
if [ "$(id -u)" = "0" ]; then echo "error: do not run this as root (no sudo)" >&2; exit 1; fi
find_node
exec "$NODE" "$HERE/lib/hdcc.mjs" rollback "$@"
