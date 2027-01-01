'use strict';
/*
 * Budget harness for the extension road fill (planGeomExtensions).
 * Checks that a budgeted fill yields before the CPU budget is exceeded, keeps
 * its checkpoint, and finishes with the same layout as an unbudgeted run.
 * Run: node test/planner-extensions-budget-harness.js
 */
const assert = require('assert');
const Module = require('module');
const path = require('path');

const WALL = 1;

// ---- Screeps globals -------------------------------------------------------
const cpu = {used: 0, reads: 0, limit: Infinity};
let terrain = null;

function makeTerrain() {
    return {
        get: (x, y) => (x < 0 || y < 0 || x > 49 || y > 49 ? WALL : 0),
    };
}

Object.assign(global, {
    TERRAIN_MASK_WALL: WALL,
    FIND_EXIT: 'exit',
    LOOK_STRUCTURES: 'structures',
    LOOK_CONSTRUCTION_SITES: 'sites',
    STRUCTURE_ROAD: 'road',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_CONTAINER: 'container',
    STRUCTURE_EXTENSION: 'extension',
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_LINK: 'link',
    STRUCTURE_TOWER: 'tower',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_FACTORY: 'factory',
    STRUCTURE_NUKER: 'nuker',
    STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_WALL: 'constructedWall',
    OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'link', 'storage', 'tower', 'observer',
        'powerSpawn', 'lab', 'terminal', 'factory', 'nuker', 'constructedWall'],
    TOP: 1,
    RIGHT: 3,
    BOTTOM: 5,
    LEFT: 7,
});

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }

    checkForWall() { return terrain.get(this.x, this.y) === WALL; }

    checkForImpassible() { return false; }

    checkForConstructionSites() { return false; }

    checkForAllStructure() { return false; }

    lookFor() { return []; }

    findClosestByRange() { return null; }

    getRangeTo(o) { return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y)); }
}
global.RoomPosition = RoomPosition;

global.Game = {
    time: 1000,
    // Every read is one unit of CPU spent; planState's budget check reads it.
    cpu: {
        getUsed() {
            cpu.reads++;
            cpu.used++;
            return cpu.used;
        },
    },
    map: {
        getRoomTerrain: () => terrain,
        describeExits: () => ({1: 'W1N2', 3: 'W2N1', 5: 'W1N0', 7: 'W0N1'}),
    },
};

global.log = {a() {}, w() {}, e() {}};

// ---- Module stubs (only what the road fill path touches) -------------------
const stubs = {
    planState: {
        extensionPositionCache: {},
        dynamicLayoutCache: {},
        tickTracker: {},
        CPU_RESERVE_BFS: 0,
        noteDeferred: () => {},
        deferralCount: () => 0,
        cpuBudgetExhausted: () => Game.cpu.getUsed() > cpu.limit,
    },
    planTemplates: {
        roomLayoutMode: () => 'dynamic',
        geomForRoom: () => ({
            core: [], roads: [], seats: [], cluster: [], specials: [], towers: [],
            labs: [], buffers: [], squareLinks: [], required: [],
        }),
        ensureTerrainExitDist: () => null,
        tileStandoffOk: () => true,
        fastfillBlockedKeys: () => new Set(),
        fastfillInteriorKeys: () => new Set(),
        fastfillRotationOf: () => 0,
        fastfillVariantOf: () => 0,
        fastfillHaulerWalkOk: () => true,
        fastfillHaulerHopMap: () => new Map(),
        reservedHubTileKeys: () => new Set(),
        bunkerTemplate: [],
        coreTemplate: [],
        labTemplate: [],
        labRoadTemplate: [],
        stampForRoom: () => [],
        stampForAccessReserve: () => [],
        FASTFILL_HAULER_WALK_MAX: 12,
        FASTFILL_KEY_PATH_SLACK: 12,
    },
    planUtils: {
        roomConstructionSiteBudget: () => 0,
        roomMinerals: () => [],
        isNearAnyMineral: () => false,
    },
    planAccess: {
        cachedAccess: () => ({reserved: new Set()}),
        takeTiles: (a) => a,
        obstacleKeys: () => new Set(),
        keyPathsStayOpen: () => ({ok: true, emptyPath: new Set()}),
    },
    planDoc: {
        getHub: (room) => room.hub || null,
        getLabHub: () => null,
        getTowerHubs: () => [],
        ensurePlan: () => null,
    },
    planGeomRoads: {
        getLayoutRoadTiles: () => new Set(),
        getTrunkRoadTiles: () => new Set(),
    },
    planGeomRamparts: {
        getExitOwnerCorridorKeys: () => new Set(),
        invalidateRampartSpots: () => {},
    },
    planAnchors: {
        labPlacementTiles: () => [],
        getTowerDeficit: () => 0,
    },
};

const originalLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.apply(this, arguments);
};

const modPath = path.resolve(__dirname, '..', 'default', 'modules', 'roomPlanner', 'planGeomExtensions.js');
const ext = require(modPath);
assert.strictEqual(typeof ext.fillRoadAdjacentExtras, 'function',
    'fillRoadAdjacentExtras must be exported for the harness');

// ---- Fixtures --------------------------------------------------------------
/** Large room: a grid of 4 horizontal and 4 vertical roads (about 330 road tiles). */
function makeRoom() {
    const roads = new Set();
    for (const r of [12, 20, 30, 38]) {
        for (let i = 3; i <= 46; i++) {
            roads.add(i + ',' + r);
            roads.add(r + ',' + i);
        }
    }
    const structures = [];
    roads.forEach(function (k) {
        const parts = k.split(',').map(Number);
        structures.push({structureType: 'road', pos: {x: parts[0], y: parts[1]}});
    });
    return {
        name: 'W1N1',
        hub: {x: 25, y: 25},
        structures,
        constructionSites: [],
        sources: [],
        spawns: [],
        extensions: [],
        links: [],
        mineral: null,
        controller: undefined,
        memory: {dynamicLayout: true},
    };
}

function fresh() {
    terrain = makeTerrain();
    return makeRoom();
}

/** One fill call with a CPU budget of `limit` samples (Infinity = unbudgeted). */
function callFill(room, limit) {
    cpu.used = 0;
    cpu.reads = 0;
    cpu.limit = limit;
    const out = ext.fillRoadAdjacentExtras(room, [], {});
    cpu.limit = Infinity;
    return {out, yielded: room._fillYieldTick === Game.time, reads: cpu.reads};
}

function keysOf(tiles) {
    return tiles.map(t => t.x + ',' + t.y);
}

// ---- Baseline: unbudgeted run ----------------------------------------------
const baseRoom = fresh();
const base = callFill(baseRoom, Infinity);
assert.strictEqual(base.yielded, false, 'unbudgeted run must not yield');
const baseKeys = keysOf(base.out);
assert.ok(baseKeys.length > 0, 'unbudgeted run must place extension tiles');
assert.strictEqual(new Set(baseKeys).size, baseKeys.length, 'no duplicate extension tiles');
for (const t of base.out) {
    assert.ok(t.x >= 2 && t.x <= 47 && t.y >= 2 && t.y <= 47, `tile ${t.x},${t.y} out of bounds`);
}

// ---- Single tight budget: yields at the budget edge ------------------------
const LIMIT = 3;
const yRoom = fresh();
const tight = callFill(yRoom, LIMIT);
assert.strictEqual(tight.yielded, true, 'tight budget must yield');
assert.ok(tight.reads <= LIMIT + 2,
    `yield must happen at the budget edge, got ${tight.reads} CPU reads for limit ${LIMIT}`);
assert.strictEqual(tight.out.length, 0, 'yielded fill returns the untouched input');
assert.ok(yRoom._fillResume, 'scan checkpoint saved on yield');
assert.ok(yRoom._roadScanCache, 'road scan cache kept on the room');

// ---- Resume on the next tick with budget restored --------------------------
Game.time += 1;
const resumed = callFill(yRoom, Infinity);
assert.strictEqual(resumed.yielded, false, 'resumed run with full budget must complete');
assert.deepStrictEqual(keysOf(resumed.out), baseKeys,
    'resumed layout must match the unbudgeted layout');

// ---- Multi-tick: every tick gets a small budget until the fill completes ----
const mRoom = fresh();
let ticks = 0;
let yields = 0;
let finished = null;
while (!finished && ticks < 100) {
    ticks++;
    Game.time += 1;
    const c = callFill(mRoom, LIMIT);
    if (c.yielded) {
        yields++;
        assert.strictEqual(c.out.length, 0, 'a yielded tick returns the untouched input');
    } else {
        finished = c;
    }
}
assert.ok(finished, 'budgeted fill must complete across ticks');
assert.ok(yields >= 1, `a budget of ${LIMIT} samples must force at least one yield`);
assert.deepStrictEqual(keysOf(finished.out), baseKeys,
    `multi-tick layout must match the unbudgeted layout (ticks=${ticks}, yields=${yields})`);

console.log(`planner-extensions-budget-harness: all asserts passed ` +
    `(tiles=${baseKeys.length}, tightReads=${tight.reads}, multiTicks=${ticks}, yields=${yields})`);
