/*
 * Node checks for the generic path counters (notePath) and counter plumbing.
 * No Screeps VM.
 * Run: node test/path-counters-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const PATH_STATE = path.join(ROOT, 'default/modules/pathFinder/pathState.js');
const PATH_MOVE = path.join(ROOT, 'default/modules/pathFinder/pathMove.js');
const CPU_WATCH = path.join(ROOT, 'default/modules/module.cpuWatch.js');
const GRAFANA = path.join(ROOT, 'default/modules/module.grafana.js');

global.Game = {time: 100};

function loadModule(file) {
    const module = {exports: {}};
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, require, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const pathState = loadModule(PATH_STATE);
const notePath = pathState.notePath;
const PATH_TICKS = pathState.PATH_TICKS;

notePath('cacheHits');
notePath('cacheHits');
check(PATH_TICKS.cacheHits === 2, 'notePath counts repeated calls on the same tick, got ' + PATH_TICKS.cacheHits);

notePath('brandNewCounter', 5);
check(PATH_TICKS.brandNewCounter === 5, 'an unknown field is created and n is honored, got ' + PATH_TICKS.brandNewCounter);

global.Game.time = 101;
notePath('cacheMisses');
check(PATH_TICKS.cacheHits === 0, 'a new tick resets cacheHits, got ' + PATH_TICKS.cacheHits);
check(PATH_TICKS.brandNewCounter === 0, 'a new tick resets unknown counters, got ' + PATH_TICKS.brandNewCounter);
check(PATH_TICKS.cacheMisses === 1, 'the new tick counts the first call, got ' + PATH_TICKS.cacheMisses);

const pathMoveSrc = fs.readFileSync(PATH_MOVE, 'utf8');
check(pathMoveSrc.includes("notePath('cacheLookupSkipped')"), 'pathMove.js counts skipped cache lookups');
check(pathMoveSrc.includes('if (options.ignoreCreeps) cached = getPath('),
    'pathMove.js only looks up the cache when ignoreCreeps is set');

const PATH_MATRIX = path.join(ROOT, 'default/modules/pathFinder/pathMatrix.js');
const pathMatrixSrc = fs.readFileSync(PATH_MATRIX, 'utf8');
check(pathMatrixSrc.includes("notePath('matrixBuilds')"), 'pathMatrix.js counts live matrix builds');
check(pathMatrixSrc.includes("notePath('matrixReuses')"), 'pathMatrix.js counts live matrix reuses');
check(pathMoveSrc.includes("notePath('forcedRepaths')"), 'pathMove.js counts forced repaths');
check(pathMoveSrc.includes("notePath('repathBackoffSkips')"), 'pathMove.js counts backoff skips');

const cpuWatchSrc = fs.readFileSync(CPU_WATCH, 'utf8');
check(cpuWatchSrc.includes('extra: extra ? extraCounts(extra)'), 'cpuWatch snapshot exposes extra counters');
check(cpuWatchSrc.includes('matrixBuilds: extra ? extra.matrixBuilds : 0'), 'cpuWatch snapshot exposes matrixBuilds');
check(cpuWatchSrc.includes('forcedRepaths: extra ? extra.forcedRepaths : 0'), 'cpuWatch snapshot exposes forcedRepaths');

const grafanaSrc = fs.readFileSync(GRAFANA, 'utf8');
check(grafanaSrc.includes('p.x[k] = (p.x[k] || 0)'), 'grafana accumulates extra counters');
check(grafanaSrc.includes('out[k] = avg(p.x[k])'), 'grafana emits extra counters as averages');
check(grafanaSrc.includes('matrixBuilds: avg(p.matrixBuilds)'), 'grafana emits matrixBuilds');
check(grafanaSrc.includes('repathBackoffSkips: avg(p.repathBackoffSkips)'), 'grafana emits repathBackoffSkips');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-counters-harness ok');
