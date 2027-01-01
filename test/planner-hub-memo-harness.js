'use strict';

/*
 * Planner hub memo: the HUB phase skips syncAnchorsToPlan and
 * maybePromoteUnfitStampToDynamic when the room fingerprint is unchanged
 * (heap memo, 1500-tick ceiling). Roads and construction sites are not
 * fingerprint inputs. The hubExtensionValidateTick cooldown and
 * the ensureCoreHub branch still run every visit, and a room without a hub
 * is never memoized. Hub search results are heap-cached by layout.
 * No Screeps VM. Run: node test/planner-hub-memo-harness.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ORCH = path.join(__dirname, '../default/modules/roomPlanner/planOrchestrator.js');
const ANCHORS_SRC = path.join(__dirname, '../default/modules/roomPlanner/planAnchors.js');

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_ROAD = 'road';
global.OK = 0;
global.Game = {time: 1000, cpu: {getUsed() { return 0; }}, rooms: {}, map: {}};
global.Memory = {};
global.INTEL = {};
global.MY_USERNAME = 'me';

const roomList = [];
const counts = {sync: 0, promote: 0, ensure: 0};
const tickTracker = {lastTick: 0, lastRoom: null};

const anchorsStub = {
    syncAnchorsToPlan() { counts.sync++; return null; },
    maybePromoteUnfitStampToDynamic() { counts.promote++; return false; },
    ensureCoreHub() {
        counts.ensure++;
        return {ok: true, hub: {x: 20, y: 20}, existed: true, source: 'existing'};
    },
    ensureTowerHubs() { return {ok: true, hubs: []}; },
    ensureLabHub() { return {ok: false}; },
    inspectAnchors() { return {}; },
    rememberLiveTowers() {},
    planLabsAfterSeal() { return {ok: false}; },
    getTowerDeficit() { return 0; },
    processTowerLayoutResetQueue() { return null; },
};

const resumeStore = new Map();
let deferrals = 0;

const STUBS = {
    planState: {
        tickTracker: tickTracker,
        beginPlannerCpu() {},
        endPlannerCpu() {},
        enterPlannerUnit() {},
        plannerTickBudgetExhausted() { return false; },
        constructionLayoutRun() { return false; },
        noteDeferred() { deferrals++; },
        deferralCount() { return deferrals; },
        getResume(room, tag) { return resumeStore.get(room + ':' + tag); },
        setResume(room, tag, value) { resumeStore.set(room + ':' + tag, value); },
        clearResume(room, tag) { resumeStore.delete(room + ':' + tag); },
        plannerShouldStop() { return false; },
        noteExtensionWork() {},
        canAffordMinCut() { return false; },
    },
    bodyHelpers: {isColonyEarlyRush() { return false; }},
    planUtils: {listVisibleOwnedRooms() { return roomList.slice(); }},
    planLayout: {computeLayoutPending() { return 0; }},
    planAnchors: anchorsStub,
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
        rememberLiveRoads() {},
        ensureOwnedRoadsProgress() {},
        placeOwnedRoads() { return {placed: 0}; },
        mayRemoveBuilt() { return false; },
    },
    planStore: {anyNotReady() { return false; }, noteSkip() {}},
    snapStore: {anyNotReady() { return false; }, ready() { return false; }},
    planCleanup: {roomHygiene() { return {}; }},
    planGeomRamparts: {
        roomAllowsBunkerPerimeter() { return false; },
        hasPerimeterSpots() { return false; },
        perimeterFailIsCurrent() { return false; },
        getPerimeterSpots() { return []; },
    },
};

// Any bare module name the orchestrator requires lazily resolves to a stub
// (or {}), so the orchestrator loads without the real planner tree.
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

function advance(n) {
    global.Game.time += n;
}

function reset() {
    roomList.length = 0;
    for (const k in global.Game.rooms) delete global.Game.rooms[k];
    global.Memory = {};
    global._hubSyncMemo = {};
    resumeStore.clear();
    global.Game.time = 1000;
    tickTracker.lastTick = 0;
    tickTracker.lastRoom = null;
    counts.sync = 0;
    counts.promote = 0;
    counts.ensure = 0;
}

function addRoom(name, level, opts) {
    const o = opts || {};
    const hasHub = o.hub !== false;
    const plan = {
        mode: 'bunker',
        anchors: hasHub ? {hub: {x: 20, y: 20}} : {},
        meta: {authority: 'plan'},
    };
    const room = {
        name: name,
        controller: {my: true, level: level, pos: {x: 10, y: 10}},
        memory: {plan: plan},
        structures: [],
        constructionSites: [],
        spawns: [{}],
        storage: null,
        terminal: null,
        towers: [],
        labs: [],
        sources: [],
        extensions: [],
        hostileCreeps: [],
        find() { return []; },
    };
    roomList.push(room);
    return room;
}

/** One planner turn for this room (forced pin keeps the selection deterministic). */
function visit(room) {
    global.Memory.plannerForceRoom = room.name;
    global.Game.rooms[room.name] = room;
    const report = orch.buildRoom();
    advance(1);
    return report;
}

