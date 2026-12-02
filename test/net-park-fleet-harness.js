/*
 * A remote parked by the budget (netHeld: net or energy-per-CPU floor) must
 * not strand its fleet or keep paying for its guard:
 *   - a loaded remote hauler is NOT parked, never drops cargo, and any cargo
 *     goes home (shouldDeliver) instead of idling in the colony;
 *   - an empty parked remote hauler / miner is recycled;
 *   - low-power parking keeps its old behavior (park, drop outside);
 * Seen live: E35S17 held 10 E35S16 haulers (3200 energy in cargo) idle for a
 * floor-parked SK room. (The parked-guard queue is owned by #298.)
 * No Screeps VM. Run: node test/net-park-fleet-harness.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

global.RESOURCE_ENERGY = 'energy';
global.CARRY_CAPACITY = 50;
global.Game = {time: 1000, rooms: {}, creeps: {}};
global.INTEL = {};

let held = {};
const stubs = {
    remoteBudget: {netHeld: (room) => !!held[room]},
};
const originalLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.apply(this, arguments);
};
const lowPower = require(path.join(ROOT, 'default/modules/module.lowPower.js'));

function view(over) {
    return Object.assign({
        lowPower: false, netPark: true, role: 'remoteHauler', job: false, fleeNuke: false,
        operation: false, military: false, recycling: false, sk: false, threat: false,
        onExit: false, energy: 0, cargo: 0, outside: false,
    }, over);
}

function testDecision() {
    const loaded = lowPower.parkDecision(view({energy: 1200, cargo: 1200}));
    assert.deepStrictEqual(loaded, {park: false, drop: false}, 'a loaded hauler of a parked remote keeps running home');
    const loadedOut = lowPower.parkDecision(view({energy: 1200, cargo: 1200, outside: true}));
    assert.strictEqual(loadedOut.park, false, 'a loaded hauler outside the colony is not parked either');
    assert.strictEqual(loadedOut.drop, false, 'and its cargo is never dropped');
    const minerals = lowPower.parkDecision(view({energy: 0, cargo: 300}));
    assert.strictEqual(minerals.park, false, 'non-energy cargo is cargo too');

    const empty = lowPower.parkDecision(view());
    assert.strictEqual(empty.park, true);
    assert.strictEqual(empty.recycle, true, 'an empty parked hauler is recycled');
    assert.strictEqual(empty.drop, false);

    const miner = lowPower.parkDecision(view({role: 'remoteHarvester', energy: 50, cargo: 50, outside: true}));
    assert.strictEqual(miner.park, true, 'a miner parks even with a trickle in its store');
    assert.strictEqual(miner.drop, false, 'a net park never drops the trickle');
    assert.strictEqual(miner.recycle, true);

    // Unchanged exemptions.
    assert.strictEqual(lowPower.parkDecision(view({sk: true})).park, false, 'a keeper room still runs safety');
    assert.strictEqual(lowPower.parkDecision(view({threat: true})).park, false);
    assert.strictEqual(lowPower.parkDecision(view({onExit: true})).park, false);
    assert.strictEqual(lowPower.parkDecision(view({recycling: true})).park, false);
    assert.strictEqual(lowPower.parkDecision(view({role: 'hauler'})).park, false);

    // Low power keeps the old rules: park loaded, drop outside, no recycle.
    const lp = lowPower.parkDecision(view({lowPower: true, netPark: false, energy: 800, cargo: 800, outside: true}));
    assert.deepStrictEqual(lp, {park: true, drop: true});
    const lpHome = lowPower.parkDecision(view({lowPower: true, netPark: false, energy: 800, cargo: 800}));
    assert.deepStrictEqual(lpHome, {park: true, drop: false});
}

function fakeCreep(over) {
    const calls = {recycle: 0, drop: 0, idle: 0};
    const o = Object.assign({
        role: 'remoteHauler', used: 0, room: 'E1S1', hostiles: false, remote: 'E1S2', colony: 'E1S1',
    }, over);
    const store = {getUsedCapacity: () => o.used, energy: o.used};
    return {
        calls,
        name: 'c1',
        memory: {role: o.role, colony: o.colony, other: {remoteRoom: o.remote}},
        store,
        pos: {x: 20, y: 20},
        room: {name: o.room, hostileCreeps: o.hostiles ? [{}] : [], memory: {}},
        recycleCreep() { calls.recycle++; return true; },
        drop() { calls.drop++; },
        idleFor() { calls.idle++; return true; },
    };
}

function testParkCreep() {
    global.Game = {time: 1000, rooms: {E1S1: {name: 'E1S1', memory: {}}}, creeps: {}};
    held = {E1S2: true};

    const full = fakeCreep({used: 1200});
    assert.strictEqual(lowPower.parkCreep(full), false, 'loaded hauler runs its role');
    assert.deepStrictEqual(full.calls, {recycle: 0, drop: 0, idle: 0}, 'and is not idled, dropped or recycled');
    const fullAway = fakeCreep({used: 1200, room: 'E1S2'});
    assert.strictEqual(lowPower.parkCreep(fullAway), false);
    assert.strictEqual(fullAway.calls.drop, 0, 'cargo outside is not dropped by a net park');

    const empty = fakeCreep({used: 0});
    assert.strictEqual(lowPower.parkCreep(empty), true);
    assert.strictEqual(empty.calls.recycle, 1, 'an empty hauler of a parked remote is recycled');
    assert.strictEqual(empty.calls.idle, 0);
    assert.strictEqual(empty.memory._parkRecycle, 1000, 'the net-park recycle stamps _parkRecycle');

    const miner = fakeCreep({role: 'remoteHarvester', used: 20, room: 'E1S2'});
    assert.strictEqual(lowPower.parkCreep(miner), true);
    assert.strictEqual(miner.calls.recycle, 1, 'a parked miner is recycled');
    assert.strictEqual(miner.calls.drop, 0);

    const hostile = fakeCreep({used: 0, hostiles: true});
    assert.strictEqual(lowPower.parkCreep(hostile), false, 'hostiles in the room: do not recycle toward the spawn');

    held = {};
    const free = fakeCreep({used: 0});
    assert.strictEqual(lowPower.parkCreep(free), false, 'a remote that is not held is untouched');
    assert.strictEqual(free.calls.recycle, 0);

    // Low power: the old park-and-drop behavior still holds.
    global.Game.rooms.E1S1.memory.lowPower = 1;
    const lpOut = fakeCreep({used: 800, room: 'E1S2'});
    assert.strictEqual(lowPower.parkCreep(lpOut), true);
    assert.strictEqual(lpOut.calls.drop, 1, 'low power still drops a haul outside');
    assert.strictEqual(lpOut.calls.idle, 1);
    assert.strictEqual(lpOut.calls.recycle, 0);
    assert.strictEqual(lpOut.memory._parkRecycle, undefined, 'the low-power path does not stamp _parkRecycle');
}

function testShouldDeliver() {
    const src = read('default/roles/role.remoteHauler.js');
    const a = src.indexOf('function shouldDeliver(creep)');
    const b = src.indexOf('function nearAssignment(creep)');
    assert(a >= 0 && b > a, 'shouldDeliver and remoteParkedByBudget are in role.remoteHauler.js');
    let waiting = true;
    const fn = new Function(
        'require', 'RESOURCE_ENERGY', 'CARRY_CAPACITY',
        'nearAssignment', 'ttlTooLowToWait', 'energyWaitingAtAssignment',
        'pooledKeeperHauler', 'energyWaitingInPool', 'retargetPoolPickup',
        'bestPoolEnergy', 'notePoolFill', 'POOL_LEAVE_FILL', 'POOL_CROSS_RANGE',
        src.slice(a, b) + '\nreturn shouldDeliver;'
    )(
        require, 'energy', 50,
        () => true, () => false, () => waiting,
        () => false, () => waiting, () => {},
        () => null, () => {}, 0.7, 15
    );
    function hauler(used, roomName) {
        return {
            store: {getUsedCapacity: () => used, getCapacity: () => 1200, energy: used},
            isFull: false,
            room: {name: roomName},
            memory: {other: {remoteRoom: 'E1S2'}},
        };
    }
    held = {};
    assert.strictEqual(fn(hauler(200, 'E1S2')), false, 'an active remote: a part load waits for the pile');
    held = {E1S2: true};
    assert.strictEqual(fn(hauler(200, 'E1S2')), true, 'a parked remote: any cargo goes home');
    assert.strictEqual(fn(hauler(0, 'E1S2')), false, 'empty has nothing to deliver');
    assert.strictEqual(fn(hauler(1200, 'E1S1')), true, 'in the colony, loaded delivers');
    held = {};
}

testDecision();
testParkCreep();
testShouldDeliver();
console.log('net-park-fleet-harness ok');
