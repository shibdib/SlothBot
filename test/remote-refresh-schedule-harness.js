'use strict';
/*
 * Remote refresh stagger and the shared tick schedule must both be true
 * before a colony starts a periodic refresh. A stagger tick that is not a
 * remote phase latches due and starts on that colony's next remote tick.
 * Colonies hash onto different leftover remote phases so they do not funnel.
 *
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/remote-refresh-schedule-harness.js
 */
require('./screeps-globals');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');

global.Game = {
    time: 0,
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
global.REMOTE_REFRESH_STAGGER = 150;
global.CREEP_LIFE_TIME = 1500;
function ScreepsStub() {}
['Creep', 'Room', 'RoomPosition', 'Structure', 'Source', 'Mineral', 'Flag'].forEach((n) => {
    if (global[n] == null) global[n] = ScreepsStub;
});
global.Creep.prototype = global.Creep.prototype || {};
global.log = global.log || {a() {}, e() {}, w() {}, d() {}, i() {}};

const STUBS = {
    'tools.profiler': {registerFN(fn) { return fn; }, registerClass() {}, registerObject() {}},
    pathRoute: {getRoute() { return null; }, nativeFindRoute() { return []; }},
    spawnQueue: {queueCreepIfNeeded() {}, queueCreep() {}, clearOpQueueRole() {}, clearRoomRoleQueue() {}},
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

const ts = require('module.tickSchedule');
const jobs = require('module.periodicJobs');
const spawnState = require('spawnState');
const spawnRemote = require(path.join(ROOT, 'default/modules/spawning/spawnRemote.js'));
const remoteMining = require(path.join(ROOT, 'default/modules/spawning/remoteMining.js'));

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

jobs._resetForTest();
spawnRemote.resetRefreshHeap();
ts._resetForTest();

const s = ts.resolve();
check(s.remotePhases.length >= 4, 'several leftover phases are remote ticks, got ' + s.remotePhases.length);
check(s.remotePhases.indexOf(s.snapPhase) === -1, 'remote phases do not include ledger snap');
check(s.remotePhases.indexOf(s.grafanaPhase) === -1, 'remote phases do not include grafana');
check(s.plannerPhases.every((p) => s.remotePhases.indexOf(p) === -1), 'remote phases do not include planner');

const INTERVAL = spawnState.REMOTE_INTERVAL;
const names = ['W1N1', 'W2N2', 'W3N3', 'W4N4', 'W5N5', 'W8N8', 'E1N1', 'E2S2'];
const hits = Object.create(null);
for (let i = 0; i < names.length; i++) {
    for (let t = 0; t < 20; t++) {
        if (ts.isRemoteFor(names[i], t, undefined, INTERVAL)) {
            hits[names[i]] = t;
            break;
        }
    }
    check(hits[names[i]] != null, names[i] + ' has a remote tick');
}
const distinct = new Set(Object.keys(hits).map((n) => hits[n]));
check(distinct.size >= 2, 'colonies spread across remote ticks, got ' + [...distinct].join(','));

{
    spawnRemote.resetRefreshHeap();
    jobs._resetForTest();
    const roomName = 'W1N1';
    const stagger = ((roomName.charCodeAt(1) || 0) + (roomName.charCodeAt(4) || 0)) % 150;
    let staggerTick = null;
    for (let t = 300; t < 600; t++) {
        if (t % 150 === stagger && !ts.isRemoteFor(roomName, t, undefined, INTERVAL) && jobs.tickOpen(t)) {
            staggerTick = t;
            break;
        }
    }
    check(staggerTick != null, 'found a stagger tick that is not this colony\'s remote phase');
    Game.time = staggerTick;
    check(remoteMining.refreshStaggerDue(roomName, false) === true, 'stagger due at t=' + staggerTick);
    spawnRemote.markRemoteRefreshDue(roomName);
    check(spawnRemote.remoteRefreshShouldRun(roomName, false) === true, 'stagger latches a pending refresh');
    check(spawnRemote.remoteRefreshTickOk(roomName) === false,
        'pending refresh does not start on the stagger tick itself, t=' + staggerTick);

    let startTick = null;
    for (let t = staggerTick + 1; t < staggerTick + 40; t++) {
        Game.time = t;
        if (spawnRemote.remoteRefreshTickOk(roomName)) {
            startTick = t;
            break;
        }
    }
    check(startTick != null, 'pending refresh starts on a later remote tick');
    check(ts.isRemoteFor(roomName, startTick, undefined, INTERVAL),
        'start tick is this colony\'s remote phase, t=' + startTick);
    check(startTick - staggerTick < 20, 'start is within one 20-tick cycle of stagger, wait=' + (startTick - staggerTick));
}

{
    spawnRemote.resetRefreshHeap();
    jobs._resetForTest();
    ts._resetForTest();
    const STAGGER = 150;
    const within = STAGGER + ts.PERIOD;
    const colonies = [];
    for (let x = 1; x <= 8; x++) {
        const dirs = ['N1', 'N2', 'S1', 'S2', 'N8'];
        for (let d = 0; d < dirs.length; d++) colonies.push('W' + x + dirs[d]);
    }
    const tickMap = {};
    const started = Object.create(null);
    for (let t = 0; t < within; t++) {
        Game.time = t;
        for (let i = 0; i < colonies.length; i++) {
            const name = colonies[i];
            if (started[name] != null) continue;
            if (!spawnState.throttleDue(tickMap, name, INTERVAL)) continue;
            tickMap[name] = t;
            if (remoteMining.refreshStaggerPassed(name, -1, t, false)) {
                spawnRemote.markRemoteRefreshDue(name);
            }
            if (spawnRemote.remoteRefreshShouldRun(name, false) && spawnRemote.remoteRefreshTickOk(name)) {
                started[name] = t;
            }
        }
    }
    const missed = colonies.filter((n) => started[n] == null);
    check(missed.length === 0,
        'every colony refreshes within ' + within + ' ticks under stagger, missed ' + missed.join(','));
    const phases = new Set(Object.keys(started).map((n) => started[n] % 20));
    check(phases.size >= 2, 'refresh starts spread across leftover phases, got ' + [...phases].join(','));
}

{
    spawnRemote.resetRefreshHeap();
    jobs._resetForTest();
    Game.time = 13;
    check(spawnRemote.remoteRefreshShouldRun('W2N2', true) === true, 'force marks refresh due');
    check(spawnRemote.remoteRefreshTickOk('W2N2') === false, 'grafana tick does not start a forced refresh');
}

if (failed) {
    console.error('remote-refresh-schedule-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('remote-refresh-schedule-harness: PASS');
process.exit(0);
