'use strict';
/*
 * Incremental remote spawn refresh: unchanged assigned remotes skip ingest,
 * claim, probe, and eligible scans. Discovery is a small batch. Failed probes
 * are cached. Queue is walked once per refresh.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/remote-refresh-incremental-harness.js
 */
require('./screeps-globals');
const assert = require('assert');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');

global.Game = {
    time: 1000,
    cpu: {getUsed: () => 0, tickLimit: 500, bucket: 10000, limit: 20},
    rooms: {},
    creeps: {},
    map: {
        getRoomLinearDistance() { return 1; },
        findRoute() { return []; },
        getRoomStatus() { return {status: 'normal'}; },
        describeExits() { return {}; },
    },
    getObjectById() { return null; },
};
global.Memory = {rooms: {}};
global.INTEL = {};
global.ROOM_REMOTE_TARGETS = {};
global.CREEP_QUEUES = {};
global.MY_ROOMS = ['W1N1'];
global.MY_ROOM_SET = new Set(global.MY_ROOMS);
global.FRIENDLIES = [];
global.MY_USERNAME = 'me';
global.REMOTE_DISTANCE_MAX = 110;
global.CREEP_LIFE_TIME = 1500;
function ScreepsStub() {}
['Creep', 'Room', 'RoomPosition', 'Structure', 'Source', 'Mineral', 'Flag'].forEach((n) => {
    if (global[n] == null) global[n] = ScreepsStub;
});
global.Creep.prototype = global.Creep.prototype || {};
global.log = global.log || {a() {}, e() {}, w() {}, d() {}, i() {}};
global.roomStatus = function () { return 'normal'; };
global.isSourceKeeperRoomName = function () { return false; };
global.isSectorCenterRoomName = function () { return false; };
const INTEL = global.INTEL;
const ROOM_REMOTE_TARGETS = global.ROOM_REMOTE_TARGETS;
const CREEP_QUEUES = global.CREEP_QUEUES;

const STUBS = {
    'tools.profiler': {registerFN() {}, registerClass() {}, registerObject() {}},
    pathRoute: {
        getRoute() { return null; },
        nativeFindRoute() { return []; },
    },
    spawnQueue: {
        queueCreepIfNeeded() {},
        queueCreep() {},
        clearOpQueueRole() {},
        clearRoomRoleQueue() {},
    },
    spawnCounts: {
        getCreepCount() { return 0; },
        creepExpiringSoon() { return false; },
        haulerCarryCapacity() { return 0; },
        getColonyRemoteCreepScan() { return null; },
    },
    spawnFlow: {getFlowContext() { return {spareIncome: 0, flowHealthy: true}; }, usableEnergyState() { return 2; }},
    bodyHelpers: {
        routeHasBuiltRoads() { return true; },
        remoteSourcePadBuilt() { return true; },
        remoteHaulerMinCarry() { return 4; },
        remoteHaulerBodyCarry() { return 4; },
        haulerExpiringSoon() { return false; },
        roomNeedsSpawnReboot() { return false; },
        roomInSpawnRecovery() { return false; },
        roomSpawnStarved() { return false; },
        recoverySpawnEnergy() { return 0; },
        starveSpawnBudget() { return 0; },
        maxBodyNonMoveParts() { return 50; },
        isColonyEarlyRush() { return false; },
    },
    planGeomRoads: {remoteBuildersNeeded() { return 0; }, colonyNeedsRoadWork() { return false; }},
    'module.lowPower': {isOn() { return false; }},
    'module.colonyProfile': {isFunnelRoom() { return false; }, empireHasRcl8Terminal() { return false; }},
    remoteBudget: {netHeld() { return false; }, dropUnchosen() {}},
    remoteCpu: {maybeDropOne() {}},
    remoteEstimate: {invalidate() {}},
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    return origLoad.call(this, request, parent, isMain);
};

