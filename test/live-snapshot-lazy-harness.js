'use strict';
/*
 * Live keep-list snapshots (roads / towers / structures) are taken for the
 * room the planner visits, not for every owned room on the same tick.
 * Rooms that already have a snapshot are not recaptured. No Screeps VM.
 * Run: node test/live-snapshot-lazy-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

const ORCH = path.join(__dirname, '../default/modules/roomPlanner/planOrchestrator.js');

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_EXTENSION = 'extension';
global.OK = 0;
global.MY_USERNAME = 'me';
global.Game = {time: 1000, cpu: {getUsed() { return 0; }}, rooms: {}, map: {}};
global.Memory = {};
global.INTEL = {};

const roomList = [];
const counts = {roads: 0, towers: 0, structWalks: {}};
const tickTracker = {lastTick: 0, lastRoom: null};
const roadRooms = [];
const towerRooms = [];

const STUBS = {
    planState: {
        tickTracker: tickTracker,
        beginPlannerCpu() {},
        endPlannerCpu() {},
        enterPlannerUnit() {},
        plannerTickBudgetExhausted() { return false; },
        constructionLayoutRun() { return false; },
        noteDeferred() {},
        deferralCount() { return 0; },
        getResume() {},
        setResume() {},
        clearResume() {},
        plannerShouldStop() { return false; },
        noteExtensionWork() {},
        canAffordMinCut() { return false; },
    },
    bodyHelpers: {isColonyEarlyRush() { return false; }},
    planUtils: {listVisibleOwnedRooms() { return roomList.slice(); }},
    planLayout: {computeLayoutPending() { return 0; }},
    planAnchors: {
        syncAnchorsToPlan() {},
        maybePromoteUnfitStampToDynamic() { return false; },
        ensureCoreHub() { return {ok: true, hub: {x: 20, y: 20}, existed: true, source: 'existing'}; },
        ensureTowerHubs() { return {ok: true, hubs: []}; },
        ensureLabHub() { return {ok: false}; },
        inspectAnchors() { return {}; },
        rememberLiveTowers(room) {
            counts.towers++;
            towerRooms.push(room.name);
            if (room.memory && !room.memory.liveTowerSnapshot) room.memory.liveTowerSnapshot = ['20,20'];
        },
        planLabsAfterSeal() { return {ok: false}; },
        getTowerDeficit() { return 0; },
        processTowerLayoutResetQueue() { return null; },
    },
    planGeomRoads: {needsOwnedRoadWork() { return false; }},
    planGeomExtensions: {
        getExtensionDeficit() { return 0; },
        wantsPlannedSpecials() { return false; },
        DYNAMIC_ACCESS_REPAIR_INTERVAL: 100,
    },
    planFlag: {
        isPlannerEnabled() { return false; },
        isPlannerShadow() { return false; },
        isPlannerEmpire() { return false; },
        getPlannerConfig() { return {}; },
    },
    planDoc: {
        ensurePlan() { return null; },
        ensurePlansForOwnedRooms() {},
        getPlan(room) { return room.memory.plan || null; },
        hasHub(room) {
            return !!(room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.hub);
        },
    },
    planSiteBudget: {
        setRoomPolicy() {},
        getRawBudget() { return {}; },
        snapshot() { return {}; },
        reserve() {},
        release() {},
        request() { return {allowed: 0}; },
        tryPlace() { return {ok: false}; },
    },
    planActors: {
        needsSpawnSite() { return false; },
        hasSpawnOrSpawnSite(room) { return !!(room.spawns && room.spawns.length); },
        placeTowerSites() { return {placed: 0}; },
        ensureSpawnSite() { return {ok: false}; },
    },
    planExtensions: {placeExtensions() { return {placed: 0}; }},
    planCore: {
        placeCoreStamps() { return {placed: 0}; },
        placeSpecials() { return {placed: 0}; },
    },
    planEconomy: {
        placeEconomy() { return {placed: 0}; },
        placeLabs() {},
    },
    planRamparts: {
        ensureAllIncompletePerimeters() {},
        placeRamparts() { return {placed: 0}; },
        consumePerimeterDirty() {},
        recalculateRampartsForRoom() { return {}; },
    },
    planRoads: {
        rememberLiveRoads(room) {
            counts.roads++;
            roadRooms.push(room.name);
            if (room.memory && !room.memory.liveRoadSnapshot) room.memory.liveRoadSnapshot = ['1,1'];
        },
        ensureOwnedRoadsProgress() {},
        placeOwnedRoads() { return {placed: 0}; },
        mayRemoveBuilt() { return false; },
    },
    planStore: {anyNotReady() { return false; }, noteSkip() {}},
    snapStore: {anyNotReady() { return false; }, ready() { return true; }},
    planCleanup: {roomHygiene() { return {}; }},
    planGeomRamparts: {
        roomAllowsBunkerPerimeter() { return false; },
        hasPerimeterSpots() { return false; },
        perimeterFailIsCurrent() { return false; },
        getPerimeterSpots() { return []; },
    },
};

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    if (request === 'assert' || request === 'fs' || request === 'path' || request === 'module') {
        return origLoad.apply(this, arguments);
    }
    if (request.charAt(0) === '.' || path.isAbsolute(request)) {
        return origLoad.apply(this, arguments);
    }
    return {};
};

const orch = require(ORCH);

function reset() {
    roomList.length = 0;
    roadRooms.length = 0;
    towerRooms.length = 0;
    for (const k in global.Game.rooms) delete global.Game.rooms[k];
    global.Memory = {};
    global._hubSyncMemo = {};
    global.Game.time = 1000;
    tickTracker.lastTick = 0;
    tickTracker.lastRoom = null;
    counts.roads = 0;
    counts.towers = 0;
    counts.structWalks = {};
}

function addRoom(name, opts) {
    const o = opts || {};
    const mem = {
        plan: {mode: 'bunker', anchors: {hub: {x: 20, y: 20}}, meta: {authority: 'plan'}},
    };
    if (o.roads) mem.liveRoadSnapshot = o.roads;
    if (o.towers) mem.liveTowerSnapshot = o.towers;
    if (o.structs) mem.liveStructSnapshot = o.structs;
    if (o.exts) mem.liveExtSnapshot = o.exts;
    const room = {
        name: name,
        controller: {my: true, level: 8, pos: {x: 10, y: 10}},
        memory: mem,
        constructionSites: [],
        spawns: [{}],
        storage: {id: 's'},
        terminal: {id: 't'},
        towers: [{pos: {x: 20, y: 20}}],
        labs: [],
        sources: [],
        extensions: [],
        hostileCreeps: [],
        find() { return []; },
        get structures() {
            counts.structWalks[name] = (counts.structWalks[name] || 0) + 1;
            return o.structureList || [];
        },
    };
    roomList.push(room);
    global.Game.rooms[name] = room;
    return room;
}

function visit(room) {
    global.Memory.plannerForceRoom = room.name;
    const report = orch.buildRoom();
    global.Game.time++;
    return report;
}

function testExistingSnapshotsSkipped() {
    reset();
    const a = addRoom('W1N1', {roads: ['1,1'], towers: ['20,20'], structs: ['spawn@25,25'], exts: []});
    const b = addRoom('W1N2', {roads: ['2,2'], towers: ['21,21'], structs: ['spawn@26,26'], exts: []});
    const c = addRoom('W1N3', {roads: ['3,3'], towers: ['22,22'], structs: ['spawn@27,27'], exts: []});
    visit(a);
    assert.strictEqual(counts.roads, 0, 'existing road snapshots are not recaptured');
    assert.strictEqual(counts.towers, 0, 'existing tower snapshots are not recaptured');
    assert.strictEqual(counts.structWalks.W1N2, undefined, 'unplanned room does not walk structures');
    assert.strictEqual(counts.structWalks.W1N3, undefined, 'second unplanned room does not walk structures');
    assert.deepStrictEqual(a.memory.liveRoadSnapshot, ['1,1'], 'planned room road snapshot unchanged');
    assert.deepStrictEqual(b.memory.liveRoadSnapshot, ['2,2'], 'unplanned room road snapshot unchanged');
    assert.deepStrictEqual(a.memory.liveStructSnapshot, ['spawn@25,25'], 'planned room struct snapshot unchanged');
    assert.deepStrictEqual(c.memory.liveStructSnapshot, ['spawn@27,27'], 'unplanned room struct snapshot unchanged');
}

function testMissingCapturesVisitedRoomOnly() {
    reset();
    const a = addRoom('W2N1', {structureList: [
        {pos: {x: 5, y: 5}, structureType: 'spawn', owner: {username: 'me'}},
        {pos: {x: 6, y: 6}, structureType: 'extension', owner: {username: 'me'}},
        {pos: {x: 7, y: 7}, structureType: 'road', owner: {username: 'me'}},
    ]});
    const b = addRoom('W2N2');
    const c = addRoom('W2N3');
    visit(a);
    assert.strictEqual(counts.roads, 1, 'missing road snapshot captured once');
    assert.deepStrictEqual(roadRooms, ['W2N1'], 'only the visited room captures roads');
    assert.strictEqual(counts.towers, 1, 'missing tower snapshot captured once');
    assert.deepStrictEqual(towerRooms, ['W2N1'], 'only the visited room captures towers');
    assert.ok(counts.structWalks.W2N1 >= 1, 'visited room walks structures to capture the keep list');
    assert.strictEqual(counts.structWalks.W2N2, undefined, 'unvisited room does not walk structures');
    assert.strictEqual(counts.structWalks.W2N3, undefined, 'second unvisited room does not walk structures');
    assert.deepStrictEqual(a.memory.liveStructSnapshot, ['spawn@5,5', 'extension@6,6'], 'spawn and extension kept, road omitted');
    assert.deepStrictEqual(a.memory.liveExtSnapshot, ['6,6'], 'extension keys stored');
    assert.strictEqual(b.memory.liveRoadSnapshot, undefined, 'unvisited room still has no road snapshot');
    assert.strictEqual(c.memory.liveTowerSnapshot, undefined, 'unvisited room still has no tower snapshot');
}

function testSecondVisitOfCapturedRoomIsFree() {
    reset();
    const a = addRoom('W3N1');
    addRoom('W3N2');
    visit(a);
    const roadsAfterFirst = counts.roads;
    const towersAfterFirst = counts.towers;
    const snap = a.memory.liveStructSnapshot && a.memory.liveStructSnapshot.slice();
    visit(a);
    assert.strictEqual(counts.roads, roadsAfterFirst, 'second visit does not recapture roads');
    assert.strictEqual(counts.towers, towersAfterFirst, 'second visit does not recapture towers');
    assert.deepStrictEqual(a.memory.liveStructSnapshot, snap, 'second visit does not rewrite the struct snapshot');
}

function testSameKeepListAsBefore() {
    reset();
    const hostile = {pos: {x: 8, y: 8}, structureType: 'tower', owner: {username: 'enemy'}};
    const mine = {pos: {x: 9, y: 9}, structureType: 'storage', owner: {username: 'me'}};
    const road = {pos: {x: 1, y: 1}, structureType: 'road'};
    const a = addRoom('W4N1', {structureList: [hostile, mine, road]});
    visit(a);
    assert.deepStrictEqual(a.memory.liveStructSnapshot, ['storage@9,9'],
        'hostile structures and roads stay out of the keep list');
}

testExistingSnapshotsSkipped();
testMissingCapturesVisitedRoomOnly();
testSecondVisitOfCapturedRoomIsFree();
testSameKeepListAsBefore();
console.log('live-snapshot-lazy-harness: ok');
