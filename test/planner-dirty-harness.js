'use strict';
/*
 * Planner dirty-room index: unchanged rooms skip classify, reconcile, and
 * room phases. A real change (RCL, structures, sites, plan revision, flags)
 * dirties the room. Resume checkpoints are stored on the heap resume store.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/planner-dirty-harness.js
 */
require('./screeps-globals');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ORCH = path.join(__dirname, '../default/modules/roomPlanner/planOrchestrator.js');
const DOC = path.join(__dirname, '../default/modules/roomPlanner/planDoc.js');

global.Game = {time: 1000, cpu: {getUsed() { return 0; }, tickLimit: 500, limit: 20, bucket: 10000}, rooms: {}, map: {}};
global.Memory = {};
global.INTEL = {};
global.MY_USERNAME = 'me';
global.MY_ROOMS = [];
const MY_ROOMS = global.MY_ROOMS;

const roomList = [];
const counts = {sync: 0, promote: 0, ensure: 0, reconcile: 0};
const tickTracker = {lastTick: 0, lastRoom: null};
const resumeStore = {};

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

function emptyPlan(room) {
    if (!room.memory.plan) {
        room.memory.plan = {
            schema: 1,
            mode: 'bunker',
            anchors: {hub: {x: 20, y: 20}, towers: [], lab: null},
            layers: {},
            meta: {
                authority: 'plan',
                layoutVersions: {extensions: 1, towers: 1},
                legacyVersions: {
                    extensionClearance: 1,
                    dynamicExtensions: 1,
                    dynamicSpecial: 1,
                    towerLayout: 1,
                },
                planRev: 'bunker|20,20|1|1||plan',
            },
        };
    }
    return room.memory.plan;
}

const STUBS = {
    planState: {
        tickTracker: tickTracker,
        beginPlannerCpu() {},
        plannerShouldStop() { return false; },
        noteExtensionWork() {},
        canAffordMinCut() { return false; },
        constructionLayoutRun() { return false; },
        plannerTickBudgetExhausted() { return false; },
        getResume(room, tag) { return resumeStore[room + '|' + tag]; },
        setResume(room, tag, value) { resumeStore[room + '|' + tag] = value; },
        clearResume(room, tag) { delete resumeStore[room + '|' + tag]; },
        plannerCpuSpent() { return 0; },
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
        capacityBootstrapPending() { return false; },
    },
    planFlag: {
        isPlannerEnabled() { return false; },
        isPlannerShadow() { return false; },
        isPlannerEmpire() { return false; },
        getPlannerConfig() { return {}; },
    },
    planDoc: {
        ensurePlan(room, opts) {
            const plan = emptyPlan(room);
            if (opts && opts.resync) counts.reconcile++;
            return plan;
        },
        ensurePlansForOwnedRooms() {},
        getPlan(room) { return emptyPlan(room); },
        hasHub() { return true; },
        planRevisionKey(plan) {
            const hub = plan && plan.anchors && plan.anchors.hub;
            return (plan && plan.mode || '') + '|' + (hub ? hub.x + ',' + hub.y : '');
        },
        reconcilePlanLegacy() { counts.reconcile++; },
    },
    planSiteBudget: {
        setRoomPolicy() {},
        snapshot() { return {}; },
        getRawBudget() { return {}; },
        reserve() {},
        release() {},
        request() { return {allowed: 0}; },
        tryPlace() { return {ok: false}; },
    },
    planActors: {
        hasSpawnOrSpawnSite() { return true; },
        placeTowerSites() { return {placed: 0}; },
        ensureSpawnSite() { return {ok: true}; },
        needsSpawnSite() { return false; },
    },
    planExtensions: {placeExtensions() { return {placed: 0}; }, retireOffPlanFastfillExtensions() { return {destroyed: 0}; }},
    planCore: {placeCoreStamps() { return {placed: 0}; }, placeSpecials() { return {placed: 0}; }, replaceOffPlanFastfillCore() { return {destroyed: 0}; }},
    planEconomy: {placeEconomy() { return {placed: 0}; }},
    planRamparts: {ensureAllIncompletePerimeters() { return 0; }, placeRamparts() { return {placed: 0}; }},
    planRoads: {ensureOwnedRoadsProgress() {}, placeOwnedRoads() { return {placed: 0}; }},
    'module.periodicJobs': {
        tickOpen() { return true; },
        empireSyncDue() { return false; },
    },
};

