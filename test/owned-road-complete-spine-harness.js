'use strict';

/*
 * Regression: a complete owned road spine with unchanged obstacles must report
 * needsOwnedRoadWork() === false without building the owned road fingerprint.
 * The fingerprint path calls Game.map.describeExits (via getRoadTargets), which
 * is what this harness counts. A missing packed road tile must still report
 * work, and a new obstacle must invalidate the complete plan.
 * No Screeps VM. Run: node test/owned-road-complete-spine-harness.js
 */

const assert = require('assert');
const path = require('path');
const Module = require('module');

const GEOM = path.join(__dirname, '../default/modules/roomPlanner/planGeomRoads.js');
const ROOM_NAME = 'W1N1';
const DESIRED = [[20, 30], [21, 30], [22, 30], [23, 30], [24, 30]];
const OBSTACLE_STAMP = '0x0x0L5';

let exitCalls = 0;

global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.OBSTACLE_OBJECT_TYPES = ['spawn', 'extension', 'constructedWall', 'storage', 'terminal', 'lab', 'tower'];
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.OK = 0;
global.ERR_NOT_OWNER = -1;
global.ERR_FULL = -8;
global.ERR_NO_PATH = -2;
global.ERR_INVALID_ARGS = -10;
global.INTEL = {};
global.Memory = {};
global.Game = {
    time: 1000,
    cpu: {getUsed: () => 0, tickLimit: 500, limit: 20, bucket: 10000},
    map: {
        describeExits() { exitCalls++; return {}; },
        getRoomTerrain() { return {get: () => 0}; },
        findExit() { return 0; },
    },
    rooms: {},
    creeps: {},
};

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
global.RoomPosition = RoomPosition;

const pack = (tiles) => tiles.map((t) => t[1] * 50 + t[0]);
const unpack = (nums) => nums.map((n) => ({x: n % 50, y: Math.floor(n / 50)}));
const hasRoad = (roads, x, y) => roads.some((r) => r.pos.x === x && r.pos.y === y);
const ROAD_KEYS = new Set(DESIRED.map((t) => t[0] + 'x' + t[1]));

const STUBS = {
    planDoc: {
        getPlan(room) { return room.memory.plan || null; },
        ensurePlan(room) { return room.memory.plan || null; },
        packTiles: (tiles) => tiles.map((t) => t.y * 50 + t.x),
        unpackTiles: unpack,
        getLabHub: () => ({hub: null}),
        getHub: () => ({x: 20, y: 20}),
        pushFailure() {},
        shouldKeepEconomyAnchor: () => false,
        rebuildActive: () => false,
        rebuildGate: () => ({ok: true}),
        rebuildChargeTower() {},
        FailureCodes: {},
    },
    planTemplates: {
        bunkerTemplate: [],
        labRoadTemplate: [],
        stampForRoom: () => [],
        roomLayoutMode: () => 'bunker',
    },
    planUtils: {
        setRoadsBuiltFlag(room, v) { room.memory.roadsBuiltFlag = v; },
        getRoadsBuiltFlag(room) { return !!room.memory.roadsBuiltFlag; },
        resolveSourceContainer: () => null,
        roomHasUnbuiltSourcePad: () => false,
        getPosKey: (p) => p.x + 'x' + p.y,
        isRoadSatisfied: (pos) => ROAD_KEYS.has(pos.x + 'x' + pos.y),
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
    planSiteBudget: {},
    planFlag: {isPlannerShadow: () => false},
    planLayout: {computeLayoutPending: () => false},
};

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    if (request === 'assert' || request === 'path' || request === 'module') {
        return origLoad.apply(this, arguments);
    }
    if (request.charAt(0) === '.' || path.isAbsolute(request)) {
        return origLoad.apply(this, arguments);
    }
    return {};
};

// Load while Game.time equals the boot tick, so no test starts as a cold reset.
const geom = require(GEOM);

function advance(n) {
    global.Game.time += n;
}

/** Complete owned spine: five packed tiles, all paved, no obstacles. */
function makeRoom(opts) {
    const o = opts || {};
    const roads = DESIRED.map((t) => ({pos: {x: t[0], y: t[1]}, structureType: 'road'}));
    if (o.missingIndex != null) roads.splice(o.missingIndex, 1);
    const structures = roads.slice();
    if (o.extraObstacle) structures.push(o.extraObstacle);
    return {
        name: ROOM_NAME,
        controller: {my: true, level: 5, pos: {x: 10, y: 10}},
        storage: {pos: {x: 20, y: 20}},
        spawns: [{pos: {x: 20, y: 21}}],
        hub: new RoomPosition(20, 20, ROOM_NAME),
        sources: [],
        constructionSites: [],
        structures: structures,
        roads: roads,
        labs: [],
        towers: [],
        memory: {
            roadsBuiltFlag: true,
            plan: {
                anchors: {hub: {x: 20, y: 20}},
                layers: {
                    roads: {
                        packed: pack(DESIRED),
                        rev: 1,
                        extra: {
                            complete: true,
                            obstacleSig: OBSTACLE_STAMP,
                            fingerprint: 'fp',
                            pathFailures: 0,
                            pathsAttempted: 0,
                            cleanupRev: geom.OWNED_ROAD_CLEANUP_REV,
                            planRev: geom.OWNED_ROAD_PLAN_REV,
                            computedTick: Game.time,
                        },
                    },
                },
            },
        },
        find() { return []; },
    };
}

function testCompleteSpineSkipsFingerprint() {
    advance(20);
    const room = makeRoom();
    exitCalls = 0;
    const needs = geom.needsOwnedRoadWork(room);
    assert.strictEqual(needs, false, 'complete spine with unchanged obstacles needs no road work');
    assert.strictEqual(exitCalls, 0, 'complete spine does not rebuild the owned road fingerprint');
}

function testMissingTileStillNeedsWork() {
    advance(20);
    const room = makeRoom({missingIndex: 2});
    exitCalls = 0;
    const needs = geom.needsOwnedRoadWork(room);
    assert.strictEqual(needs, true, 'a missing packed road tile still reports work so placement runs');
}

function testNewObstacleInvalidatesComplete() {
    advance(20);
    const room = makeRoom({extraObstacle: {structureType: 'constructedWall', pos: {x: 5, y: 5}}});
    const needs = geom.needsOwnedRoadWork(room);
    assert.strictEqual(needs, true, 'a new obstacle invalidates the complete plan');
}

function testCompleteCheckIsMemoPerTick() {
    advance(20);
    const room = makeRoom();
    assert.strictEqual(geom.roadPlanStillComplete(room), true, 'complete spine is complete');
    exitCalls = 0;
    geom.roadPlanStillComplete(room);
    assert.strictEqual(exitCalls, 0, 'second completion check in the same tick is memoized');
}

function main() {
    testCompleteSpineSkipsFingerprint();
    testMissingTileStillNeedsWork();
    testNewObstacleInvalidatesComplete();
    testCompleteCheckIsMemoPerTick();
    console.log('owned-road-complete-spine-harness: ok');
}

main();
