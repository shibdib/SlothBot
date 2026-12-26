'use strict';
// Regression: spawn-adjacent extension fallback must leave usable spawn exits free.
// Run: node test/spawn-exit-reserve-harness.js

const path = require('path');
const Module = require('module');

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const stubs = {
    planDoc: {
        ensurePlan() {}, getPlan() { return null; }, pushFailure() {}, FailureCodes: {},
        packTiles: () => [], getPlanMode: () => '', rebuildActive: () => false,
        rebuildOffPlanSite: () => false, getLayerPacked: () => null,
    },
    planSiteBudget: {},
    planFlag: {isPlannerShadow: () => false},
    planActors: {hasSpawnOrSpawnSite: () => true},
    planGeomExtensions: {
        DYNAMIC_SPECIAL_STRUCTURES: [],
        classifyExtensionTile: () => 'ok',
        isHubRelativeExtensionParity: () => true,
    },
    planTemplates: {
        bunkerTemplate: [],
        fastfillExtensionTiles: () => [],
        geomForRoom: () => ({core: []}),
    },
    planHopGuard: {hopDistances: () => ({}), tileWithinHop: () => true},
    planGeomRamparts: {invalidateRampartSpots: () => {}},
    planRamparts: {recalculateRampartsForRoom: () => ({})},
    planUtils: {},
};

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    if (request.startsWith('.') || path.isAbsolute(request)) return origLoad.apply(this, arguments);
    return {};
};

global.TERRAIN_MASK_WALL = 1;
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_EXTENSION = 'extension';
global.OK = 0;
global.RoomPosition = class {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    getRangeTo(o) {
        return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y));
    }
};

let walls = new Set();
global.Game = {
    time: 1,
    map: {getRoomTerrain: () => ({get: (x, y) => (walls.has(x + ',' + y) ? 1 : 0)})},
};

const planExtensions = require(path.join(__dirname, '../default/modules/roomPlanner/planExtensions.js'));

const NEIGHBORS = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
function neighborKeys(cx, cy) {
    return NEIGHBORS.map(([dx, dy]) => (cx + dx) + ',' + (cy + dy));
}

function makeRoom(structures) {
    return {
        name: 'W1N1',
        spawns: [{pos: new RoomPosition(25, 25, 'W1N1')}],
        constructionSites: [],
        structures: structures || [],
        memory: {},
    };
}

// Case 1: open room. Without the reservation all 8 spawn neighbors become candidates.
walls = new Set();
{
    const room = makeRoom([]);
    const cands = planExtensions.findSpawnAdjacentExtensionCandidates(room);
    const keys = new Set(cands.map(p => p.x + ',' + p.y));
    const adjacentUsed = neighborKeys(25, 25).filter(k => keys.has(k)).length;
    check(cands.length > 0, 'open room still yields spawn-adjacent candidates');
    check(adjacentUsed <= 6, 'open room keeps at least 2 spawn neighbors free (used ' + adjacentUsed + ')');
}

// Case 2: only two usable exits remain; one is occupied by an extension.
// The occupied tile is not a usable exit, so the remaining open tile must be reserved.
walls = new Set(['24,24', '25,24', '26,24', '24,26', '25,26', '26,26']);
{
    const room = makeRoom([{structureType: 'extension', pos: new RoomPosition(24, 25, 'W1N1')}]);
    const exits = planExtensions.spawnExitTiles(room, room.spawns[0].pos);
    check(exits.length === 1 && exits[0].x === 26 && exits[0].y === 25,
        'only the free open exit (26,25) is reserved');
    const cands = planExtensions.findSpawnAdjacentExtensionCandidates(room);
    const keys = new Set(cands.map(p => p.x + ',' + p.y));
    check(!keys.has('26,25'), 'reserved exit (26,25) is not used for an extension');
}

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exit(1);
}
console.log('All spawn exit reserve checks passed');
