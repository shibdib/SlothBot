'use strict';

const path = require('path');
const Module = require('module');

let failed = 0;

function check(name, actual, expected) {
    if (actual !== expected) {
        failed++;
        console.log(`FAIL ${name}: expected ${expected}, got ${actual}`);
    }
}

function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

// Ambient globals the modules under test touch.
let age = 9999;
global.RESOURCE_ENERGY = 'energy';
global.MY_USERNAME = 'me';
global.Memory = {};
global.MY_ROOMS = [];
global.log = {d() {}, i() {}, w() {}, e() {}, a() {}};
global.ticksSinceLastGlobalReset = function () { return age; };
global.Game = {
    time: 100,
    rooms: {},
    creeps: {},
    cpu: {bucket: 10000, limit: 20, tickLimit: 500, getUsed() { return 1; }, notify() {}},
    gcl: {level: 1, progress: 0, progressTotal: 100},
    gpl: {level: 1, progress: 0, progressTotal: 100},
    market: {credits: 0, orders: {}, incomingTransactions: [], outgoingTransactions: []},
    resources: {},
    notify() {},
    getObjectById() { return null; },
};

const ledger = require(path.join(__dirname, '../default/modules/module.energyLedger.js'));

const stubs = {
    'tools.profiler': {registerFN() {}},
    'module.energyTracker': {snapshot() { return {}; }},
    'hcReadiness': {getEmpireReadiness() { return {}; }},
    'hcState': {OPERATION_LIMIT: 1, SIEGE_LIMIT: 1, ALLOW_NEW_OPS: true},
    'cpuPhases': {
        phaseDeltas() { return {deltas: {}}; },
        unlabeled() { return 0; },
        topKeysBySize() { return []; },
    },
    'module.energyLedger': ledger,
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...a) {
    return stubs[req] ? req : origResolve.call(this, req, ...a);
};
const origLoad = Module._load;
Module._load = function (req, ...a) {
    return stubs[req] ? stubs[req] : origLoad.call(this, req, ...a);
};

const grafana = require(path.join(__dirname, '../default/modules/module.grafana.js'));
const T = grafana._test;
const Log = require(path.join(__dirname, '../default/misc/logger.js'));

// Logger: every log.e() bumps the cumulative counter, other levels do not.
{
    delete global._errTotal;
    const lg = new Log();
    console.logUnsafe = function () {};
    lg.e('thing: broke');
    lg.e('other: broke');
    lg.w('warn only');
    delete console.logUnsafe;
    check('logger _errTotal', global._errTotal, 2);
}

// Error gauge: delta since previous call, first call exports the total so far.
{
    global._errTotal = 3;
    let g = T.errorGauge();
    check('gauge first delta', g.consoleErrors, 3);
    check('gauge first total', g.consoleErrorsTotal, 3);
    global._errTotal = 5;
    g = T.errorGauge();
    check('gauge second delta', g.consoleErrors, 2);
    check('gauge second total', g.consoleErrorsTotal, 5);
    g = T.errorGauge();
    check('gauge quiet delta', g.consoleErrors, 0);
    check('gauge quiet total', g.consoleErrorsTotal, 5);
}

// Ledger fixtures written straight into the heap.
const INC = ['hv', 'tr', 'fa', 'xin', 'cor', 'foreign'];
const SP = ['spn', 'bld', 'rpr', 'upg', 'twr', 'lnk', 'trm', 'snk', 'dec', 'rnw', 'xout', 'foreign'];

function zero(keys) {
    const o = {};
    for (let i = 0; i < keys.length; i++) o[keys[i]] = 0;
    return o;
}

function putRoom(name, owned, inc, sp, d) {
    ledger._heap().rooms[name] = {
        owned,
        ring: [],
        idx: 0,
        n: 50,
        seen: 100,
        sum: {inc: Object.assign(zero(INC), inc), sp: Object.assign(zero(SP), sp), d},
    };
}

function fillLedger() {
    ledger.reset();
    // net 110 - 85 = 25, residual -5 -> flagged
    putRoom('W1N1', true, {hv: 100, foreign: 10}, {spn: 30, upg: 50, foreign: 5}, 20);
    // net 0, residual 0 -> omitted
    putRoom('W2N2', true, {hv: 50}, {upg: 50}, 0);
    // remote: net 30, residual 0
    putRoom('W3N3', false, {hv: 40}, {bld: 10}, 30);
}

// graphite(): null without samples, shape and agreement with summary().
{
    ledger.reset();
    check('graphite null', ledger.graphite(), null);
    check('summary null', ledger.summary(), null);
    fillLedger();
    const g = ledger.graphite();
    const s = ledger.summary();
    check('graphite exists', !!g, true);
    check('graphite n', g && g.n, 50);
    check('graphite inc keys', g && Object.keys(g.inc).sort().join(), INC.slice().sort().join());
    check('graphite sp keys', g && Object.keys(g.sp).sort().join(), SP.slice().sort().join());
    check('graphite inc hv', g && g.inc.hv, 190);
    check('graphite inc tr zero kept', g && g.inc.tr, 0);
    check('graphite res', g && g.res, -5);
    check('graphite res = summary', g && g.res, s && s.res);
    check('graphite resPct = summary', g && g.resPct, s && s.resPct);
    check('graphite flagged', g && g.flagged, 1);
    check('graphite flagged = summary', g && g.flagged, s && s.flag.length);
    check('graphite rooms W1N1', g && g.rooms.W1N1, 25);
    check('graphite rooms omit zero', g && has(g.rooms, 'W2N2'), false);
    check('graphite remotes W3N3', g && g.remotes.W3N3, 30);
    check('graphite remotes not owned', g && has(g.remotes, 'W1N1'), false);
    // Foreign keys: renamed in both maps, old names gone.
    check('graphite inc.foreign', g && g.inc.foreign, 10);
    check('graphite sp.foreign', g && g.sp.foreign, 5);
    check('summary inc.foreign', s && s.inc.foreign, 10);
    check('summary sp.foreign', s && s.sp.foreign, 5);
    check('no inc.fin', g && has(g.inc, 'fin'), false);
    check('no sp.fout', g && has(g.sp, 'fout'), false);
}

