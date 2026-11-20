'use strict';

/*
 * Node checks for module.cpuWatch pfSearch and timeMove.
 * Run: node test/pf-search-harness.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/prototypes'),
];

let clock = 0;
global.Game = {
    time: 1,
    cpu: {getUsed: () => (clock += 0.5), tickLimit: 500, bucket: 10000},
    rooms: {},
    creeps: {},
    market: undefined,
};
global.Memory = {};
global.RawMemory = {};
global.INTEL = {};
global.MY_ROOMS = [];

// Engine-style PathFinder: search is non-writable.
const pathFinderStub = {};
Object.defineProperty(pathFinderStub, 'search', {
    value: () => ({path: [], ops: 7, incomplete: false}),
    writable: false,
    enumerable: true,
});
global.PathFinder = pathFinderStub;
const originalSearch = PathFinder.search;

function resolve(name) {
    for (let i = 0; i < DIRS.length; i++) {
        const file = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(file)) return file;
    }
    throw new Error('missing module ' + name);
}

const cache = Object.create(null);
function localRequire(name) {
    if (name === 'tools.profiler') return {registerFN(fn) { return fn; }, registerClass() {}, wrap(fn) { return fn; }};
    if (cache[name]) return cache[name].exports;
    const file = resolve(name);
    const module = {exports: {}};
    cache[name] = module;
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, localRequire, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    } else {
        console.log('PASS ' + msg);
    }
}

const cpuWatch = localRequire('module.cpuWatch');

assert(typeof global.pfSearch === 'function', 'global.pfSearch is a function');
assert(PathFinder.search === originalSearch, 'PathFinder.search is untouched by installHooks');

const origin = {x: 1, y: 1, roomName: 'W1N1'};
const goal = {pos: {x: 5, y: 5, roomName: 'W1N1'}, range: 1};

Game.time = 10;
cpuWatch.pathingSnapshot();
pfSearchTwice();

function pfSearchTwice() {
    global.pfSearch(origin, goal, {maxOps: 100});
    global.pfSearch(origin, goal, {maxOps: 100});
    const snap = cpuWatch.pathingSnapshot();
    assert(snap.searches === 2, 'two pfSearch calls count as two searches, got ' + snap.searches);
    assert(snap.ops === 14, 'ops sum to 14, got ' + snap.ops);
    assert(snap.cpu > 0, 'pathing cpu is > 0, got ' + snap.cpu);
}

// timeMove: nested wrapped call only bills the outer call.
Game.time = 20;
const inner = cpuWatch.timeMove(function () { return 5; });
const outer = cpuWatch.timeMove(function () { return inner.call(this); });
const ret = outer();
assert(ret === 5, 'timeMove returns the wrapped value');
const mv = cpuWatch.moveSnapshot();
assert(mv.calls === 1, 'nested timeMove counts once, got ' + mv.calls);
assert(mv.cpu > 0, 'timeMove cpu is > 0, got ' + mv.cpu);

Game.time = 21;
const reset = cpuWatch.moveSnapshot();
assert(reset.calls === 0, 'move counters reset on a new tick, got ' + reset.calls);

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('pf search harness ok');
