'use strict';

const Module = require('module');
const path = require('path');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Stub the profiler before the tracker loads.
const realLoad = Module._load;
Module._load = function (request) {
    if (request === 'tools.profiler') {
        return {registerObject() {}, registerFN(fn) { return fn; }, registerClass() {}};
    }
    return realLoad.apply(this, arguments);
};

global.EVENT_ATTACK = 101;
global.EVENT_OBJECT_DESTROYED = 102;
global.EVENT_HARVEST = 103;
global.EVENT_UPGRADE_CONTROLLER = 104;
global.EVENT_BUILD = 105;
global.EVENT_REPAIR = 106;
global.EVENT_HEAL = 107;
global.EVENT_TRANSFER = 108;
global.RESOURCE_ENERGY = 'energy';
global.TOWER_ENERGY_COST = 10;
global.LINK_LOSS_RATIO = 0.03;
global.ENERGY_REGEN_TIME = 300;
global.MY_ROOMS = ['E1N1'];
global.MY_ROOM_SET = new Set(['E1N1']);
global.Game = {time: 0, creeps: {}, getObjectById() { return null; }};

const tracker = require(path.join(__dirname, '..', 'default', 'modules', 'module.energyTracker.js'));

function makeRoom(name, sourceIds) {
    return {
        name: name,
        sources: sourceIds.map(function (id) {
            return {id: id, energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, memory: {}};
        }),
        towers: [],
        links: [],
        roads: [],
        barriers: [],
        containers: [],
        droppedEnergy: [],
        controller: null,
        events: [],
        getEventLog() { return this.events; },
    };
}

function runTick(room, time, amount) {
    Game.time = time;
    room.events = amount > 0
        ? [{event: EVENT_HARVEST, objectId: 'creep1', data: {targetId: room.sources[0].id, amount: amount}}]
        : [];
    tracker.tickRoom(room, null);
}

// (a) Remote burst: 12/tick for 250 ticks, idle 50, repeated. Mean is 10/tick.
function testRemoteBurstRegen() {
    const room = makeRoom('E41S27', ['srcA']);
    let warmMax = 0;
    let at900 = null;
    for (let t = 1; t <= 900; t++) {
        const phase = (t - 1) % 300;
        runTick(room, 1000 + t, phase < 250 ? 12 : 0);
        const inc = tracker.snapshot('E41S27').income;
        if (t >= 600 && inc > warmMax) warmMax = inc;
        if (t === 900) at900 = inc;
    }
    assert(isFinite(at900), 'remote regen income is finite after 900 ticks');
    assert(Math.abs(at900 - 10) <= 1, 'remote regen income within 10% of 10/tick after 900 ticks (got ' + at900 + ')');
    assert(warmMax <= 11, 'remote regen income never above 11 once warmed (max ' + warmMax + ')');
}

// (b) Owned room keeps the 50-tick average over the same events.
function testOwnedUnchanged() {
    const room = makeRoom('E1N1', ['srcOwned']);
    const amounts = [];
    for (let t = 1; t <= 120; t++) {
        const amt = (t % 7 === 0) ? 20 : 3;
        amounts.push(amt);
        runTick(room, 2000 + t, amt);
    }
    const n = Math.min(50, amounts.length);
    let sum = 0;
    for (let i = amounts.length - n; i < amounts.length; i++) sum += amounts[i];
    const expected = sum / n;
    const got = tracker.snapshot('E1N1').income;
    assert(Math.abs(got - expected) < 1e-9, 'owned income equals 50-tick average (expected ' + expected + ', got ' + got + ')');
}

// (c) incomeRegen is exposed on both owned and remote snapshots.
function testIncomeRegenPresent() {
    const remote = makeRoom('E47S23', ['srcB']);
    const owned = makeRoom('E2N2', ['srcC']);
    for (let t = 1; t <= 60; t++) {
        runTick(remote, 3000 + t, 12);
        runTick(owned, 3000 + t, 12);
    }
    const r = tracker.snapshot('E47S23');
    const o = tracker.snapshot('E2N2');
    assert(typeof r.incomeRegen === 'number' && isFinite(r.incomeRegen), 'incomeRegen present on remote snapshot');
    assert(typeof o.incomeRegen === 'number' && isFinite(o.incomeRegen), 'incomeRegen present on owned snapshot');
    assert(Math.abs(o.income - 12) < 1e-9, 'owned income is 12 for constant 12/tick');
    assert(r.spareIncome === r.income - r.expense, 'remote spareIncome equals income minus expense');
}

// (d) No NaN for unknown rooms and for rooms with zero harvest samples.
function testNoNaNWhenEmpty() {
    const unknown = tracker.snapshot('E9N9');
    assert(unknown.income === 0 && unknown.incomeRegen === 0, 'unknown room reports zero income and incomeRegen');
    assert(unknown.spareIncome === 0, 'unknown room reports zero spareIncome');

    const quiet = makeRoom('E8N8', ['srcD']);
    runTick(quiet, 4000, 0);
    const snap = tracker.snapshot('E8N8');
    assert(isFinite(snap.income) && isFinite(snap.incomeRegen), 'zero-harvest room reports finite income');
    assert(snap.income === 0 && snap.incomeRegen === 0, 'zero-harvest room reports zero income');
    assert(isFinite(snap.spareIncome), 'zero-harvest room reports finite spareIncome');
}

testRemoteBurstRegen();
testOwnedUnchanged();
testIncomeRegenPresent();
testNoNaNWhenEmpty();

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exitCode = 1;
} else {
    console.log('remote-income-regen-harness: all assertions passed');
}
