'use strict';
/*
 * Remote corridor PathFinder uses a cheap first budget, retries incomplete
 * corridors once at 8000 ops, and does not treat an incomplete stub as done.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/remote-corridor-maxops-harness.js
 */
require('./screeps-globals');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MODULE_PATH = path.join(__dirname, '..', 'default', 'modules', 'roomPlanner', 'planGeomRoads.js');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

assert(Array.isArray(RESOURCES_ALL) && RESOURCES_ALL.length > 50, 'full Screeps constants are preloaded');

const src = fs.readFileSync(MODULE_PATH, 'utf8');
assert(/REMOTE_CORRIDOR_MAXOPS\s*=\s*2500/.test(src), 'remote corridor maxOps is 2500');
assert(/REMOTE_CORRIDOR_RETRY_MAXOPS\s*=\s*8000/.test(src), 'incomplete retry maxOps is 8000');
assert(src.indexOf("getRemoteRoadPlan(room, colony, context)") !== -1,
    'needs-work uses getRemoteRoadPlan (not a cold roadsBuilt skip)');

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    isExit() { return this.x <= 0 || this.x >= 49 || this.y <= 0 || this.y >= 49; }
    getRangeTo(o) { return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y)); }
    lookFor() { return []; }
}

const searches = [];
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
        ensurePlan: () => ({layers: {roads: {packed: []}}}),
        getPlan: () => ({layers: {roads: {packed: []}}}),
        packTiles: (tiles) => tiles || [],
        unpackTiles: (packed) => packed || [],
        getLabHub: () => null,
        getHub: (room) => room.hub,
    },
    planUtils: {
        setRoadsBuiltFlag() {},
        getRoadsBuiltFlag: () => true,
        resolveSourceContainer: () => null,
        roomHasUnbuiltSourcePad: () => false,
        getPosKey: (p) => p.x + 'x' + p.y,
        isRoadSatisfied: () => true,
        isRoadPlaceable: () => true,
        isRemoteRoadRoomEligible: () => true,
        roomConstructionSiteBudget: () => 0,
        isExtraClaimRoom: () => false,
    },
    remoteMining: {
        getMiningRouteRooms: () => [],
        skGuardBlocksWork: () => false,
        remoteCombatBlocksMining: () => false,
    },
    planAccess: {},
    planRoads: {keepLiveRoadsInPacked: (room, packed) => packed || [], mayRemoveBuilt: () => false},
    planGeomRamparts: {getWalkwaySpots: () => [], getDynamicExtensionProtectTiles: () => []},
    planGeomExtensions: {getExtensionPositions: () => []},
    planState: {noteHeavySolve() {}},
    remoteBudget: {floorParked: () => false},
};

const game = {
    time: 2000,
    cpu: {getUsed: () => 0, tickLimit: 500, limit: 20, bucket: 10000},
    rooms: Object.create(null),
    map: {
        describeExits: () => ({}),
        getRoomTerrain: () => ({get: () => 0}),
        findExit: () => 0,
    },
};

function loadGeom() {
    const mod = {exports: {}};
    const sandbox = {
        module: mod,
        console,
        require(name) {
            if (!(name in stubs)) throw new Error('unexpected require: ' + name);
            return stubs[name];
        },
        Game: game,
        Memory: {},
        RoomPosition,
        PathFinder: {
            CostMatrix: class {
                set() {}
                get() { return 0; }
                clone() { return this; }
            },
            search(origin, goal, opts) {
                searches.push(opts && opts.maxOps);
                const from = origin.pos || origin;
                return {
                    path: [{x: from.x, y: from.y, roomName: from.roomName}],
                    ops: opts && opts.maxOps || 0,
                    incomplete: true,
                };
            },
        },
        pfSearch: (origin, goal, opts) => {
            searches.push(opts && opts.maxOps);
            const from = origin.pos || origin;
            return {
                path: [{x: from.x, y: from.y, roomName: from.roomName}],
                ops: opts && opts.maxOps || 0,
                incomplete: true,
            };
        },
        INTEL: {E1N1: {roadsBuilt: true, owner: undefined}},
        log: {d() {}, a() {}, e() {}},
        ROOM_REMOTE_TARGETS: {},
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
        OBSTACLE_OBJECT_TYPES: ['spawn', 'extension'],
        FIND_MY_CONSTRUCTION_SITES: 'mySites',
        FIND_MY_STRUCTURES: 'myStructures',
        FIND_STRUCTURES: 'structures',
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(MODULE_PATH, 'utf8'), sandbox, {filename: MODULE_PATH});
    return {api: mod.exports, sandbox};
}

const {api} = loadGeom();
assert(api.REMOTE_CORRIDOR_MAXOPS === 2500, 'exported corridor maxOps is 2500');
assert(api.REMOTE_CORRIDOR_RETRY_MAXOPS === 8000, 'exported retry maxOps is 8000');
assert(typeof api.shouldRetryFailedPaths === 'function', 'shouldRetryFailedPaths is exported');
assert(api.shouldRetryFailedPaths({pathFailures: 2, tilesDone: true, missing: [], computedTick: 100}) === true,
    'owned failed paths still retry even when remaining tiles are paved');
assert(api.shouldRetryIncompleteRemote({pathIncomplete: true, highOpsTried: false, computedTick: 100}) === true,
    'an incomplete cheap search retries after FAILED_PATH_RETRY');
assert(api.shouldRetryIncompleteRemote({pathIncomplete: true, highOpsTried: true, computedTick: 100}) === false,
    'incomplete is retried at 8000 only once');

const room = {
    name: 'E1N1',
    memory: {},
    hub: new RoomPosition(25, 25, 'E1N1'),
    controller: {my: false, level: 0},
    sources: [{pos: new RoomPosition(10, 10, 'E1N1')}, {pos: new RoomPosition(40, 40, 'E1N1')}],
    containers: [],
    roads: [{hits: 4000, hitsMax: 5000}],
    constructionSites: [],
    structures: [],
    extensions: [],
    labs: [],
    towers: [],
    spawns: [],
    find: () => [],
    lookForAt: () => [],
};

const {api: api2, sandbox} = loadGeom();
sandbox.Game.rooms.E1N1 = room;
sandbox.ROOM_REMOTE_TARGETS.W1N1 = [{room: 'E1N1'}];
sandbox.Game.time = 10;
searches.length = 0;
api2.remoteRoomNeedsRoadWork(room, 'W1N1', {});
assert(searches.length > 0, 'cold cache PathFinds even when INTEL.roadsBuilt');
assert(searches.every((ops) => ops === 2500), 'cold search uses the cheap budget, got ' + searches.join(','));

const plan = api2.getRemoteRoadPlan(room, 'W1N1', {});
assert(plan.pathIncomplete === true, 'cheap miss is marked incomplete');
assert(plan.complete !== true, 'an incomplete corridor is not marked complete');
assert(plan.highOpsTried !== true, 'first search is not the high-ops retry');

sandbox.Game.time = 10 + 50;
searches.length = 0;
api2.getRemoteRoadPlan(room, 'W1N1', {});
assert(searches.length > 0 && searches.every((ops) => ops === 8000),
    'incomplete retry uses 8000 ops, got ' + searches.join(','));

if (failed) {
    console.error('remote-corridor-maxops-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('remote-corridor-maxops-harness: PASS');
process.exit(0);
