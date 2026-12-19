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
const coreSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemoteCoreClear.js'), 'utf8');

const fnMatch = remoteSrc.match(/function visHasHostileTower\([\s\S]*?\nfunction clearableInvaderCore\([\s\S]*?\n}\n/);
assert(fnMatch !== null, 'coreBlocksRoom + clearableInvaderCore are defined in remoteMining.js');
assert(remoteSrc.indexOf('function coreBlocksRoom(roomName)') !== -1, 'coreBlocksRoom is defined');
assert(fnMatch && fnMatch[0].indexOf('isSkRoomName') === -1
    && fnMatch[0].indexOf('isSectorCenterRoomName') === -1,
    'clearableInvaderCore has no SK / sector-centre special case');

function makeGates(Game, INTEL) {
    return new Function('INTEL', 'Game',
        fnMatch[0] + '\nreturn {coreBlocksRoom, clearableInvaderCore};')(INTEL, Game);
}

if (fnMatch) {
    const Game = {time: 100, rooms: {}};

    let INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 0}};
    let gates = makeGates(Game, INTEL);
    assert(gates.clearableInvaderCore('R1') === true, 'level 0, no towers, unseen -> true');
    assert(gates.coreBlocksRoom('R1').block === false, 'intel L0 does not block');

    INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 1}};
    gates = makeGates(Game, INTEL);
    assert(gates.clearableInvaderCore('R1') === true, 'invaderCoreLevel 1 with no towers is still clearable');

    INTEL = {R1: {invaderCore: 200, invaderCoreLevel: 0, towers: 2}};
    gates = makeGates(Game, INTEL);
    assert(gates.clearableInvaderCore('R1') === false, 'towers 2 -> false');
    assert(gates.coreBlocksRoom('R1').reason === 'tower', 'intel towers block');

    INTEL = {R1: {invaderCore: 50, invaderCoreLevel: 0}};
    gates = makeGates(Game, INTEL);
    assert(gates.clearableInvaderCore('R1') === false, 'expired core (invaderCore 50) -> false');

    INTEL = {SK1: {invaderCore: 200, invaderCoreLevel: 0, sk: true}};
    gates = makeGates(Game, INTEL);
    assert(gates.clearableInvaderCore('SK1') === true, 'SK room L0 with no towers is clearable (same as a normal remote)');
    assert(gates.coreBlocksRoom('SK1').block === false, 'SK intel L0 does not block');

    INTEL = {R2: {invaderCore: 200}};
    Game.rooms.R2 = {towers: [], invaderCore: {level: 0}};
    gates = makeGates(Game, INTEL);
    assert(gates.clearableInvaderCore('R2') === true, 'visible level 0 core, no towers -> true');
    assert(gates.coreBlocksRoom('R2').block === false, 'visible L0 does not block');

    Game.rooms.R2 = {towers: [], invaderCore: {level: 1}};
    gates = makeGates(Game, INTEL);
    assert(gates.clearableInvaderCore('R2') === true, 'visible level 1 core, no towers -> true');
    assert(gates.coreBlocksRoom('R2').block === true, 'visible L1 blocks mining');

    Game.rooms.R2 = {towers: [], invaderCore: {level: 2}};
    gates = makeGates(Game, INTEL);
    assert(gates.clearableInvaderCore('R2') === false, 'visible level 2 core -> false');

    INTEL = {R3: {invaderCore: 200}};
    Game.rooms.R3 = undefined;
    gates = makeGates(Game, INTEL);
    assert(gates.clearableInvaderCore('R3') === false, 'unknown level is not clearable (safe)');
    assert(gates.coreBlocksRoom('R3').reason === 'unknown', 'unknown level blocks (safe)');
}

