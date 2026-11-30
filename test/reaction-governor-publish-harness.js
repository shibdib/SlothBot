/*
 * Reaction governor publish: rebuild() publishes one finished ledger, never a
 * half-built one, even when nested reads (termKeep / termTransfers) call back
 * in during feasibility or assignment. A nested call returns the last complete
 * cache, the build runs once per outer rebuild, and the guard clears in finally.
 * Run: node test/reaction-governor-publish-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    'default',
    'default/modules',
    'default/modules/terminal',
    'default/modules/highCommand',
    'default/modules/spawning',
    'default/modules/bodies',
    'default/misc',
    'default/roles',
    'default/prototypes',
];

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (!request.startsWith('.') && !path.isAbsolute(request)) {
        for (let i = 0; i < DIRS.length; i++) {
            const file = path.join(ROOT, DIRS[i], request + '.js');
            if (fs.existsSync(file)) return file;
        }
    }
    return resolveFilename.call(this, request, parent, isMain, options);
};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Hooks the fixture calls while the governor is mid-build.
const hooks = {
    onExport: null,
    onAssign: null,
};

const empire = Object.create(null);
let warehouseBuilds = 0;

global.BOOST_COMPONENTS = {
    XLH2O: ['LH2O', 'X'],
    LH2O: ['LH', 'OH'],
    LH: ['L', 'H'],
    OH: ['O', 'H'],
    XUHO2: ['UHO2', 'X'],
    UHO2: ['UO', 'OH'],
    UO: ['U', 'O'],
};
global.TIER_3_BOOSTS = ['XLH2O', 'XUHO2'];
global.TIER_2_BOOSTS = ['LH2O', 'UHO2'];
global.TIER_1_BOOSTS = ['LH', 'OH', 'UO'];
global.BOOST_USE = {};
global.LAB_WAR_PRIORITY = ['XLH2O'];
global.LAB_PEACE_PRIORITY = ['XUHO2'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'X'];
global.BASE_COMPOUNDS = ['OH'];
global.HOSTILES = [];
global.BOOST_AMOUNT = function () { return 25000; };
global.REACTION_TIME = {};
global.LAB_REACTION_MINERAL = 5;
global.roomLink = function (name) { return name; };
global.log = {a() {}, e() {}, w() {}, i() {}, d() {}};

function makeRoom(name) {
    return {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        terminal: {store: {L: 100, H: 100, O: 100, X: 100, U: 100}, cooldown: 0},
        storage: {store: {}},
        labs: [{id: name + 'a'}, {id: name + 'b'}],
        mineral: {mineralType: 'L'},
        stock: {},
        memory: {},
    };
}

global.Game = {time: 8000, rooms: {}};
const ROOM_NAMES = [];
for (let i = 0; i < 6; i++) {
    const name = 'P' + i;
    ROOM_NAMES.push(name);
    Game.rooms[name] = makeRoom(name);
}
global.MY_ROOMS = ROOM_NAMES;

const STUB_NAMES = ['termKeep', 'termTransfers', 'siegeReserve'];
const stubDir = path.join(ROOT, '__stubs__');
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (STUB_NAMES.indexOf(request) >= 0) return path.join(stubDir, request + '.js');
    return realResolve.call(this, request, parent, isMain, options);
};

function stubModule(name, exportsObj) {
    const filename = path.join(stubDir, name + '.js');
    const m = new Module(filename, null);
    m.filename = filename;
    m.exports = exportsObj;
    m.loaded = true;
    Module._cache[filename] = m;
}

stubModule('termKeep', {
    warehouseBag(room) { return room.stock || {}; },
    warehouseEmpireBag() { warehouseBuilds++; return empire; },
    warehouseEmpireAmount(res) { return empire[res] || 0; },
    warehouseAmount(room, res) { return (room.stock && room.stock[res]) || 0; },
    isCombatT3Boost() { return false; },
    combatWorkingStock() { return 0; },
    getOperationalProtectAmount() { return 0; },
});

stubModule('siegeReserve', {
    activeStagingRoom() { return null; },
    combatPriorityActive() { return false; },
    combatLeadList() { return []; },
    HOLD_TICKS: 3000,
    HEAL_WAVE: 2000,
});

let exportCalls = 0;
stubModule('termTransfers', {
    getTerminalExportable(room, resource) {
        exportCalls++;
        if (hooks.onExport) hooks.onExport(room, resource);
        return (room.terminal && room.terminal.store[resource]) || 0;
    },
});

const gov = require(path.join(ROOT, 'default/modules/module.reactionGovernor.js'));

// Wrap assignLabTargets so case (2) can read the governor mid-assignment.
// The governor already holds this exports object, so the wrap is visible to it.
const plan = require('module.reactionPlan');
const assignLabs = plan.assignLabTargets;
plan.assignLabTargets = function (rooms, jobs) {
    if (hooks.onAssign) hooks.onAssign(rooms, jobs);
    return assignLabs(rooms, jobs);
};

function reset(time) {
    Game.time = time;
    gov.clearReactionCache();
    exportCalls = 0;
    warehouseBuilds = 0;
    hooks.onExport = null;
    hooks.onAssign = null;
}

// Ledger shape check: a finished ledger has every field and every job graded.
function finished(ledger) {
    if (!ledger || !Array.isArray(ledger.jobs) || !ledger.byBoost) return false;
    if (!ledger.assignments || typeof ledger.assignments !== 'object') return false;
    if (!ledger.staging || typeof ledger.labRooms !== 'number') return false;
    if (ledger.labRooms !== ROOM_NAMES.length) return false;
    for (let i = 0; i < ledger.jobs.length; i++) {
        if (ledger.jobs[i].feasible === undefined) return false;
    }
    return true;
}

// A half-built published object: jobs or byBoost already filled, but
// assignments / feasible / labRooms are not the finished set. An empty
// ledger (no jobs yet) or a previously finished cache is not partial.
function isPartial(ledger) {
    if (!ledger || !Array.isArray(ledger.jobs) || !ledger.byBoost) return false;
    const hasWork = ledger.jobs.length > 0 || Object.keys(ledger.byBoost).length > 0;
    if (!hasWork) return false;
    return !finished(ledger);
}

// termKeep-style keep memo: an in-demand intermediate uses the operational
// floor; a core/hub otherwise keeps the BOOST_AMOUNT stockpile shelf.
const KEEP_SHELF = 25000;
const KEEP_IN_DEMAND = 0;
function keepLikeTermKeep(memo, resource) {
    if (memo[resource] !== undefined) return memo[resource];
    const amount = gov.intermediateInDemand(resource) ? KEEP_IN_DEMAND : KEEP_SHELF;
    memo[resource] = amount;
    return amount;
}

// (1) Mid-build read during feasibility: nested reads see the previous complete
// cache (or an empty ledger on a first tick), never a partial published object.
{
    reset(8000);
    empire.XLH2O = 0;
    empire.LH2O = 0;
    empire.LH = 0;
    empire.OH = 900;
    empire.UHO2 = 0;
    empire.UO = 0;
    const seen = [];
    hooks.onExport = function () {
        if (seen.length) return;
        seen.push({
            demand: gov.intermediateInDemand('OH'),
            reserve: gov.intermediateReserve('OH'),
            assigned: gov.assignedBoost('P0'),
            rebuilt: gov.rebuild(),
        });
    };
    const data = gov.rebuild();
    assert(seen.length === 1, 'the feasibility pass read the governor at least once');
    const mid = seen[0];
    assert(mid && mid.rebuilt, 'mid-build rebuild() returned a ledger');
    assert(!isPartial(mid.rebuilt),
        'mid-build rebuild() is not a partial ledger (jobs/byBoost without finished assignments/feasible/labRooms)');
    assert(mid.rebuilt !== data, 'a nested rebuild does not hand back the object published later');
    assert(finished(data), 'the outer rebuild publishes a finished ledger (jobs, feasible, assignments, staging, labRooms)');
    assert(data.labRooms === ROOM_NAMES.length, 'labRooms is set on the published ledger, got ' + data.labRooms);
    assert(gov.rebuild() === data, 'later rebuild() in the same tick returns the published cache');
}

// (2) Mid-build read during assignLabTargets: the published cache is only the
// finished object. Hook the planner so the read happens in assignment, not
// only during the feasibility export callback.
{
    reset(8100);
    empire.OH = 900;
    empire.LH2O = 0;
    const midAssign = [];
    hooks.onAssign = function () {
        if (midAssign.length) return;
        midAssign.push(gov.rebuild());
    };
    const data = gov.rebuild();
    assert(midAssign.length === 1, 'assignLabTargets was hooked mid-build');
    assert(!isPartial(midAssign[0]), 'mid-assign rebuild() is not a partial ledger');
    assert(midAssign[0] !== data, 'the nested read did not get the object published later');
    assert(finished(data), 'the finished ledger is the only published object after assignment');
    const published = data.assignments[ROOM_NAMES[0]] || null;
    assert(gov.assignedBoost(ROOM_NAMES[0]) === published,
        'assignedBoost reads the published assignments');
}

// (3) Re-entrancy does not start a second full build, and export calls stay
// bounded (rooms * resources), same idea as the reentry harness.
{
    reset(8200);
    empire.OH = 900;
    hooks.onExport = function () {
        gov.rebuild();
        gov.rebuild();
    };
    gov.rebuild();
    assert(warehouseBuilds === 1, 'one outer rebuild runs the inner build once, got ' + warehouseBuilds);
    const bound = ROOM_NAMES.length * 40;
    assert(exportCalls <= bound, 'export calls stay bounded (<= ' + bound + '), got ' + exportCalls);
}

// (4) termKeep poison: a mid-build demand/keep read during a first-tick
// rebuild must match the finished in-demand answer, and must not memo
// BOOST_AMOUNT for an intermediate the finished ledger marks in demand.
{
    reset(8300);
    empire.OH = 900;
    let midDemand = null;
    let midKeep = null;
    const keepMemo = Object.create(null);
    hooks.onExport = function () {
        if (midDemand !== null) return;
        midDemand = gov.intermediateInDemand('OH');
        midKeep = keepLikeTermKeep(keepMemo, 'OH');
    };
    const data = gov.rebuild();
    const want = !!(data.byBoost.OH && !data.byBoost.OH.root);
    assert(want === true, 'OH is in demand in the finished ledger');
    assert(midDemand === want,
        'mid-build intermediateInDemand matches the finished in-demand answer, got ' + midDemand);
    assert(midKeep === KEEP_IN_DEMAND,
        'mid-build keep memo is the in-demand floor, not BOOST_AMOUNT, got ' + midKeep);
    assert(keepMemo.OH !== KEEP_SHELF,
        'no BOOST_AMOUNT keep memo comes from the mid-build read, got ' + keepMemo.OH);
    if (data.byBoost.OH) {
        assert(data.byBoost.OH.feasible !== undefined, 'the OH intermediate is graded before publish');
    }
}

// (5) The guard is cleared: a later tick builds again and returns a fresh,
// finished ledger.
{
    reset(8400);
    const first = gov.rebuild();
    Game.time = 8401;
    const second = gov.rebuild();
    assert(second !== first, 'a later tick publishes a new ledger');
    assert(finished(second), 'the later tick ledger is finished');
    assert(warehouseBuilds === 2, 'each tick builds once, got ' + warehouseBuilds);
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('reaction-governor-publish-harness ok');
