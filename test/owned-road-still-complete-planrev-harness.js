'use strict';

/*
 * Regression: a complete owned road spine with unchanged obstacles must report
 * needsOwnedRoadWork() === false without rebuilding the owned road fingerprint
 * (counted via Game.map.describeExits). A missing packed road tile must still
 * report work, and a stale planRev must close the fast path so the full check
 * runs.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MODULE_PATH = path.join(__dirname, '..', 'default', 'modules', 'roomPlanner', 'planGeomRoads.js');
const ROOM_NAME = 'W1N1';
const BOOT_TIME = 1000;
const PACKED = [[21, 30], [22, 30], [23, 30], [24, 30]];
const PLAN_REV = 18;
const CLEANUP_REV = 1;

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

let describeExitsCalls = 0;
const terrain = { get: () => 1 };

const game = {
    time: BOOT_TIME,
    cpu: { getUsed: () => 1, tickLimit: 500, limit: 20, bucket: 10000 },
    map: {
        getRoomTerrain: () => terrain,
        describeExits: () => { describeExitsCalls++; return {}; },
        findExit: () => -2,
    },
    rooms: {},
    creeps: {},
    structures: {},
};

const memory = {};

function makeRoom() {
    const hub = new RoomPosition(20, 30, ROOM_NAME);
    return {
        name: ROOM_NAME,
        controller: { my: true, level: 3, pos: new RoomPosition(25, 25, ROOM_NAME) },
        spawns: [{ pos: new RoomPosition(20, 30, ROOM_NAME) }],
        hub,
        sources: [{ pos: new RoomPosition(30, 30, ROOM_NAME) }],
        structures: [],
        constructionSites: [],
        roads: PACKED.map(([x, y]) => ({ pos: new RoomPosition(x, y, ROOM_NAME) })),
        containers: [],
        labs: [],
        extensions: [],
        towers: [],
        memory: {
            roadsBuilt: true,
            plan: {
                layers: {
                    roads: {
                        packed: PACKED.map(([x, y]) => x * 50 + y),
                        rev: 1,
                        extra: {
                            complete: true,
                            cleanupRev: CLEANUP_REV,
                            planRev: PLAN_REV,
                            obstacleSig: '0x0x0L3',
                            fingerprint: '',
                        },
                    },
                },
            },
        },
        find: () => [],
        _invalidateStructureCaches: () => {},
    };
}

const stubs = {
    planTemplates: {
        bunkerTemplate: [],
        labRoadTemplate: [],
        stampForRoom: () => [],
        roomLayoutMode: () => 'bunker',
    },
    planDoc: {
        ensurePlan: (room) => room.memory.plan,
        getPlan: (room) => room.memory.plan,
        packTiles: (tiles) => tiles.map(t => t.x * 50 + t.y),
        unpackTiles: (packed) => packed.map(n => ({ x: Math.floor(n / 50), y: n % 50 })),
        getLabHub: () => null,
        getHub: (room) => room.hub || null,
    },
    planUtils: {
        setRoadsBuiltFlag: (room, v) => {
            if (v === undefined) delete room.memory.roadsBuilt;
            else room.memory.roadsBuilt = v;
        },
        getRoadsBuiltFlag: (room) => !!room.memory.roadsBuilt,
        resolveSourceContainer: () => null,
        roomHasUnbuiltSourcePad: () => false,
        getPosKey: posKey,
        isRoadSatisfied: () => false,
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
    planAccess: {
        clearExitPathCache: () => {},
        exitKeyPaths: () => [],
    },
};

const sandbox = {
    module: { exports: {} },
    exports: {},
    require: (name) => {
        if (!(name in stubs)) throw new Error('unexpected require: ' + name);
        return stubs[name];
    },
    console: { log() {}, error() {} },
    Game: game,
    Memory: memory,
    RoomPosition,
    PathFinder: {
        CostMatrix: class {
            constructor() { this.m = {}; }
            set() {}
            get() { return 0; }
            clone() { return this; }
        },
        search: () => ({ path: [], ops: 0, incomplete: false }),
    },
    _: {
        uniq: (a) => Array.from(new Set(a || [])),
        sortBy: (a) => a || [],
        filter: (a, f) => (a || []).filter(f),
        find: (a, f) => (a || []).find(f),
        some: (a, f) => (a || []).some(f),
        includes: (a, v) => (a || []).includes(v),
        sum: (a) => (a || []).reduce((x, y) => x + y, 0),
        map: (a, f) => (a || []).map(f),
        forEach: (a, f) => (a || []).forEach(f),
        any: (a, f) => (a || []).some(f),
        contains: (a, v) => (a || []).includes(v),
        size: (o) => (o ? (Array.isArray(o) ? o.length : Object.keys(o).length) : 0),
    },
    STRUCTURE_ROAD: 'road',
    STRUCTURE_CONTAINER: 'container',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_EXTENSION: 'extension',
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_TOWER: 'tower',
    STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_LINK: 'link',
    STRUCTURE_EXTRACTOR: 'extractor',
    STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_NUKER: 'nuker',
    STRUCTURE_FACTORY: 'factory',
    OBSTACLE_OBJECT_TYPES: [],
    TERRAIN_MASK_WALL: 1,
    TERRAIN_MASK_SWAMP: 2,
    ROAD_LEVEL: 4,
    INTEL: {},
    ROOM_REMOTE_TARGETS: {},
    MY_ROOMS: [],
    CREEP_LIFE_TIME: 1500,
    FIND_MY_STRUCTURES: 1,
    FIND_STRUCTURES: 2,
    FIND_MINERALS: 3,
    OK: 0,
    ERR_NO_PATH: -2,
    ERR_INVALID_ARGS: -10,
};
sandbox.global = sandbox;

const code = fs.readFileSync(MODULE_PATH, 'utf8');
vm.runInNewContext(code, sandbox, { filename: MODULE_PATH });
const mod = sandbox.module.exports;

const room = makeRoom();
game.rooms[ROOM_NAME] = room;

// Store the real fingerprint in the fixture so the missing-tile case reaches
// the packed-tile check instead of short-circuiting on a fingerprint mismatch.
game.time = BOOT_TIME + 10;
const realFp = mod.ownedRoadFingerprint(room);
room.memory.plan.layers.roads.extra.fingerprint = realFp;
assert(!!realFp, 'fixture stores a real owned road fingerprint');

// 1. Complete spine, unchanged obstacles: no work, no fingerprint rebuild.
game.time = BOOT_TIME + 20;
describeExitsCalls = 0;
const work1 = mod.needsOwnedRoadWork(room);
assert(work1 === false, 'complete spine with unchanged obstacles reports no road work');
assert(describeExitsCalls === 0, 'fast path does not rebuild the owned road fingerprint');

// 2. Missing packed road tile: work is reported and the full check runs.
game.time = BOOT_TIME + 40;
describeExitsCalls = 0;
room.roads = room.roads.filter(r => posKey(r.pos) !== '24x30');
const work2 = mod.needsOwnedRoadWork(room);
assert(work2 === true, 'a missing packed road tile still reports road work');
assert(describeExitsCalls > 0, 'missing tile falls back to the full fingerprint check');

// 3. Stale planRev: the fast path must close so the full check runs.
game.time = BOOT_TIME + 60;
room.roads = PACKED.map(([x, y]) => ({ pos: new RoomPosition(x, y, ROOM_NAME) }));
room.memory.plan.layers.roads.extra.planRev = PLAN_REV - 1;
const still = mod.roadPlanStillComplete(room);
assert(still === false, 'a stale planRev closes the fast path');
const work3 = mod.needsOwnedRoadWork(room);
assert(work3 === true, 'a stale planRev reports road work');

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('owned-road-still-complete-planrev-harness: all assertions passed');