function mkOwned(name, withInfo) {
    const room = {
        name,
        energyAvailable: 100,
        energyCapacityAvailable: 300,
        energyState: 2,
        memory: {},
        controller: {my: true, level: 3, progress: 10, progressTotal: 100},
    };
    if (withInfo) {
        room.energyInfo = {income: 5, expense: 3, spareIncome: 2, trend: 1};
        room.energyDiag = {rawEnergy: 1000, stockEnergy: 2000, rawPct: 10, stockpilePct: 20};
    }
    return room;
}

const OWNED_ENERGY = ['income', 'expense', 'spare', 'trend', 'rawEnergy', 'stockEnergy', 'rawPct', 'stockPct'];

// collectOwned: omitted inside the post-reset window, present after it.
{
    const room = mkOwned('W1N1', true);
    age = 149;
    let rec = T.collectOwned(room, 'W1N1');
    for (let i = 0; i < OWNED_ENERGY.length; i++) check('young omits ' + OWNED_ENERGY[i], has(rec, OWNED_ENERGY[i]), false);
    check('young keeps energyAvailable', rec.energyAvailable, 100);
    age = 150;
    rec = T.collectOwned(room, 'W1N1');
    for (let i = 0; i < OWNED_ENERGY.length; i++) check('old has ' + OWNED_ENERGY[i], has(rec, OWNED_ENERGY[i]), true);
    check('old income', rec.income, 5);
    check('old rawEnergy', rec.rawEnergy, 1000);
    check('old stockPct', rec.stockPct, 20);

    // Missing energyInfo only drops the info fields.
    const half = mkOwned('W1N1', true);
    delete half.energyInfo;
    age = 9999;
    rec = T.collectOwned(half, 'W1N1');
    check('no info omits income', has(rec, 'income'), false);
    check('no info omits trend', has(rec, 'trend'), false);
    check('no info keeps rawEnergy', has(rec, 'rawEnergy'), true);

    // Not visible: everything energy related omitted.
    rec = T.collectOwned(undefined, 'W9N9');
    check('no room omits income', has(rec, 'income'), false);
    check('no room omits rawEnergy', has(rec, 'rawEnergy'), false);
}

// Empire block through collect().
{
    global.MY_ROOMS = ['W1N1'];
    Game.rooms = {W1N1: mkOwned('W1N1', true)};
    ledger.reset();

    age = 100;
    let stats = grafana.collect();
    check('collect young room income', has(stats.rooms.W1N1, 'income'), false);
    for (const k of ['income', 'expense', 'spare', 'stockEnergy', 'rawEnergy']) {
        check('collect young empire ' + k, has(stats.empire, k), false);
    }
    check('collect no ledger when empty', has(stats, 'ledger'), false);

    age = 200;
    global._errTotal = 9;
    stats = grafana.collect();
    check('collect old room income', stats.rooms.W1N1.income, 5);
    check('collect old empire income', stats.empire.income, 5);
    check('collect old empire expense', stats.empire.expense, 3);
    check('collect old empire spare', stats.empire.spare, 2);
    check('collect old empire stockEnergy', stats.empire.stockEnergy, 2000);
    check('collect old empire rawEnergy', stats.empire.rawEnergy, 1000);
    check('collect consoleErrors delta', stats.empire.consoleErrors, 4);
    check('collect consoleErrorsTotal', stats.empire.consoleErrorsTotal, 9);
    stats = grafana.collect();
    check('collect consoleErrors quiet', stats.empire.consoleErrors, 0);
    check('collect consoleErrorsTotal quiet', stats.empire.consoleErrorsTotal, 9);

    // One owned room without energyInfo drops the empire sums.
    global.MY_ROOMS = ['W1N1', 'W2N2'];
    Game.rooms.W2N2 = mkOwned('W2N2', false);
    stats = grafana.collect();
    check('collect gap omits income', has(stats.empire, 'income'), false);
    check('collect gap omits rawEnergy', has(stats.empire, 'rawEnergy'), false);
    check('collect gap keeps room W1N1 income', stats.rooms.W1N1.income, 5);
    check('collect gap errors still exported', stats.empire.consoleErrorsTotal, 9);

    // Ledger key rides along, diet keeps it.
    fillLedger();
    stats = grafana.collect();
    check('collect ledger present', has(stats, 'ledger'), true);
    check('collect ledger flagged', stats.ledger && stats.ledger.flagged, 1);
    check('collect ledger inc.foreign', stats.ledger && stats.ledger.inc.foreign, 10);
    const dieted = grafana.diet({ledger: {n: 1, rooms: {}, remotes: {}}});
    check('diet keeps ledger', has(dieted, 'ledger'), true);
}

if (failed) {
    process.exit(1);
}
console.log('ok');