const remoteMining = require(path.join(ROOT, 'default/modules/spawning/remoteMining.js'));
const spawnRemote = require(path.join(ROOT, 'default/modules/spawning/spawnRemote.js'));
const spawnState = require(path.join(ROOT, 'default/modules/spawning/spawnState.js'));
const jobs = require(path.join(ROOT, 'default/modules/module.periodicJobs.js'));

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function fakeRoom(name) {
    const room = {
        name,
        level: 7,
        memory: {},
        controller: {my: true, level: 7},
        sources: [],
        storage: null,
        terminal: null,
        labs: [],
        spawns: [{}],
        hostileCreeps: [],
    };
    global.Game.rooms[name] = room;
    global.Memory.rooms[name] = room.memory;
    return room;
}

function assignedRemote(colony, remote, sources) {
    INTEL[remote] = {
        name: remote,
        sources: sources.length,
        owner: undefined,
        threatLevel: 0,
        remoteSourceData: sources.map((id) => ({source: id, colony: colony, score: 32})),
        miningRoutes: {
            [colony]: {route: [colony, remote], routeLen: 1, estimateScore: 32, tick: Game.time, safe: true},
        },
        remoteRoom: [colony],
    };
    if (!ROOM_REMOTE_TARGETS[colony]) ROOM_REMOTE_TARGETS[colony] = [];
    for (let i = 0; i < sources.length; i++) {
        ROOM_REMOTE_TARGETS[colony].push({room: remote, source: sources[i], score: 32});
    }
}

function testSignatureStable() {
    assignedRemote('W1N1', 'W1N2', ['s1', 's2']);
    const a = remoteMining.remoteRefreshSignature('W1N1', 'W1N2');
    const b = remoteMining.remoteRefreshSignature('W1N1', 'W1N2');
    check(a === b && a.length > 0, 'signature is stable for unchanged intel');
    INTEL.W1N2.threatLevel = 3;
    const c = remoteMining.remoteRefreshSignature('W1N1', 'W1N2');
    check(a !== c, 'signature changes when threat changes');
    INTEL.W1N2.threatLevel = 0;
}

function testClaimSkipsStrip() {
    remoteMining.resetRefreshStats();
    const colony = fakeRoom('W2N2');
    global.MY_ROOMS = ['W2N2', 'W3N3'];
    fakeRoom('W3N3');
    assignedRemote('W2N2', 'W2N3', ['srcA']);
    ROOM_REMOTE_TARGETS.W3N3 = [];
    remoteMining.claimRemoteForColony('W2N2', 'W2N3');
    const firstStrips = remoteMining.refreshStats.stripCalls;
    remoteMining.claimRemoteForColony('W2N2', 'W2N3');
    check(remoteMining.refreshStats.claimSkipped >= 1, 'second claim skips strip when already owned');
    check(remoteMining.refreshStats.stripCalls === firstStrips, 'strip is not repeated for an unchanged owner');
    void colony;
}

function testProbeFailCache() {
    remoteMining.resetRefreshStats();
    remoteMining.resetProbeFail();
    Game.time = 2000;
    INTEL.W8N8 = {name: 'W8N8', cached: 2000, lastObservation: 2000};
    const a = remoteMining.probeMiningRoute('W1N1', 'W8N8', {allowLive: true});
    check(a === null, 'failed live probe returns null');
    const fails = remoteMining.refreshStats.probeFails;
    check(fails >= 1, 'failed probe is recorded');
    const live = remoteMining.refreshStats.probeLive;
    const b = remoteMining.probeMiningRoute('W1N1', 'W8N8', {allowLive: true});
    check(b === null, 'cached failure still returns null');
    check(remoteMining.refreshStats.probeFailHits >= 1, 'cached failure is hit');
    check(remoteMining.refreshStats.probeLive === live, 'cached failure does not live-search again');
}

