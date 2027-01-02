'use strict';

// Regression: an uncommitted forming member stuck outside formColony was held
// as a wave member forever. It must be flagged for recycle once its walk stalls.

require('./screeps-globals');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const roleFile = path.join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js');

function loadRole(stubs) {
    const code = fs.readFileSync(roleFile, 'utf8');
    const module = {exports: {}};
    const sandbox = {
        module,
        exports: module.exports,
        require(name) {
            if (stubs && name in stubs) return stubs[name];
            return new Proxy(function () {}, {
                get: () => () => undefined,
                apply: () => undefined,
            });
        },
        console: {log() {}, error() {}},
        log: {a() {}, e() {}, d() {}, w() {}, i() {}},
        _: {
            filter: (list, fn) => Object.values(list || {}).filter(fn),
            find: (list, fn) => Object.values(list || {}).find(fn),
            some: (list, fn) => Object.values(list || {}).some(fn),
            size: (list) => Object.keys(list || {}).length,
        },
        Game: {
            time: 1000,
            creeps: {},
            rooms: {},
            map: {
                getRoomLinearDistance: (a, b) => Math.abs(a.charCodeAt(1) - b.charCodeAt(1)),
                findRoute: (from, to) => [{exit: 7, room: to}],
            },
        },
        Memory: {targetRooms: {W5N1: {type: 'siege'}}},
        RoomPosition: function (x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; },
    };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, {filename: roleFile});
    return {Role: module.exports, sandbox};
}

const {Role, sandbox} = loadRole();
// The constructor runs the whole role for a live creep. Only holdForWave is under test.
const role = Object.create(Role.prototype);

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
    shibMove(target) { moves.push(target); return 0; },
    // Other wave members are still on the way, so the wave-level give-up stays quiet.
    waveStillIncoming: () => true,
};
role.creep = creep;
role.room = creep.room;
role.squad = null;
sandbox.Game.creeps[creep.name] = creep;

let recycleAsk = false;
// The creep never changes room, so its walk makes no progress.
for (let t = 0; t < 1000; t++) {
    role.holdForWave(creep);
    if (creep.memory.recycleAsk) { recycleAsk = true; break; }
    sandbox.Game.time++;
}

assert(moves.length > 0, 'an uncommitted member outside formColony walks toward it');
assert(recycleAsk, 'a member whose walk stalls is flagged with recycleAsk');

// A staged quad in a neighbor room must hold, not be walked away or recycled.
function testStagedQuadHolds() {
    const {Role, sandbox} = loadRole();
    const role = Object.create(Role.prototype);
    const moved = [];
    const quad = {
        name: 'quad1',
        id: 'quad1',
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
            boosts: {requestedBoosts: {XZH2O: {amount: 30}}, labs: {}},
        },
        moveTo(target) { moved.push(target); return 0; },
        shibMove(target) { moved.push(target); return 0; },
        waveStillIncoming: () => true,
    };
    sandbox.Game.creeps[quad.name] = quad;
    role.creep = quad;
    role.room = quad.room;
    role.squad = null;
    for (let t = 0; t < 400; t++) {
        role.holdForWave(quad);
        assert(!quad.memory.recycleAsk, 'a staged quad member is not flagged for recycle');
        sandbox.Game.time++;
    }
    assert(moved.length === 0, 'a staged quad member outside formColony is not walked away alone');
}

