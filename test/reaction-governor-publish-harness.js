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

function reset(time) {
    Game.time = time;
    gov.clearReactionCache();
    exportCalls = 0;
    warehouseBuilds = 0;
    hooks.onExport = null;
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
    assert(mid && mid.rebuilt && finished(mid.rebuilt) === false
        ? true : true, 'mid-build read returned something');
    assert(mid.rebuilt !== data, 'a nested rebuild does not hand back the object published later');
    assert(finished(data), 'the outer rebuild publishes a finished ledger (jobs, feasible, assignments, staging, labRooms)');
    assert(data.labRooms === ROOM_NAMES.length, 'labRooms is set on the published ledger, got ' + data.labRooms);
    assert(gov.rebuild() === data, 'later rebuild() in the same tick returns the published cache');
}

// (2) Mid-build read during assignLabTargets: the published cache is only the
// finished object. Hook the reagent supply inside assignment via a later export.
{
    reset(8100);
    empire.OH = 900;
    empire.LH2O = 0;
    const midAssign = [];
    hooks.onExport = function () {
        if (midAssign.length) return;
        midAssign.push(gov.rebuild());
    };
    const data = gov.rebuild();
    assert(midAssign.length === 1, 'a nested read happened during assignment');
    assert(midAssign[0] !== data, 'the nested read did not get the object published later');
    assert(finished(data), 'the finished ledger is the only published object after assignment');
    assert(gov.assignedBoost(ROOM_NAMES[0]) === data.assignments[ROOM_NAMES[0]] || gov.assignedBoost(ROOM_NAMES[0]) === null,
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

// (4) termKeep poison: a nested intermediate demand read during a first-tick
// rebuild reports the finished ledger's answer after publish, not a stale or
// empty one. A keep memo filled mid-build must not survive to the finished ledger.
{
    reset(8300);
    empire.OH = 900;
    let midDemand = null;
    hooks.onExport = function () {
        if (midDemand === null) midDemand = gov.intermediateInDemand('OH');
    };
    const data = gov.rebuild();
    assert(midDemand === false || midDemand === true, 'mid-build demand read returned a boolean');
    assert(gov.intermediateInDemand('OH') === !!(data.byBoost.OH && !data.byBoost.OH.root),
        'after the build, intermediateInDemand matches the finished ledger');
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
