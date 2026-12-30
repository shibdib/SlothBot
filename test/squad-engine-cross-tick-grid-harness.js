'use strict';
// Regression: squadEngine searchPath must reuse a cross-tick first-step result
// while blocking occupancy is unchanged, and miss when a blocker moves.
// Loads the real squadEngine with real module resolution (no catch-all
// require stub, which makes helper/constant imports compare as 0).
const fs = require('fs');
const path = require('path');
const Module = require('module');
try { require('./screeps-globals'); } catch (e) { /* optional */ }

let failures = 0;
function check(label, fn) {
    try {
        fn();
        console.log('ok   - ' + label);
    } catch (e) {
        failures++;
        console.log('FAIL - ' + label + ' :: ' + (e && e.message));
    }
}
function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'assertion failed');
}

const root = path.join(__dirname, '..');
const roots = [
    path.join(root, 'default', 'modules'),
    path.join(root, 'default'),
    path.join(root, 'default', 'prototypes'),
];
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request) {
    if (typeof request === 'string' && request[0] !== '.' && !path.isAbsolute(request)) {
        for (let i = 0; i < roots.length; i++) {
            const p = path.join(roots[i], request + '.js');
            if (fs.existsSync(p)) return p;
        }
    }
    return origResolve.apply(this, arguments);
};

const FIND_CREEPS_CODE = 2;
const FIND_SITES_CODE = 111;
if (typeof global.FIND_CREEPS === 'undefined') global.FIND_CREEPS = FIND_CREEPS_CODE;
if (typeof global.FIND_CONSTRUCTION_SITES === 'undefined') global.FIND_CONSTRUCTION_SITES = FIND_SITES_CODE;

const creeps = [{id: 'blocker', pos: {x: 10, y: 10}, my: false}];
const sites = [];
const room = {
    name: 'W1N1',
    find(code) {
        if (code === global.FIND_CREEPS) return creeps;
        if (code === global.FIND_CONSTRUCTION_SITES) return sites;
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
global.Game = Game;
if (typeof global.Memory === 'undefined') global.Memory = {};
if (typeof global._ === 'undefined') {
    try { global._ = require('lodash'); } catch (e) { /* optional */ }
}

const file = path.join(root, 'default', 'modules', 'squadEngine.js');
const hook = '\n;try{module.exports.__test={'
    + 'searchPath:typeof searchPath!=="undefined"?searchPath:null,'
    + 'costFor:typeof costFor!=="undefined"?costFor:null,'
    + 'SQUARE_MASK:typeof SQUARE_MASK!=="undefined"?SQUARE_MASK:null,'
    + 'BLOCKED:typeof BLOCKED!=="undefined"?BLOCKED:null,'
    + 'PLAIN:typeof PLAIN!=="undefined"?PLAIN:null};'
    + '}catch(e){module.exports.__testError=String(e&&e.stack||e);}\n';
const mod = new Module(file, module);
mod.filename = file;
mod.paths = Module._nodeModulePaths(path.dirname(file));
mod._compile(fs.readFileSync(file, 'utf8') + hook, file);
const T = mod.exports.__test;

const start = {x: 5, y: 5};
const goal = {x: 20, y: 5};
let cost1;
let res1;

function counting(grid, counter) {
    const fn = function (x, y) { counter.n++; return grid(x, y); };
    fn._squadGridKey = grid._squadGridKey;
    fn._squadFingerprint = grid._squadFingerprint;
    return fn;
}

check('module exposes searchPath/costFor/SQUARE_MASK', () => {
    assert(T, 'no test hook: ' + mod.exports.__testError);
    assert(typeof T.searchPath === 'function', 'searchPath missing');
    assert(typeof T.costFor === 'function', 'costFor missing');
    assert(Array.isArray(T.SQUARE_MASK) && T.SQUARE_MASK.length, 'SQUARE_MASK missing');
    assert(typeof T.BLOCKED === 'number' && typeof T.PLAIN === 'number', 'cost constants must be numbers');
});

check('costFor blocks the creep tile and carries stable keys', () => {
    Game.time = 100;
    cost1 = T.costFor('W1N1', {}, {});
    assert(cost1(10, 10) === T.BLOCKED, 'creep tile must be BLOCKED, got ' + cost1(10, 10));
    assert(cost1(10, 11) !== T.BLOCKED, 'neighbour must be open');
    assert(cost1(5, 5) < T.BLOCKED, 'plain tile must be below BLOCKED');
    assert(typeof cost1._squadFingerprint === 'string' && cost1._squadFingerprint.length > 0, 'fingerprint missing');
    assert(cost1._squadGridKey.indexOf('W1N1') === 0, 'grid token missing');
});

check('searchPath returns a complete east first step in open ground', () => {
    res1 = T.searchPath(start, goal, cost1, T.SQUARE_MASK, 0, 2000);
    assert(res1 && res1.dir, 'expected a first-step dir, got ' + JSON.stringify(res1));
    assert(!res1.incomplete, 'path should be complete');
    assert(res1.path.length > 1 && res1.path[1].x === 6 && Math.abs(res1.path[1].y - 5) <= 1,
        'first step should move east to x=6, got ' + JSON.stringify(res1.path[1]));
});

check('unchanged occupancy next tick reuses the result without costAt calls', () => {
    Game.time = 101;
    const cost2 = T.costFor('W1N1', {}, {});
    assert(cost2 !== cost1, 'per-tick cache must build a fresh closure');
    assert(cost2._squadFingerprint === cost1._squadFingerprint, 'fingerprint must be stable');
    const counter = {n: 0};
    const res2 = T.searchPath(start, goal, counting(cost2, counter), T.SQUARE_MASK, 0, 2000);
    assert(res2.dir === res1.dir, 'hit must return same dir');
    assert(res2.path[1].x === res1.path[1].x && res2.path[1].y === res1.path[1].y, 'hit must return same step');
    assert(counter.n === 0, 'cross-tick hit must not call costAt, calls=' + counter.n);
    res2.path.length = 0;
    const again = T.searchPath(start, goal, counting(cost2, {n: 0}), T.SQUARE_MASK, 0, 2000);
    assert(again.path.length > 1, 'cached path must not be mutated through returned copies');
});

check('a moved blocker changes the fingerprint and forces a fresh search', () => {
    creeps[0].pos = {x: 7, y: 5};
    Game.time = 102;
    const cost3 = T.costFor('W1N1', {}, {});
    assert(cost3._squadFingerprint !== cost1._squadFingerprint, 'fingerprint must change');
    assert(cost3(7, 5) === T.BLOCKED, 'new blocker tile must be BLOCKED');
    assert(cost3(10, 10) !== T.BLOCKED, 'old blocker tile must be free');
    const counter = {n: 0};
    const res3 = T.searchPath(start, goal, counting(cost3, counter), T.SQUARE_MASK, 0, 2000);
    assert(counter.n > 0, 'changed occupancy must miss the cache');
    assert(!(res3.path[1] && res3.path[1].x === 6 && res3.path[1].y === 5),
        'detour must not step east into the blocked footprint');
});

Module._resolveFilename = origResolve;
if (failures) {
    console.log(failures + ' failure(s)');
    process.exit(1);
}
console.log('all checks passed');