const guardMatch = remoteSrc.match(/function remotePersistentBlock\(remoteName\) \{\n\s*if \(clearableInvaderCore\(remoteName\)\) return false;/);
assert(guardMatch !== null, 'remotePersistentBlock starts with the clearableInvaderCore guard');

assert(spawnSrc.indexOf('queueLevelZeroCoreClears(room, activeRemotes);') !== -1,
    'spawnRemote.js calls queueLevelZeroCoreClears(room, activeRemotes)');

const queueMatch = coreSrc.match(/function queueLevelZeroCoreClears\([\s\S]*?\n}\n/);
assert(queueMatch !== null, 'queueLevelZeroCoreClears is defined in spawnRemoteCoreClear.js');
if (queueMatch) {
    assert(queueMatch[0].indexOf('handleInvaderCore(room, remoteName)') !== -1,
        'queueLevelZeroCoreClears calls handleInvaderCore');
    assert(queueMatch[0].indexOf('coreClearAssignments()') !== -1,
        'queueLevelZeroCoreClears uses the once-per-tick assignment map');
    assert(queueMatch[0].indexOf('for (const remoteName in INTEL)') === -1,
        'queueLevelZeroCoreClears does not walk INTEL per colony');
}

assert(coreSrc.indexOf('function coreClearAssignments()') !== -1,
    'coreClearAssignments is defined in spawnRemoteCoreClear.js');
assert(coreSrc.indexOf('if (coreClearAssignTick === Game.time) return coreClearByColony;') !== -1,
    'coreClearAssignments is cached for the current tick');

// Behavioral checks: extract the real core-clear functions from spawnRemote.js and run them with mocked globals.
const coreClearMatch = coreSrc.match(/const CORE_CLEAR_MAX_ROOMS[\s\S]*?\nfunction handleInvaderCore\([\s\S]*?\n}\n/);
assert(coreClearMatch !== null, 'core clear block (CORE_CLEAR_MAX_ROOMS..handleInvaderCore) is extractable');

function coreClearHarness(opts) {
    const queued = [];
    const Game = {
        time: 100,
        rooms: opts.rooms,
        map: {getRoomLinearDistance: () => 1},
    };
    const remoteMiningMock = {
        clearableInvaderCore: () => true,
        isSkRoomName: (name) => name.indexOf('SK') === 0,
        allyHoldsRemote: opts.allyHoldsRemote || (() => false),
    };
    const api = new Function(
        'Game', 'INTEL', 'Memory', 'ROOM_REMOTE_TARGETS', 'PRIORITIES', 'MY_USERNAME',
        'isSkRoom', 'queueCreepIfNeeded', 'remoteMining',
        coreClearMatch[0] + '\nreturn {coreClearAssignments, handleInvaderCore, queueLevelZeroCoreClears};'
    )(Game, opts.INTEL, {avoidRemotes: []}, opts.targets || {}, {drone: 10}, 'me',
        (name) => name.indexOf('SK') === 0, (req) => queued.push(req), remoteMiningMock);
    return {api, queued, Game};
}

if (coreClearMatch) {
    const ownedRooms = () => ({
        H1: {name: 'H1', controller: {my: true, level: 4}},
        U1: {name: 'U1', controller: {my: true, level: 4}},
        OWN1: {name: 'OWN1', controller: {my: true, level: 4}},
    });
    const targets = {H1: [{room: 'R_LIST'}, {room: 'R_ALLY'}]};
    const intel = () => ({
        R_UN: {sources: 1},
        R_LIST: {sources: 1},
        R_ALLY: {sources: 1},
        R_INTEL: {sources: 1, remoteRoom: ['H1']},
        OWN1: {sources: 1},
    });
    const allyR_ALLY = (colony, remote) => remote === 'R_ALLY';

    // Colony H1 scans: unlisted and allied rooms must not get attackers, listed rooms must.
    let h = coreClearHarness({rooms: ownedRooms(), INTEL: intel(), targets, allyHoldsRemote: allyR_ALLY});
    h.api.queueLevelZeroCoreClears(h.Game.rooms.H1, []);
    let names = h.queued.map((q) => q.destination);
    assert(names.indexOf('R_UN') === -1, 'unlisted nearby room R_UN gets no attacker');
    assert(names.indexOf('R_ALLY') === -1, 'allied remote R_ALLY gets no attacker');
    assert(names.indexOf('R_LIST') !== -1, 'listed remote R_LIST (missing from activeRemotes) gets an attacker');
    assert(names.indexOf('R_INTEL') !== -1, 'room listing H1 in remoteRoom gets an attacker');

    // Owned room with a level-0 core gets an attacker from its own colony.
    h = coreClearHarness({rooms: ownedRooms(), INTEL: intel(), targets, allyHoldsRemote: allyR_ALLY});
    h.api.queueLevelZeroCoreClears(h.Game.rooms.OWN1, []);
    assert(h.queued.some((q) => q.destination === 'OWN1'), 'owned room OWN1 with a level-0 core gets an attacker');

    // handleInvaderCore backstop.
    h = coreClearHarness({rooms: ownedRooms(), INTEL: intel(), targets, allyHoldsRemote: allyR_ALLY});
    h.api.handleInvaderCore(h.Game.rooms.H1, 'R_UN');
    h.api.handleInvaderCore(h.Game.rooms.H1, 'R_ALLY');
    assert(h.queued.length === 0, 'handleInvaderCore backstop: unlisted and allied rooms get no attacker');
    h.api.handleInvaderCore(h.Game.rooms.H1, 'R_LIST');
    assert(h.queued.some((q) => q.destination === 'R_LIST'), 'handleInvaderCore still queues for listed R_LIST');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('OK level0-core-clear');