function testDiscoveryBatch() {
    const colony = fakeRoom('W4N4');
    ROOM_REMOTE_TARGETS.W4N4 = [
        {room: 'W4N5', source: 'x', score: 32},
        {room: 'W4N6', source: 'y', score: 32},
    ];
    assignedRemote('W4N4', 'W4N5', ['x']);
    assignedRemote('W4N4', 'W4N6', ['y']);
    const unowned = new Set();
    for (let i = 0; i < 20; i++) {
        const name = 'E' + i + 'N0';
        unowned.add(name);
        INTEL[name] = {name, sources: 2, owner: undefined, cached: Game.time};
    }
    global.getIntelIndexes = () => ({unownedSources: unowned, activeRemotes: new Set()});
    remoteMining.resetRefreshStats();
    const batch = remoteMining.getCandidateRemotesForProbe(colony, {discoveryBatch: 2});
    const assigned = batch.filter((n) => n === 'W4N5' || n === 'W4N6');
    check(assigned.length === 2, 'assigned remotes always included');
    const extra = batch.filter((n) => n !== 'W4N5' && n !== 'W4N6');
    check(extra.length === 2, 'discovery batch is 2, got ' + extra.length);
    const eligible = remoteMining.refreshStats.eligibleCalls;
    check(eligible < 20, 'eligible is not run for every unowned room plus assigned, got ' + eligible);
    delete global.getIntelIndexes;
}

function testRefreshSkipUnchanged() {
    jobs._resetForTest();
    spawnRemote.resetRefreshHeap();
    spawnRemote.resetRefreshWorkStats();
    remoteMining.resetRefreshStats();
    Game.time = 4; // open tick (not 6/7/13)
    const colony = fakeRoom('W5N5');
    global.MY_ROOMS = ['W5N5'];
    ROOM_REMOTE_TARGETS.W5N5 = [];
    CREEP_QUEUES.W5N5 = {};
    Game.creeps = {};
    for (let i = 0; i < 8; i++) {
        const r = 'W5N' + (6 + i);
        assignedRemote('W5N5', r, ['src' + i]);
        Game.creeps['h' + i] = {
            my: true,
            name: 'h' + i,
            memory: {colony: 'W5N5', role: 'remoteHarvester', destination: r, assignment: 'src' + i},
        };
    }
    spawnState.remoteRoomTargets['W5N5'] = [];
    const paper = ROOM_REMOTE_TARGETS.W5N5.slice();
    spawnRemote.refreshRemoteRoomTargets(colony);
    const firstIngest = spawnRemote.refreshWorkStats.ingestCalls;
    const firstEvals = spawnRemote.refreshWorkStats.fullEvals;
    const firstQueues = spawnRemote.refreshWorkStats.queueWalks;
    check(firstIngest >= 1, 'first refresh ingests assigned remotes, got ' + firstIngest);
    check(firstEvals >= 1, 'first refresh fully evaluates remotes');
    check(firstQueues === 1, 'queue is walked once per refresh, got ' + firstQueues);

    ROOM_REMOTE_TARGETS.W5N5 = paper.slice();
    spawnRemote.resetRefreshWorkStats();
    remoteMining.resetRefreshStats();
    Game.time = 8;
    spawnRemote.refreshRemoteRoomTargets(colony);
    check(spawnRemote.refreshWorkStats.signatureSkips >= 8,
        'second refresh skips unchanged assigned remotes, skips=' + spawnRemote.refreshWorkStats.signatureSkips);
    check(spawnRemote.refreshWorkStats.fullEvals <= spawnRemote.DISCOVERY_BATCH,
        'second refresh only fully evaluates the discovery batch, evals=' + spawnRemote.refreshWorkStats.fullEvals);
    check(spawnRemote.refreshWorkStats.ingestCalls <= spawnRemote.DISCOVERY_BATCH,
        'second refresh does not re-ingest assigned remotes, ingest=' + spawnRemote.refreshWorkStats.ingestCalls);
    check(firstIngest > spawnRemote.refreshWorkStats.ingestCalls,
        'second refresh ingests fewer rooms than the first');
}

