'use strict';
/*
 * Intent census harness: telemetry-only sampled counting of OK creep intents.
 * Run with: node test/intent-census-harness.js
 */
const path = require('path');
const fs = require('fs');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const MODULE_PATH = path.join(ROOT, 'default', 'modules', 'module.cpuWatch.js');
const MAIN_PATH = path.join(ROOT, 'default', 'main.js');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Engine constants used by the module and the stubs.
global.OK = 0;
const ERR = -6;
const CODES = {move: 0, harvest: 0, transfer: ERR};

// Minimal Creep prototype stub. Each method records its receiver and arguments.
const ORIGIN_METHODS = ['move', 'harvest', 'transfer'];
let calls = 0;
let lastThis = null;
let lastArgs = null;
function Creep() {}
ORIGIN_METHODS.forEach((name) => {
    Creep.prototype[name] = function () {
        calls++;
        lastThis = this;
        lastArgs = Array.prototype.slice.call(arguments);
        return CODES[name];
    };
});
const ORIG = {};
ORIGIN_METHODS.forEach((name) => { ORIG[name] = Creep.prototype[name]; });
global.Creep = Creep;

// Load the real module. tools.profiler is a game-only dependency, so stub it.
const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'tools.profiler') return {};
    return origLoad.apply(this, arguments);
};
const cpuWatch = require(MODULE_PATH);
Module._load = origLoad;

function setup(time) {
    delete global._intentCensus;
    global.Memory = {};
    global.Game = {time: time, creeps: {}};
    calls = 0;
    lastThis = null;
    lastArgs = null;
    CODES.move = 0;
    CODES.harvest = 0;
    CODES.transfer = ERR;
    ORIGIN_METHODS.forEach((n) => { Creep.prototype[n] = ORIG[n]; });
}

function makeCreep(id, role) {
    const c = Object.create(Creep.prototype);
    c.id = id;
    c.name = id;
    c.memory = {role: role};
    return c;
}

function makeThrowingCreep(id) {
    const c = Object.create(Creep.prototype);
    c.id = id;
    c.name = id;
    Object.defineProperty(c, 'memory', {
        get() { throw new Error('bookkeeping boom'); },
    });
    return c;
}

function snapshotProto() {
    const snap = {};
    ORIGIN_METHODS.forEach((n) => { snap[n] = Creep.prototype[n]; });
    return snap;
}

function sameProto(snap) {
    return ORIGIN_METHODS.every((n) => Creep.prototype[n] === snap[n]);
}

// (1) Non-sample tick: nothing is touched and nothing is written.
function testNonSampleTickUntouched() {
    setup(501);
    const before = snapshotProto();
    cpuWatch.censusBegin();
    assert(sameProto(before), 'non-sample tick leaves every Creep method identical');
    assert(global._intentCensus === undefined, 'non-sample tick creates no census heap');
    assert(Memory.cpuWatch === undefined, 'non-sample tick writes nothing to Memory');
    cpuWatch.censusEnd();
    assert(Memory.cpuWatch === undefined, 'censusEnd without an install writes nothing');
}

// (2) Sample tick: only OK results are counted, per role and per method, and
// wrappers pass this, arguments and return values through unchanged.
function testOnlyOkCountedAndPassThrough() {
    setup(1000);
    cpuWatch.censusBegin();
    const a = makeCreep('a1', 'hauler');
    const b = makeCreep('b1', 'upgrader');
    Game.creeps.a1 = a;
    Game.creeps.b1 = b;
    assert(Creep.prototype.move !== ORIG.move, 'sample tick installs a wrapper');
    const r1 = a.move(3, 4);
    assert(r1 === OK, 'wrapper returns the original OK result');
    assert(lastThis === a, 'wrapper passes this through');
    assert(lastArgs.length === 2 && lastArgs[0] === 3 && lastArgs[1] === 4,
        'wrapper passes arguments through');
    const r2 = b.transfer();
    assert(r2 === ERR, 'wrapper returns the original error result');
    const r3 = b.harvest();
    assert(r3 === OK, 'wrapper returns OK for harvest');
    cpuWatch.censusEnd();
    const s = Memory.cpuWatch.intentCensus;
    assert(s.total === 2, 'only the two OK intents are counted in total');
    assert(s.creeps === 2, 'creep count is the number of own creeps');
    assert(s.byRole.hauler.total === 1 && s.byRole.hauler.m.move === 1, 'hauler move counted by role and method');
    assert(s.byRole.upgrader.m.harvest === 1, 'upgrader harvest counted by role and method');
    assert(s.byRole.upgrader.m.transfer === undefined, 'error transfer is not counted');
    assert(s.byRole.hauler.n === 1, 'byRole.n counts creeps that issued an OK intent');
    assert(s.cpuEst === 0.4, 'cpuEst is total times 0.2');
}

