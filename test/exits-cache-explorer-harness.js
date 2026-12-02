'use strict';
/*
 * Harness: explorer exit lookups route through roomExits when it is provided.
 * Run: node test/exits-cache-explorer-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'tools.profiler') return {registerClass() {}, registerFN: (fn) => fn};
    if (request === 'module.season') return {needsThoriumIntel: () => false, roomNorthValue: () => 0};
    return origLoad.apply(this, arguments);
};

const RoleExplorer = require(path.join(__dirname, '..', 'default', 'roles', 'role.explorer.js'));

const EXITS = {
    W1N1: {1: 'W2N1', 3: 'W1N2'},
    W2N1: {5: 'W2N2', 7: 'W1N1'},
    W1N2: {1: 'W1N1'},
    W2N2: {},
};

function installGlobals(time, withCache) {
    const mapCalls = [];
    const cacheCalls = [];
    global.Game = {
        time,
        creeps: {},
        map: {
            describeExits: (name) => {
                mapCalls.push(name);
                return EXITS[name] || null;
            },
            getRoomLinearDistance: () => 1,
        },
    };
    global.Memory = {};
    global.INTEL = {};
    global.MY_ROOMS = ['W1N1'];
    global.CREEP_LIFE_TIME = 1500;
    global.roomStatus = () => 'normal';
    if (withCache) {
        global.roomExits = (name) => {
            cacheCalls.push(name);
            return EXITS[name] || null;
        };
    } else {
        delete global.roomExits;
    }
    return {mapCalls, cacheCalls};
}

function makeExplorer(name) {
    const explorer = Object.create(RoleExplorer.prototype);
    explorer.room = {name: 'W1N1'};
    explorer.creep = {name, memory: {}};
    return explorer;
}

// 1. findBestLocalTarget uses roomExits when provided and never calls describeExits.
let t = installGlobals(1000, true);
const localCached = makeExplorer('harness-a').findBestLocalTarget(2);
assert.strictEqual(t.mapCalls.length, 0, 'local BFS must not call Game.map.describeExits when roomExits is provided');
assert.ok(t.cacheCalls.length > 0, 'local BFS must call roomExits when provided');
assert.ok(localCached, 'local BFS finds a target on the fixture map');

// 2. Without roomExits, describeExits is still used and the result is unchanged.
t = installGlobals(1001, false);
const localRaw = makeExplorer('harness-a').findBestLocalTarget(2);
assert.ok(t.mapCalls.length > 0, 'local BFS falls back to Game.map.describeExits when roomExits is absent');
assert.strictEqual(localCached, localRaw, 'local BFS result is unchanged between roomExits and describeExits');

// 3. findColonyGapTarget (gap BFS) uses roomExits when provided.
t = installGlobals(2000, true);
const gapCached = makeExplorer('harness-b').findColonyGapTarget();
assert.strictEqual(t.mapCalls.length, 0, 'gap BFS must not call Game.map.describeExits when roomExits is provided');
assert.ok(t.cacheCalls.length > 0, 'gap BFS must call roomExits when provided');
assert.ok(gapCached, 'gap BFS finds a target on the fixture map');

t = installGlobals(2001, false);
const gapRaw = makeExplorer('harness-b').findColonyGapTarget();
assert.ok(t.mapCalls.length > 0, 'gap BFS falls back to Game.map.describeExits when roomExits is absent');
assert.strictEqual(gapCached, gapRaw, 'gap BFS result is unchanged between roomExits and describeExits');

// 4. A null exits result from roomExits is handled without throwing.
t = installGlobals(3000, true);
global.roomExits = () => null;
const nullLocal = makeExplorer('harness-c').findBestLocalTarget(2);
assert.strictEqual(nullLocal, null, 'null exits from roomExits yield no local target');
assert.strictEqual(t.mapCalls.length, 0, 'null exits path must not fall back to describeExits when roomExits is provided');

console.log('exits-cache-explorer-harness: all asserts passed');