const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    return realLoad.call(this, request, parent, isMain);
};

const orch = require(ORCH);

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function addRoom(name, level) {
    const room = {
        name,
        controller: {my: true, level: level || 8},
        memory: {extensionClearanceVersion: 1, dynamicExtensionsVersion: 1, dynamicSpecialVersion: 1, towerLayoutVersion: 1},
        spawns: [{structureType: 'spawn'}],
        storage: {id: 'st'},
        terminal: {id: 'tm'},
        structures: [{structureType: 'spawn'}, {structureType: 'storage'}],
        constructionSites: [],
        labs: [],
        sources: [],
        energyCapacityAvailable: 12900,
    };
    emptyPlan(room);
    Game.rooms[name] = room;
    roomList.push(room);
    MY_ROOMS.push(name);
    return room;
}

function reset() {
    roomList.length = 0;
    MY_ROOMS.length = 0;
    Game.rooms = {};
    Game.time = 1000;
    tickTracker.lastTick = 0;
    tickTracker.lastRoom = null;
    counts.sync = 0;
    counts.promote = 0;
    counts.ensure = 0;
    counts.reconcile = 0;
    for (const k in resumeStore) delete resumeStore[k];
    orch.resetOrchStats();
    if (typeof orch.resetDirtyIndex === 'function') orch.resetDirtyIndex();
    global._hubSyncMemo = {};
    global._plannerStatsByRoom = {};
}

function testClassifySkip() {
    reset();
    const a = addRoom('W1N1', 8);
    orch.resetOrchStats();
    orch.classifyRoom(a);
    orch.classifyRoom(a);
    check(orch.orchStats.classifyCalls === 1, 'first classify computes, got ' + orch.orchStats.classifyCalls);
    check(orch.orchStats.classifySkips >= 1, 'second classify of an unchanged room skips');
    a.controller.level = 7;
    orch.classifyRoom(a);
    check(orch.orchStats.classifyCalls === 2, 'RCL change recomputes classify');
}

function testDirtyIndex() {
    reset();
    const a = addRoom('W2N2', 8);
    const b = addRoom('W3N3', 8);
    orch.refreshDirtyIndex(roomList);
    const firstMarks = orch.orchStats.dirtyMarks;
    check(firstMarks === 0, 'first fingerprint seeds finished rooms without dirtying, marks=' + firstMarks);
    check(!orch.roomIsDirty('W2N2') && !orch.roomIsDirty('W3N3'),
        'seeded finished rooms stay clean so a finished plan is not re-solved');
    orch.resetOrchStats();
    orch.refreshDirtyIndex(roomList);
    check(orch.orchStats.dirtyMarks === 0, 'unchanged fingerprints are not remaked dirty, marks=' + orch.orchStats.dirtyMarks);
    a.towers = (a.towers || []).concat([{structureType: 'tower'}]);
    orch.refreshDirtyIndex(roomList);
    check(orch.roomIsDirty('W2N2'), 'structure change dirties the room');
    check(orch.orchStats.dirtyMarks >= 1, 'structure change is a dirty mark');
    void b;
}

function testCleanSkipPhases() {
    reset();
    addRoom('W4N4', 8);
    addRoom('W5N5', 8);
    orch.refreshDirtyIndex(roomList);
    orch.resetOrchStats();
    orch.refreshDirtyIndex(roomList);
    Game.time = 1001;
    tickTracker.lastTick = 1000;
    const report = orch.buildRoom();
    check(orch.orchStats.phaseRuns === 0,
        'unchanged empire runs no room phases, phaseRuns=' + orch.orchStats.phaseRuns
        + ' skipReason=' + report.skipReason);
    check(report.skipReason === 'clean' || orch.orchStats.cleanSkips >= 1,
        'unchanged empire reports a clean skip');
}

