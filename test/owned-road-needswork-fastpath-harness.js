'use strict';

/*
 * Regression: a complete owned road spine with unchanged obstacles must report
 * needsOwnedRoadWork() === false without rebuilding the owned road fingerprint.
 * The fingerprint's exit-neighbour probe calls Game.map.describeExits, which is
 * what this harness counts. A missing packed road tile must still report work,
 * and a new obstacle must invalidate the complete plan.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MODULE_PATH = path.join(__dirname, '..', 'default', 'modules', 'roomPlanner', 'planGeomRoads.js');
const ROOM_NAME = 'W1N1';
const BOOT_TIME = 1000;
const DESIRED = [[20, 30], [21, 30], [22, 30], [23, 30], [24, 30]];

let failed = 0;
function assert(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.log('FAIL ' + msg);
    }
}

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    isExit() { return this.x <= 0 || this.x >= 49 || this.y <= 0 || this.y >= 49; }
    lookFor() { return []; }
    getRangeTo(o) { return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y)); }
    inRangeTo(o, r) { return this.getRangeTo(o) <= r; }
    checkForWall() { return false; }
    checkForImpassible() { return false; }
}

const posKey = (p) => p.x + 'x' + p.y;
const builtRoads = new Set();
const docs = Object.create(null);

function docFor(roomName) {
    if (!docs[roomName]) docs[roomName] = {layers: {roads: {packed: [], rev: 0, extra: {}}}};
    return docs[roomName];
}

const game = {
    time: BOOT_TIME,
    describeCalls: 0,
    cpu: {getUsed: () => 0, tickLimit: 500, limit: 20, bucket: 10000},
    rooms: Object.create(null),
    map: {
        describeExits() {
            game.describeCalls++;
            return {};
        },
        getRoomTerrain() { return {get: () => 0}; },
        findExit() { return 0; },
    },
};

const stubs = {
    planTemplates: {
        bunkerTemplate: [],
        labRoadTemplate: [],
        stampForRoom: () => [],
        roomLayoutMode: () => 'bunker',
        fastfillRotationOf: () => 0,
        fastfillVariantOf: () => 0,
        fastfillExtensionTiles: () => [],
        fastfillSeatsFromRoom: () => [],
        geomForRoom: () => ({seats: [], core: []}),
        FASTFILL_SEAT_OFFSETS: [],
    },
    planDoc: {
        ensurePlan: (room) => docFor(room.name),
        getPlan: (room) => docFor(room.name),
        packTiles: (tiles) => tiles.map((t) => t.y * 50 + t.x),
        unpackTiles: (packed) => packed.map((n) => ({x: n % 50, y: Math.floor(n / 50)})),
        getLabHub: () => null,
        getHub: (room) => room.hub,
    },
    planUtils: {
        setRoadsBuiltFlag: () => {},
        getRoadsBuiltFlag: () => true,
        resolveSourceContainer: () => null,
        roomHasUnbuiltSourcePad: () => false,
        getPosKey: posKey,
        isRoadSatisfied: (pos) => builtRoads.has(posKey(pos)),
        isRoadPlaceable: () => true,
        isRemoteRoadRoomEligible: () => false,
        roomConstructionSiteBudget: () => 0,
        isExtraClaimRoom: () => false,
    },
    remoteMining: {
        getMiningRouteRooms: () => [],
        skGuardBlocksWork: () => false,
        remoteCombatBlocksMining: () => false,
    },
    planAccess: {},
    planRoads: {keepLiveRoadsInPacked: (room, packed) => packed || []},
    planGeomRamparts: {getWalkwaySpots: () => []},
};

const constants = {
    OK: 0,
    TERRAIN_MASK_WALL: 1,
    TERRAIN_MASK_SWAMP: 2,
    STRUCTURE_ROAD: 'road',
    STRUCTURE_CONTAINER: 'container',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_EXTENSION: 'extension',
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TERMINAL: 'terminal',
    LOOK_STRUCTURES: 'structures',
    LOOK_CONSTRUCTION_SITES: 'constructionSites',
    OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'link', 'storage', 'tower', 'observer',
        'powerSpawn', 'lab', 'terminal', 'nuker', 'factory', 'constructedWall'],
    FIND_MY_CONSTRUCTION_SITES: 'mySites',
    FIND_MY_STRUCTURES: 'myStructures',
    FIND_STRUCTURES: 'structures',
};

function loadGeom() {
    const mod = {exports: {}};
    const sandbox = Object.assign({
        module: mod,
        console: {log() {}, error() {}},
        require(name) {
            if (!(name in stubs)) throw new Error('unexpected require: ' + name);
            return stubs[name];
        },
        Game: game,
        Memory: {},
        RoomPosition,
        PathFinder: {CostMatrix: class {}},
        INTEL: {},
        log: {d() {}, a() {}, e() {}},
    }, constants);
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(MODULE_PATH, 'utf8'), sandbox, {filename: MODULE_PATH});
    return mod.exports;
}

function makeRoom() {
    const hub = new RoomPosition(25, 25, ROOM_NAME);
    const storage = {structureType: 'storage', pos: new RoomPosition(24, 24, ROOM_NAME), my: true};
    return {
        name: ROOM_NAME,
        memory: {},
        hub,
        controller: {my: true, level: 8, pos: new RoomPosition(40, 10, ROOM_NAME)},
        spawns: [{pos: hub}],
        storage,
        sources: [],
        containers: [],
        extensions: [],
        labs: [],
        towers: [],
        structures: [storage],
        constructionSites: [],
        roads: [],
    };
}

function addRoad(room, x, y) {
    const pos = new RoomPosition(x, y, room.name);
    const road = {structureType: 'road', pos};
    room.roads.push(road);
    room.structures.push(road);
    builtRoads.add(posKey(pos));
}

function removeRoad(room, x, y) {
    const key = x + 'x' + y;
    room.roads = room.roads.filter((r) => posKey(r.pos) !== key);
    room.structures = room.structures.filter((s) => !(s.structureType === 'road' && posKey(s.pos) === key));
    builtRoads.delete(key);
}

function addStructure(room, type, x, y) {
    room.structures.push({structureType: type, pos: new RoomPosition(x, y, room.name)});
}

const geom = loadGeom();
const room = makeRoom();
game.rooms[ROOM_NAME] = room;
DESIRED.forEach(([x, y]) => addRoad(room, x, y));

// Move past the cold-reset window so the planner runs normally.
game.time = BOOT_TIME + 10;
const desired = new Set(DESIRED.map(([x, y]) => x + 'x' + y));
const fp = geom.ownedRoadFingerprint(room);
geom.persistOwnedRoadPlan(room, {
    desired,
    connector: new Set(),
    layout: new Set(),
    missing: [],
    complete: true,
    targetCount: 0,
    pathFailures: 0,
    pathsAttempted: 0,
    fingerprint: fp,
    computedTick: game.time,
    hydrated: false,
});

// 1. Complete spine, unchanged obstacles: no work and no fingerprint rebuild.
game.time = BOOT_TIME + 100;
game.describeCalls = 0;
const idle = geom.needsOwnedRoadWork(room);
assert(idle === false, 'complete spine with unchanged obstacles reports no road work');
assert(game.describeCalls === 0, 'idle check does not rebuild the owned road fingerprint');

// 2. Missing packed road tile: still reports work.
game.time = BOOT_TIME + 110;
removeRoad(room, 24, 30);
assert(geom.needsOwnedRoadWork(room) === true, 'missing packed road tile still reports work');

// 3. New obstacle on the planned net: the complete plan is invalidated.
game.time = BOOT_TIME + 120;
addRoad(room, 24, 30);
addStructure(room, 'extension', 30, 30);
assert(geom.needsOwnedRoadWork(room) === true, 'new obstacle invalidates the complete plan');

console.log(failed ? `FAILED: ${failed}` : 'ALL PASSED');
process.exitCode = failed ? 1 : 0;
