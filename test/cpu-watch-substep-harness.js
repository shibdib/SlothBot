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
    W.noteHot = undefined; // harmless: roles resolve the sandbox global, not this property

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
    delete sandbox._cpuWatchHeap;
    assert(W.spikeRing().length >= 2, '(e) spike ring survives a heap reset');
    assert(W.completedSince(0).length === 0, '(e) completed ring resets with the heap');
    sandbox.Memory.cpuWatch.lastNotify = 0;
    GAME.cpu.used = 5;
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

    console.log('cpu-watch-substep-harness: ' + passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
}

main();