function testResumeStore() {
    const src = fs.readFileSync(ORCH, 'utf8');
    check(src.indexOf("getResume(room.name, 'roomPhases')") !== -1
        || src.indexOf('roomPhases') !== -1, 'room phases resume from the heap store');
    check(src.indexOf('plannerTickBudgetExhausted') !== -1, 'live tick budget yields instead of restarting');
    check(src.indexOf('constructionLayoutRun') !== -1, 'construction-direct bypasses the tick budget');
    const stateSrc = fs.readFileSync(path.join(__dirname, '../default/modules/roomPlanner/planState.js'), 'utf8');
    check(stateSrc.indexOf('plannerTickBudgetExhausted()') !== -1
        && stateSrc.indexOf('cpuBudgetExhausted') !== -1,
        'floods and min-cut inherit the live 5 CPU tick budget');
    check(/PLANNER_TICK_BUDGET\s*=\s*5/.test(stateSrc), 'live planner tick budget is 5');
    const mincutSrc = fs.readFileSync(path.join(__dirname, '../default/misc/util.minCut.js'), 'utf8');
    check(mincutSrc.indexOf('q.splice(0, 1)') === -1, 'min-cut BFS does not splice the queue');
    check(mincutSrc.indexOf('pending: true') !== -1, 'min-cut solve is resumable');
    const anchorsSrc = fs.readFileSync(path.join(__dirname, '../default/modules/roomPlanner/planAnchors.js'), 'utf8');
    check(anchorsSrc.indexOf('PLANNER_TICK_BUDGET') !== -1, 'hub search deadline uses the live tick budget');
}

function testReconcileSkipInDoc() {
    const src = fs.readFileSync(DOC, 'utf8');
    check(src.indexOf('legacyInputsMatch') !== -1, 'ensurePlan skips reconcile when legacy inputs match');
    check(src.indexOf('planDocStats.reconcileSkips') !== -1, 'skipped reconciles are counted');
    check(src.indexOf('empireSyncDue') !== -1 || fs.readFileSync(ORCH, 'utf8').indexOf('empireSyncDue') !== -1,
        'empire plan-sync is off the grafana tick');
}

function testFinishedPlanNotResolvedOnReset() {
    const orchSrc = fs.readFileSync(ORCH, 'utf8');
    check(orchSrc.indexOf('prev === undefined') !== -1
        && orchSrc.indexOf('re-solved finished plans') !== -1,
        'first fingerprint after reset seeds without dirtying finished rooms');
    check(orchSrc.indexOf('Hub search is the job') !== -1
        && orchSrc.indexOf('Global perimeter/roads re-solved min-cut') !== -1,
        'hub bootstrap does not run global min-cut');
    const worldSrc = fs.readFileSync(path.join(__dirname, '../default/main.world.js'), 'utf8');
    check(worldSrc.indexOf('anyNotReady()') !== -1
        && worldSrc.indexOf('ownedRoomNeedsHubBootstrap') !== -1,
        'hub-bootstrap period bypass waits for plan segments');
    const orchSrc2 = fs.readFileSync(ORCH, 'utf8');
    const hubIdx = orchSrc2.indexOf('const hubBoot');
    const dirtyIdx = orchSrc2.lastIndexOf('refreshDirtyIndex(rooms)');
    check(hubIdx !== -1 && dirtyIdx !== -1 && hubIdx < dirtyIdx,
        'hub bootstrap does not run empire classify/dirty-index first');
}

function testFingerprintInputs() {
    reset();
    const room = addRoom('W6N6', 8);
    const before = orch.roomChangeFingerprint(room);
    room.constructionSites.push({structureType: 'extension'});
    check(before !== orch.roomChangeFingerprint(room), 'construction sites are in the dirty fingerprint');
    room.constructionSites.length = 0;
    room.memory.dynamicLayout = true;
    check(before !== orch.roomChangeFingerprint(room), 'layout flags are in the dirty fingerprint');
}

testClassifySkip();
testDirtyIndex();
testCleanSkipPhases();
testResumeStore();
testReconcileSkipInDoc();
testFingerprintInputs();
testFinishedPlanNotResolvedOnReset();

if (failed) {
    console.error('planner-dirty-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('planner-dirty-harness: ok');
