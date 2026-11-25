#!/bin/sh
# Runs the boost and wave-mate harnesses in order. Stops at the first failure.
# Usage (inside the container): sh test/run-boost-harnesses.sh
set -e

cd "$(dirname "$0")/.."

node test/boost-pipeline-harness.js
node test/boost-hold-harness.js
node test/boost-state-memo-harness.js
node test/wave-mate-index-harness.js

echo "all boost harnesses ok"
