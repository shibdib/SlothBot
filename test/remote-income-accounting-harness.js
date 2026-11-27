/*
 * Remote income accounting: delivered energy counted once per hauler per tick,
 * counted only inside the owned colony, and the spawn-cost ledger rebuilt
 * after a global reset.
 * Run: node test/remote-income-accounting-harness.js
 */
'use strict';
const assert = require('assert');
const path = require('path');

global.BODYPART_COST = {
    move: 50, work: 100, carry: 50, claim: 600, attack: 80, ranged_attack: 150, heal: 250, tough: 10,
};
global.CREEP_LIFE_TIME = 1500;
global.CREEP_CLAIM_LIFE_TIME = 600;
global.RESOURCE_ENERGY = 'energy';
global.MY_ROOMS = ['E49S27'];
global.Memory = {};
global.Game = {time: 1000, creeps: {}, rooms: {}, cpu: {bucket: 10000, limit: 20}};

const remote = require(path.join(__dirname, '../default/modules/remoteCpu.js'));

const COLONY = 'E49S27';
const REMOTE = 'E49S26';

function reset() {
    global._remoteCpu = null;
    Game.creeps = {};
    Game.rooms = {};
}

function hauler(name, room, energy) {
    return {
        name: name,
        room: {name: room},
        store: {energy: energy},
        body: [{type: 'carry'}, {type: 'carry'}, {type: 'move'}],
        memory: {role: 'remoteHauler', colony: COLONY, other: {remoteRoom: REMOTE}},
    };
}

function body(types) {
    return types.map((type) => ({type: type, hits: 100}));
}

// (a) Two OK transfers by one creep in one tick count once; another creep still counts.
function testSameTickCountedOnce() {
    reset();
    Game.time = 100;
    remote.noteRemoteDelivery(REMOTE, 50, 'h1');
    remote.noteRemoteDelivery(REMOTE, 50, 'h1');
    assert.strictEqual(global._remoteCpu.delivered[REMOTE], 50,
        'two transfers by one creep in one tick count once');
    remote.noteRemoteDelivery(REMOTE, 30, 'h2');
    assert.strictEqual(global._remoteCpu.delivered[REMOTE], 80,
        'a second creep in the same tick still counts');
}

// (b) A hauler carrying 500 inside the colony records exactly 500 over two ticks.
function testColonyDeliveryMatchesCargo() {
    reset();
    const h = hauler('h1', COLONY, 500);
    let total = 0;
    Game.time = 200;
    total += remote.measureHaulerDelivery(h);
    remote.foldTick();
    Game.time = 201;
    h.store.energy = 250;
    total += remote.measureHaulerDelivery(h);
    remote.foldTick();
    Game.time = 202;
    h.store.energy = 0;
    total += remote.measureHaulerDelivery(h);
    remote.foldTick();
    assert.strictEqual(total, 500, 'colony drop-offs total exactly the carried 500');
}

// (b) Nothing is recorded while the hauler is outside the colony room.
function testNothingOutsideColony() {
    reset();
    const h = hauler('h2', REMOTE, 500);
    let total = 0;
    Game.time = 300;
    total += remote.measureHaulerDelivery(h);
    remote.foldTick();
    Game.time = 301;
    h.store.energy = 0;
    total += remote.measureHaulerDelivery(h);
    remote.foldTick();
    assert.strictEqual(total, 0, 'a drop at the remote is not delivered income');
    assert.ok(!(global._remoteCpu.delivered && global._remoteCpu.delivered[REMOTE]),
        'nothing is booked for the remote while outside the colony');
}

// (c) Over 300 ticks: delivered <= harvested + (start - end) of the container.
function testConservation() {
    reset();
    const h = hauler('h3', REMOTE, 0);
    const container = {energy: 0};
    const start = container.energy;
    const CAP = 250;
    let harvested = 0;
    let delivered = 0;
    for (let t = 0; t < 300; t++) {
        Game.time = 1000 + t;
        const phase = t % 25;
        let room;
        if (phase === 0 || (phase >= 4)) room = REMOTE;
        else room = COLONY;
        h.room = {name: room};

        container.energy += 10;
        harvested += 10;

        delivered += remote.measureHaulerDelivery(h);
        remote.foldTick();

        if (phase === 0) {
            const take = Math.min(container.energy, CAP);
            container.energy -= take;
            h.store.energy += take;
        }
        if (phase === 2) {
            h.store.energy = 0;
        }
    }
    assert.ok(delivered > 0, 'the simulated hauler delivered energy');
    assert.ok(delivered <= harvested + (start - container.energy),
        'delivered ' + delivered + ' exceeds harvested ' + harvested + ' plus container delta');
}

