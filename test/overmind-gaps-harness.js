/*
 * Decisions for breach evacuation and safe-mode stocking.
 * No Screeps VM. Run: node test/overmind-gaps-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');

const evac = require(path.join(__dirname, '../default/modules/module.breachEvac.js'));
const stock = require(path.join(__dirname, '../default/modules/module.safeModeStock.js'));

function testNukeMath() {
    assert.strictEqual(evac.nukeIncoming(0), 10000000);
    assert.strictEqual(evac.nukeIncoming(2), 5000000);
    assert.strictEqual(evac.nukeIncoming(3), 0);
    assert.strictEqual(evac.stackedIncoming([0, 2]), 15000000);
    assert.strictEqual(evac.armorFails(10000000, 0, 10000000), false, 'a rampart that matches the impact holds');
    assert.strictEqual(evac.armorFails(9999999, 5000000, 10000000), true, 'structure hits do not add to a rampart');
    assert.strictEqual(evac.armorFails(0, 10000000, 10000000), false, 'a bare structure uses its own hits');
    assert.strictEqual(evac.armorFails(0, 1000, 5000000), true);
}

function testCargo() {
    const minerals = evac.pickCargo({H: 800, energy: 50000, O: 12000}, 0, 10000, 2000, 5000, 10000);
    assert.deepStrictEqual(minerals, {resource: 'O', amount: 5000}, 'largest mineral ships before energy');

    const dust = evac.pickCargo({H: 50, energy: 50000}, 0, 10000, 2000, 5000, 10000);
    assert.strictEqual(dust.resource, 'energy', 'a pile under 100 does not ship');

    const keep = evac.pickCargo({energy: 10000}, 0, 10000, 2000, 5000, 10000);
    assert.strictEqual(keep, null, 'the energy keep stays in the room');

    const drained = evac.pickCargo({energy: 40000}, 100000, 10000, 2000, 5000, 10000);
    assert.deepStrictEqual(drained, {resource: 'energy', amount: 10000});
    assert.strictEqual(evac.terminalEnergySendable(40000, 100000, 10000, 2000), 38000);

    const blocked = evac.terminalEnergySendable(10000, 0, 10000, 2000);
    assert.strictEqual(blocked, 0);

    const load = evac.pickStorageCargo({U: 9000, energy: 80000}, {energy: 50000}, 10000, 10000, 2000);
    assert.deepStrictEqual(load, {resource: 'U', amount: 5000});

    const feeOnly = evac.pickStorageCargo({energy: 80000}, {energy: 500}, 20000, 10000, 2000);
    assert.strictEqual(feeOnly.resource, 'energy');
    assert.ok(feeOnly.amount <= 1500, 'only enough energy to pay a send');

    const noLoad = evac.pickStorageCargo({energy: 80000}, {energy: 5000}, 20000, 10000, 2000);
    assert.strictEqual(noLoad, null, 'a funded terminal does not get more energy');
}

function testFeeAndDest() {
    const amount = evac.clampToFee(5000, 'H', 400, (n) => Math.ceil(n / 10));
    assert.ok(amount >= 100 && amount <= 4000, 'shipment shrinks to the energy on hand, got ' + amount);
    const fee = Math.ceil(amount / 10);
    assert.ok(fee <= 400);

    assert.strictEqual(evac.clampToFee(50, 'H', 100000, () => 1), 0, 'below the mineral minimum');
    assert.strictEqual(evac.clampToFee(5000, 'energy', 100, () => 1), 0, 'cannot pay an energy payload');

    const dest = evac.pickDest([
        {name: 'near', role: 'frontier', dist: 1, free: 50000, self: false},
        {name: 'core', role: 'core', dist: 4, free: 10000, self: false},
        {name: 'self', role: 'core', dist: 0, free: 99999, self: true},
        {name: 'hot', role: 'core', dist: 1, free: 99999, dangerous: true},
        {name: 'full', role: 'core', dist: 1, free: 0},
        {name: 'also', role: 'core', dist: 4, free: 80000},
    ]);
    assert.strictEqual(dest, 'also', 'a core with more free space beats a closer frontier and a tighter core');
    assert.strictEqual(evac.pickDest([{name: 'self', self: true, free: 10, dist: 0, role: 'core'}]), null);
}

function testEvacState() {
    const quiet = {hasTerminal: true, nukeThreat: false, safeMode: false, charges: 3, criticalHurt: false};
    assert.strictEqual(evac.wanted(quiet), false, 'charges left means the room can still safe-mode');
    assert.strictEqual(evac.wanted({hasTerminal: true, safeMode: true, charges: 0, criticalHurt: true}), false);
    assert.strictEqual(evac.wanted({hasTerminal: true, safeMode: false, charges: 0, criticalHurt: true}), true);
    assert.strictEqual(evac.wanted({hasTerminal: true, safeMode: true, charges: 5, nukeThreat: true, criticalHurt: false}), true,
        'safe mode does not stop a nuke');
    assert.strictEqual(evac.wanted({hasTerminal: false, nukeThreat: true}), false);

    const started = evac.updateEvac(0, {
        hasTerminal: true, nukeThreat: false, safeMode: false, charges: 0, criticalHurt: true,
    }, 500);
    assert.strictEqual(started.began, true);
    assert.strictEqual(started.active, 500);

    const held = evac.updateEvac(500, {
        hasTerminal: true, nukeThreat: false, safeMode: false, charges: 0,
        criticalHurt: false, structuresHurt: true,
    }, 600);
    assert.strictEqual(held.active, 500, 'a damaged structure keeps shipping for a short tail');
    assert.strictEqual(held.ended, false);

    const dropped = evac.updateEvac(500, {
        hasTerminal: true, nukeThreat: false, safeMode: false, charges: 0,
        criticalHurt: false, structuresHurt: true,
    }, 700);
    assert.strictEqual(dropped.active, 0);
    assert.strictEqual(dropped.ended, true);

    const saved = evac.updateEvac(500, {
        hasTerminal: true, nukeThreat: false, safeMode: true, charges: 1, criticalHurt: true,
    }, 550);
    assert.strictEqual(saved.active, 0, 'an active safe mode ends a player evacuation');

    const nuked = evac.updateEvac(500, {
        hasTerminal: true, nukeThreat: true, safeMode: true, charges: 1, criticalHurt: false,
    }, 20000);
    assert.strictEqual(nuked.active, 500, 'a nuke the armor cannot take keeps the evacuation open');
}

function testWhoFights() {
    assert.strictEqual(evac.isPlayerBreacher('Invader', [{type: 'attack', hits: 100}]), false);
    assert.strictEqual(evac.isPlayerBreacher('Bob', [{type: 'heal', hits: 100}]), false);
    assert.strictEqual(evac.isPlayerBreacher('Bob', [{type: 'work', hits: 0}, {type: 'attack', hits: 50}]), true);
    assert.strictEqual(evac.isPlayerBreacher('', [{type: 'attack', hits: 50}]), false);
    assert.strictEqual(evac.structureUnderFire(99, 100, [3, 8]), false);
    assert.strictEqual(evac.structureUnderFire(99, 100, [3, 2]), true);
    assert.strictEqual(evac.structureUnderFire(100, 100, [1]), false, 'an untouched structure is not a breach');
}

function testLoader() {
    assert.strictEqual(evac.nextLoadAction({active: false}), 'clear');
    assert.strictEqual(evac.nextLoadAction({active: true, hubAlive: true, inRoom: true, carried: 0}), 'clear');
    assert.strictEqual(evac.nextLoadAction({
        active: true, hubAlive: false, inRoom: true, carried: 40, nearTerminal: false,
    }), 'moveTerminal');
    assert.strictEqual(evac.nextLoadAction({
        active: true, hubAlive: false, inRoom: true, carried: 0, cargoAmount: 500, nearStorage: true,
    }), 'withdraw');
    const name = evac.pickLoader([
        {name: 'far', role: 'hauler', inRoom: false, ttl: 1000, capacity: 1000, free: 1000},
        {name: 'small', role: 'hauler', inRoom: true, ttl: 1000, capacity: 50, free: 50},
        {name: 'home', role: 'remoteHauler', inRoom: true, ttl: 800, capacity: 1500, free: 1500},
        {name: 'better', role: 'hauler', inRoom: true, ttl: 800, capacity: 1000, free: 1000},
    ]);
    assert.strictEqual(name, 'better');
}

function testStock() {
    assert.strictEqual(stock.needsStock({my: true, level: 8, charges: 2, ghodium: 5000}), false);
    assert.strictEqual(stock.needsStock({my: true, level: 5, charges: 0, ghodium: 5000}), false);
    assert.strictEqual(stock.needsStock({my: true, level: 6, charges: 1, ghodium: 999, cost: 1000}), false);
    assert.strictEqual(stock.needsStock({my: true, level: 6, charges: 1, ghodium: 1000, cost: 1000}), true);
    assert.strictEqual(stock.needsStock({my: false, level: 8, charges: 0, ghodium: 5000}), false);

    const name = stock.pickStockCreep([
        {name: 'army', role: 'defender', inRoom: true, ttl: 1400, capacity: 1000, free: 1000},
        {name: 'tiny', role: 'hauler', inRoom: true, ttl: 1400, capacity: 800, free: 800},
        {name: 'remote', role: 'remoteHauler', inRoom: true, ttl: 1400, capacity: 2000, free: 2000},
        {name: 'full', role: 'hauler', inRoom: true, ttl: 1400, capacity: 2000, free: 0, ghodium: 0},
        {name: 'holding', role: 'drone', inRoom: true, ttl: 1400, capacity: 2000, free: 500, ghodium: 1000},
        {name: 'young', role: 'hauler', inRoom: true, ttl: 100, capacity: 2000, free: 2000},
    ], 1000);
    assert.strictEqual(name, 'holding', 'a creep already holding ghodium wins');

    assert.strictEqual(stock.nextStockAction({
        charges: 2, target: 2, cost: 1000, inColony: true, ghodium: 0,
    }), 'done');
    assert.strictEqual(stock.nextStockAction({
        charges: 0, target: 2, cost: 1000, inColony: false, ghodium: 1000,
    }), 'moveHome');
    assert.strictEqual(stock.nextStockAction({
        charges: 0, target: 2, cost: 1000, inColony: true, ghodium: 1000, nearController: false,
    }), 'moveController');
    assert.strictEqual(stock.nextStockAction({
        charges: 0, target: 2, cost: 1000, inColony: true, ghodium: 0, carried: 800, free: 200, nearStore: true, storeHas: true,
    }), 'dump');
    assert.strictEqual(stock.nextStockAction({
        charges: 0, target: 2, cost: 1000, inColony: true, ghodium: 0, carried: 0, free: 1000, nearStore: false, storeHas: true,
    }), 'moveStore');
    assert.strictEqual(stock.nextStockAction({
        charges: 0, target: 2, cost: 1000, inColony: true, ghodium: 0, carried: 0, free: 1000, nearStore: true, storeHas: false,
    }), 'abort');
    assert.strictEqual(stock.nextStockAction({
        charges: 0, target: 2, cost: 1000, inColony: true, ghodium: 400, carried: 400, free: 0, nearStore: true, storeHas: true,
    }), 'abort', 'partial ghodium with no free carry does not stall');
    assert.strictEqual(stock.nextStockAction({
        charges: 1, target: 2, cost: 1000, inColony: true, ghodium: 1000, carried: 1000, free: 0, nearController: true, storeHas: true,
    }), 'generate');
}

function testDriveGenerate() {
    global.Game = {time: 1000, rooms: {}};
    global.OK = 0;
    global.ERR_NOT_IN_RANGE = -9;
    global.ERR_BUSY = -4;
    global.RESOURCE_GHODIUM = 'G';
    global.SAFE_MODE_COST = 1000;
    const room = {
        name: 'W1N1',
        memory: {_smCreep: 'hauler1'},
        controller: {
            my: true,
            level: 8,
            safeModeAvailable: 1,
            isNearTo: () => true,
        },
        storage: {store: {G: 4000}},
    };
    room.controller.pos = room.controller;
    Game.rooms.W1N1 = room;
    const calls = [];
    const creep = {
        name: 'hauler1',
        memory: {safeModeJob: 1, colony: 'W1N1', role: 'hauler'},
        room: {name: 'W1N1'},
        pos: {isNearTo: () => true},
        store: {
            G: 1000,
            getUsedCapacity: () => 1000,
            getFreeCapacity: () => 0,
            getCapacity: () => 2000,
        },
        generateSafeMode(controller) {
            calls.push(controller);
            return OK;
        },
        shibMove() {
            calls.push('move');
        },
    };
    assert.strictEqual(stock.drive(creep), false);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0], room.controller);
    assert.ok(!creep.memory.safeModeJob);
    assert.ok(!room.memory._smCreep);

    creep.memory.safeModeJob = 1;
    creep.pos = {isNearTo: () => false};
    room.memory._smCreep = creep.name;
    calls.length = 0;
    assert.strictEqual(stock.drive(creep), true, 'not adjacent yet, so the role does not also move');
    assert.strictEqual(calls[0], 'move');
    assert.strictEqual(creep.memory.safeModeJob, 1);

    delete global.Game;
    delete global.OK;
    delete global.ERR_NOT_IN_RANGE;
    delete global.ERR_BUSY;
    delete global.RESOURCE_GHODIUM;
    delete global.SAFE_MODE_COST;
}

function main() {
    testNukeMath();
    testCargo();
    testFeeAndDest();
    testEvacState();
    testWhoFights();
    testLoader();
    testStock();
    testDriveGenerate();
    console.log('overmind-gaps-harness: ok');
}

main();
