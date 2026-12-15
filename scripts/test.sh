#!/bin/bash
# Runs every test. They use temporary folders and simulated tools only; Node.js 20+ is required.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd -P)
. "$HERE/lib/find-node.sh"
find_node
cd "$HERE/../tests"
"$NODE" --test ./*.test.mjs
"$NODE" --import ./agent-ask/register.mjs --test agent-ask/local.test.mjs
