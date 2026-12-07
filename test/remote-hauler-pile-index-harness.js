/*
 * Remote hauler per-tick energy pile index.
 * No Screeps VM. Run: node test/remote-hauler-pile-index-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'default', 'roles', 'role.remoteHauler.js');

let failed = 0;
let checks = 0;
function assert(cond, msg) {
    checks++;
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const COLONY = 'W1N1';
const REMOTE = 'W3N1';
const SK_REMOTE = 'W4N4';
let keeperRemote = false;
let poolNeed = 0;
let noteFills = [];
let haulersBySource = {};
let trimAt = 0;
let coveringHarvester = {
    spawning: false,
    room: {name: SK_REMOTE},
    memory: {destination: SK_REMOTE, recycling: false, other: {source: 'skA', remoteRoom: SK_REMOTE}},
};

global.RESOURCE_ENERGY = 'energy';
global.CARRY = 'carry';
global.CARRY_CAPACITY = 50;
global.LOOK_RESOURCES = 'resources';
global.FIND_DROPPED_RESOURCES = 106;
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_RAMPART = 'rampart';
global.TERRAIN_MASK_WALL = 1;
global.OK = 0;
global.ERR_FULL = -8;
global.ERR_NOT_IN_RANGE = -9;
global.WORK = 'work';

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
}
global.RoomPosition = RoomPosition;

const objects = Object.create(null);
global.Game = {
    time: 1000,
    cpu: {getUsed() { return 0; }},
    rooms: {},
    map: {getRoomLinearDistance() { return 1; }},
    getObjectById(id) { return id && objects[id] ? objects[id] : null; },
};

const stubs = {
    'tools.profiler': {registerClass() {}},
    spawnCounts: {
        getRemoteHarvesterForSource() { return coveringHarvester; },
        getColonyRemoteCreepScan() { return null; },
    },
    remoteMining: {
        getMiningRouteRooms() { return []; },
        isKeeperYieldRoom() { return keeperRemote; },
        notePoolFill(remote, fill) { noteFills.push(fill); },
        notePoolLap() {},
        bestEnergyPile() { return null; },
        peekPooledCarryNeed() { return poolNeed; },
        poolTrimReady() { return !(trimAt > 0 && Game.time - trimAt < 300); },
        notePoolTrim() { trimAt = Game.time; },
        sourceHaulUrgent() { return false; },
        harvesterCoversSource(h) { return !!(h && h.room && h.room.name === SK_REMOTE); },
    },
    bodyHelpers: {
        getHaulersBySource() { return haulersBySource; },
        remoteSourcePadBuilt() { return false; },
        haulerExpiringSoon() { return false; },
    },
    pathRoute: {travelRouteHops() { return false; }},
    pathPathCache: {tryFixedHaul() { return false; }},
    // PATH_FIELDS_RH gate (#206). Production default: flag off.
    pathState: {pathFlagOn() { return false; }},
    spawnFlow: {
        towerFillFloor() { return 0; },
        closestTowerUnder() { return null; },
        colonyControllerPadDump() { return null; },
        resolveColonyWarehouse() { return null; },
        shouldPreferControllerPad() { return false; },
    },
    pathTraffic: {findYieldDirection() { return null; }, markMoveBlocked() {}},
    pathFormation: {stepInlandOffExit() { return false; }},
    lootValue: {},
    remoteCpu: {measureHaulerDelivery() {}},
    skThreat: {noteSkRoleCpu() {}, trySkIdle() { return false; }, skRoomThreat() { return {isSk: false}; }},
};

// Test-only hook appended in memory; the source file itself is not changed.
const EXPORT_HOOK = '\n;module.exports.__t = {energyPilesFor, energyPileAt, nearestEnergyPile, '
    + 'energyWaitingAtAssignment, energyWaitingInPool, nearAssignment, ttlTooLowToWait, '
    + 'shouldDeliver, retargetPoolPickup, bestPoolEnergy, shouldRecycleSurplusHauler, '
    + 'shouldRecycleUndersizedHauler};\n';
const source = fs.readFileSync(FILE, 'utf8');
const wrapper = vm.runInThisContext(
    '(function (exports, require, module, __filename, __dirname) {\n' + source + EXPORT_HOOK + '\n})',
    {filename: FILE}
);
const loaded = {exports: {}};
wrapper(loaded.exports, function (name) {
    if (!(name in stubs)) throw new Error('unstubbed module ' + name);
    return stubs[name];
}, loaded, FILE, path.dirname(FILE));
const RoleRemoteHauler = loaded.exports;
const T = RoleRemoteHauler.__t;

// Reference: the old lookForAt-based energyPileAt, copied verbatim.
function refEnergyPileAt(pos, room, range, minAmount) {
    if (!pos || !room) return null;
    const need = minAmount || 1;
    const roomName = pos.roomName || room.name;
    if (roomName !== room.name) return null;
    const x = pos.x;
    const y = pos.y;
    if (x == null || y == null) return null;
    const lookRange = range || 0;
    let best = null;
    let bestR = lookRange + 1;
    for (let dx = -lookRange; dx <= lookRange; dx++) {
        for (let dy = -lookRange; dy <= lookRange; dy++) {
            const d = Math.max(Math.abs(dx), Math.abs(dy));
            if (d >= bestR) continue;
            const tx = x + dx;
            const ty = y + dy;
            if (tx < 0 || tx > 49 || ty < 0 || ty > 49) continue;
            const stuff = room.lookForAt(LOOK_RESOURCES, tx, ty);
            if (!stuff || !stuff.length) continue;
            for (let i = 0; i < stuff.length; i++) {
                const r = stuff[i];
                if (r.resourceType !== RESOURCE_ENERGY || !(r.amount >= need)) continue;
                best = r;
                bestR = d;
                break;
            }
        }
    }
    return best;
}

let seed = 20261125;
function rand() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
}
function pick(arr) {
    return arr[Math.floor(rand() * arr.length)];
}

const COORDS = [0, 1, 2, 3, 5, 24, 25, 46, 47, 48, 49];

function pile(id, type, amount, x, y, roomName) {
    return {id, resourceType: type, amount, pos: {x, y, roomName}};
}

function makeRoom(name, piles) {
    const room = {
        name,
        findCalls: 0,
        lookCalls: 0,
        find(kind) {
            if (kind === FIND_DROPPED_RESOURCES) {
                room.findCalls++;
                return piles.slice();
            }
            return [];
        },
        lookForAt(type, x, y) {
            room.lookCalls++;
            if (type !== LOOK_RESOURCES) return [];
            return piles.filter(p => p.pos.x === x && p.pos.y === y);
        },
    };
    return room;
}

function randomPiles(name) {
    const count = Math.floor(rand() * 12);
    const piles = [];
    for (let i = 0; i < count; i++) {
        const x = rand() < 0.7 ? pick(COORDS) : Math.floor(rand() * 50);
        const y = rand() < 0.7 ? pick(COORDS) : Math.floor(rand() * 50);
        const type = rand() < 0.8 ? RESOURCE_ENERGY : 'H';
        piles.push(pile('p' + i, type, pick([1, 20, 49, 50, 100, 500]), x, y, name));
    }
    return piles;
}

function queryPos(name) {
    const roll = rand();
    if (roll < 0.03) return null;
    const roomName = roll < 0.08 ? 'OTHER' : name;
    const x = rand() < 0.7 ? pick(COORDS) : Math.floor(rand() * 50);
    const y = rand() < 0.7 ? pick(COORDS) : Math.floor(rand() * 50);
    return {x, y, roomName};
}

// 1. Seeded grid: new energyPileAt must return the same object as the lookForAt reference.
let gridCases = 0;
for (let t = 0; t < 400; t++) {
    Game.time = 2000 + t;
    const name = 'R' + t;
    const room = makeRoom(name, randomPiles(name));
    for (let q = 0; q < 6; q++) {
        const range = Math.floor(rand() * 4);
        const minAmount = pick([undefined, 1, 50]);
        const pos = queryPos(name);
        const want = refEnergyPileAt(pos, room, range, minAmount);
        const before = room.lookCalls;
        const got = T.energyPileAt(pos, room, range, minAmount);
        const label = name + ' q' + q + ' range ' + range + ' min ' + minAmount;
        assert(got === want, 'energyPileAt matches the lookForAt reference (' + label + ')');
        assert(room.lookCalls === before, 'energyPileAt never calls lookForAt (' + label + ')');
        if (got) {
            assert(got.resourceType === RESOURCE_ENERGY, 'a non-energy pile is never returned (' + label + ')');
            assert(got.amount >= (minAmount || 1), 'an under-need pile is never returned (' + label + ')');
        }
        const np = queryPos(name);
        assert(T.nearestEnergyPile(np, room, range) === refEnergyPileAt(np, room, range),
            'nearestEnergyPile wraps energyPileAt (' + label + ')');
        gridCases++;
    }
}

// 2. Per-tick index: one find per room per tick, refreshed when Game.time advances.
Game.time = 9000;
const cacheRoom = makeRoom('CACHE', [
    pile('a', RESOURCE_ENERGY, 80, 5, 5, 'CACHE'),
    pile('b', RESOURCE_ENERGY, 80, 9, 9, 'CACHE'),
]);
for (let i = 0; i < 10; i++) {
    T.energyPileAt({x: 6, y: 6, roomName: 'CACHE'}, cacheRoom, 3);
}
assert(cacheRoom.findCalls === 1, 'room.find(FIND_DROPPED_RESOURCES) runs once per room per tick');
Game.time = 9001;
T.energyPileAt({x: 6, y: 6, roomName: 'CACHE'}, cacheRoom, 3);
assert(cacheRoom.findCalls === 2, 'the pile index refreshes when Game.time advances');
assert(cacheRoom.lookCalls === 0, 'energyPileAt never calls lookForAt across the cache checks');

// 3. Mixed resource types and under-need piles.
Game.time = 9100;
const mixed = makeRoom('MIX', [
    pile('h', 'H', 5000, 10, 10, 'MIX'),
    pile('small', RESOURCE_ENERGY, 20, 10, 11, 'MIX'),
    pile('ok', RESOURCE_ENERGY, 60, 12, 10, 'MIX'),
]);
const at = (x, y) => ({x, y, roomName: 'MIX'});
const small = mixed.find(FIND_DROPPED_RESOURCES).find(p => p.id === 'small');
const ok = mixed.find(FIND_DROPPED_RESOURCES).find(p => p.id === 'ok');
assert(T.energyPileAt(at(10, 10), mixed, 1) === small, 'a non-energy pile on the centre is skipped');
assert(T.energyPileAt(at(10, 10), mixed, 2, 50) === ok, 'an under-need pile is skipped for minAmount 50');
assert(T.energyPileAt(at(10, 10), mixed, 0, 50) === null, 'a pile outside range is not returned');
assert(T.energyPileAt(at(10, 10), mixed, 2) === small, 'the nearest qualifying energy pile wins');

// 4. shouldDeliver must match the old decision and evaluate energyWaitingAtAssignment at most once.
let reads = 0;
function harvesterWith(energy, roomName, x, y) {
    return {
        id: 'h1',
        memory: {},
        pos: {x, y, roomName},
        get store() {
            reads++;
            const s = {};
            s[RESOURCE_ENERGY] = energy;
            return s;
        },
    };
}

function buildShouldCase(c) {
    Game.time += 1;
    const roomName = c.inRemote ? REMOTE : COLONY;
    const piles = c.pile ? [pile('pile', RESOURCE_ENERGY, c.pile, 20, 20, roomName)] : [];
    const room = makeRoom(roomName, piles);
    const other = {remoteRoom: REMOTE};
    if (c.pickup) {
        other.pickupX = 20;
        other.pickupY = 20;
    }
    if (c.harvester) {
        other.harvester = 'h1';
        objects.h1 = harvesterWith(c.harvesterEnergy, roomName, 20, 21);
    } else {
        delete objects.h1;
    }
    const pos = c.near ? {x: 22, y: 20} : {x: 5, y: 5};
    const creep = {
        id: 'c1',
        name: 'c1',
        room,
        pos: {
            x: pos.x,
            y: pos.y,
            getRangeTo(t) {
                const p = t.pos || t;
                return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
            },
        },
        isFull: c.isFull,
        ticksToLive: c.ttl,
        memory: {other, colony: COLONY},
        store: {
            getUsedCapacity() { return c.used; },
            getCapacity() { return c.cap; },
        },
    };
    creep.store[RESOURCE_ENERGY] = c.energy;
    return creep;
}

// Old shouldDeliver, copied with its two direct energyWaitingAtAssignment calls.
function refShouldDeliver(creep) {
    const used = creep.store.getUsedCapacity();
    if (!used) return false;
    if (used > (creep.store[RESOURCE_ENERGY] || 0)) return true;
    if (creep.isFull) return true;
    const cap = (creep.store.getCapacity && creep.store.getCapacity()) || 0;
    if (cap > 0 && used >= cap * 0.9) return true;
    const remoteRoom = creep.memory.other && creep.memory.other.remoteRoom;
    if (!remoteRoom || creep.room.name !== remoteRoom) return true;
    if (T.ttlTooLowToWait(creep)) return true;
    if (!T.nearAssignment(creep) && T.energyWaitingAtAssignment(creep)) return false;
    return used >= CARRY_CAPACITY && !T.energyWaitingAtAssignment(creep);
}

function forEachCombo(axes, fn) {
    const keys = Object.keys(axes);
    const state = {};
    (function walk(i) {
        if (i === keys.length) {
            fn(Object.assign({}, state));
            return;
        }
        for (const v of axes[keys[i]]) {
            state[keys[i]] = v;
            walk(i + 1);
        }
    })(0);
}

let shouldCases = 0;
let trues = 0;
let falses = 0;
forEachCombo({
    used: [0, 20, 50, 100],
    energyAll: [false, true],
    isFull: [false, true],
    cap: [50, 100],
    inRemote: [false, true],
    ttl: [undefined, 5],
    near: [false, true],
    pickup: [false, true],
    harvester: [false, true],
    harvesterEnergy: [0, 60],
    pile: [0, 60],
}, (axes) => {
    const c = Object.assign({}, axes, {energy: axes.energyAll ? axes.used : 0});
    const creep = buildShouldCase(c);
    reads = 0;
    const got = T.shouldDeliver(creep);
    const evaluations = reads;
    reads = 0;
    const want = refShouldDeliver(creep);
    reads = 0;
    const label = JSON.stringify(c);
    assert(got === want, 'shouldDeliver matches the old decision (' + label + ')');
    assert(evaluations <= 1, 'energyWaitingAtAssignment runs at most once per call (' + label + ')');
    if (got) trues++;
    else falses++;
    shouldCases++;
});
assert(trues > 0 && falses > 0, 'the shouldDeliver grid covers both outcomes');

// Pooled keeper: leave only when the pool has nothing worth taking.
global.ROOM_REMOTE_TARGETS = {};
global.ROOM_REMOTE_TARGETS[COLONY] = [
    {room: SK_REMOTE, source: 'skA'},
    {room: SK_REMOTE, source: 'skB'},
];
function skSource(id, x, y) {
    const src = {
        id, pos: new RoomPosition(x, y, SK_REMOTE),
        memory: {},
        room: {name: SK_REMOTE},
    };
    objects[id] = src;
    return src;
}
skSource('skA', 10, 10);
skSource('skB', 30, 30);

function pooledHauler(over) {
    keeperRemote = true;
    Game.time += 1;
    const used = over.used;
    const cap = over.cap || 1000;
    const piles = over.piles || [];
    const room = makeRoom(SK_REMOTE, piles);
    const other = {remoteRoom: SK_REMOTE, source: 'skA', pickupX: 10, pickupY: 10};
    const creep = {
        id: 'pk1',
        name: 'pk1',
        room,
        pos: {
            x: over.x || 11, y: over.y || 10,
            getRangeTo(t) {
                const p = t.pos || t;
                return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
            },
        },
        isFull: !!over.isFull,
        ticksToLive: over.ttl || 1400,
        memory: {other, colony: COLONY, containerID: over.containerID},
        store: {
            getUsedCapacity() { return used; },
            getCapacity() { return cap; },
        },
    };
    creep.store[RESOURCE_ENERGY] = used;
    return creep;
}

const halfEmpty = pooledHauler({
    used: 400, cap: 1000,
    piles: [pile('otherPad', RESOURCE_ENERGY, 1500, 30, 30, SK_REMOTE)],
});
assert(T.shouldDeliver(halfEmpty) === false,
    'a pooled hauler at 40% with 1500 at another pad does not deliver');
assert(halfEmpty.memory.other.pickupX === 30 && halfEmpty.memory.other.pickupY === 30,
    'the pooled hauler retargets pickup to the other pad, got '
        + halfEmpty.memory.other.pickupX + ',' + halfEmpty.memory.other.pickupY);

const fullPooled = pooledHauler({
    used: 1000, cap: 1000, isFull: true,
    piles: [pile('otherPad2', RESOURCE_ENERGY, 1500, 30, 30, SK_REMOTE)],
});
assert(T.shouldDeliver(fullPooled) === true, 'a full pooled hauler still delivers');
assert(noteFills.length > 0 && noteFills[noteFills.length - 1] === 1,
    'an isFull departure in the remote samples fill, got ' + noteFills[noteFills.length - 1]);

keeperRemote = false;
const normalHalf = buildShouldCase({
    used: 50, energy: 50, isFull: false, cap: 200, inRemote: true, ttl: 1400,
    near: true, pickup: true, harvester: false, harvesterEnergy: 0, pile: 0,
});
assert(T.shouldDeliver(normalHalf) === true,
    'a normal remote at 40% with no pile still delivers');

function carryBody(n) {
    const body = [];
    for (let i = 0; i < n; i++) body.push({type: CARRY});
    return body;
}

function poolHaulerCreep(id, name, source, parts, ttl) {
    return {
        id: id,
        name: name,
        spawning: false,
        ticksToLive: ttl || 1400,
        body: carryBody(parts),
        store: {getUsedCapacity() { return 0; }},
        memory: {colony: COLONY, other: {source: source, remoteRoom: SK_REMOTE}},
        getActiveBodyparts(p) { return p === CARRY ? parts : 0; },
    };
}

function recycleOf(list) {
    const hits = [];
    for (let i = 0; i < list.length; i++) {
        if (T.shouldRecycleSurplusHauler(list[i])) hits.push(list[i].id);
    }
    return hits;
}

keeperRemote = true;
trimAt = 0;
Game.time = 2000;
poolNeed = 5500;
const under = [
    poolHaulerCreep('u1', 'a', 'skA', 24),
    poolHaulerCreep('u2', 'b', 'skB', 24),
    poolHaulerCreep('u3', 'c', 'skC', 24),
    poolHaulerCreep('u4', 'd', 'skA', 24),
];
haulersBySource = {skA: [under[0], under[3]], skB: [under[1]], skC: [under[2]]};
assert(recycleOf(under).length === 0,
    'a keeper pool at 4800 carry against measured 5500 does not recycle a fresh empty hauler');

poolNeed = 4800;
const halfOver = [
    poolHaulerCreep('h1', 'a', 'skA', 24),
    poolHaulerCreep('h2', 'b', 'skB', 24),
    poolHaulerCreep('h3', 'c', 'skC', 24),
    poolHaulerCreep('h4', 'd', 'skA', 24),
    poolHaulerCreep('h5', 'e', 'skB', 24),
];
haulersBySource = {skA: [halfOver[0], halfOver[3]], skB: [halfOver[1], halfOver[4]], skC: [halfOver[2]]};
assert(recycleOf(halfOver).length === 0,
    'a keeper pool at need + 1 body does not recycle (hysteresis)');

const over = [
    poolHaulerCreep('o1', 'a', 'skA', 24, 1400),
    poolHaulerCreep('o2', 'b', 'skB', 24, 1400),
    poolHaulerCreep('o3', 'c', 'skC', 24, 1400),
    poolHaulerCreep('o4', 'd', 'skA', 24, 1400),
    poolHaulerCreep('o5', 'e', 'skB', 24, 1400),
    poolHaulerCreep('o6', 'f', 'skC', 24, 200),
];
haulersBySource = {skA: [over[0], over[3]], skB: [over[1], over[4]], skC: [over[2], over[5]]};
const overHits = recycleOf(over);
assert(overHits.length === 1 && overHits[0] === 'o6',
    'need + 2 bodies recycles exactly the oldest extra, got ' + overHits.join(','));
const overHitsAgain = recycleOf(over);
assert(overHitsAgain.length === 0,
    'a second recycle in the same 300-tick window is blocked, got ' + overHitsAgain.join(','));
Game.time += 300;
const overHitsNext = recycleOf(over);
assert(overHitsNext.length === 1 && overHitsNext[0] === 'o6',
    'the next window recycles one again, got ' + overHitsNext.join(','));

trimAt = 0;
poolNeed = 3840;
const stepHits = recycleOf(over);
assert(stepHits.length === 1,
    'applied stepping down 20% recycles at most one body in a window, got ' + stepHits.join(','));
assert(recycleOf(over).length === 0,
    'a second body does not recycle in the same window after applied drops');

trimAt = 0;
poolNeed = 4800;
coveringHarvester = {
    spawning: true,
    room: {name: COLONY},
    memory: {destination: SK_REMOTE, recycling: false, other: {source: 'skA', remoteRoom: SK_REMOTE}},
};
haulersBySource = {skA: [halfOver[0], halfOver[3]], skB: [halfOver[1], halfOver[4]], skC: [halfOver[2]]};
assert(recycleOf(halfOver).length === 0,
    'a replacement harvester spawning at the colony does not recycle a hauler');

coveringHarvester = null;
haulersBySource = {skA: [over[0], over[3]], skB: [over[1], over[4]], skC: [over[2], over[5]]};
const noCoverHits = recycleOf(over);
assert(noCoverHits.length === 1,
    'no on-site harvester still trims one per window, not the whole pool, got ' + noCoverHits.join(','));

trimAt = 0;
const skinny = [
    poolHaulerCreep('m1', 'a', 'skA', 24, 1400),
    poolHaulerCreep('m2', 'b', 'skB', 24, 1400),
    poolHaulerCreep('m3', 'c', 'skC', 24, 1400),
    poolHaulerCreep('m4', 'd', 'skA', 24, 1400),
    poolHaulerCreep('m5', 'e', 'skB', 24, 1400),
    poolHaulerCreep('m6', 'f', 'skC', 8, 1400),
];
haulersBySource = {skA: [skinny[0], skinny[3]], skB: [skinny[1], skinny[4]], skC: [skinny[2], skinny[5]]};
const skinnyHits = recycleOf(skinny);
assert(skinnyHits.length === 1 && skinnyHits[0] === 'm6',
    'undersized ranks ahead of fat extras, got ' + skinnyHits.join(','));

coveringHarvester = {
    spawning: false,
    room: {name: SK_REMOTE},
    memory: {destination: SK_REMOTE, recycling: false, other: {source: 'skA', remoteRoom: SK_REMOTE, haulingRequired: 1500}},
};
keeperRemote = false;
const normalPeers = [
    poolHaulerCreep('n1', 'a', 'src1', 16),
    poolHaulerCreep('n2', 'b', 'src1', 16),
    poolHaulerCreep('n3', 'c', 'src1', 16),
];
normalPeers.forEach((h) => { h.memory.other.remoteRoom = REMOTE; });
haulersBySource = {src1: normalPeers};
const normalHits = recycleOf(normalPeers);
assert(normalHits.length === 1 && normalHits[0] === 'n3',
    'a normal remote still recycles per-source surplus, got ' + normalHits.join(','));

if (failed) {
    console.error(failed + ' failed of ' + checks + ' checks');
    process.exit(1);
}
console.log('remote-hauler-pile-index-harness ok (' + checks + ' checks, ' + gridCases
    + ' pile queries, ' + shouldCases + ' delivery states)');
