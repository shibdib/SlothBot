'use strict';

// Several remoteBuilders read the same cached remote road plan in one tick.
// The "missing" refresh walks every desired tile (4 lookFor calls per tile), so
// it must run once per room per tick, not once per builder.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOM = 'W1N1';
const COLONY = 'W2N1';
const TILES = 80;

const state = {lookFor: 0, time: 100};

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }

    isExit() {
        return this.x === 0 || this.y === 0 || this.x === 49 || this.y === 49;
    }

    lookFor() {
        state.lookFor++;
        return [];
    }

    getRangeTo(other) {
        const o = other.pos || other;
        return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y));
    }
}

class CostMatrix {
    constructor() {
        this.cells = new Map();
    }

    set(x, y, v) {
        this.cells.set(x + ',' + y, v);
    }

    get(x, y) {
        const v = this.cells.get(x + ',' + y);
        return v === undefined ? 0 : v;
    }

    clone() {
        const c = new CostMatrix();
        this.cells.forEach((v, k) => c.cells.set(k, v));
        return c;
    }
}

const room = {
    name: ROOM,
    structures: [],
    constructionSites: [],
    roads: [],
    containers: [],
    sources: [
        {pos: new RoomPosition(10, 10, ROOM)},
        {pos: new RoomPosition(40, 40, ROOM)},
    ],
    find() {
        return [];
    },
};

const roadPath = [];
for (let i = 0; i < TILES; i++) roadPath.push({x: 5 + (i % 40), y: i < 40 ? 20 : 21, roomName: ROOM});

const stubs = {
    planTemplates: {bunkerTemplate: [], labRoadTemplate: [], stampForRoom: () => [], roomLayoutMode: () => 'bunker'},
    planDoc: {
        ensurePlan() {}, getPlan() {}, packTiles: () => [], unpackTiles: () => [],
        getLabHub() {}, getHub() {},
    },
    planUtils: {
        setRoadsBuiltFlag() {},
        getRoadsBuiltFlag() {},
        resolveSourceContainer: () => null,
        roomHasUnbuiltSourcePad: () => false,
        getPosKey: (p) => p.x + 'x' + p.y,
        isRoadSatisfied: () => true,
        isRoadPlaceable: () => true,
        isRemoteRoadRoomEligible: () => true,
        roomConstructionSiteBudget: () => 5,
        isExtraClaimRoom: () => false,
    },
    remoteMining: {
        getMiningRouteRooms: () => [],
        skGuardBlocksWork: () => false,
        remoteCombatBlocksMining: () => false,
    },
    planAccess: {clearExitPathCache() {}, exitKeyPaths: () => []},
};

const game = {
    get time() {
        return state.time;
    },
    rooms: {[ROOM]: room},
    map: {
        findExit: () => 3,
        describeExits: () => ({}),
        getRoomTerrain: () => ({get: () => 0}),
    },
};

const sandbox = {
    module: {exports: {}},
    exports: {},
    require(name) {
        if (!(name in stubs)) throw new Error('unexpected require: ' + name);
        return stubs[name];
    },
    console: {log() {}, error() {}},
    Game: game,
    Memory: {},
    INTEL: {},
    ROOM_REMOTE_TARGETS: {},
    RoomPosition,
    PathFinder: {CostMatrix},
    pfSearch: () => ({path: roadPath.slice(), ops: 1, incomplete: false}),
    TERRAIN_MASK_WALL: 1,
    TERRAIN_MASK_SWAMP: 2,
    STRUCTURE_ROAD: 'road',
    STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_CONTAINER: 'container',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_EXTENSION: 'extension',
    LOOK_STRUCTURES: 'structure',
    LOOK_CONSTRUCTION_SITES: 'constructionSite',
    OBSTACLE_OBJECT_TYPES: [],
    CREEP_LIFE_TIME: 1500,
};
sandbox.global = sandbox;

const file = path.join(__dirname, '../default/modules/roomPlanner/planGeomRoads.js');
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, {filename: file});
const geom = sandbox.module.exports;

// First builder of the tick computes the plan.
const first = geom.getRemoteRoadPlan(room, COLONY, {type: 'remote'});
assert.strictEqual(first.desired.size, TILES, 'plan has ' + TILES + ' desired tiles');
assert.strictEqual(first.missing.length, 0, 'plan has no missing tiles');

// Two builders read the cached plan in the same tick: no per-tile lookups.
state.lookFor = 0;
const a = geom.getRemoteRoadPlan(room, COLONY, {type: 'remote'});
const b = geom.getRemoteRoadPlan(room, COLONY, {type: 'remote'});
assert.strictEqual(a, first, 'cached plan is reused');
assert.strictEqual(b, first, 'cached plan is reused by the second builder');
assert.strictEqual(state.lookFor, 0,
    'cached reads in one tick must not re-walk desired tiles (got ' + state.lookFor + ' lookFor calls)');

// A direct refresh (after sites are placed) must bypass the memo.
state.lookFor = 0;
geom.refreshRemotePlanMissing(room, first);
assert.ok(state.lookFor >= TILES, 'direct refresh recomputes missing (got ' + state.lookFor + ')');

// Readers after that direct refresh still reuse it.
state.lookFor = 0;
geom.getRemoteRoadPlan(room, COLONY, {type: 'remote'});
assert.strictEqual(state.lookFor, 0, 'reads after a direct refresh reuse its result');

// A new tick refreshes once, then stays memoized for the next builder.
state.time++;
state.lookFor = 0;
geom.getRemoteRoadPlan(room, COLONY, {type: 'remote'});
const afterFirst = state.lookFor;
assert.ok(afterFirst > 0, 'a new tick refreshes missing tiles');
geom.getRemoteRoadPlan(room, COLONY, {type: 'remote'});
assert.strictEqual(state.lookFor, afterFirst, 'second builder in the new tick reuses the refresh');

console.log('ok - remote plan missing refresh runs once per room per tick');