// A reused body on a detour: 3 rooms away in a straight line, 8 route hops.
function testDetourAdvance() {
    const {Role, sandbox} = loadRole();
    sandbox.Game.map.getRoomLinearDistance = () => 3;
    sandbox.Game.map.findRoute = (from) => new Array(Number(from[1])).fill({exit: 3});

    const body = [{type: 'move', hits: 100}];
    const walker = {
        name: 'reuse1',
        id: 'reuse1',
        my: true,
        spawning: false,
        ticksToLive: 1400,
        hits: 100,
        hitsMax: 100,
        body,
        room: {name: 'E8N1'},
        pos: {x: 10, y: 10},
        memory: {idleMil: 999},
        moveTo: () => 0,
        shibMove: () => 0,
        waveStillIncoming: () => true,
    };
    sandbox.Game.creeps[walker.name] = walker;
    sandbox.Memory._idleMil = [walker.name];

    const spawnFile = path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnIdleMilitary.js');
    const spawnSandbox = {
        module: {exports: {}},
        require: (name) => (name === 'hcCombatAdapt' ? {pickClaim: (list) => list[0]} : {}),
        Game: sandbox.Game,
        Memory: sandbox.Memory,
        COMBAT_ROLES: ['longbowSquad'],
    };
    vm.createContext(spawnSandbox);
    vm.runInContext(fs.readFileSync(spawnFile, 'utf8'), spawnSandbox, {filename: spawnFile});
    const claimed = spawnSandbox.module.exports.claim({name: 'W1N1'}, {
        role: 'longbowSquad',
        military: true,
        operation: 'siege',
        destination: 'W5N1',
        misc: {waitFor: 4},
    }, body);
    assert(claimed === walker, 'the idle body is claimed into the wave');

    const walkRole = Object.create(Role.prototype);
    walkRole.creep = walker;
    walkRole.room = walker.room;
    walkRole.squad = null;
    for (let hops = 8; hops >= 1; hops--) {
        walker.room.name = 'E' + hops + 'N1';
        for (let t = 0; t < 100; t++) {
            walkRole.holdForWave(walker);
            assert(!walker.memory.recycleAsk, 'a member advancing on a detour is not recycled');
            sandbox.Game.time++;
        }
    }
}

// A just-spawned or boosting mate has no progress stamp yet.
function testUnstampedMate() {
    const protoFile = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.creep.js');
    const stub = new Proxy(function () {}, {
        get: (target, prop) => (prop === 'tickBag' ? () => ({}) : () => undefined),
    });
    function Creep() {}
    const memory = () => ({
        role: 'longbowSquad',
        operation: 'siege',
        destination: 'W5N1',
        colony: 'W1N1',
        misc: {waitFor: 4, formColony: 'W1N1'},
    });
    const mate = {id: 'mate', my: true, spawning: false, room: {name: 'W2N1'}, memory: memory()};
    const protoSandbox = {
        module: {exports: {}},
        require: () => stub,
        console: {log() {}, error() {}},
        log: {a() {}, e() {}, d() {}, w() {}, i() {}},
        Creep,
        Game: {time: 1000, creeps: {mate}, rooms: {}},
        Memory: {creeps: {}},
    };
    protoSandbox.global = protoSandbox;
    vm.createContext(protoSandbox);
    vm.runInContext(fs.readFileSync(protoFile, 'utf8'), protoSandbox, {filename: protoFile});
    const incoming = () => Creep.prototype.waveStillIncoming.call({id: 'lead', memory: memory()}, true);

    assert(incoming(), 'an unstamped out-of-room mate still counts as incoming');
    protoSandbox.Game.time += 201;
    assert(!incoming(), 'a mate with no progress expires after the window');
}

// A fully boosted quad that misses the shape clock is released, never recycled.
function testBoostedShapeTimeoutParks() {
    const parked = [];
    const {Role, sandbox} = loadRole({
        spawnIdleMilitary: {park: (c) => { parked.push(c.name); return true; }},
    });
    sandbox.roomLink = (name) => name;
    // formSince must stay non-zero: 0 reads as "clock not started".
    sandbox.Game.time = 5000;
    const wave = ['q1', 'q2', 'q3', 'q4'].map((name) => ({
        name,
        id: name,
        my: true,
        ticksToLive: 1000,
        room: {name: 'W1N1'},
        memory: {
            operation: 'siege',
            destination: 'W5N1',
            colony: 'W1N1',
            hasBoosted: ['XZHO2'],
            misc: {waitFor: 4, formColony: 'W1N1'},
        },
    }));
    const leader = wave[0];
    leader.memory.leader = true;
    leader.memory.misc.formSince = sandbox.Game.time - 1000;

    const role = Object.create(Role.prototype);
    role.creep = leader;
    role.room = leader.room;
    let recycled = 0;
    role.recycleForming = () => { recycled++; };
    role.sameWaveLiveInRoom = () => wave;
    role.sameWaveLive = () => wave;
    role.needsAdjacentHealer = () => false;
    role.waveBoostReport = () => ({complete: true, gaps: []});
    role.formationReady = () => false;
    role.waveShapeMembers = () => [];

    role.finishFormingWave(leader);
    assert(recycled === 0, 'a boosted wave is not recycled when the shape clock expires');
    assert.deepStrictEqual(parked, ['q1', 'q2', 'q3', 'q4'], 'every boosted member is released to idle');
}

testBoostedShapeTimeoutParks();
testStagedQuadHolds();
testDetourAdvance();
testUnstampedMate();
console.log('PASS longbow forming walk stall');