// (3) Same creep, same method, same tick is a dupe. A different method is not.
function testSameTickRepeatIsDupe() {
    setup(1500);
    cpuWatch.censusBegin();
    const a = makeCreep('a2', 'hauler');
    Game.creeps.a2 = a;
    a.move(1);
    a.move(2);
    a.harvest();
    cpuWatch.censusEnd();
    const s = Memory.cpuWatch.intentCensus;
    assert(s.dupes.move === 1, 'second OK move by the same creep counts one dupe');
    assert(s.dupes.harvest === undefined, 'a move then a harvest is not a dupe');
    assert(s.dupTotal === 1, 'dupTotal is 1 for one repeated intent');
    assert(s.total === 3, 'dupes are still charged and counted in total');
}

// (4) After censusEnd every prototype method is its original function object.
function testRestoreAfterEnd() {
    setup(2000);
    const snap = snapshotProto();
    cpuWatch.censusBegin();
    const a = makeCreep('a3', 'hauler');
    Game.creeps.a3 = a;
    a.move();
    cpuWatch.censusEnd();
    assert(sameProto(snap), 'censusEnd restores every original Creep method');
    assert(global._intentCensus.installed === false, 'census is marked not installed after end');
}

// (5) Bookkeeping that throws must not change the call result.
function testBookkeepingThrowKeepsResult() {
    setup(2500);
    const snap = snapshotProto();
    cpuWatch.censusBegin();
    const bad = makeThrowingCreep('t1');
    Game.creeps.t1 = bad;
    const r = bad.move();
    assert(r === OK, 'wrapper returns the original result when bookkeeping throws');
    assert(calls === 1, 'the original is called exactly once when bookkeeping throws');
    cpuWatch.censusEnd();
    assert(sameProto(snap), 'restore still runs after a bookkeeping throw');
}

// (6) A second sample tick without censusEnd restores first, so no double wrap.
function testNoDoubleWrapOnNextSample() {
    setup(3000);
    const snap = snapshotProto();
    cpuWatch.censusBegin();
    const a = makeCreep('a3b', 'hauler');
    Game.creeps.a3b = a;
    Game.time = 3500;
    cpuWatch.censusBegin();
    const before = calls;
    a.move();
    assert(calls - before === 1, 'one wrapped call invokes the original exactly once');
    cpuWatch.censusEnd();
    const s = Memory.cpuWatch.intentCensus;
    assert(s.total === 1, 'no double wrapping: one OK intent counted once');
    assert(sameProto(snap), 'prototype is restored after the re-installed census ends');
}

// (7) The rolling history never exceeds 48 entries.
function testHistoryBounded() {
    setup(500);
    const a = makeCreep('a4', 'hauler');
    Game.creeps.a4 = a;
    for (let k = 1; k <= 60; k++) {
        Game.time = 500 * k;
        cpuWatch.censusBegin();
        a.move();
        cpuWatch.censusEnd();
    }
    const hist = Memory.cpuWatch.intentCensusHist;
    assert(hist.length <= 48, 'intentCensusHist stays at or below 48 entries');
    assert(hist.length === 48, 'intentCensusHist keeps the most recent 48 entries');
    assert(hist[hist.length - 1].t === 30000, 'history keeps the newest sample last');
}

// (8) main.js ordering: censusBegin before new world(), censusEnd after the
// World try/catch and before invariants.
function testMainWiring() {
    const src = fs.readFileSync(MAIN_PATH, 'utf8');
    const begin = src.indexOf('cpuWatch.censusBegin()');
    const world = src.indexOf('new world();');
    const worldCatch = src.indexOf("module: 'main.world'");
    const end = src.indexOf('cpuWatch.censusEnd()');
    const invariants = src.indexOf("require('invariants').run()");
    assert(begin !== -1 && world !== -1 && begin < world, 'censusBegin is placed before new world()');
    assert(end !== -1 && worldCatch !== -1 && end > worldCatch, 'censusEnd is placed after the World catch');
    assert(end !== -1 && invariants !== -1 && end < invariants, 'censusEnd is placed before invariants');
    assert(end !== -1 && src.slice(Math.max(0, end - 120), end).indexOf('try {') !== -1,
        'censusEnd is wrapped in its own try');
}

const tests = [
    testNonSampleTickUntouched,
    testOnlyOkCountedAndPassThrough,
    testSameTickRepeatIsDupe,
    testRestoreAfterEnd,
    testBookkeepingThrowKeepsResult,
    testNoDoubleWrapOnNextSample,
    testHistoryBounded,
    testMainWiring,
];

for (const t of tests) {
    try {
        t();
    } catch (e) {
        failed++;
        console.error('FAIL ' + t.name + ' threw: ' + (e && e.message));
    }
}

process.exitCode = failed ? 1 : 0;
if (!failed) console.log('intent-census-harness: all asserts passed');
