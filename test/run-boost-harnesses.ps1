# Runs the boost and wave-mate harnesses inside the node:22-alpine container.
# Usage (from the repo root, in PowerShell):
#   powershell -ExecutionPolicy Bypass -File test\run-boost-harnesses.ps1
$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

docker run --rm --network none -v "${repo}:/w" -w /w node:22-alpine sh test/run-boost-harnesses.sh
if ($LASTEXITCODE -ne 0) {
    Write-Error "boost harnesses failed (exit $LASTEXITCODE)"
    exit $LASTEXITCODE
}