function testFirstVisitSyncs() {
    reset();
    const room = addRoom('W1N1', 5);
    const report = visit(room);
    assert.strictEqual(counts.sync, 1, 'first visit syncs the anchors');
    assert.strictEqual(counts.promote, 1, 'first visit runs the stamp promotion check');
    assert.strictEqual(counts.ensure, 1, 'first visit calls ensureCoreHub (no cooldown yet)');
    assert.ok(report.hubEnsure && report.hubEnsure.ok === true, 'hubEnsure is filled');
}

function testUnchangedSkipsSync() {
    reset();
    const room = addRoom('W1N2', 5);
    const first = visit(room);
    const second = visit(room);
    assert.strictEqual(counts.sync, 1, 'unchanged second visit does not resync');
    assert.strictEqual(counts.promote, 1, 'unchanged second visit does not re-run promotion');
    assert.strictEqual(counts.ensure, 2, 'ensureCoreHub still runs every visit without a cooldown');
    assert.deepStrictEqual(Object.keys(second.hubEnsure).sort(),
        Object.keys(first.hubEnsure).sort(), 'same hubEnsure shape on the memo path');
    assert.strictEqual(second.hubEnsure.ok, first.hubEnsure.ok, 'same hubEnsure result');
}

function testCooldownStillHonoured() {
    reset();
    const room = addRoom('W1N3', 5);
    visit(room);
    visit(room);
    const until = global.Game.time + 500;
    room.memory.hubExtensionValidateTick = until;
    const report = visit(room);
    assert.strictEqual(counts.sync, 1, 'memo hit stays a memo hit under cooldown');
    assert.strictEqual(counts.ensure, 2, 'cooldown suppresses ensureCoreHub');
    assert.strictEqual(report.hubEnsure.source, 'cooldown', 'cooldown branch reported');
    assert.strictEqual(report.hubEnsure.validateCooldownUntil, until, 'cooldown end is passed through');
}

function assertForcesSync(label, mutate) {
    reset();
    const room = addRoom('W2N2', 5);
    visit(room);
    visit(room);
    assert.strictEqual(counts.sync, 1, label + ': baseline is one sync');
    mutate(room);
    visit(room);
    assert.strictEqual(counts.sync, 2, label + ' forces a sync');
}

function testFingerprintInputsForceSync() {
    assertForcesSync('controller level', function (r) { r.controller.level = 6; });
    assertForcesSync('spawn count', function (r) { r.spawns.push({structureType: 'spawn'}); });
    assertForcesSync('dynamicLayout flag', function (r) { r.memory.dynamicLayout = true; });
    assertForcesSync('legacy bunkerHub', function (r) { r.memory.bunkerHub = {x: 21, y: 20}; });
    assertForcesSync('plan revision (mode)', function (r) { r.memory.plan.mode = 'dynamic'; });
    assertForcesSync('plan hub anchor', function (r) { r.memory.plan.anchors.hub = {x: 22, y: 21}; });
}

function testRoadsDoNotForceSync() {
    reset();
    const room = addRoom('W3N3', 5);
    visit(room);
    visit(room);
    assert.strictEqual(counts.sync, 1, 'baseline is one sync');
    room.structures.push({structureType: 'road'});
    room.constructionSites.push({structureType: 'road'});
    visit(room);
    assert.strictEqual(counts.sync, 1, 'roads and sites do not invalidate the hub memo');
}

function testCeilingForcesSync() {
    reset();
    const room = addRoom('W1N4', 5);
    visit(room);
    assert.strictEqual(counts.sync, 1, 'first visit syncs');
    advance(1498);
    visit(room);
    assert.strictEqual(counts.sync, 1, 'memo age 1499 is still inside the window');
    visit(room);
    assert.strictEqual(counts.sync, 2, 'memo age 1500 hits the ceiling and resyncs');
}

function testNoHubAlwaysEnsures() {
    reset();
    const room = addRoom('W1N5', 4, {hub: false});
    for (let i = 0; i < 3; i++) visit(room);
    assert.strictEqual(counts.ensure, 3, 'room without a hub calls ensureCoreHub every visit');
    assert.strictEqual(counts.sync, 0, 'no-hub rooms never reach the memo path');
    assert.strictEqual(counts.promote, 0, 'no-hub rooms never run promotion');
    assert.strictEqual(global._hubSyncMemo['W1N5'], undefined, 'no memo stored for a room without a hub');
}

