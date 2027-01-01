'use strict';

// Regression: an uncommitted forming member stuck outside formColony was held
// as a wave member forever. It must be flagged for recycle once its walk stalls.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const roleFile = path.join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js');

function loadRole() {
    const code = fs.readFileSync(roleFile, 'utf8');
    const module = {exports: {}};
    const sandbox = {
        module,
        exports: module.exports,
        require(name) {
            return new Proxy(function () {}, {
                get: () => () => undefined,
                apply: () => undefined,
            });
        },
        console: {log() {}, error() {}},
        Game: {
            time: 1000,
            creeps: {},
            rooms: {},
            map: {getRoomLinearDistance: (a, b) => Math.abs(a.charCodeAt(1) - b.charCodeAt(1))},
        },
        Memory: {},
        RoomPosition: function (x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; },
        ERR_NO_PATH: -2,
    };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, {filename: roleFile});
    return module.exports;
}

const Role = loadRole();
const role = typeof Role === 'function' ? new Role() : Role;

const moves = [];
const creep = {
    name: 'stuck1',
    id: 'stuck1',
    my: true,
    spawning: false,
    ticksToLive: 1400,
    hits: 1000,
    hitsMax: 1000,
    room: {name: 'W2N1'},
    pos: {x: 10, y: 10},
    memory: {
        operation: 'siege',
        destination: 'W5N1',
        colony: 'W1N1',
        misc: {waitFor: 4, formColony: 'W1N1'},
    },
    moveTo(target) { moves.push(target); return 0; },
};

let recycleAsk = false;
for (let t = 0; t < 200; t++) {
    role.holdForWave(creep);
    if (creep.memory.recycleAsk) { recycleAsk = true; break; }
    Game.time++;
}

assert(moves.length > 0, 'an uncommitted member outside formColony walks toward it');
assert(recycleAsk, 'a member whose walk stalls is flagged with recycleAsk');
console.log('PASS longbow forming walk stall');