function testReservedTickSkipped() {
    spawnRemote.resetRefreshHeap();
    spawnRemote.resetRefreshWorkStats();
    const colony = fakeRoom('W9N9');
    ROOM_REMOTE_TARGETS.W9N9 = [{room: 'W9N8', source: 'z', score: 32}];
    assignedRemote('W9N9', 'W9N8', ['z']);
    Game.time = 13;
    spawnRemote.refreshRemoteRoomTargets(colony);
    check(spawnRemote.refreshWorkStats.indexBuilds === 0, 'refresh does not run on grafana tick 13');
    Game.time = 6;
    spawnRemote.refreshRemoteRoomTargets(colony);
    check(spawnRemote.refreshWorkStats.indexBuilds === 0, 'refresh does not run on energy snapshot');
}

function testRefreshTickCap() {
    check(spawnRemote.REFRESH_CPU_CAP === 3, 'steady rq.rf cap is 3');
    check(spawnRemote.REFRESH_COLD_CPU_CAP === 5, 'cold rq.rf cap is 5');
    check(spawnRemote.REFRESH_CYCLE_CAP === 15, 'rq.rf complete refresh target is 15');
    jobs._resetForTest();
    spawnRemote.resetRefreshHeap();
    spawnRemote.resetRefreshWorkStats();
    remoteMining.resetRefreshStats();
    Game.time = 4;
    const colony = fakeRoom('W7N7');
    global.MY_ROOMS = ['W7N7'];
    ROOM_REMOTE_TARGETS.W7N7 = [];
    CREEP_QUEUES.W7N7 = {};
    Game.creeps = {};
    spawnState.remoteRoomTargets['W7N7'] = [];
    for (let i = 0; i < 12; i++) {
        assignedRemote('W7N7', 'W7N' + (8 + i), ['s' + i]);
    }
    Game.cpu.getUsed = () => spawnRemote.refreshWorkStats.fullEvals * 1.6
        + spawnRemote.refreshWorkStats.candidateLoops * 0.2;
    spawnRemote.refreshRemoteRoomTargets(colony);
    const coldWork = spawnRemote.refreshWorkStats.fullEvals * 1.6
        + spawnRemote.refreshWorkStats.candidateLoops * 0.2;
    check(coldWork <= spawnRemote.REFRESH_COLD_CPU_CAP + 2,
        'cold rq.rf tick stays near the 5 CPU cap, work=' + coldWork);
    check(spawnRemote.refreshWorkStats.fullEvals < 12,
        'cold rq.rf does not evaluate every remote in one tick, evals=' + spawnRemote.refreshWorkStats.fullEvals);
    check(spawnRemote.refreshWorkStats.fullEvals >= 1, 'cold rq.rf evaluates at least one remote');

    Game.time = 8;
    jobs._resetForTest();
    const evalsBefore = spawnRemote.refreshWorkStats.fullEvals;
    const loopsBefore = spawnRemote.refreshWorkStats.candidateLoops;
    Game.cpu.getUsed = () => (spawnRemote.refreshWorkStats.fullEvals - evalsBefore) * 1.6
        + (spawnRemote.refreshWorkStats.candidateLoops - loopsBefore) * 0.2;
    spawnRemote.refreshRemoteRoomTargets(colony);
    const steadyWork = (spawnRemote.refreshWorkStats.fullEvals - evalsBefore) * 1.6
        + (spawnRemote.refreshWorkStats.candidateLoops - loopsBefore) * 0.2;
    check(steadyWork <= spawnRemote.REFRESH_CPU_CAP + 2,
        'steady rq.rf tick stays near the 3 CPU cap, work=' + steadyWork);
    Game.cpu.getUsed = () => 0;
}

testSignatureStable();
testClaimSkipsStrip();
testProbeFailCache();
testDiscoveryBatch();
testRefreshSkipUnchanged();
testReservedTickSkipped();
testRefreshTickCap();

if (failed) {
    console.error('remote-refresh-incremental-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('remote-refresh-incremental-harness: ok');
