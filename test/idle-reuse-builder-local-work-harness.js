'use strict';
// Regression: a remote builder carrying energy with live build or repair work
// in its room must not be walked away by idle reuse, and the colony
// preemption must keep it working there even when its destination marker is stale.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', 'default');
const NOW = 1000;
const LOCAL = 'E41S28';
const SPAWN = 'E42S28';
const QUEUED = 'E43S28';
const BODY = ['work', 'carry', 'move'];

function setGlobals(creeps) {
    global.Game = {time: NOW, creeps, rooms: {}};
    global.INTEL = {};
    global.FIND_MY_CONSTRUCTION_SITES = 'mySites';
    global.FIND_STRUCTURES = 'structures';
}

function makeRoom(name, withSite) {
    return {
        name,
        find(type) {
            if (type === FIND_MY_CONSTRUCTION_SITES) return withSite ? [{id: 's1'}] : [];
            return [];
        },
    };
}

function makeBuilder(name, room, memory) {
    return {
        name,
        room,
        pos: {roomName: room.name},
        memory,
        body: BODY.slice(),
        store: {energy: 50},
        ticksToLive: 1400,
        spawning: false,
    };
}

function testIdleReuseKeepsBuilderWithLocalWork() {
    const reuse = require(path.join(ROOT, 'modules', 'spawning', 'idleReuse.js'));
    reuse.resetIdleRegistry();
    global.CREEP_HEAP = Object.create(null);
    setGlobals({});
    const room = makeRoom(LOCAL, true);
    // Stale destination: the builder sits in LOCAL with a site, but its
    // markers point at SPAWN. Only the local-work check can see the job.
    const creep = makeBuilder('b1', room, {role: 'remoteBuilder', destination: SPAWN, colony: SPAWN});
    Game.creeps[creep.name] = creep;
    const heap = global.CREEP_HEAP[creep.name] = {};
    heap.idleSince = NOW - 100;
    heap.idle = NOW + 5;
    reuse.noteIdle(creep);

    const reused = reuse.tryReassignIdle({name: SPAWN}, {
        role: 'remoteBuilder',
        destination: QUEUED,
        body: BODY,
    }, BODY);
    assert.strictEqual(reused, false, 'builder with local work must not be reassigned');
    assert.strictEqual(creep.memory.destination, SPAWN);
    assert.strictEqual(creep.memory._reuseTo, undefined);
}

function loadColony() {
    const file = path.join(ROOT, 'main.colony.js');
    const code = fs.readFileSync(file, 'utf8');
    const stub = new Proxy(function () {}, {
        get: () => stub,
        apply: () => stub,
    });
    const sandbox = {
        module: {exports: {}},
        require: () => stub,
        console,
        log: {e() {}, d() {}, a() {}},
        Game: global.Game,
        FIND_MY_CONSTRUCTION_SITES: global.FIND_MY_CONSTRUCTION_SITES,
        FIND_STRUCTURES: global.FIND_STRUCTURES,
        MY_ROOMS: [],
        ROOM_CPU_ARRAY: {},
        BUCKET_MAX: 10000,
        CREEP_LIFE_TIME: 1500,
        roomLink: () => '',
    };
    vm.runInNewContext(code, sandbox, {filename: file});
    return sandbox.module.exports;
}

function testColonyPreemptsBuilderWithLocalWork() {
    setGlobals({});
    const Colony = loadColony();
    const minion = {
        room: makeRoom(LOCAL, true),
        store: {energy: 50},
        memory: {role: 'remoteBuilder', destination: SPAWN, colony: SPAWN, _reuseTo: QUEUED},
    };
    assert.strictEqual(Colony.reuseWorkPreempt(minion), true);
    assert.strictEqual(minion.memory._reuseTo, undefined, 'reuse walk must be dropped');
    assert.strictEqual(minion.memory.destination, LOCAL);
    assert.strictEqual(minion.memory.working, true);
}

function testColonyLeavesBuilderWithoutLocalWork() {
    setGlobals({});
    const Colony = loadColony();
    const minion = {
        room: makeRoom(LOCAL, false),
        store: {energy: 50},
        memory: {role: 'remoteBuilder', destination: SPAWN, colony: SPAWN, _reuseTo: QUEUED},
    };
    assert.strictEqual(Colony.reuseWorkPreempt(minion), false);
    assert.strictEqual(minion.memory._reuseTo, QUEUED);
}

function main() {
    testIdleReuseKeepsBuilderWithLocalWork();
    testColonyPreemptsBuilderWithLocalWork();
    testColonyLeavesBuilderWithoutLocalWork();
    console.log('idle-reuse builder local-work harness: ok');
}

main();
