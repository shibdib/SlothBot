/*
 * Regression check for the shared Screeps constants preload
 * (test/screeps-globals.js). Run the way the gate runs harnesses:
 *   node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/screeps-globals-harness.js
 */
'use strict';

const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const preload = path.join(__dirname, 'screeps-globals.js');
const loaded = process.execArgv.some((a, i, all) => (a === '-r' || a === '--require') && /screeps-globals\.js$/.test(String(all[i + 1] || '')))
    || /screeps-globals\.js/.test(String(process.env.NODE_OPTIONS || ''));

if (!loaded) {
    // Not preloaded by the runner: re-run this file with the preload so a bare
    // "node test/screeps-globals-harness.js" still checks the preloaded behavior.
    const r = spawnSync(process.execPath, ['-r', preload, __filename], { stdio: 'inherit' });
    process.exit(r.status === null ? 1 : r.status);
}

// 1. Plain globals.
check(MOVE === 'move', 'MOVE is "move"');
check(WORK === 'work', 'WORK is "work"');
check(CARRY === 'carry', 'CARRY is "carry"');
check(STRUCTURE_TOWER === 'tower', 'STRUCTURE_TOWER is "tower"');
check(ERR_NOT_IN_RANGE === -9, 'ERR_NOT_IN_RANGE is -9');
check(OK === 0, 'OK is 0');
check(FIND_MY_CREEPS === 102, 'FIND_MY_CREEPS is 102');
check(BODYPART_COST && BODYPART_COST[MOVE] === 50, 'BODYPART_COST.move is 50');
check(Array.isArray(RESOURCES_ALL) && RESOURCES_ALL.indexOf(RESOURCE_ENERGY) >= 0, 'RESOURCES_ALL includes energy');
check(BOOSTS && BOOSTS[WORK], 'BOOSTS table present');
check(TOP === 1 && TOP_LEFT === 8, 'direction constants present');

// 2. A harness override stays in charge and stays writable.
global.MOVE = 'custom-move';
check(MOVE === 'custom-move', 'harness override of MOVE is kept');
global.MOVE = 'move';
let redefineOk = true;
try {
    Object.defineProperty(global, 'WORK', { value: 'work2', configurable: true, writable: true });
} catch (e) {
    redefineOk = false;
}
check(redefineOk, 'preloaded constant can be redefined by a harness');
global.WORK = 'work';

// 3. vm contexts get the constants too, without clobbering their own values.
const sandbox = { MOVE: 'sandbox-move', Game: { time: 1 } };
vm.createContext(sandbox);
check(sandbox.MOVE === 'sandbox-move', 'vm sandbox keeps its own MOVE');
check(vm.runInContext('WORK + ":" + STRUCTURE_TOWER + ":" + ERR_NOT_IN_RANGE', sandbox) === 'work:tower:-9',
    'vm sandbox sees WORK, STRUCTURE_TOWER, ERR_NOT_IN_RANGE');
check(vm.runInNewContext('MOVE') === 'move', 'runInNewContext without a sandbox sees MOVE');
const fresh = vm.createContext();
check(vm.runInContext('typeof HEAL', fresh) === 'string', 'createContext() without a sandbox sees HEAL');

// 4. The real path-incomplete-recovery harness passes with the preload.
const pir = path.join(__dirname, 'path-incomplete-recovery-harness.js');
const run = spawnSync(process.execPath, ['-r', preload, pir], { encoding: 'utf8' });
check(run.status === 0, 'path-incomplete-recovery-harness.js passes under the preload: ' + String(run.stderr || '').split('\n').slice(0, 4).join(' '));

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('screeps-globals-harness ok');