function testRoomsKeepSeparateFingerprints() {
    reset();
    const a = addRoom('W4N4', 5);
    const b = addRoom('W5N5', 6);
    visit(a);
    visit(b);
    assert.strictEqual(counts.sync, 2, 'each room syncs once on its first visit');
    visit(a);
    assert.strictEqual(counts.sync, 2, 'room A memo survives a room B visit');
    b.controller.level = 7;
    visit(b);
    assert.strictEqual(counts.sync, 3, 'room B change resyncs only room B');
    visit(a);
    assert.strictEqual(counts.sync, 3, 'room A still memoized after room B changed');
    assert.deepStrictEqual(Object.keys(global._hubSyncMemo).sort(), ['W4N4', 'W5N5'],
        'one memo entry per room');
}

function testFingerprintDiffersOnDynamicLayout() {
    reset();
    const room = addRoom('W6N6', 5);
    const before = orch.hubMemoFingerprint(room);
    room.memory.dynamicLayout = true;
    const after = orch.hubMemoFingerprint(room);
    assert.notStrictEqual(before, after, 'dynamicLayout is part of the fingerprint');
}

function testHubSearchIsCached() {
    const src = fs.readFileSync(ANCHORS_SRC, 'utf8');
    assert.ok(src.indexOf('function hubSearchStore') !== -1, 'hub search results live on the heap');
    assert.ok(src.indexOf('global._hubSearchCache') !== -1, 'hub search cache is heap-only');
    const searchAt = src.indexOf('function searchDynamicHub');
    const searchFn = searchAt >= 0 ? src.slice(searchAt, searchAt + 1600) : '';
    assert.ok(searchFn.indexOf('cacheKey') !== -1 && searchFn.indexOf('hubSearchStore') !== -1,
        'searchDynamicHub returns a cached tile on a later visit');
}

function functionBody(src, name) {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + ' exists in planAnchors.js');
    const end = src.indexOf('\n}\n', start);
    assert.ok(end > start, name + ' has a closing brace');
    return src.slice(start, end);
}

function memoryFieldsRead(body) {
    const out = new Set();
    const re = /memory\.(\w+)/g;
    let m = re.exec(body);
    while (m !== null) {
        out.add(m[1]);
        m = re.exec(body);
    }
    return out;
}

function testFingerprintCoversAnchorMemory() {
    const src = fs.readFileSync(ANCHORS_SRC, 'utf8');
    const names = ['syncAnchorsToPlan', 'maybePromoteUnfitStampToDynamic', 'commitCoreHub'];
    const fields = new Set();
    for (let i = 0; i < names.length; i++) {
        memoryFieldsRead(functionBody(src, names[i])).forEach(function (f) { fields.add(f); });
    }
    assert.ok(fields.has('dynamicLayout'), 'planAnchors touches room.memory.dynamicLayout');
    assert.ok(fields.has('bunkerHub'), 'planAnchors touches room.memory.bunkerHub (legacy fallback)');
    fields.forEach(function (f) {
        assert.ok(orch.HUB_MEMO_MEMORY_FIELDS.indexOf(f) !== -1,
            'fingerprint covers room.memory.' + f);
    });
}

function testResumeSkipsOnlyCompletedRoomPhases() {
    reset();
    const room = addRoom('W7N7', 5);
    const ramparts = STUBS.planRamparts;
    const originalPlace = ramparts.placeRamparts;
    const originalEnsure = ramparts.ensureAllIncompletePerimeters;
    let places = 0;
    let globals = 0;
    ramparts.placeRamparts = function () {
        places++;
        if (places === 1) STUBS.planState.noteDeferred();
        return {placed: 0};
    };
    ramparts.ensureAllIncompletePerimeters = function () { globals++; };
    visit(room);
    visit(room);
    assert.strictEqual(counts.ensure, 1, 'completed hub phase is not redone on resume');
    assert.strictEqual(places, 2, 'the deferred phase runs again');
    assert.strictEqual(globals, 2, 'global phases are not skipped by the room resume map');
    visit(room);
    assert.strictEqual(counts.ensure, 2, 'a finished pass forgets its completed phases');
    ramparts.placeRamparts = originalPlace;
    ramparts.ensureAllIncompletePerimeters = originalEnsure;
}

function main() {
    testResumeSkipsOnlyCompletedRoomPhases();
    testFirstVisitSyncs();
    testUnchangedSkipsSync();
    testCooldownStillHonoured();
    testFingerprintInputsForceSync();
    testRoadsDoNotForceSync();
    testCeilingForcesSync();
    testNoHubAlwaysEnsures();
    testRoomsKeepSeparateFingerprints();
    testFingerprintDiffersOnDynamicLayout();
    testHubSearchIsCached();
    testFingerprintCoversAnchorMemory();
    console.log('planner-hub-memo-harness: ok');
}

main();
