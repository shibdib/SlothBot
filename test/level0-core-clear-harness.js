'use strict';

/*
 * Level-0 invader core clearing: clearableInvaderCore guard and spawn wiring.
 * No Screeps VM. Run: node test/level0-core-clear-harness.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const remoteSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/remoteMining.js'), 'utf8');
const spawnSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemote.js'), 'utf8');

const fnMatch = remoteSrc.match(/function clearableInvaderCore\([\s\S]*?\n}\n/);
assert(fnMatch !== null, 'clearableInvaderCore is defined in remoteMining.js');

const isSk = (name) => name === 'SK1';
const isCenter = () => false;
const visHasHostileTower = (room) => (room.towers || []).some((t) => !t.my);

function makeClearable(Game, INTEL) {
    return new Function('INTEL', 'Game', 'isSkRoomName', 'isSectorCenterRoomName', 'visHasHostileTower',
        fnMatch[0] + '\nreturn clearableInvaderCore;')(INTEL, Game, isSk, isCenter, visHasHostileTower);
}

if (fnMatch) {
    const Game = {time: 100, rooms: {}};

    let INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 0}};
    let clearable = makeClearable(Game, INTEL);
    assert(clearable('R1') === true, 'level 0, no towers, unseen -> true');

    INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 1}};
    clearable = makeClearable(Game, INTEL);
    assert(clearable('R1') === false, 'invaderCoreLevel 1 -> false');

    INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 0, towers: 2}};
    clearable = makeClearable(Game, INTEL);
    assert(clearable('R1') === false, 'towers 2 -> false');

    INTEL = {R1: {invaderCore: 50, invaderCoreLevel: 0}};
    clearable = makeClearable(Game, INTEL);
    assert(clearable('R1') === false, 'expired core (invaderCore 50) -> false');

    INTEL = {SK1: {invaderCore: 200, invaderCoreLevel: 0}};
    clearable = makeClearable(Game, INTEL);
    assert(clearable('SK1') === false, 'SK room -> false');

    INTEL = {R2: {invaderCore: 200}};
    Game.rooms.R2 = {towers: [], invaderCore: {level: 0}};
    clearable = makeClearable(Game, INTEL);
    assert(clearable('R2') === true, 'visible level 0 core, no towers -> true');

    Game.rooms.R2 = {towers: [], invaderCore: {level: 2}};
    clearable = makeClearable(Game, INTEL);
    assert(clearable('R2') === false, 'visible level 2 core -> false');
}

const guardMatch = remoteSrc.match(/function remotePersistentBlock\(remoteName\) \{\n\s*if \(clearableInvaderCore\(remoteName\)\) return false;/);
assert(guardMatch !== null, 'remotePersistentBlock starts with the clearableInvaderCore guard');

assert(spawnSrc.indexOf('queueLevelZeroCoreClears(room, activeRemotes);') !== -1,
    'spawnRemote.js calls queueLevelZeroCoreClears(room, activeRemotes)');

const queueMatch = spawnSrc.match(/function queueLevelZeroCoreClears\([\s\S]*?\n}\n/);
assert(queueMatch !== null, 'queueLevelZeroCoreClears is defined in spawnRemote.js');
if (queueMatch) {
    assert(queueMatch[0].indexOf('handleInvaderCore(room, remoteName)') !== -1,
        'queueLevelZeroCoreClears calls handleInvaderCore');
    assert(queueMatch[0].indexOf('coreClearAssignments()') !== -1,
        'queueLevelZeroCoreClears uses the once-per-tick assignment map');
    assert(queueMatch[0].indexOf('for (const remoteName in INTEL)') === -1,
        'queueLevelZeroCoreClears does not walk INTEL per colony');
}

assert(spawnSrc.indexOf('function coreClearAssignments()') !== -1,
    'coreClearAssignments is defined in spawnRemote.js');
assert(spawnSrc.indexOf('if (coreClearAssignTick === Game.time) return coreClearByColony;') !== -1,
    'coreClearAssignments is cached for the current tick');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('OK level0-core-clear');
