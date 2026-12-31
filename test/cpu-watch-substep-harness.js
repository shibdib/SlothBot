'use strict';
/*
 * Harness for the seg33 sub-step instrumentation.
 * Loads the real cpuWatch + role files into one vm sandbox (fake Game/Memory,
 * stubbed requires) and checks:
 *   (a) flag off: already-computed phase spent is kept, and a synthetic spike
 *       line carries the top 3 tags for a room whose calls were all < 6
 *   (b) flag off: no extra getUsed around deliverResource / upgrader / harvester
 *   (c) armed: finer labels reach the packed [SP] and [TO] lines, window expires
 *   (d) role routing and noteHot thresholds are unchanged
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILES = {
    watch: path.join(ROOT, 'default', 'modules', 'module.cpuWatch.js'),
    hauler: path.join(ROOT, 'default', 'roles', 'role.remoteHauler.js'),
    harvester: path.join(ROOT, 'default', 'roles', 'role.remoteHarvester.js'),
    upgrader: path.join(ROOT, 'default', 'roles', 'role.upgrader.js'),
    grafana: path.join(ROOT, 'default', 'modules', 'module.grafana.js'),
};

let passed = 0;
let failed = 0;

function assert(cond, msg) {
    if (cond) {
        passed++;
    } else {
        failed++;
        console.error('FAIL: ' + msg);
    }
}

const reports = [];
const hot = [];

const GAME = {
    time: 1000,
    getCalls: 0,
    cpu: {
        used: 0,
        limit: 20,
        tickLimit: 500,
        bucket: 10000,
        getUsed() {
            GAME.getCalls++;
            return GAME.cpu.used;
        },
    },
};

const sandbox = {
    Game: GAME,
    Memory: {},
    console: {log() {}, error() {}},
    WORK: 'work', MOVE: 'move', CARRY: 'carry', RESOURCE_ENERGY: 'energy',
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4,
    BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
    TERRAIN_MASK_WALL: 1,
    ICONS: {haul2: ''},
    INTEL: {},
    ticksSinceLastGlobalReset: () => 99,
};
sandbox.global = sandbox;
vm.createContext(sandbox);

function makeRequire() {
    const overrides = {
        'tools.profiler': {registerClass() {}},
        'module.segmentManager': {
            reportLog(tag, msg) {
                reports.push({tag: tag, msg: msg});
            },
        },
        pathRoute: {
            travelRouteHops() {
                GAME.cpu.used += 4;
            },
        },
        pathPathCache: {
            tryFixedHaul() {
                return false;
            },
        },
    };
    const loose = () => new Proxy({}, {
        get: (t, k) => (typeof k === 'symbol' || k === 'then') ? undefined : function () {},
    });
    return name => overrides[name] || loose();
}

function loadModule(file) {
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInContext('(function (require, module, exports) {' + src + '\n})', sandbox, {filename: file});
    const mod = {exports: {}};
    wrapper(makeRequire(), mod, mod.exports);
    return mod.exports;
}

function lastReport(tag) {
    for (let i = reports.length - 1; i >= 0; i--) {
        if (reports[i].tag === tag) return reports[i].msg;
    }
    return '';
}

function nextTick() {
    GAME.time += 1;
    GAME.cpu.used = 0;
}

// Simulates a global reset of the cpuWatch heap. `delete sandbox.prop` does not remove a
// property the module set through the vm context global, so overwrite it on both sides.
function resetHeap() {
    vm.runInContext('globalThis._cpuWatchHeap = undefined', sandbox);
    sandbox._cpuWatchHeap = undefined;
}

function idleTicks(W, n) {
    for (let i = 0; i < n; i++) {
        nextTick();
        W.startTick();
        GAME.cpu.used = 5;
        W.endTick();
    }
}

function clearCooldown() {
    if (sandbox.Memory.cpuWatch) sandbox.Memory.cpuWatch.lastNotify = 0;
}

function makeHauler(H, room, used) {
    const h = Object.create(H.prototype);
    h.room = {name: room};
    h.memory = {colony: 'E1S1'};
    h.store = {getUsedCapacity: () => used || 0};
    h.creep = {store: h.store, memory: h.memory, pos: {isExit: () => false}, isFull: false};
    h.combatFlee = () => false;
    h.housekeeping = () => false;
    return h;
}

function makeHarvester(Harv, room) {
    const h = Object.create(Harv.prototype);
    h.room = {name: room};
    h.combatFlee = () => false;
    h.suspendedRemote = () => false;
    h.stationaryHarvest = () => false;
    h.housekeeping = () => false;
    return h;
}

function makeUpgrader(U, room) {
    const u = Object.create(U.prototype);
    u.creep = {memory: {other: {}}, hasActiveBodyparts: () => true};
    u.room = {name: room, _upgraderPadExpects: false};
    u.link = undefined;
    u.container = undefined;
    u.housekeeping = () => false;
    return u;
}

// (a) Flag off: sub-threshold phase values are kept and reach the spike line.
function testSpikeLineKeepsSubThresholdTags(W, H, Harv) {
    assert(W.fineOn() === false, '(a) flag starts off');
    reports.length = 0;
    hot.length = 0;
    nextTick();
    W.startTick();

    const pk = makeHauler(H, 'E48S22');
    pk.findResource = () => {
        GAME.cpu.used += 4;
    };
    pk.performRoleActions();

    const dl = makeHauler(H, 'E48S22', 100);
    dl.deliverResource = () => {
        GAME.cpu.used += 3;
    };
    dl.performRoleActions();

    const hv = makeHarvester(Harv, 'E48S22');
    hv.harvestSource = () => {
        GAME.cpu.used += 2;
    };
    hv.performRoleActions();

    const fl = makeHauler(H, 'E48S22');
    fl.combatFlee = () => {
        GAME.cpu.used += 1;
        return true;
    };
    fl.performRoleActions();

    W.noteRoleCpu('upgrader', 3, 'E41S29');

    assert(hot.length === 0, '(a) nothing under 6 reached noteHot, got ' + hot.length);

    GAME.cpu.used = 200;
    W.endTick();
    const line = lastReport('SP');
    assert(line.length > 0, '(a) a [SP] line was reported');
    assert(line.indexOf('ss E48S22:rh.pk:4,rh.dl:3,rm.hv:2') >= 0,
        '(a) top 3 tags for the room, got "' + line + '"');
    assert(line.indexOf('rh.fl') < 0, '(a) only the top 3 tags are listed');
    assert(line.indexOf('E41S29:up:3') >= 0, '(a) upgrader role total is kept for its room');
    assert(line.length <= 950, '(a) line stays inside EMAIL_LIMIT, len ' + line.length);

    nextTick();
    assert(W.subSummary() === '', '(a) sub bag does not leak into the next tick');
    W.noteSubStep('x', 'E1', 0.5);
    assert(W.subSummary() === '', '(a) tiny totals produce no ss segment');
    W.noteSubStep('x', 'E1', 0);
    W.noteSubStep('x', 'E1', -1);
    assert(W.subSummary() === '', '(a) non-positive spent is ignored');
}

// (b) Flag off: no extra getUsed around harvester, upgrader, or deliverResource.
function testFlagOffNoExtraGetUsed(W, H, Harv, U) {
    nextTick();
    assert(W.fineOn() === false, '(b) flag is off');

    const hv = makeHarvester(Harv, 'E44S23');
    hv.harvestSource = () => {
        GAME.cpu.used += 3;
    };
    let c = GAME.getCalls;
    for (let i = 0; i < 3; i++) hv.performRoleActions();
    assert(GAME.getCalls - c === 6, '(b) harvester: only the 2 existing getUsed per call, got ' + (GAME.getCalls - c));

    const hp = makeHauler(H, 'E44S23');
    hp.findResource = () => {
        GAME.cpu.used += 1;
    };
    c = GAME.getCalls;
    hp.performRoleActions();
    assert(GAME.getCalls - c === 2, '(b) hauler wrapper: only the 2 existing getUsed per call');

    const u = makeUpgrader(U, 'E41S29');
    const seen = [];
    u.mobileUpgrading = () => {
        seen.push('mob');
        GAME.cpu.used += 5;
    };
    u.stationaryUpgrading = () => seen.push('stat');
    u.retireForPadRebuild = () => seen.push('ret');
    c = GAME.getCalls;
    u.performRoleActions();
    assert(GAME.getCalls - c === 0, '(b) upgrader: zero getUsed with flag off');
    assert(seen.join() === 'mob', '(b) upgrader routes to mobile with no pad');

    const empty = makeHauler(H, 'E44S23', 0);
    c = GAME.getCalls;
    H.prototype.deliverResource.call(empty);
    assert(GAME.getCalls - c === 0, '(b) deliverResource empty path: zero getUsed');

    const away = makeHauler(H, 'E44S23', 100);
    c = GAME.getCalls;
    H.prototype.deliverResource.call(away);
    assert(GAME.getCalls - c === 0, '(b) deliverResource travel path: zero getUsed with flag off');
}

// (c) Armed: finer labels show up in the packed lines; the window expires.
function testArmedFineLabels(W, H, U) {
    idleTicks(W, 5);
    reports.length = 0;
    nextTick();
    W.startTick();
    W.armFineSample();
    assert(W.fineOn() === true, '(c) flag on right after arm');

    const u = makeUpgrader(U, 'E41S29');
    u.mobileUpgrading = () => {
        GAME.cpu.used += 5;
    };
    let c = GAME.getCalls;
    u.performRoleActions();
    assert(GAME.getCalls - c === 3, '(c) armed upgrader: create + hk mark + final mark, got ' + (GAME.getCalls - c));

    const away = makeHauler(H, 'E44S23', 100);
    c = GAME.getCalls;
    H.prototype.deliverResource.call(away);
    assert(GAME.getCalls - c === 2, '(c) armed deliverResource travel path: create + move mark, got ' + (GAME.getCalls - c));

    const fine = W.fineSummary();
    assert(fine === 'fn E41S29:up.mob:5,E44S23:rh.dl.move:4', '(c) fine labels this tick, got "' + fine + '"');

    // Follow-up tick is not a spike: the sample is stashed for the next line.
    GAME.cpu.used = 5;
    W.endTick();
    assert(sandbox.Memory.cpuWatch.prevFine === fine, '(c) fine sample stashed on a non-spike tick');

    nextTick();
    W.startTick();
    clearCooldown();
    GAME.cpu.used = 200;
    W.endTick();
    const line = lastReport('SP');
    assert(line.indexOf('fn E41S29:up.mob:5,E44S23:rh.dl.move:4') >= 0,
        '(c) stashed fine labels appear in the [SP] line, got "' + line + '"');
    assert(line.length <= 950, '(c) line inside EMAIL_LIMIT');
    assert(sandbox.Memory.cpuWatch.prevFine === undefined, '(c) stash consumed by the line');

    idleTicks(W, 5);
    assert(W.fineOn() === false, '(c) fine window expires');
    assert(W.fineSampler('E41S29') === null, '(c) expired: fineSampler returns null');
}

// (c) Timeout line carries the previous completed tick's ss and fn.
function testTimeoutLine(W, H, U) {
    idleTicks(W, 5);
    reports.length = 0;
    nextTick();
    W.startTick();
    W.armFineSample();
    const u = makeUpgrader(U, 'E41S29');
    u.mobileUpgrading = () => {
        GAME.cpu.used += 5;
    };
    u.performRoleActions();
    const pk = makeHauler(H, 'E48S22');
    pk.findResource = () => {
        GAME.cpu.used += 4;
    };
    pk.performRoleActions();
    GAME.cpu.used = 5;
    W.endTick();

    // Six ticks pass with no endTick: the tick timed out.
    GAME.time += 6;
    GAME.cpu.used = 0;
    clearCooldown();
    W.startTick();
    const line = lastReport('TO');
    assert(line.length > 0, '(c) [TO] line reported');
    assert(line.indexOf('ss E48S22:rh.pk:4') >= 0, '(c) [TO] carries prev tick ss, got "' + line + '"');
    assert(line.indexOf('fn E41S29:up.mob:5') >= 0, '(c) [TO] carries stashed fine labels, got "' + line + '"');
    assert(W.fineOn() === true, '(c) timeout arms the fine window');
    assert(sandbox.Memory.cpuWatch.pendingPrevSub === undefined, '(c) pending sub cleared after report');
    GAME.cpu.used = 5;
    W.endTick();
}

// (d) Routing and noteHot thresholds are unchanged.
function testRoutingAndThresholds(W, H, Harv, U) {
    idleTicks(W, 5);
    hot.length = 0;
    nextTick();
    W.startTick();

    const seen = [];
    const withLink = makeUpgrader(U, 'E41S29');
    withLink.link = {};
    withLink.stationaryUpgrading = () => seen.push('stat');
    withLink.mobileUpgrading = () => seen.push('mob');
    withLink.performRoleActions();

    const padless = makeUpgrader(U, 'E41S29');
    padless.room._upgraderPadExpects = true;
    padless.retireForPadRebuild = () => seen.push('ret');
    padless.performRoleActions();

    const noMove = makeUpgrader(U, 'E41S29');
    noMove.creep.hasActiveBodyparts = () => false;
    noMove.creep.recycleCreep = () => seen.push('rec');
    noMove.performRoleActions();

    const busy = makeUpgrader(U, 'E41S29');
    busy.housekeeping = () => true;
    busy.mobileUpgrading = () => seen.push('BAD');
    busy.performRoleActions();
    assert(seen.join() === 'stat,ret,rec', '(d) upgrader routing, got ' + seen.join());

    const hs = makeHarvester(Harv, 'E44S23');
    hs.stationaryHarvest = () => true;
    let harvested = false;
    hs.harvestSource = () => {
        harvested = true;
    };
    hs.performRoleActions();
    assert(harvested === false, '(d) harvester: stationary branch skips harvestSource');

    const hq = makeHarvester(Harv, 'E44S23');
    let fled = false;
    hq.combatFlee = () => {
        fled = true;
        return true;
    };
    hq.suspendedRemote = () => {
        throw new Error('suspendedRemote must not run after combatFlee');
    };
    hq.performRoleActions();
    assert(fled, '(d) harvester: combatFlee short-circuits the chain');

    const find = makeHauler(H, 'E48S22');
    let found = 0;
    find.findResource = () => {
        found++;
        GAME.cpu.used += 8;
        return true;
    };
    find.performRoleActions();
    assert(found === 1, '(d) hauler: idle creep routes to findResource');
    assert(hot.some(e => e.tag === 'rh.pk' && e.room === 'E48S22' && e.spent === 8),
        '(d) hauler: spent >= 6 still reaches noteHot');

    hot.length = 0;
    const small = makeHauler(H, 'E48S22');
    small.findResource = () => {
        GAME.cpu.used += 5;
    };
    small.performRoleActions();
    assert(hot.length === 0, '(d) hauler: spent 5 does not reach noteHot');

    const carry = makeHauler(H, 'E48S22', 100);
    let delivered = 0;
    let looked = 0;
    carry.deliverResource = () => {
        delivered++;
    };
    carry.findResource = () => {
        looked++;
    };
    carry.performRoleActions();
    assert(delivered === 1 && looked === 0, '(d) hauler: loaded creep routes to deliverResource');

    const op = makeHauler(H, 'E48S22');
    op.memory.operation = 'raid';
    let duty = 0;
    op.specialDuty = () => {
        duty++;
    };
    op.performRoleActions();
    assert(duty === 1, '(d) hauler: operation creep routes to specialDuty');

    GAME.cpu.used = 5;
    W.endTick();
}

// Loose sanity bound only; the real metric is the getUsed counts above.
function testOverheadSanity(W) {
    nextTick();
    W.startTick();
    const t = process.hrtime.bigint();
    for (let i = 0; i < 2000; i++) W.noteSubStep('rh.pk', 'E' + (i % 20), 0.5);
    W.subSummary();
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    assert(ms < 100, 'bookkeeping for 2000 notes stays cheap, took ' + ms.toFixed(2) + 'ms');
    GAME.cpu.used = 5;
    W.endTick();
}

// Completed-tick record (grafana's input): stamped with Game.time, cross-room tag sums,
// nested sub-steps kept out of tags, the grafana write carried into its tick, and a spike
// ring that ignores the notify cooldown and survives a heap reset.
function testCompletedRecord(W) {
    idleTicks(W, 3);
    nextTick();
    W.startTick();
    W.noteHot('rq.rf', 'E1N1', 40);
    W.noteHot('rq.rf', 'E2N2', 36);
    W.noteSubStep('rq.rf.sub', 'E1N1', 30);
    GAME.cpu.used = 42;
    W.mark('planner');
    GAME.cpu.used = 60;
    W.noteWriteCpu(20);
    W.endTick();

    const rec = W.completedSince(GAME.time - 1).pop();
    assert(rec && rec.t === GAME.time, '(e) record stamped with Game.time');
    assert(rec && rec.cpu === 60, '(e) completed cpu is the endTick reading, got ' + (rec && rec.cpu));
    assert(rec && rec.tags['rq.rf'] && rec.tags['rq.rf'].s === 76 && rec.tags['rq.rf'].n === 2,
        '(e) two rooms summed per tag, got ' + JSON.stringify(rec && rec.tags));
    assert(rec && rec.tags['rq.rf.sub'] === undefined, '(e) sub-step is not a tag');
    assert(rec && rec.mods.planner === 42, '(e) module phase kept, got ' + (rec && rec.mods.planner));
    assert(rec && rec.tags['grafana.write'] && rec.tags['grafana.write'].s === 20,
        '(e) grafana write carried into its tick');

    // The notify cooldown is active. A moderate single-job spike must still be kept.
    nextTick();
    W.startTick();
    sandbox.Memory.cpuWatch.lastNotify = GAME.time;
    W.noteHot('pf', 'E1N1', 20);
    GAME.cpu.used = 25;
    W.endTick();
    const top = W.spikeRing()[W.spikeRing().length - 1];
    assert(top && top.t === GAME.time && top.top === 'pf' && top.v === 20,
        '(e) moderate spike kept under cooldown, got ' + JSON.stringify(top));

    // A global reset drops the heap. The spike ring lives in Memory and survives it.
    resetHeap();
    assert(W.spikeRing().length >= 2, '(e) spike ring survives a heap reset');
    assert(W.completedSince(0).length === 0, '(e) completed ring resets with the heap');
    sandbox.Memory.cpuWatch.lastNotify = 0;
    GAME.cpu.used = 5;
}

function loadGrafanaForTest(W) {
    const file = FILES.grafana;
    const src = fs.readFileSync(file, 'utf8');
    const num = function (v) { const n = Number(v); return isFinite(n) ? n : 0; };
    const round1 = function (v) { return Math.round((Number(v) || 0) * 10) / 10; };
    const stubs = {
        'tools.profiler': {registerFN: function () {}},
        'module.energyTracker': {snapshot: function () { return {last: null}; }},
        'hcReadiness': {getEmpireReadiness: function () { return {}; }},
        'hcState': {OPERATION_LIMIT: 2, SIEGE_LIMIT: 1, ALLOW_NEW_OPS: true},
        'cpuPhases': {phaseDeltas: function () { return {deltas: {}}; }, unlabeled: function () { return 0; }, topKeysBySize: function () { return []; }},
        'module.memoryPersist': {statsPhase: function () { return 0; }},
        'remoteCpu': {},
        'remoteBudget': {},
        'module.cpuWatch': W,
        'termState': {usedTerminals: {}, ledger: {plannedTransfers: []}},
        'module.grafanaConstants': {
            ROLE_CODE: {}, MAX_SEGMENT: 100000, HEADROOM: 50, COLLECT_CPU_CAP: 50,
            MAX_REMOTES: 100, TRANSFER_LOG_MAX: 200, TRANSFER_LOG_BYTES: 100000,
            BOOK_CAP: 20, HEAP_MB: 1048576, SPAWN_IDLE_TICKS: 100, PIXEL_HOUR: 3600,
            DOWNGRADE_WARN: 1000, SAFE_MODE_DURATION: 20000, EV_ATTACK: 1, EV_DESTROYED: 2,
            PHASE_SKIP: {}, PHASE_RENAME: {}, MODULE_NAMES: [], COLONY_CPU: [],
            GRAFANA_DISABLE_TICKS: 1000, POST_RESET_DEFAULT: 100,
            INFO_FIELDS: [], DIAG_FIELDS: [], EMPIRE_ENERGY_FIELDS: [],
        },
        'module.grafanaUtil': {
            num: num, round1: round1,
            round4: function (v) { return Math.round((Number(v) || 0) * 10000) / 10000; },
            keyName: function (s) { return String(s); },
            memG: function () {
                if (!sandbox.Memory._grafana) sandbox.Memory._grafana = {};
                return sandbox.Memory._grafana;
            },
            segmentId: function () { return 30; },
            countKeys: function (o) { return o ? Object.keys(o).length : 0; },
            segMiss: function () {},
        },
        'module.grafanaTrade': {
            transferSegmentId: function () { return 31; },
            getTransferLog: function () { return []; },
            appendTransfer: function () {},
            writeTransferLog: function () {},
            emitTradeSide: function () { return {}; },
            processTrades: function () {},
        },
        'module.grafanaMarket': {
            collectMyOrders: function () { return {buy: {}, sell: {}}; },
            collectCachedPrices: function () { return {}; },
            collectDealsToday: function () { return {}; },
            collectAllies: function () { return {}; },
            collectRequestsOut: function () { return {}; },
            collectRequestsIn: function () { return {}; },
        },
        'module.grafanaCombat': {
            hostileCombatParts: function () { return 0; },
            claimInProgress: function () { return null; },
            claimEtaFor: function () { return 0; },
            claimCandidateCount: function () { return 0; },
            invaderCoreCount: function () { return 0; },
            foldDenial: function () { return {n: 0, rooms: {}}; },
            collectCombat: function () {
                return {ops: 0, auxOps: 0, targets: {}, byType: {}, campaignPhase: 0, campaignRooms: {}};
            },
        },
        'module.grafanaLabs': {
            collectLabs: function () { return null; },
            collectFactory: function () { return null; },
            collectNuker: function () { return null; },
            collectPowerSpawn: function () { return null; },
            collectBoostGaps: function () { return {missing: 0, short: 0}; },
            collectBoostsReady: function () { return {}; },
            topCounts: function () { return {}; },
        },
        'module.grafanaDiet': {
            diet: function (s) { return s; },
            shrink: function (s, j) { return j; },
        },
        'module.sliceBudget': {
            begin: function () {
                return {enter: function () {}, over: function () { return false; }, end: function () {}, start: 0};
            },
        },
    };
    const localRequire = function (name) {
        if (stubs[name]) return stubs[name];
        throw new Error('unexpected require ' + name);
    };
    const wrapper = vm.runInContext('(function (require, module, exports) {' + src + '\n})', sandbox, {filename: file});
    const mod = {exports: {}};
    wrapper(localRequire, mod, mod.exports);
    return mod.exports;
}

// 20-tick completed window: rq.rf 76 summed across two rooms on one tick,
// tm.ldgr 53, planner 42, ledger 27, grafana.write 20, quiet ticks otherwise.
function testCompletedWindow(W) {
    const G = loadGrafanaForTest(W);
    assert(G._test && typeof G._test.completedOut === 'function', '(f) grafana completedOut exported for test');
    assert(G._test && typeof G._test.ingestCompleted === 'function', '(f) grafana ingestCompleted exported for test');
    assert(typeof W.noteHotPhase === 'function', '(f) cpuWatch noteHotPhase helper exists');
    if (!G._test || typeof G._test.completedOut !== 'function' || typeof W.noteHotPhase !== 'function') return;

    resetHeap();
    sandbox._grafanaCompletedT = 0;
    if (sandbox.Memory.cpuWatch) sandbox.Memory.cpuWatch.spikes = [];
    G.resetWin();
    const win = G._test.getWin();

    let tRq = 0, tPlanner = 0, tLedger = 0;
    for (let i = 1; i <= 20; i++) {
        nextTick();
        W.startTick();
        if (i === 1) {
            tRq = GAME.time;
            sandbox.Memory.cpuWatch.lastNotify = GAME.time;
            W.noteHot('rq.rf', 'E1N1', 40);
            W.noteHot('rq.rf', 'E2N2', 36);
            W.noteHot('rq.rf.sub', 'E1N1', 30);
            GAME.cpu.used = 76;
        } else if (i === 2) {
            W.noteHot('tm.ldgr', 'E1N1', 53);
            GAME.cpu.used = 53;
        } else if (i === 3) {
            tPlanner = GAME.time;
            W.noteHotPhase('planner', null, function () { GAME.cpu.used += 42; });
            W.mark('planner');
        } else if (i === 4) {
            tLedger = GAME.time;
            W.noteHotPhase('ledger', null, function () { GAME.cpu.used += 27; });
            W.mark('ledger');
        } else if (i === 5) {
            W.noteWriteCpu(20);
            GAME.cpu.used = 20;
        } else {
            GAME.cpu.used = 5;
        }
        W.endTick();
        G._test.ingestCompleted(win);
    }

    const out = G._test.completedOut(win);
    assert(out && out.ticks === 20, '(f) completed ticks counted, got ' + (out && out.ticks));
    assert(out && out.max === 76 && out.maxT === tRq, '(f) completed max and tick, got ' + JSON.stringify(out && {max: out.max, maxT: out.maxT}));
    assert(out && out.avg === 14.7, '(f) completed avg, got ' + (out && out.avg));
    assert(out && out.p95 === 53, '(f) completed p95 nearest-rank, got ' + (out && out.p95));
    assert(out && out.mods.planner && out.mods.planner.max === 42 && out.mods.planner.t === tPlanner,
        '(f) planner module max/tick, got ' + JSON.stringify(out && out.mods.planner));
    assert(out && out.mods.ledger && out.mods.ledger.max === 27 && out.mods.ledger.t === tLedger,
        '(f) ledger module max/tick, got ' + JSON.stringify(out && out.mods.ledger));
    assert(out && out.jobs['rq.rf'] && out.jobs['rq.rf'].n === 2 && out.jobs['rq.rf'].max === 76 && out.jobs['rq.rf'].runMax === 40,
        '(f) rq.rf summed across rooms, per-run max kept, got ' + JSON.stringify(out && out.jobs['rq.rf']));
    assert(out && out.jobs['rq.rf.sub'] === undefined, '(f) nested tag not double-counted');
    assert(out && out.jobs['tm.ldgr'] && out.jobs['tm.ldgr'].n === 1 && out.jobs['tm.ldgr'].max === 53 && out.jobs['tm.ldgr'].runMax === 53,
        '(f) tm.ldgr job, got ' + JSON.stringify(out && out.jobs['tm.ldgr']));
    assert(out && out.jobs.planner && out.jobs.planner.n === 1 && out.jobs.planner.max === 42,
        '(f) planner job via noteHotPhase, got ' + JSON.stringify(out && out.jobs.planner));
    assert(out && out.jobs.ledger && out.jobs.ledger.n === 1 && out.jobs.ledger.max === 27,
        '(f) ledger job via noteHotPhase, got ' + JSON.stringify(out && out.jobs.ledger));
    assert(out && out.jobs['grafana.write'] && out.jobs['grafana.write'].n === 1 && out.jobs['grafana.write'].max === 20,
        '(f) grafana.write job, got ' + JSON.stringify(out && out.jobs['grafana.write']));

    const ring = W.spikeRing();
    assert(ring.length === 5, '(f) spike ring keeps moderate spikes despite cooldown, got ' + ring.length + ' ' + JSON.stringify(ring));
    assert(ring.length === 5 && ring[0].t === tRq && ring[0].top === 'rq.rf',
        '(f) spike ring first entry, got ' + JSON.stringify(ring[0]));

    G.resetWin();
    assert(W.spikeRing().length === 5, '(f) spike history survives grafana publication/reset');
    resetHeap();
    assert(W.spikeRing().length === 5, '(f) spike history survives a heap reset');

    nextTick();
    W.startTick();
    W.noteWriteCpu(20);
    GAME.cpu.used = 20;
    W.endTick();
    const win2 = G._test.getWin();
    G._test.ingestCompleted(win2);
    const out2 = G._test.completedOut(win2);
    assert(out2 && out2.ticks === 1 && out2.jobs['grafana.write'] && out2.jobs['grafana.write'].max === 20,
        '(f) grafana.write lands in following window, got ' + JSON.stringify(out2 && out2.jobs));
}

// Aggregate module phases (colonies sums every room) routinely pass 15 CPU. They must not
// fill the ring or the report log, and trimming must keep the worst entries, not the newest.
function testSpikeRingKeepsWorst(W) {
    resetHeap();
    sandbox.Memory.cpuWatch.spikes = [];
    reports.length = 0;

    nextTick();
    W.startTick();
    W.noteHot('tm.ldgr', 'E1N1', 55);
    GAME.cpu.used = 70;
    W.endTick();
    const realT = GAME.time;
    assert(W.spikeRing().length === 1, '(g) real spike recorded, got ' + W.spikeRing().length);

    const sxBefore = reports.filter(r => r.tag === 'SX').length;
    for (let i = 0; i < 10; i++) {
        nextTick();
        W.startTick();
        GAME.cpu.used = 18;
        W.mark('colonies');
        W.endTick();
    }
    assert(W.spikeRing().length === 1,
        '(g) routine aggregate phases over 15 add no ring entries, got ' + W.spikeRing().length);
    assert(reports.filter(r => r.tag === 'SX').length === sxBefore,
        '(g) routine aggregate phases write no [SX] lines');

    for (let i = 0; i < 40; i++) {
        nextTick();
        W.startTick();
        W.noteHot('pf', 'E1N1', 16);
        GAME.cpu.used = 20;
        W.endTick();
    }
    const ring = W.spikeRing();
    assert(ring.length === 30, '(g) ring stays bounded at 30, got ' + ring.length);
    assert(ring.some(e => e.t === realT && e.top === 'tm.ldgr'),
        '(g) the earlier real spike survives a flood of small ones');
    for (let i = 1; i < ring.length; i++) {
        if (ring[i].t <= ring[i - 1].t) {
            assert(false, '(g) ring stays in tick order');
            break;
        }
    }
    GAME.cpu.used = 5;
}

// A ring full of high-total ticks that each carry a marginal job must not lock out a later
// moderate job spike on a lower-total tick. The spike needs its ring entry and its [SX] line.
// Entries older than the ring age expire before ranking.
function testSpikeRingFavoursNewJobSpike(W) {
    resetHeap();
    sandbox.Memory.cpuWatch.spikes = [];
    reports.length = 0;

    for (let i = 0; i < 32; i++) {
        nextTick();
        W.startTick();
        W.noteHot('pf', 'E1N1', 16);
        GAME.cpu.used = 200;
        W.endTick();
    }
    assert(W.spikeRing().length === 30, '(i) ring is full of high-total ticks, got ' + W.spikeRing().length);

    nextTick();
    W.startTick();
    W.noteHot('tm.ldgr', 'E1N1', 53);
    GAME.cpu.used = 70;
    W.endTick();
    const t = GAME.time;
    let ring = W.spikeRing();
    assert(ring.length === 30, '(i) ring stays bounded, got ' + ring.length);
    assert(ring.some(e => e.t === t && e.top === 'tm.ldgr' && e.v === 53),
        '(i) moderate job spike retained on a full ring, got ' + JSON.stringify(ring[ring.length - 1]));
    assert(ring[ring.length - 1].t === t, '(i) newest spike is last in the ring');
    assert(reports.some(r => r.tag === 'SX' && r.msg.indexOf('t' + t + ' ') >= 0 && r.msg.indexOf('tm.ldgr:53') >= 0),
        '(i) the spike has its [SX] line');

    // Age expiry: an entry far older than the ring age is dropped when a new spike lands.
    ring[0].t = GAME.time - 20000;
    const staleT = ring[0].t;
    nextTick();
    W.startTick();
    W.noteHot('pf', 'E1N1', 20);
    GAME.cpu.used = 60;
    W.endTick();
    const t2 = GAME.time;
    ring = W.spikeRing();
    assert(!ring.some(e => e.t === staleT), '(i) expired entry is dropped');
    assert(ring.some(e => e.t === t2), '(i) new spike kept after expiry');
    assert(ring.length === 30, '(i) ring length after expiry, got ' + ring.length);
    GAME.cpu.used = 5;
}

// More than 12 frequent cheap tags plus one rare periodic spike: the spike must survive the
// job cap, and the published collect() output must carry cpu.completed with the existing
// cpu fields unchanged and the segment inside its size limit.
function testJobCapAndPublish(W) {
    const G = loadGrafanaForTest(W);
    resetHeap();
    sandbox._grafanaCompletedT = 0;
    sandbox.Memory.cpuWatch.spikes = [];
    G.resetWin();
    const win = G._test.getWin();

    for (let i = 1; i <= 20; i++) {
        nextTick();
        W.startTick();
        for (let j = 0; j < 15; j++) W.noteHot('freq' + j, 'E1N1', 1);
        if (i === 7) W.noteHot('tm.ldgr', 'E1N1', 53);
        GAME.cpu.used = i === 7 ? 70 : 5;
        W.endTick();
        G._test.ingestCompleted(win);
    }

    const out = G._test.completedOut(win);
    assert(out && Object.keys(out.jobs).length <= 12, '(h) job export stays capped, got ' + (out && Object.keys(out.jobs).length));
    assert(out && out.jobs['tm.ldgr'] && out.jobs['tm.ldgr'].max === 53 && out.jobs['tm.ldgr'].n === 1,
        '(h) rare periodic job survives the cap, got ' + JSON.stringify(out && out.jobs['tm.ldgr']));

    GAME.gcl = {level: 3, progress: 10, progressTotal: 100};
    GAME.gpl = {level: 1, progress: 1, progressTotal: 10};
    GAME.market = {credits: 1000, orders: {}};
    let stats = null;
    try {
        stats = G.collect();
    } catch (e) {
        assert(false, '(h) collect threw: ' + (e && e.stack || e));
    }
    delete GAME.gcl;
    delete GAME.gpl;
    delete GAME.market;
    if (!stats) return;

    const cpu = stats.cpu;
    assert(cpu && cpu.completed, '(h) cpu.completed is published');
    assert(cpu.completed && cpu.completed.max === 70 && cpu.completed.ticks === 20,
        '(h) published completed max and ticks, got ' + JSON.stringify(cpu.completed && {max: cpu.completed.max, ticks: cpu.completed.ticks}));
    assert(cpu.completed && cpu.completed.jobs['tm.ldgr'] && cpu.completed.jobs['tm.ldgr'].max === 53,
        '(h) published jobs keep the rare spike');
    assert(JSON.stringify(cpu.completed || {}).length < 2500,
        '(h) cpu.completed stays compact, got ' + JSON.stringify(cpu.completed || {}).length);
    assert(cpu.used === 5 && cpu.limit === 20 && cpu.tickLimit === 500 && cpu.bucket === 10000,
        '(h) existing cpu fields keep their meaning, got ' + JSON.stringify({used: cpu.used, limit: cpu.limit, tickLimit: cpu.tickLimit, bucket: cpu.bucket}));
    assert(cpu.byModule && typeof cpu.byModule === 'object' && typeof cpu.globalAge === 'number',
        '(h) byModule and globalAge still published');
    assert(stats.time === GAME.time, '(h) stats time unchanged');
    const json = JSON.stringify(stats);
    assert(json.length < G.MAX_SEGMENT, '(h) segment 30 stays under its limit, got ' + json.length);
}

function main() {
    const W = loadModule(FILES.watch);
    const origNoteHot = sandbox.noteHot;
    sandbox.noteHot = function (tag, room, spent) {
        hot.push({tag: tag, room: room, spent: spent});
        return origNoteHot(tag, room, spent);
    };
    assert(typeof sandbox.noteSubStep === 'function', 'noteSubStep installed as a global');
    assert(typeof sandbox.fineSampler === 'function', 'fineSampler installed as a global');
    const H = loadModule(FILES.hauler);
    const Harv = loadModule(FILES.harvester);
    const U = loadModule(FILES.upgrader);

    testSpikeLineKeepsSubThresholdTags(W, H, Harv);
    idleTicks(W, 5);
    testFlagOffNoExtraGetUsed(W, H, Harv, U);
    testArmedFineLabels(W, H, U);
    testTimeoutLine(W, H, U);
    testRoutingAndThresholds(W, H, Harv, U);
    testOverheadSanity(W);
    testCompletedRecord(W);
    testCompletedWindow(W);
    testSpikeRingKeepsWorst(W);
    testSpikeRingFavoursNewJobSpike(W);
    testJobCapAndPublish(W);

    console.log('cpu-watch-substep-harness: ' + passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
}

main();
