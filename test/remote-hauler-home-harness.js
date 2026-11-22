/*
 * Loaded remote haulers cross the next hop toward home.
 * No Screeps VM. Run: node test/remote-hauler-home-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/modules/spawning'),
    path.join(ROOT, 'default/prototypes'),
];

function parseRoom(roomName) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
    if (!m) return null;
    let x = parseInt(m[2], 10);
    let y = parseInt(m[4], 10);
    if (m[1] === 'W') x = -x - 1;
    if (m[3] === 'S') y = -y - 1;
    return {x: x, y: y};
}

function roomName(x, y) {
    return (x < 0 ? 'W' + (-x - 1) : 'E' + x) + (y < 0 ? 'S' + (-y - 1) : 'N' + y);
}

global.Game = {
    time: 1000,
    map: {
        describeExits(name) {
            const p = parseRoom(name);
            if (!p) return null;
            return {
                1: roomName(p.x, p.y + 1),
                3: roomName(p.x + 1, p.y),
                5: roomName(p.x, p.y - 1),
                7: roomName(p.x - 1, p.y),
            };
        },
        getRoomLinearDistance(a, b) {
            const pa = parseRoom(a);
            const pb = parseRoom(b);
            if (!pa || !pb) return Infinity;
            return Math.max(Math.abs(pa.x - pb.x), Math.abs(pa.y - pb.y));
        },
    },
};

const ROUTES = {
    'W1N1|W3N1': ['W1N1', 'W2N1', 'W3N1'],
};

const cache = Object.create(null);
cache.remoteMining = {
    exports: {
        getMiningRouteRooms(colony, remote) {
            return ROUTES[colony + '|' + remote] || [];
        },
    },
};

function resolve(name) {
    for (let i = 0; i < DIRS.length; i++) {
        const file = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(file)) return file;
    }
    throw new Error('missing module ' + name);
}

function localRequire(name) {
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
    }
}

const pathUtils = localRequire('pathUtils');
const route = ROUTES['W1N1|W3N1'];

assert(pathUtils.nextHaulRoom('W3N1', 'W1N1', route) === 'W2N1',
    'a loaded hauler in the remote walks back to the middle room');
assert(pathUtils.nextHaulRoom('W2N1', 'W1N1', route) === 'W1N1',
    'the middle room walks into the colony');
assert(pathUtils.nextHaulRoom('W1N1', 'W3N1', route) === 'W2N1',
    'an empty hauler leaves the colony toward the remote');
assert(pathUtils.nextHaulRoom('W2N1', 'W3N1', route) === 'W3N1',
    'the outbound hop from the middle room is the remote');
assert(pathUtils.nextHaulRoom('W1N1', 'W1N1', route) === 'W1N1',
    'already home stays home');
assert(pathUtils.nextHaulRoom('W8N1', 'W1N1', null) === 'W7N1',
    'no saved route still steps toward the colony');

function hauler(room, carrying, over) {
    return Object.assign({
        room: {name: room},
        store: {getUsedCapacity() { return carrying; }},
        memory: {
            role: 'remoteHauler',
            colony: 'W1N1',
            destination: 'W1N1',
            other: {remoteRoom: 'W3N1'},
        },
    }, over);
}

assert(pathUtils.creepTravelRoom(hauler('W3N1', 0)) === 'W3N1',
    'an empty hauler already in the remote stays aimed at it');
assert(pathUtils.creepTravelRoom(hauler('W1N1', 0)) === 'W2N1',
    'an empty hauler in the colony aims at the first hop');
assert(pathUtils.creepTravelRoom(hauler('W3N1', 1600)) === 'W2N1',
    'a full hauler aims at the hop home, not the colony');
assert(pathUtils.creepTravelRoom(hauler('W2N1', 1600)) === 'W1N1',
    'a full hauler in the middle room aims at the colony');
assert(pathUtils.creepTravelRoom(hauler('W1N1', 1600)) === 'W1N1',
    'a full hauler at home aims at the colony');

const home = pathUtils.creepTravelRoom(hauler('W3N1', 800));
const exits = Game.map.describeExits('W3N1');
assert(exits[3] === home, 'the east exit is the room borderCheck will allow');
assert(home !== 'W1N1', 'the colony two rooms away is not that exit');

assert(pathUtils.creepTravelRoom({
    room: {name: 'W3N1'},
    memory: {role: 'hauler', destination: 'W1N1'},
}) === 'W1N1', 'other roles keep their destination');

// (9 - dir) % 8 + 1 left TOP (1) and BOTTOM (5) unchanged.
assert(pathUtils.reverseDirection(1) === 5, 'home step reverses TOP to BOTTOM');
assert(pathUtils.reverseDirection(5) === 1, 'home step reverses BOTTOM to TOP');
assert(pathUtils.reverseDirection(3) === 7, 'home step reverses RIGHT to LEFT');
assert(pathUtils.reverseDirection(7) === 3, 'home step reverses LEFT to RIGHT');
assert(pathUtils.reverseDirection(2) === 6, 'home step reverses TOP_RIGHT');
assert(pathUtils.reverseDirection(8) === 4, 'home step reverses TOP_LEFT');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('remote-hauler-home-harness ok');
