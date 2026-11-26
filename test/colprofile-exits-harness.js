'use strict';

/*
 * Harness for the minHostileHops() exit lookup in module.colonyProfile.js.
 * Run with: node test/colprofile-exits-harness.js
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const MODULE_PATH = path.join(__dirname, '..', 'default', 'modules', 'module.colonyProfile.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

// Small fixture map: W1N1 - W1N2 - W1N3, with a hostile owner in W1N3.
const MAP = {
    W1N1: {top: 'W1N2'},
    W1N2: {bottom: 'W1N1', top: 'W1N3'},
    W1N3: {bottom: 'W1N2'},
};

function installGlobals(withRoomExits) {
    let describeCalls = 0;
    global.CREEP_LIFE_TIME = 1500;
    global.MY_USERNAME = 'me';
    global.FRIENDLIES = [];
    global.MY_ROOMS = ['W1N1'];
    global.INTEL = {W1N3: {name: 'W1N3', owner: 'enemy', lastObservation: 100}};
    global.Memory = {};

    const room = {
        name: 'W1N1',
        level: 5,
        controller: {my: true, level: 5, progress: 0, progressTotal: 1},
        memory: {},
        spawns: [],
        sources: [],
        myCreeps: [],
    };
    global.Game = {
        time: 100,
        rooms: {W1N1: room},
        map: {
            describeExits(name) {
                describeCalls++;
                return MAP[name] || null;
            },
        },
    };

    if (withRoomExits) {
        global.roomExits = name => MAP[name] || null;
    } else {
        delete global.roomExits;
    }

    return {getCalls: () => describeCalls};
}

function loadModule() {
    const mod = {exports: {}};
    const fakeRequire = name => {
        if (name === 'hcUtils') return {roomNameToWorld: () => ({x: 0, y: 0})};
        if (name === 'tools.profiler') return {registerObject() {}};
        throw new Error('unexpected require: ' + name);
    };
    new Function('require', 'module', 'exports', SOURCE)(fakeRequire, mod, mod.exports);
    return mod.exports;
}

function profileFor(withRoomExits) {
    const ctl = installGlobals(withRoomExits);
    const mod = loadModule();
    const profile = mod.getColonyProfile('W1N1');
    return {hops: profile.hostileHops, describeCalls: ctl.getCalls()};
}

// roomExits present: exits come from the cache, describeExits is never called.
{
    const r = profileFor(true);
    assert.strictEqual(r.describeCalls, 0, 'roomExits present: Game.map.describeExits must not be called');
    assert.strictEqual(r.hops, 2, 'roomExits present: hostile owner is two hops away');
}

// roomExits absent: fallback to Game.map.describeExits still works.
{
    const r = profileFor(false);
    assert.ok(r.describeCalls > 0, 'roomExits absent: Game.map.describeExits must be used');
    assert.strictEqual(r.hops, 2, 'roomExits absent: hostile owner is two hops away');
}

// Results are identical with and without the cache.
{
    const cached = profileFor(true);
    const raw = profileFor(false);
    assert.strictEqual(cached.hops, raw.hops, 'hostileHops must match between cached and raw exit lookup');
}

console.log('colprofile-exits-harness: all assertions passed');
