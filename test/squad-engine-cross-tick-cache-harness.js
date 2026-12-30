'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
try { require('./screeps-globals'); } catch (e) {}

let failures = 0;
function check(label, fn) {
    try { fn(); console.log('ok   - ' + label); }
    catch (e) {
        failures++;
        console.log('FAIL - ' + label + ' :: ' + (e && e.message));
        console.log(e && e.stack);
    }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const creeps = [{id: 'blocker', pos: {x: 10, y: 10}, my: false}];
const sites = [];
const room = {
    name: 'W1N1',
    find(code) {
        if (code === 2) return creeps;
        if (code === 111) return sites;
        return [];
    },
};
const Game = {
    time: 100,
    rooms: {W1N1: room},
    creeps: {},
    spawns: {},
    map: {
        getRoomTerrain() { return {get() { return 0; }}; },
        getRoomLinearDistance() { return 1; },
    },
    cpu: {getUsed() { return 0; }},
};

function makeUniversal() {
    const fn = function () { return universal; };
    const universal = new Proxy(fn, {
        get(t, p) {
            if (p === Symbol.toPrimitive) return function () { return 0; };
            if (p === 'then') return undefined;
            return universal;
        },
        apply() { return universal; },
        construct() { return {}; },
    });
    return universal;
}
const universal = makeUniversal();

// Real module resolution: a catch-all require stub makes helper and constant
// imports (BLOCKED, PLAIN, chebyshev, ...) coerce to 0 and the search degenerate.
global.Game = Game;
if (typeof global.Memory === 'undefined') global.Memory = {};
if (typeof global._ === 'undefined') {
    try { global._ = require('lodash'); } catch (e) { /* optional */ }
}
if (typeof global.FIND_CREEPS === 'undefined') global.FIND_CREEPS = 2;
if (typeof global.FIND_CONSTRUCTION_SITES === 'undefined') global.FIND_CONSTRUCTION_SITES = 111;
const Module = require('module');
const moduleRoots = [
    path.join(__dirname, '..', 'default', 'modules'),
    path.join(__dirname, '..', 'default'),
    path.join(__dirname, '..', 'default', 'prototypes'),
];
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request) {
    if (typeof request === 'string' && request[0] !== '.' && !path.isAbsolute(request)) {
        for (let i = 0; i < moduleRoots.length; i++) {
            const p = path.join(moduleRoots[i], request + '.js');
            if (fs.existsSync(p)) return p;
        }
    }
    return origResolve.apply(this, arguments);
};
function realRequire(name) {
    try {
        return require(name);
    } catch (e) {
        return universal;
    }
}

const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    module: {exports: {}},
    require(name) { return realRequire(name); },
    Game,
    Memory: {},
    RawMemory: {segments: {}, setActiveSegments() {}},
    INTEL: {},
    MY_ROOMS: ['W1N1'],
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
    FIND_EXIT: 1, FIND_CREEPS: 2, FIND_MY_CREEPS: 3, FIND_HOSTILE_CREEPS: 4, FIND_SOURCES: 5,
    FIND_STRUCTURES: 6, FIND_MY_STRUCTURES: 7, FIND_CONSTRUCTION_SITES: 111,
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
    MOVE: 'move', WORK: 'work', CARRY: 'carry', ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack',
    HEAL: 'heal', CLAIM: 'claim', TOUGH: 'tough',
    RESOURCE_ENERGY: 'energy',
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_EXTENSION: 'extension', STRUCTURE_ROAD: 'road',
    STRUCTURE_WALL: 'constructedWall', STRUCTURE_RAMPART: 'rampart', STRUCTURE_TOWER: 'tower',
    STRUCTURE_STORAGE: 'storage', STRUCTURE_TERMINAL: 'terminal', STRUCTURE_LINK: 'link',
    STRUCTURE_LAB: 'lab', STRUCTURE_FACTORY: 'factory', STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_POWER_SPAWN: 'powerSpawn', STRUCTURE_EXTRACTOR: 'extractor', STRUCTURE_NUKER: 'nuker',
    STRUCTURE_CONTAINER: 'container',
    OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'constructedWall', 'rampart', 'tower', 'storage',
        'terminal', 'link', 'lab', 'factory', 'observer', 'powerSpawn', 'extractor', 'nuker'],
    RoomPosition: class RoomPosition {
        constructor(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
    },
    PathFinder: {search() { return {path: [], incomplete: true, cost: 0}; }},
    _: universal,
};
sandbox.exports = sandbox.module.exports;
sandbox.global = sandbox;

const file = path.join(__dirname, '..', 'default', 'modules', 'squadEngine.js');
const code = fs.readFileSync(file, 'utf8');
const hook = '\n;try{module.exports.__test={searchPath:typeof searchPath!=="undefined"?searchPath:null,costFor:typeof costFor!=="undefined"?costFor:null,costForRaw:typeof costForRaw!=="undefined"?costForRaw:null,SQUARE_MASK:typeof SQUARE_MASK!=="undefined"?SQUARE_MASK:null,BLOCKED:typeof BLOCKED!=="undefined"?BLOCKED:(typeof BLOCKED_COST!=="undefined"?BLOCKED_COST:null),PLAIN:typeof PLAIN!=="undefined"?PLAIN:(typeof PLAIN_COST!=="undefined"?PLAIN_COST:null)};}catch(e){module.exports.__testError=String(e&&e.stack||e);}\n';
vm.createContext(sandbox);
vm.runInContext(code + hook, sandbox, {filename: file});
const T = sandbox.module.exports.__test;
if (sandbox.module.exports.__testError) console.log('hook error: ' + sandbox.module.exports.__testError);

