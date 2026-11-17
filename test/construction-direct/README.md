# Direct construction planner package

Plain-Node harness for SlothBot's room planner on the official Screeps engine.
No dojo server and no engine ticks: each layout is a fresh Node process.
RCL 8 from tick 1, sites complete instantly, `maxTicks` 300.

This tree is meant to land under `test/construction-direct/`.

Included baseline is **fabdf26e** from `construction-package-20261116-203233`
(8:32:33–8:35:01 PM America/New_York): `baseline.json` (suite rollup) and
`layouts/` (per-room results, used by `compare-offline.js`). Input maps are
`maps/real-selected.json` plus the generated rooms in `lib/terrains.js`.

## Install

Node 18+ and the pinned official packages (PathFinder native binary **v11**
ships with this driver):

```bash
npm install
```

or equivalently:

```bash
npm install @screeps/engine@4.3.2 @screeps/common@2.16.1 @screeps/driver@5.3.0 lodash@4.17.21
```

If PathFinder's native addon does not load, run inside the `screeps-dojo:local`
image instead (same versions). `officialEngine.js` looks for `@screeps/engine`
on `NODE_PATH`, in `./node_modules`, or via `DOJO_NODE_MODULES`.

## Run

From this directory (`--no-node-snapshot` is required so the planner sees a
clean process):

```bash
node --no-node-snapshot run-construction-direct.js \
  --bot /path/to/SlothBot \
  --label my-sha \
  --max-ticks 300 \
  --parallel 6 \
  --out ./out
```

Compare a run against this fabdf26e baseline (planner-only `cpuMs`, max-tick
1.5x, ramparts 1.5x). The 5000 ms absolute CPU cap applies only when that
baseline room itself is under 5000 ms; otherwise only the 1.5x ratio is used.

```bash
node compare-offline.js . ./compare-out pr-label ./out
```

`compare-offline.js` reads `<dir>/layouts/*.json`. The first argument is this
package directory (it already has `layouts/` from fabdf26e). `--live-dir` is
optional and only used for the overlaps-placement live snapshot rescore.

## Required workflow for planner PRs (run before every push)

CPU ratios are only meaningful on the same machine, so compare against a dev run
made on YOUR machine, not only against the committed HomeServer baseline:

```bash
git worktree add /tmp/slothbot-dev origin/dev
node --no-node-snapshot run-construction-direct.js --bot /tmp/slothbot-dev --label dev --max-ticks 300 --parallel 6 --out ./out-dev
node --no-node-snapshot run-construction-direct.js --bot ../.. --label pr --max-ticks 300 --parallel 6 --out ./out-pr
mkdir -p ./base-dev && cp -r ./out-dev/layouts ./base-dev/   # adjust if the out layout differs
node compare-offline.js ./base-dev ./compare-out pr ./out-pr
```

The PR must show **zero regressions** versus that local dev run (every check dev
passes must still pass; CPU total and max-tick within 1.5x; ramparts within
1.5x). Paste the compare summary (per-check counts plus the REGRESSIONS list)
into the PR comment or your report. The committed `baseline.json` / `layouts/`
are the HomeServer reference for plan checks and must not be edited by PRs.

## CPU scoring

- `cpuMs` is `process.cpuUsage` around each `planner.buildRoom()`, summed.
- `maxTickCpu` is the heaviest single invocation.
- `compare-offline.js` and the in-harness compare prefer `row.cpuMs` (they do
  not use the stale `checks.cpu.metrics.replanMs` / `maxUsed` field).
- A PR fails the `cpu` check if `cpuMs` is >1.5x that room's baseline, or if
  `cpuMs >= 5000` **and** the baseline room is itself under 5000 ms. When the
  baseline is already at or above 5000 ms, only the 1.5x ratio applies.
- A PR fails `cpu-max-tick` if `maxTickCpu` is >1.5x baseline.

Engine pins: `@screeps/engine` 4.3.2, `@screeps/common` 2.16.1,
`@screeps/driver` 5.3.0 (PathFinder native v11).
