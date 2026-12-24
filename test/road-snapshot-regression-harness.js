'use strict';
// Regression harness for the road-snapshot removal (bug-20261222-191707244).
// Loads default/modules/roomPlanner/planRoads.js in a vm sandbox with stubbed
// requires and checks that built roads are not treated as wanted roads.
// Run: node test/road-snapshot-regression-harness.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PLAN_ROADS_SRC = path.join(__dirname, '..', 'default', 'modules', 'roomPlanner', 'planRoads.js');

let failed = 0;
let passed = 0;

function check(cond, msg) {
    if (cond) {
        passed++;
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeRoomObj(name, opts) {
    const o = opts || {};
    return {
        name,
        memory: o.memory || {},
        roads: o.roads || [],
        structures: o.structures || [],
        constructionSites: o.constructionSites || [],
        labs: [],
        spawns: [],
        sources: [],
        controller: null,
    };
}

function loadPlanRoads(opts) {
    const o = opts || {};
    const requireLog = [];
    const stubs = {
        planDoc: {
            getPlan: () => o.plan || null,
            shouldKeepEconomyAnchor: () => false,
            rebuildActive: () => false,
            rebuildGate: () => ({ok: true}),
            rebuildChargeTower: () => {},
        },
        planSiteBudget: {},
        planFlag: {isPlannerShadow: () => false},
        planLayout: {computeLayoutPending: () => false},
        planGeomRoads: {
            ...(o.geom || {}),
        },
        planUtils: {
            setRoadsBuiltFlag: () => {},
            getPosKey: (p) => p.x + 'x' + p.y,
            canPlaceRoadInRoom: () => true,
            tryCreateConstructionSite: () => 0,
            listVisibleOwnedRooms: () => [],
            invalidateRoomConstructionSiteCache: () => {},
        },
        planAccess: {},
        planRoadsStub: {},
    };
    const sandbox = {
        console: {log() {}, error() {}},
        Game: {time: 1000, rooms: {}, cpu: {getUsed: () => 1, tickLimit: 500}},
        Memory: {},
        module: {exports: {}},
        INTEL: {},
        OK: 0,
        STRUCTURE_ROAD: 'road',
        STRUCTURE_LAB: 'lab',
        STRUCTURE_EXTENSION: 'extension',
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_WALL: 'wall',
        STRUCTURE_CONTAINER: 'container',
        STRUCTURE_SPAWN: 'spawn',
        STRUCTURE_STORAGE: 'storage',
        STRUCTURE_TERMINAL: 'terminal',
        STRUCTURE_TOWER: 'tower',
        STRUCTURE_FACTORY: 'factory',
        STRUCTURE_POWER_SPAWN: 'powerSpawn',
        LOOK_STRUCTURES: 'structures',
        LOOK_CONSTRUCTION_SITES: 'constructionSites',
        FIND_MY_STRUCTURES: 1,
        FIND_STRUCTURES: 2,
        FIND_MY_CONSTRUCTION_SITES: 3,
        log: {a() {}, d() {}, i() {}, e() {}},
        _: {flatten: (a) => [].concat(...a)},
    };
    sandbox.global = sandbox;
    sandbox.require = function (name) {
        requireLog.push(name);
        if (!(name in stubs)) throw new Error('require not stubbed: ' + name);
        return stubs[name];
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(PLAN_ROADS_SRC, 'utf8'), sandbox, {filename: PLAN_ROADS_SRC});
    return {api: sandbox.module ? sandbox.module.exports : null, sandbox, requireLog};
}

// The snapshot must not make a road "wanted": keepLiveRoadsInPacked returns the
// packed list unchanged, even when built roads exist in the snapshot.
function testKeepLiveRoadsDoesNotAddSnapshotTiles() {
    const ctx = loadPlanRoads();
    const sb = ctx.sandbox;
    const room = makeRoomObj('E49S21', {
        memory: {liveRoadSnapshot: ['10,10', '11,10']},
    });
    sb.Game.rooms.E49S21 = room;
    const packed = [5 + 5 * 50];
    const out = ctx.api.keepLiveRoadsInPacked(room, packed);
    check(out.length === 1 && out[0] === 255,
        'keepLiveRoadsInPacked does not add snapshot tiles, got ' + JSON.stringify(out));
    check(out !== packed, 'keepLiveRoadsInPacked returns a copy of the packed list');
}

function testKeepLiveRoadsEmptyInput() {
    const ctx = loadPlanRoads();
    const room = makeRoomObj('E49S21');
    const out = ctx.api.keepLiveRoadsInPacked(room, null);
    check(Array.isArray(out) && out.length === 0, 'keepLiveRoadsInPacked handles null packed');
}

// The one-time migration runs for every owned room, not only late claims:
// a room with an old snapshot and an old ROAD_SNAP_REV is purged.
function testPurgeRunsForOlderRooms() {
    const plan = {
        schema: 1,
        mode: 'bunker',
        anchors: {hub: null, towers: [], lab: null},
        layers: {roads: {packed: [255, 300], rev: 0, access: null, extra: {fingerprint: 'x'}}},
        meta: {},
    };
    const ctx = loadPlanRoads({plan});
    const sb = ctx.sandbox;
    const room = makeRoomObj('E49S21', {
        memory: {
            liveRoadSnapshot: ['5,5'],
            stats: {levelInfo: {'1': 1000}},
        },
    });
    room.memory.plan = plan;
    room.controller = {my: true, level: 3};
    sb.Game.rooms.E49S21 = room;
    // snapReady must be true for the purge to run; planStore gate is stubbed out.
    const purged = ctx.api.purgeInheritedRoadSnapshot(room);
    check(purged === true, 'purge runs for an owned room with an old snapshot rev');
    check(room.memory.liveRoadSnapshot.length === 0, 'purge clears the snapshot list');
    check(room.memory.roadSnapRev === 2, 'purge stamps the new snapshot rev');
    check(plan.layers.roads.extra.fingerprint === undefined, 'purge drops the fingerprint to force a replan');
}

// Off-plan road in the snapshot is pruned and does not come back after a replan:
// mayRemoveBuilt allows the removal once the snapshot keep is gone.
function testOffPlanSnapshotRoadIsRemovable() {
    const ctx = loadPlanRoads();
    const sb = ctx.sandbox;
    const room = makeRoomObj('E49S21', {memory: {liveRoadSnapshot: ['20,20']}});
    room._builtKeep = null;
    sb.Game.rooms.E49S21 = room;
    const road = {structureType: 'road', pos: {x: 20, y: 20, roomName: 'E49S21'}};
    const allowed = ctx.api.mayRemoveBuilt(room, road, 'off-plan');
    check(allowed === true, 'an off-plan snapshot road may be removed');
}

// TODO: E49S21 terrain fixture. The desired-set check (no redundant parallel
// lane or loop outside stamp, walkway and widening tiles) and the source,
// controller, storage and exit connectivity checks need a real terrain dump.
// Add test/fixtures/E49S21-terrain.json and extend this harness.

testKeepLiveRoadsDoesNotAddSnapshotTiles();
testKeepLiveRoadsEmptyInput();
testPurgeRunsForOlderRooms();
testOffPlanSnapshotRoadIsRemovable();

if (failed) {
    console.error(`road-snapshot-regression-harness: ${failed} failed, ${passed} passed`);
    process.exitCode = 1;
} else {
    console.log(`road-snapshot-regression-harness: ${passed} passed`);
}