try {
    const plainGrid = new Uint8Array(2500);
    plainGrid.fill(T && typeof T.PLAIN === 'number' ? T.PLAIN : 1);
    sandbox.plainTiles = function () { return plainGrid; };
} catch (e) {}

const BLOCKED_VAL = T && typeof T.BLOCKED === 'number' ? T.BLOCKED : null;
const PLAIN_VAL = T && typeof T.PLAIN === 'number' ? T.PLAIN : null;
const start = {x: 5, y: 5};
const goal = {x: 20, y: 5};
let cost1, cost2, cost3, res1, res2, res3;

check('module loads and exposes searchPath/costFor/SQUARE_MASK', () => {
    assert(T, 'no __test exports: ' + sandbox.module.exports.__testError);
    assert(typeof T.searchPath === 'function', 'searchPath missing');
    assert(typeof T.costFor === 'function', 'costFor missing');
    assert(Array.isArray(T.SQUARE_MASK) && T.SQUARE_MASK.length, 'SQUARE_MASK missing');
});

check('costForRaw uses numeric grids and returns exact blocked/plain values', () => {
    Game.time = 100;
    cost1 = T.costFor('W1N1', {}, {});
    assert(typeof cost1 === 'function', 'costFor must return a function');
    const blockedVal = cost1(10, 10);
    const plainVal = cost1(5, 5);
    assert(blockedVal !== plainVal, 'blocked tile must differ from plain tile');
    assert(blockedVal > plainVal, 'blocked cost must exceed plain cost');
    if (BLOCKED_VAL !== null) assert(blockedVal === BLOCKED_VAL, 'blocked tile must be BLOCKED, got ' + blockedVal + ' want ' + BLOCKED_VAL);
    if (PLAIN_VAL !== null) assert(plainVal === PLAIN_VAL, 'plain tile must be PLAIN, got ' + plainVal + ' want ' + PLAIN_VAL);
    assert(cost1(10, 11) !== blockedVal, 'neighbour tile must not be blocked');
    assert(typeof cost1._squadFingerprint === 'string' && cost1._squadFingerprint.length > 0,
        'grid must carry a cross-tick fingerprint (numeric keying path)');
    assert(typeof cost1._squadGridKey === 'string' && cost1._squadGridKey.indexOf('W1N1') === 0,
        'grid must carry a stable grid token');
});

check('searchPath finds a complete east step in open ground', () => {
    assert(cost1, 'cost1 missing');
    res1 = T.searchPath(start, goal, cost1, T.SQUARE_MASK, 0, 2000);
    assert(res1 && res1.dir, 'expected a first-step dir, got ' + JSON.stringify(res1));
    assert(!res1.incomplete, 'path should be complete');
    assert(res1.path && res1.path.length > 1, 'path should have a step');
    assert(res1.path[1].x === 6 && Math.abs(res1.path[1].y - 5) <= 1,
        'first step should move east to x=6, got ' + JSON.stringify(res1.path[1]));
});

check('cross-tick cache reuses dir without re-running search when occupancy is unchanged', () => {
    Game.time = 101;
    cost2 = T.costFor('W1N1', {}, {});
    assert(cost2 !== cost1, 'per-tick COST_CACHE must still build a fresh grid closure');
    assert(cost2._squadFingerprint === cost1._squadFingerprint,
        'unchanged occupancy must keep the same fingerprint');
    let calls = 0;
    const counting = function (x, y) { calls++; return cost2(x, y); };
    Object.assign(counting, cost2);
    res2 = T.searchPath(start, goal, counting, T.SQUARE_MASK, 0, 2000);
    assert(res2.dir === res1.dir, 'cross-tick hit must return same dir');
    assert(res2.path[1].x === res1.path[1].x && res2.path[1].y === res1.path[1].y,
        'cross-tick hit must return same first step');
    assert(calls === 0, 'cross-tick hit must not call costAt (calls=' + calls + ')');
});

check('moved blocking creep invalidates the cross-tick cache', () => {
    creeps[0].pos = {x: 7, y: 5};
    Game.time = 102;
    cost3 = T.costFor('W1N1', {}, {});
    assert(cost3._squadFingerprint !== cost1._squadFingerprint,
        'moved blocker must change fingerprint');
    const blockedVal = cost1(10, 10);
    assert(cost3(7, 5) === blockedVal, 'new blocker tile must be BLOCKED');
    assert(cost3(10, 10) !== blockedVal, 'old blocker tile must be free in the fresh per-tick grid');
    let calls = 0;
    const counting = function (x, y) { calls++; return cost3(x, y); };
    Object.assign(counting, cost3);
    res3 = T.searchPath(start, goal, counting, T.SQUARE_MASK, 0, 2000);
    assert(calls > 0, 'changed occupancy must miss the cache and re-search');
    assert(res3.dir, 'detour must still find a first step, got ' + res3.dir);
    assert(!(res3.path[1] && res3.path[1].x === 6 && res3.path[1].y === 5),
        'detour must not step east into the blocked footprint, got ' + JSON.stringify(res3.path && res3.path[1]));
});

if (failures) {
    console.log(failures + ' failure(s)');
    process.exit(1);
}
console.log('all checks passed');
