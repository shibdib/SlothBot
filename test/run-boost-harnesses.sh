#!/bin/sh
# Runs the boost and wave-mate harnesses in order. Stops at the first failure.
# Usage (inside the container): sh test/run-boost-harnesses.sh
set -e

cd "$(dirname "$0")/.."

# Preload the shared Screeps module resolver and the full Screeps constants
# list when present, the same way lib/test-gate.sh does.
preload=""
if [ -f test/screeps-resolve.js ]; then
  preload="$preload -r ./test/screeps-resolve.js"
fi
if [ -f test/screeps-globals.js ]; then
  preload="$preload -r ./test/screeps-globals.js"
fi

node $preload test/boost-pipeline-harness.js
node $preload test/boost-hold-harness.js
node $preload test/boost-state-memo-harness.js
node $preload test/wave-mate-index-harness.js

echo "all boost harnesses ok"
