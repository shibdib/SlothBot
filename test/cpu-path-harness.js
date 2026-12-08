/*
 * Node checks for remote CPU drops, fixed haul paths, stuck repaths, and the
 * shared cost matrix. No Screeps VM.
 * Run: node test/cpu-path-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/prototypes'),
];

const TOP = 1;
const TOP_RIGHT = 2;
const RIGHT = 3;
const BOTTOM_RIGHT = 4;
const BOTTOM = 5;
const BOTTOM_LEFT = 6;
const LEFT = 7;
const TOP_LEFT = 8;

function CostMatrix() {
    this._bits = new Uint8Array(2500);
}
CostMatrix.prototype.get = function (x, y) {
    return this._bits[y * 50 + x];
};
CostMatrix.prototype.set = function (x, y, cost) {
    this._bits[y * 50 + x] = cost;
    return this;
};
CostMatrix.prototype.clone = function () {
    const copy = new CostMatrix();
    copy._bits = new Uint8Array(this._bits);
    return copy;
};
CostMatrix.prototype.serialize = function () {
    return 'ok';
};

global.TOP = TOP;
global.TOP_RIGHT = TOP_RIGHT;
global.RIGHT = RIGHT;
global.BOTTOM_RIGHT = BOTTOM_RIGHT;
global.BOTTOM = BOTTOM;
global.BOTTOM_LEFT = BOTTOM_LEFT;
global.LEFT = LEFT;
global.TOP_LEFT = TOP_LEFT;
global.TERRAIN_MASK_WALL = 1;
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.OBSTACLE_OBJECT_TYPES = ['constructedWall'];
global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.ATTACK = 'attack';
global.OK = 0;
global.ERR_TIRED = -11;
global.ERR_BUSY = -4;
global.COMBAT_ROLES = ['attacker'];
global.CREEP_LIFE_TIME = 1500;

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
global.RoomPosition = RoomPosition;
global.PathFinder = {CostMatrix: CostMatrix, search: function () { return {path: [], incomplete: true}; }};
global.RawMemory = {};
global.Memory = {};
global.INTEL = {};
global.MY_ROOMS = [];
[
    'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
    'PowerCreep', 'Resource', 'Room', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
    'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
].forEach((name) => {
    if (global[name] == null) global[name] = function () {};
});
global.Room.Terrain = function Terrain() {};
global.Game = {
    time: 5000,
    cpu: {getUsed() { return 1; }, tickLimit: 500, limit: 292, bucket: 10000},
    map: {
        describeExits() { return {}; },
        getRoomTerrain() { return {get() { return 0; }}; },
    },
    rooms: {},
    getObjectById() { return null; },
};

const cache = Object.create(null);
function resolve(name) {
    for (let i = 0; i < DIRS.length; i++) {
        const file = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(file)) return file;
    }
    throw new Error('missing module ' + name);
}
function localRequire(name) {
    if (cache[name]) return cache[name].exports;
    const file = resolve(name);
    const module = {exports: {}};
    cache[name] = module;
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, localRequire, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const remoteCpu = localRequire('remoteCpu');
const pathMatrix = localRequire('pathMatrix');
const pathMove = localRequire('pathMove');
const pathCache = localRequire('pathPathCache');
const pathState = localRequire('pathState');

function row(room, epc, extra) {
    return Object.assign({
        room: room,
        cpu: 1,
        energy: epc,
        energyPerCpu: epc,
        ticks: 2000,
        energyTicks: 2000,
        exitNeighbor: false,
        badSince: 1000,
        badSeen: 4900,
    }, extra);
}

function testPressure() {
    assert(remoteCpu.cpuUnderPressure(267, 292, 10000) === false, 'a full bucket is not pressure at 267/292');
    assert(remoteCpu.cpuUnderPressure(267, 292, 4000) === true, '267/292 is pressure at bucket 4000');
    assert(remoteCpu.cpuUnderPressure(270, 292, 8000) === true, '270/292 is above 90% when the bucket is not full');
    assert(remoteCpu.cpuUnderPressure(260, 292, 8000) === false, '260/292 stays under 90%');
    assert(remoteCpu.cpuUnderPressure(100, 292, 4999) === true, 'bucket under 5000 is pressure');
    assert(remoteCpu.cpuUnderPressure(100, 292, 5000) === false, 'bucket 5000 is not the floor');
    assert(remoteCpu.cpuUnderPressure(0, 292, 10000) === false, 'no average is not pressure');
}

function testDrop() {
    const base = {
        pressure: true,
        ratio: 0.5,
        now: 5000,
        lastDrop: 0,
        minTicks: 1500,
        hysteresis: 800,
        minRooms: 3,
    };
    const calm = remoteCpu.pickRemoteToDrop([
        row('W1N1', 10), row('W2N1', 12), row('W3N1', 2, {badSince: 1000, badSeen: 4900}),
    ], Object.assign({}, base, {pressure: false}));
    assert(calm.room === null, 'no drop without CPU pressure');

    const early = remoteCpu.pickRemoteToDrop([
        row('W1N1', 100), row('W2N1', 80), row('W3N1', 20, {badSince: 0, badSeen: 0}),
    ], base);
    assert(early.room === null, 'a fresh under-median room waits out hysteresis');
    assert(early.updates.W3N1 && early.updates.W3N1.badSince === 5000, 'the streak starts at this tick');

    const neighbor = remoteCpu.pickRemoteToDrop([
        row('W1N1', 100, {exitNeighbor: true}),
        row('W2N1', 90),
        row('W3N1', 20, {badSince: 1000, badSeen: 4900}),
    ], base);
    assert(neighbor.room === 'W3N1', 'the far room under half the median drops');
    assert(neighbor.room !== 'W1N1', 'an exit neighbor is not the drop');

    const cooled = remoteCpu.pickRemoteToDrop([
        row('W1N1', 100), row('W2N1', 90),
        row('W3N1', 20, {badSince: 1000, badSeen: 4900}),
    ], Object.assign({}, base, {lastDrop: 4000, cooldown: 1500}));
    assert(cooled.room === null, 'a recent drop blocks the next one');

    const tight = remoteCpu.pickRemoteToDrop([
        row('W1N1', 10), row('W2N1', 11), row('W3N1', 12),
    ], base);
    assert(tight.room === null, 'a tight cluster above the ratio stays');

    const stale = remoteCpu.pickRemoteToDrop([
        row('W1N1', 100), row('W2N1', 90),
        row('W3N1', 20, {badSince: 1000, badSeen: 1000}),
    ], base);
    assert(stale.room === null, 'a streak that has not been seen lately does not drop');
}

function testRemoteRoom() {
    assert(remoteCpu.remoteRoomOf({role: 'remoteHauler', colony: 'W1N1', other: {remoteRoom: 'W1N2'}}) === 'W1N2',
        'haulers count their remote room');
    assert(remoteCpu.remoteRoomOf({role: 'remoteHarvester', colony: 'W1N1', destination: 'W1N3'}) === 'W1N3',
        'miners count their destination');
    assert(remoteCpu.remoteRoomOf({role: 'remoteHarvester', colony: 'W1N1', destination: 'W1N1'}) === null,
        'a home destination is not a remote');
    assert(remoteCpu.remoteRoomOf({role: 'upgrader', destination: 'W1N2'}) === null,
        'local roles are not remote CPU');
}

function testHaul() {
    assert(pathCache.haulInvalidReason({threat: 'keeper'}) === 'keeper', 'a keeper invalidates the haul');
    assert(pathCache.haulInvalidReason({threat: 'stronghold'}) === 'stronghold', 'a stronghold invalidates the haul');
    assert(pathCache.haulInvalidReason({threat: 'hostile'}) === 'hostile', 'a hostile invalidates the haul');
    assert(pathCache.haulInvalidReason({stuck: 3, hash: 'a', liveHash: 'a'}) === 'stuck', 'three stuck ticks invalidate');
    assert(pathCache.haulInvalidReason({stuck: 2, hash: 'a', liveHash: 'a'}) === '', 'two stuck ticks keep the path');
    assert(pathCache.haulInvalidReason({hash: 'old', liveHash: 'new'}) === 'structures', 'a structure hash change invalidates');
    assert(pathCache.haulInvalidReason({hash: 'same', liveHash: null}) === '', 'missing vision does not invalidate');

    const packed = pathCache.packHaul({
        path: '331',
        origin: {x: 10, y: 12, roomName: 'W1N1'},
        rooms: ['W1N1', 'W1N2'],
        hash: '3.abc/no-obstacles',
    });
    const unpacked = pathCache.unpackHaul(packed);
    assert(unpacked && unpacked.path === '331' && unpacked.origin.roomName === 'W1N1', 'haul memory round-trips');
    assert(unpacked.rooms[1] === 'W1N2' && unpacked.hash === '3.abc/no-obstacles', 'rooms and hash round-trip');

    const steps = pathCache.decodeHaulSteps({x: 10, y: 10, roomName: 'W1N1'}, '33');
    assert(steps.length === 3 && steps[1].x === 11 && steps[1].y === 10 && steps[2].x === 12,
        'decoded haul steps follow the direction string');

    assert(pathCache.PATH_CACHE_TTL === 250, 'path cache ttl stays 250');

    const packedHaul = pathCache.packHaul({
        path: '331',
        origin: {x: 10, y: 12, roomName: 'W1N1'},
        rooms: ['W1N1', 'W1N2'],
        hash: '3.abc/no-obstacles',
    });
    global._haulPaths = Object.create(null);
    global.Memory._haul = {'W1N1|src': packedHaul};
    const loaded = pathCache.loadHaul('W1N1|src');
    assert(loaded && loaded.path === '331' && loaded.origin.roomName === 'W1N1',
        'a leftover Memory._haul string is lifted onto the heap');
    assert(global.Memory._haul == null, 'Memory._haul is deleted after the lift');
    pathCache.saveHaul('W1N1|next', {
        path: '5',
        origin: {x: 1, y: 1, roomName: 'W1N1'},
        rooms: ['W1N1'],
        hash: 'h',
    });
    assert(global.Memory._haul == null, 'a new haul path is not written back to Memory');
    assert(pathCache.loadHaul('W1N1|next').path === '5', 'the new path stays on the heap');

    global._haulPaths = Object.create(null);
    global._haulPaths._tried = {keep: true};
    for (let i = 0; i < 49; i++) {
        pathCache.saveHaul('W1N1|s' + i, {
            path: '5',
            origin: {x: 1, y: 1, roomName: 'W1N1'},
            rooms: ['W1N1'],
            hash: 'h',
        });
    }
    let kept = 0;
    for (const key in global._haulPaths) if (key.charAt(0) !== '_') kept++;
    assert(kept === 48, 'the haul heap stays at 48 paths, got ' + kept);
    assert(!global._haulPaths['W1N1|s0'], 'the oldest haul path is dropped');
    assert(global._haulPaths['W1N1|s48'], 'the newest haul path stays');
    assert(global._haulPaths._tried && global._haulPaths._tried.keep, 'the try-gap map is not a path slot');

    global.Game.creeps = {rHu8176: {name: 'rHu8176'}};
    const row = pathCache.haulFollowRow({name: 'rHu8176'});
    row.stuck = 2;
    row.pos = '24.27.E32S16';
    const keptRow = pathCache.haulFollowRow({name: 'rHu8176'});
    assert(keptRow === row && keptRow.stuck === 2 && keptRow.pos === '24.27.E32S16',
        'a blocked haul step is remembered on the next creep wrapper');
}

function testRepath() {
    const creep = {memory: {role: 'remoteHauler'}};
    assert(pathMove.shouldTravelerRepath(1, 0, creep, {}) === false, 'one stuck tick does not repath');
    assert(pathMove.shouldTravelerRepath(2, 0.1, creep, {}) === true, 'two stuck ticks repath on the low roll');
    assert(pathMove.shouldTravelerRepath(2, 0.6, creep, {}) === false, 'two stuck ticks keep the path on the high roll');
    assert(pathMove.shouldTravelerRepath(3, 0.99, creep, {}) === true, 'three stuck ticks always repath');
    assert(pathMove.shouldTravelerRepath(4, 0, creep, {tunnel: true}) === false, 'tunnels do not take the early repath');
    assert(pathMove.shouldTravelerRepath(4, 0, creep, {squad: true}) === false, 'squad options do not take the early repath');
    assert(pathMove.shouldTravelerRepath(4, 0, {memory: {grouped: true}}, {}) === false, 'a grouped creep does not take the early repath');
}

function testMatrix() {
    const base = new CostMatrix();
    base.set(4, 5, 7);
    const shared = pathMatrix.cowMatrix(base);
    assert(shared instanceof CostMatrix, 'the shared matrix is still a CostMatrix');
    assert(shared._bits === base._bits, 'an unread matrix exposes the shared bits');
    assert(shared.get(4, 5) === 7, 'reads come from the base');
    shared.set(4, 5, 9);
    assert(base.get(4, 5) === 7, 'a later set does not write the shared base');
    assert(shared.get(4, 5) === 9, 'the writer sees its own cost');
    assert(shared._bits !== base._bits, 'PathFinder bits switch to the copy after a write');

    const sealed = new CostMatrix();
    sealed.set(1, 1, 3);
    pathMatrix.sealSharedMatrix(sealed);
    let threw = false;
    try { sealed.set(1, 1, 4); } catch (e) { threw = true; }
    assert(threw && sealed.get(1, 1) === 3, 'a sealed base rejects set');
    const wrapped = pathMatrix.cowMatrix(sealed);
    wrapped.set(1, 1, 8);
    assert(sealed.get(1, 1) === 3 && wrapped.get(1, 1) === 8, 'copy-on-write still paints a sealed base');

    global.Game.time = 6000;
    global.Game.rooms.W9N9 = {
        name: 'W9N9',
        structures: [{structureType: 'road', pos: {x: 3, y: 4}}],
        constructionSites: [],
        impassibleStructures: [],
    };
    const before = pathMatrix.routeStructureHash(global.Game.rooms.W9N9);
    global.Game.time = 6001;
    global.Game.rooms.W9N9.structures.push({structureType: 'constructedWall', pos: {x: 8, y: 8}});
    const after = pathMatrix.routeStructureHash(global.Game.rooms.W9N9);
    assert(before && before !== after, 'a new wall changes the route structure hash');
}

function testCounters() {
    global.Game.time = 7000;
    pathState.notePath('hauledPathHits');
    pathState.notePath('hauledPathInvalidations');
    pathState.notePath('hauledPathHits');
    pathState.notePath('towerMatrix');
    pathState.notePath('breachMatrix');
    assert(pathState.PATH_TICKS.hauledPathHits === 2 && pathState.PATH_TICKS.hauledPathInvalidations === 1,
        'haul counters add on the same tick');
    assert(pathState.PATH_TICKS.towerMatrix === 1 && pathState.PATH_TICKS.breachMatrix === 1,
        'squad tower and breach builds share the path tick bag');
    global.Game.time = 7001;
    pathState.notePath('matrixClones');
    assert(pathState.PATH_TICKS.hauledPathHits === 0 && pathState.PATH_TICKS.towerMatrix === 0
        && pathState.PATH_TICKS.breachMatrix === 0 && pathState.PATH_TICKS.matrixClones === 1,
        'haul and squad matrix counters reset with the rest of the path bag');
}

function testThreatMemo() {
    global.Game.time = 9000;
    let walks = 0;
    let structs = [];
    const quiet = {name: 'W4N4', hostileCreeps: [], creeps: []};
    Object.defineProperty(quiet, 'structures', {
        get() {
            walks++;
            return structs;
        },
    });
    global.Game.rooms.W4N4 = quiet;

    const creep = {
        name: 'rHuMemo',
        memory: {
            role: 'remoteHauler',
            colony: 'W1N1',
            other: {source: 'srcMemo', remoteRoom: 'W4N4'},
        },
        pos: new RoomPosition(10, 10, 'W1N1'),
        fatigue: 0,
        spawning: false,
        move() { return OK; },
    };
    const key = 'W1N1|srcMemo';
    pathCache.saveHaul(key, {
        path: '3',
        origin: {x: 10, y: 10, roomName: 'W1N1'},
        rooms: ['W4N4'],
        hash: null,
    });

    // Same tick, same room list: the second call must not walk the room again.
    const first = pathCache.tryFixedHaul(creep, 'out');
    const walksAfterFirst = walks;
    const second = pathCache.tryFixedHaul(creep, 'out');
    assert(first === true, 'a quiet route keeps the fixed haul on the first call');
    assert(second === true, 'a quiet route keeps the fixed haul on the same-tick repeat');
    assert(walks === walksAfterFirst, 'the same-tick repeat does not walk the route room again');
    assert(!!pathCache.loadHaul(key), 'a quiet route keeps the saved haul');

    // Later tick: a newly visible hostile is seen on the first call and drops the haul.
    global.Game.time = 9001;
    quiet.hostileCreeps.push({owner: {username: 'Invader'}, hasActiveBodyparts() { return false; }});
    const hostileRet = pathCache.tryFixedHaul(creep, 'out');
    assert(hostileRet === false, 'a hostile on the route on a later tick stops the fixed haul');
    assert(!pathCache.loadHaul(key), 'a hostile on the route drops the saved haul');

    // Empty room list: no threat, the saved haul is kept.
    global.Game.time = 9002;
    const emptyKey = 'W1N1|srcEmpty';
    pathCache.saveHaul(emptyKey, {
        path: '3',
        origin: {x: 10, y: 10, roomName: 'W1N1'},
        rooms: [],
        hash: null,
    });
    const emptyCreep = Object.assign({}, creep, {
        name: 'rHuEmpty',
        memory: {
            role: 'remoteHauler',
            colony: 'W1N1',
            other: {source: 'srcEmpty', remoteRoom: 'W4N4'},
        },
    });
    assert(pathCache.tryFixedHaul(emptyCreep, 'out') === true, 'an empty route list is never a threat');
    assert(!!pathCache.loadHaul(emptyKey), 'an empty route list keeps the saved haul');
}

function testAccounting() {
    assert(remoteCpu.spawnLifeTicks({role: 'reserver'}) === 600, 'a reserver life is 600, not 1500');
    assert(remoteCpu.spawnLifeTicks({role: 'claimer', _el: 600}) === 600, 'a marked claim body stays on 600');
    assert(remoteCpu.amortizedPerTick({role: 'reserver', _el: 600}, 1200) === 2,
        '1200 energy over a 600-tick claim life is 2 per tick');
    assert(remoteCpu.amortizedPerTick({role: 'remoteHauler', other: {remoteRoom: 'W1N2'}}, 1500) === 1,
        'a hauler still amortizes over 1500');

    global.Game.time = 8000;
    remoteCpu.noteRemoteSpawn({
        role: 'reserver', colony: 'W8N8', destination: 'W8N9', _el: 600,
    }, 1200);
    assert(Math.abs(remoteCpu.activeSpawnPerTick('W8N9') - 2) < 1e-9,
        'the spawn row writes the claim life, got ' + remoteCpu.activeSpawnPerTick('W8N9'));

    const decayed = remoteCpu.remoteNet({harvest: 10, decay: 8, spawn: 4, haul: 1, defense: 0});
    assert(decayed === -3, 'harvest minus decay minus cost is the loss, got ' + decayed);
    const missed = remoteCpu.remoteNet({delivered: 1, harvest: 10, decay: 8, spawn: 4, haul: 2, defense: 0});
    assert(missed === -5, 'delivered energy replaces harvest once a sample exists, got ' + missed);
    assert(remoteCpu.remoteNet({delivered: 12, spawn: 3, haul: 2, defense: 1}) === 6,
        'net is delivered minus spawn, haul, and defense');

    global._remoteCpu = null;
    global.Game.time = 10000;
    global.Game.rooms.W7N9 = {
        name: 'W7N9',
        droppedEnergy: [{resourceType: 'energy', amount: 5000}],
    };
    remoteCpu.noteRemoteSpawn({
        role: 'reserver', colony: 'W7N8', destination: 'W7N9', _el: 600,
    }, 600);
    for (let i = 0; i < 100; i++) {
        global.Game.time = 10000 + i;
        remoteCpu.foldTick();
    }
    const stat = remoteCpu.windowStats('W7N9');
    assert(stat && stat.decay === 5, '5000 dropped energy decays at 5 per tick, got ' + (stat && stat.decay));
    assert(stat && stat.net < 0, 'a remote that does not deliver its spawn cost closes negative, got ' + (stat && stat.net));
}

testAccounting();
testPressure();
testDrop();
testRemoteRoom();
testHaul();
testRepath();
testMatrix();
testCounters();
testThreatMemo();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('cpu path harness ok');
