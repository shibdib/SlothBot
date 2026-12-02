/*
 * Reaction governor re-entry: rebuild() must not recurse into a full build
 * when the terminal keep check (termKeep -> intermediateInDemand) calls back
 * in while the ledger is still being built. Run:
 * node test/reaction-governor-reentry-harness.js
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
const STUBBED = ['termKeep', 'termTransfers', 'siegeReserve'];

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (STUBBED.indexOf(request) >= 0) {
        return path.join(ROOT, '__stubs__', request + '.js');
    }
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

// --- globals the governor reads ---------------------------------------------

const empire = Object.create(null);
let warehouseBuilds = 0;
let exportCalls = 0;
let gov = null;
let nestedSeen = null;
let nestedCalls = 0;

function stubModule(name, exportsObj) {
    const filename = path.join(ROOT, '__stubs__', name + '.js');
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

// Simulates termKeep: the keep-amount check calls back into the governor.
stubModule('termTransfers', {
    getTerminalExportable(room, resource) {
        exportCalls++;
        gov.intermediateInDemand(resource);
        gov.intermediateReserve(resource);
        nestedCalls++;
        const r = gov.rebuild();
        if (nestedSeen === null) nestedSeen = r;
        return (room.terminal && room.terminal.store[resource]) || 0;
    },
});

const BOOSTS = {
    XLH2O: ['LH2O', 'X'],
    LH2O: ['LH', 'OH'],
    LH: ['L', 'H'],
    OH: ['O', 'H'],
    XUHO2: ['UHO2', 'X'],
    UHO2: ['UO', 'OH'],
    UO: ['U', 'O'],
    XGHO2: ['GHO2', 'X'],
    GHO2: ['GO', 'OH'],
    GO: ['G', 'O'],
};

global.BOOST_COMPONENTS = BOOSTS;
global.TIER_3_BOOSTS = ['XLH2O', 'XUHO2', 'XGHO2'];
global.TIER_2_BOOSTS = ['LH2O', 'UHO2', 'GHO2'];
global.TIER_1_BOOSTS = ['LH', 'OH', 'UO', 'GO'];
global.BOOST_USE = {};
global.LAB_WAR_PRIORITY = ['XLH2O', 'XUHO2'];
global.LAB_PEACE_PRIORITY = ['XLH2O', 'XGHO2'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'X'];
global.BASE_COMPOUNDS = ['G', 'OH'];
global.HOSTILES = [];
global.BOOST_AMOUNT = function () { return 5000; };
global.REACTION_TIME = {};
global.LAB_REACTION_MINERAL = 5;
global.roomLink = function (name) { return name; };
global.log = {a() {}, e() {}, w() {}, i() {}, d() {}};

function makeTerminalRoom(name) {
    return {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        terminal: {store: {L: 100, H: 100, O: 100, X: 100}, cooldown: 0},
        storage: {store: {}},
        labs: [{id: name + 'a'}, {id: name + 'b'}],
        mineral: {mineralType: 'L'},
        stock: {},
        memory: {},
    };
}

const ROOM_NAMES = [];
global.Game = {time: 8000, rooms: {}};
for (let i = 0; i < 25; i++) {
    const name = 'T' + (i < 10 ? '0' : '') + i;
    ROOM_NAMES.push(name);
    Game.rooms[name] = makeTerminalRoom(name);
}
global.MY_ROOMS = ROOM_NAMES;

gov = require(path.join(ROOT, 'default/modules/module.reactionGovernor.js'));

function distinctReagents(jobs) {
    const set = Object.create(null);
    for (let i = 0; i < jobs.length; i++) {
        const reagents = jobs[i].reagents || [];
        for (let j = 0; j < reagents.length; j++) set[reagents[j]] = 1;
    }
    return Object.keys(set).length;
}

// (a) One rebuild: the inner build runs once, nested calls get the guard
// result, and terminal checks stay bounded by rooms * resources.
{
    gov.clearReactionCache();
    warehouseBuilds = 0;
    exportCalls = 0;
    nestedCalls = 0;
    nestedSeen = null;

    const data = gov.rebuild();

    assert(warehouseBuilds === 1, 'one rebuild runs the inner build once, got ' + warehouseBuilds);
    assert(nestedCalls > 0, 'the terminal keep check re-enters rebuild');
    assert(nestedSeen && Array.isArray(nestedSeen.jobs),
        're-entered rebuild returns a ledger with a jobs array');
    assert(nestedSeen && nestedSeen.byBoost && typeof nestedSeen.byBoost === 'object',
        're-entered rebuild returns a ledger with byBoost');
    assert(data && Array.isArray(data.jobs) && data.jobs.length > 0,
        'rebuild finishes and returns a cache with jobs, got ' + (data && data.jobs && data.jobs.length));
    assert(data.labRooms === ROOM_NAMES.length,
        'all terminal rooms count as lab rooms, got ' + data.labRooms);

    const bound = ROOM_NAMES.length * Math.max(1, distinctReagents(data.jobs));
    assert(exportCalls <= bound,
        'terminal checks stay under rooms * resources (' + bound + '), got ' + exportCalls);
}

// (b) The guard is cleared in finally: a fresh tick builds again.
{
    const before = warehouseBuilds;
    Game.time += 30;
    gov.clearReactionCache();
    const again = gov.rebuild();
    assert(warehouseBuilds === before + 1, 'the guard is cleared after a rebuild, next tick builds again');
    assert(again && Array.isArray(again.jobs) && again.jobs.length > 0, 'second rebuild returns jobs');
}

// (c) Re-entry on a stale cache returns the previous ledger object.
{
    const prev = gov.rebuild();
    Game.time += 30;
    nestedSeen = null;
    const next = gov.rebuild();
    assert(nestedSeen === prev, 're-entry during a stale rebuild returns the previous cache');
    assert(next !== prev, 'a stale cache is replaced once the outer rebuild finishes');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('reaction-governor-reentry-harness ok');
