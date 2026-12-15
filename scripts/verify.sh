#!/bin/bash
# herdr-developer-command-center: verify (checks installed files against the sha256 recorded at install). Run with --help for the options; see README.md.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd -P)
. "$HERE/lib/find-node.sh"
if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then sed -n '/^## `verify.sh`/,/^## /p' "$HERE/../docs/INSTALL.md" | sed '$d'; exit 0; fi
if [ "$(id -u)" = "0" ]; then echo "error: do not run this as root (no sudo)" >&2; exit 1; fi
find_node
exec "$NODE" "$HERE/lib/hdcc.mjs" verify "$@"
