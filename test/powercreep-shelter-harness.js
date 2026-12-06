/*
 * Power-creep shelter tile cache: one complete rampart walk per room per tick,
 * bounded rebuilds under tight CPU, and unchanged park preference.
 * No Screeps VM. Run: node test/powercreep-shelter-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
const POWER_PLAN = require(path.join(ROOT, 'default/modules/powerPlan.js'));

const stubs = {
    pathUtils: {getShibMove: () => null, clearShibMove: () => {}},
    pathTraffic: {findYieldDirection: () => null, markMoveBlocked: () => {}, isTileWalkable: () => true},
    powerPlan: POWER_PLAN,
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

let used = 0;
const live = new Set();

global._ = {sample: (list) => list[0]};
global.Game = {
    time: 100,
    cpu: {tickLimit: 500, getUsed: () => used},
    getObjectById: (id) => (live.has(id) ? {id} : null),
};
global.RoomPosition = function (x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};
global.PowerCreep = function PowerCreep() {};
global.PowerCreep.prototype = {};

require(path.join(ROOT, 'default/prototypes/prototype.powerCreep.js'));

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('ok - ' + name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + name + ': ' + e.message);
    }
}
function assertEq(actual, expected, msg) {
    if (actual !== expected) {
        throw new Error(`${msg} (expected ${expected}, got ${actual})`);
    }
}

function rampart(id, x, y, hits) {
    live.add(id);
    return {id, pos: {x, y}, hits, my: true};
}

function makeRoom(name, ramparts, walls, creeps) {
    const scans = {ramparts: 0, walls: 0};
    const room = {
        name,
        controller: {my: true},
        creeps: creeps || [],
        powerCreeps: [],
        hostileCreeps: [],
        spawns: [],
        extensions: [],
        links: [],
        towers: [],
        labs: [],
        storage: null,
        terminal: null,
        scans,
    };
    Object.defineProperty(room, 'ramparts', {
        get() { scans.ramparts++; return ramparts; },
        enumerable: true,
        configurable: true,
    });
    Object.defineProperty(room, 'constructedWalls', {
        get() { scans.walls++; return walls || []; },
        enumerable: true,
        configurable: true,
    });
    return room;
}

function makeCreep(id, room, x, y) {
    const creep = {
        id,
        name: id,
        room,
        memory: {},
        fatigue: 0,
        hits: 1000,
        hitsMax: 1000,
        pos: {x, y, roomName: room.name},
        moved: null,
    };
    Object.setPrototypeOf(creep, PowerCreep.prototype);
    creep.shibMove = function (target) {
        this.moved = {x: target.x, y: target.y};
    };
    return creep;
}

function resetClock(time) {
    Game.time = time;
    used = 0;
}

check('two operators in one tick share one complete walk', () => {
    resetClock(100);
    const room = makeRoom('E1N1', [rampart('r1', 20, 20, 100000), rampart('r2', 30, 30, 100000)], []);
    const a = makeCreep('a', room, 5, 5);
    const b = makeCreep('b', room, 6, 6);
    assertEq(a.parkOnOwnedRampart(), 'move', 'first operator moves');
    assertEq(b.parkOnOwnedRampart(), 'move', 'second operator moves');
    assertEq(room.scans.ramparts, 1, 'one rampart walk for two operators');
    room._opTilesTick = 0;
    const c = makeCreep('c', room, 7, 7);
    assertEq(c.parkOnOwnedRampart(), 'move', 'zeroed TTL, same tick');
    assertEq(room.scans.ramparts, 1, 'same tick after TTL clear does not rewalk');
});

check('TTL expiry on a later tick rebuilds once', () => {
    resetClock(100);
    const room = makeRoom('E1N2', [rampart('r1', 20, 20, 100000)], []);
    makeCreep('a', room, 5, 5).parkOnOwnedRampart();
    assertEq(room.scans.ramparts, 1, 'first build');
    resetClock(300);
    room._opTilesTick = 0;
    makeCreep('b', room, 5, 5).parkOnOwnedRampart();
    assertEq(room.scans.ramparts, 2, 'expired list rebuilds on a later tick');
});

check('dead goal drops its tile without a second walk', () => {
    resetClock(100);
    const room = makeRoom('E1N3', [rampart('r1', 20, 20, 100000), rampart('r2', 30, 30, 100000)], []);
    const a = makeCreep('a', room, 5, 5);
    a.parkOnOwnedRampart();
    assertEq(a.moved.x, 20, 'first goal is r1');
    live.delete('r1');
    const b = makeCreep('b', room, 5, 5);
    assertEq(b.parkOnOwnedRampart(), 'move', 'stale goal still parks');
    assertEq(b.moved.x, 30, 'dead r1 replaced by r2');
    assertEq(room.scans.ramparts, 1, 'dead tile drop does not rewalk');
});

check('tight CPU reuses the last complete list and does not walk', () => {
    resetClock(100);
    const room = makeRoom('E1N4', [rampart('r1', 20, 20, 100000)], []);
    makeCreep('a', room, 5, 5).parkOnOwnedRampart();
    assertEq(room.scans.ramparts, 1, 'initial build');
    resetClock(200);
    room._opTilesTick = 0;
    used = 480;
    const b = makeCreep('b', room, 5, 5);
    assertEq(b.parkOnOwnedRampart(), 'move', 'tight tick still parks from old list');
    assertEq(b.moved.x, 20, 'old complete list chooses r1');
    assertEq(room.scans.ramparts, 1, 'tight tick starts no new scan');
});

check('tight CPU with no previous list returns no goal and no walk', () => {
    resetClock(100);
    used = 480;
    const room = makeRoom('E1N5', [rampart('r1', 20, 20, 100000)], []);
    const a = makeCreep('a', room, 5, 5);
    assertEq(a.parkOnOwnedRampart(), 'none', 'no list and no headroom means no goal');
    assertEq(room.scans.ramparts, 0, 'tight tick with no list does not walk');
    used = 0;
});

check('interior beats wall line and skips an occupied tile', () => {
    resetClock(100);
    const occupant = {id: 'occ', name: 'occ', pos: {x: 25, y: 26, roomName: 'E1N6'}};
    const room = makeRoom('E1N6',
        [rampart('in', 25, 25, 100000), rampart('occ', 25, 26, 100000), rampart('wall', 10, 10, 100000)],
        [{pos: {x: 11, y: 10}}],
        [occupant]);
    const a = makeCreep('a', room, 40, 40);
    assertEq(a.parkOnOwnedRampart(), 'move', 'operator moves');
    assertEq(a.moved.x, 25, 'goal x');
    assertEq(a.moved.y, 25, 'free interior rampart chosen over occupied and wall-line tiles');
});

check('standing on the chosen interior rampart returns stay', () => {
    resetClock(100);
    const room = makeRoom('E1N7', [rampart('in', 25, 25, 100000)], []);
    const a = makeCreep('a', room, 25, 25);
    assertEq(a.parkOnOwnedRampart(), 'stay', 'already on the goal');
});

check('empty-rampart room returns no goal', () => {
    resetClock(100);
    const room = makeRoom('E1N8', [], []);
    const a = makeCreep('a', room, 5, 5);
    assertEq(a.parkOnOwnedRampart(), 'none', 'no ramparts, no goal');
});

if (failed) {
    console.error(failed + ' failed');
    console.error('powercreep-shelter-harness: FAIL');
    process.exit(1);
}
console.log('powercreep-shelter-harness: PASS');
process.exit(0);
