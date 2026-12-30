'use strict';
// Regression: observer creep-vision must read World's allCreeps census instead of
// a full Game.creeps for-in walk, and fall back to Game.creeps only when the
// census is missing or empty.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const src = fs.readFileSync(
    path.join(__dirname, '..', 'default', 'modules', 'module.observerController.js'),
    'utf8'
);

function loadObserver(gameCreeps, world) {
    const scans = {n: 0};
    const creepsProxy = new Proxy(gameCreeps, {
        ownKeys(target) {
            scans.n++;
            return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, prop) {
            return Reflect.getOwnPropertyDescriptor(target, prop);
        },
        get(target, prop) {
            return target[prop];
        },
    });
    const stub = {registerClass() {}};
    const sandbox = {
        module: {exports: {}},
        require: () => stub,
        console: {log() {}, error() {}},
        Game: {time: 100, creeps: creepsProxy, cpu: {getUsed: () => 0}},
        Memory: {},
        INTEL: {},
        MY_ROOMS: ['W0N0'],
    };
    sandbox.global = sandbox;
    if (world !== undefined) sandbox.world = world;
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    return {getRooms: sandbox.module.exports.getRoomsWithMyCreeps, scans: scans, sandbox: sandbox};
}

function creep(room, my) {
    return {my: my !== false, pos: {roomName: room}};
}

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// 1. Populated census: owned, remote, and military creeps are read from allCreeps.
{
    const census = [
        creep('W1N1'),
        creep('W2N2'),
        creep('W3N3'),
    ];
    const env = loadObserver({}, {allCreeps: census});
    const rooms = env.getRooms(100);
    check(rooms.has('W0N0'), 'owned room is in the vision set');
    check(rooms.has('W1N1') && rooms.has('W2N2') && rooms.has('W3N3'),
        'remote and military creep rooms come from allCreeps');
    check(env.scans.n === 0, 'populated census does not walk Game.creeps (scans=' + env.scans.n + ')');
}

// 2. The census is authoritative: a creep seen only through Game.creeps is not walked.
{
    const env = loadObserver({a: creep('W9N9')}, {allCreeps: [creep('W1N1')]});
    const rooms = env.getRooms(100);
    check(rooms.has('W1N1'), 'census room is included');
    check(!rooms.has('W9N9') && env.scans.n === 0,
        'populated census skips the Game.creeps walk');
}

// 3. Non-friendly entries in the census are ignored.
{
    const env = loadObserver({}, {allCreeps: [creep('W4N4', false)]});
    const rooms = env.getRooms(100);
    check(!rooms.has('W4N4'), 'hostile or non-my creep in census is ignored');
}

// 4. World missing: fall back to Game.creeps.
{
    const env = loadObserver({a: creep('W5N5')}, undefined);
    const rooms = env.getRooms(100);
    check(rooms.has('W5N5'), 'world missing falls back to Game.creeps');
    check(env.scans.n > 0, 'fallback walks Game.creeps');
}

// 5. World present but census empty: fall back to Game.creeps.
{
    const env = loadObserver({a: creep('W6N6')}, {allCreeps: []});
    const rooms = env.getRooms(100);
    check(rooms.has('W6N6'), 'empty census falls back to Game.creeps');
}

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exit(1);
}
console.log('observer creep census harness: all checks passed');
