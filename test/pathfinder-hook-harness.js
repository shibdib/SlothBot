/*
 * The PathFinder clamp has to be the function pathing calls. A copied flag
 * on some other wrapper is not that, and a non-writable search still has to
 * be replaced. Run: node test/pathfinder-hook-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'tools.profiler') return {};
    return origRequire.apply(this, arguments);
};

let used = 10;
global.Game = {
    time: 1,
    cpu: {
        limit: 292,
        tickLimit: 500,
        bucket: 10000,
        getUsed: function () {
            used += 0.5;
            return used;
        },
    },
};
global.Memory = {};
global.PathFinder = {};

const watch = require(path.join(__dirname, '../default/modules/module.cpuWatch.js'));

let nativeCalls = 0;
function nativeSearch() {
    nativeCalls++;
    return {path: [{x: 1, y: 1, roomName: 'E1S1'}], ops: 10, cost: 1, incomplete: false};
}

function setSearch(fn, writable) {
    Object.defineProperty(global.PathFinder, 'search', {
        configurable: true,
        enumerable: true,
        writable: writable !== false,
        value: fn,
    });
}

function callSearch() {
    return global.PathFinder.search({roomName: 'E1S1'}, {pos: {roomName: 'E1S1'}}, {maxOps: 500});
}

setSearch(nativeSearch, false);
assert.strictEqual(watch.installPathFinderHook(), true, 'non-writable search can be replaced');
assert.notStrictEqual(global.PathFinder.search, nativeSearch);
nativeCalls = 0;
callSearch();
assert.strictEqual(nativeCalls, 1, 'the hook calls the previous search once');
const installed = global.PathFinder.search;
assert.strictEqual(watch.installPathFinderHook(), true);
assert.strictEqual(global.PathFinder.search, installed, 'a second arm keeps the same function');

function foreign() {
    return nativeSearch();
}
foreign._cpuWatchHook = true;
setSearch(foreign, true);
assert.strictEqual(watch.installPathFinderHook(), true);
assert.notStrictEqual(global.PathFinder.search, foreign, 'a copied flag is not our hook');
nativeCalls = 0;
callSearch();
assert.strictEqual(nativeCalls, 1, 're-arming a flagged wrapper still calls native once');

function profilerWrap(orig) {
    function wrapped() {
        return orig.apply(this, arguments);
    }
    if (orig._cpuWatchHook) wrapped._cpuWatchHook = orig._cpuWatchHook;
    return wrapped;
}
setSearch(profilerWrap(nativeSearch), true);
assert.strictEqual(watch.installPathFinderHook(), true);
nativeCalls = 0;
callSearch();
assert.strictEqual(nativeCalls, 1, 'arming after a profiler wrap does not double-call');

setSearch(nativeSearch, true);
assert.strictEqual(watch.installPathFinderHook(), true);
nativeCalls = 0;
callSearch();
assert.strictEqual(nativeCalls, 1, 'a replaced search is wrapped again');

const logs = [];
const origLog = console.log;
console.log = function (msg) { logs.push(String(msg)); };
setSearch(nativeSearch, true);
global.Game.time = 2;
watch.notePathFinderSearch({ops: 1, incomplete: false}, 0);
assert.strictEqual(watch.notePathFinderHookMiss(), true);
assert.strictEqual(watch.notePathFinderHookMiss(), false, 'the 0 CPU warning logs once');
console.log = origLog;
assert.ok(logs.length === 1 && logs[0].indexOf('0 CPU') !== -1, logs.join(' | '));

console.log('pathfinder-hook-harness ok');