// (d) After a global reset, the rebuilt ledger matches bodyCost / life within 1%.
function testSpawnLedgerRebuiltAfterReset() {
    reset();
    Game.time = 5000;
    Game.creeps = {
        a: {
            name: 'a',
            ticksToLive: 1200,
            body: body(['work', 'carry', 'move']),
            memory: {role: 'remoteHarvester', colony: COLONY, destination: REMOTE, other: {}},
        },
        b: {
            name: 'b',
            ticksToLive: 900,
            body: body(['carry', 'carry', 'carry', 'carry', 'move', 'move', 'move', 'move']),
            memory: {role: 'remoteHauler', colony: COLONY, other: {remoteRoom: REMOTE}},
        },
        c: {
            name: 'c',
            ticksToLive: 400,
            body: body(['claim', 'claim', 'move', 'move']),
            memory: {role: 'reserver', colony: COLONY, destination: REMOTE},
        },
    };
    const expected = 200 / 1500 + 400 / 1500 + 1300 / 600;
    remote.foldTick();
    const got = remote.activeSpawnPerTick(REMOTE);
    assert.ok(Math.abs(got - expected) <= expected * 0.01,
        'rebuilt spawn ledger ' + got + ' should match ' + expected);
    Game.time += 1;
    remote.foldTick();
    const again = remote.activeSpawnPerTick(REMOTE);
    assert.ok(Math.abs(again - expected) <= expected * 0.01,
        'rebuild runs once per global, not per tick: ' + again);
}

// (e) Owned-room destinations and non-remote roles record nothing.
function testOwnedAndNonRemoteRecordNothing() {
    reset();
    Game.time = 6000;
    remote.noteRemoteDelivery(COLONY, 100, 'x');
    assert.ok(!(global._remoteCpu.delivered && global._remoteCpu.delivered[COLONY]),
        'delivery to an owned room is not remote income');
    remote.noteRemoteSpawn({role: 'remoteHauler', colony: COLONY, other: {remoteRoom: COLONY}}, 1000);
    assert.strictEqual(global._remoteCpu.spawns.length, 0, 'spawn cost for an owned room is not remote');
    remote.noteRemoteSpawn({role: 'drone', colony: COLONY, destination: REMOTE}, 1000);
    assert.strictEqual(global._remoteCpu.spawns.length, 0, 'a non-remote role adds no remote spawn cost');
    const h = hauler('h9', COLONY, 500);
    h.memory.other.remoteRoom = COLONY;
    remote.measureHaulerDelivery(h);
    h.store.energy = 0;
    remote.measureHaulerDelivery(h);
    assert.ok(!(global._remoteCpu.delivered && global._remoteCpu.delivered[COLONY]),
        'a hauler whose remote is an owned room books nothing');
}

// (f) A pending spawn start noted before the first fold after a reset must not
// suppress the live-creep rebuild. Live creeps are counted once, the pending
// start is kept, and a later fold in the same global does not double them.
function testPendingSpawnDoesNotSuppressRebuild() {
    reset();
    Game.time = 7000;
    Game.creeps = {
        a: {
            name: 'a',
            ticksToLive: 1200,
            body: body(['work', 'carry', 'move']),
            memory: {role: 'remoteHarvester', colony: COLONY, destination: REMOTE, other: {}},
        },
        b: {
            name: 'b',
            ticksToLive: 900,
            body: body(['carry', 'carry', 'carry', 'carry', 'move', 'move', 'move', 'move']),
            memory: {role: 'remoteHauler', colony: COLONY, other: {remoteRoom: REMOTE}},
        },
        c: {
            name: 'c',
            ticksToLive: 400,
            body: body(['claim', 'claim', 'move', 'move']),
            memory: {role: 'reserver', colony: COLONY, destination: REMOTE},
        },
    };
    const liveExpected = 200 / 1500 + 400 / 1500 + 1300 / 600;
    const pendingMem = {role: 'remoteHauler', colony: COLONY, other: {remoteRoom: REMOTE}};
    const pendingCost = 1000;
    const pendingExpected = pendingCost / 1500;

    // spawnBuild calls noteRemoteSpawn during world(), before foldTick.
    remote.noteRemoteSpawn(pendingMem, pendingCost);
    remote.foldTick();
    const first = remote.activeSpawnPerTick(REMOTE);
    const firstExpected = liveExpected + pendingExpected;
    assert.ok(Math.abs(first - firstExpected) <= firstExpected * 0.01,
        'pending start plus live creeps on first fold: ' + first + ' should match ' + firstExpected);
    assert.strictEqual(global._remoteCpu.rebuilt, true, 'rebuild flag is set after the first fold');
    assert.strictEqual(global._remoteCpu.spawns.length, 4,
        'three live creeps and one pending start are in the ledger');

    // Next tick in the same global: no second rebuild, pending start still there.
    Game.time += 1;
    remote.foldTick();
    const again = remote.activeSpawnPerTick(REMOTE);
    assert.ok(Math.abs(again - firstExpected) <= firstExpected * 0.01,
        'live creeps are not doubled on the next fold: ' + again + ' should match ' + firstExpected);
    const pendingStill = global._remoteCpu.spawns.filter((s) => s.k === 'spawn' && s.r === REMOTE);
    assert.ok(pendingStill.length >= 1, 'the pending spawn start persists across folds');
    assert.strictEqual(global._remoteCpu.spawns.length, 4,
        'no duplicate live entries after a second fold in the same global');
}

testSameTickCountedOnce();
testColonyDeliveryMatchesCargo();
testNothingOutsideColony();
testConservation();
testSpawnLedgerRebuiltAfterReset();
testOwnedAndNonRemoteRecordNothing();
testPendingSpawnDoesNotSuppressRebuild();
console.log('remote income accounting harness ok');
