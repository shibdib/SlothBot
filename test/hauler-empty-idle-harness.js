'use strict';
// Regression: an empty hauler that found no energy must idle in place, not walk
// toward a distant hub. A loaded hauler with nowhere to stand still walks there.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROLE_PATH = path.join(__dirname, '..', 'default', 'roles', 'role.hauler.js');
const ROLE_SRC = fs.readFileSync(ROLE_PATH, 'utf8');

// The real temple module reads these globals at call time.
global.RESOURCE_ENERGY = 'energy';
global.resolveControllerContainer = (room) => room._container || null;

function loadHauler() {
    const stubs = {
        'tools.profiler': {registerClass() {}},
        // Real temple policy module: it is pure, so the stub stays honest. role.hauler.js requires it by the bare id 'temple'.
        'temple': require(path.join(__dirname, '..', 'default', 'modules', 'temple.js')),
        'module.lowPower': {isOn: () => false, workerShouldIdle: () => false},
        'spawnFlow': {
            towerFillFloor: () => 0,
            closestTowerUnder: () => null,
            spawnEnergyHungry: () => false,
        },
        'spawnHub': {roomHaulerBurstCount: () => 1, burstTenderRole: () => 'keep'},
        'role.labTech': {planHaulerDuty: () => null, noteEdCount() {}},
        'publicSay': () => {},
    };
    const req = (name) => {
        if (!(name in stubs)) throw new Error('unexpected require: ' + name);
        return stubs[name];
    };
    const mod = {exports: {}};
    const game = {time: 100, cpu: {getUsed: () => 0}};
    new Function('module', 'exports', 'require', 'Game', 'RESOURCE_ENERGY', 'ICONS', ROLE_SRC)(
        mod, mod.exports, req, game, 'energy', {haul: ''}
    );
    return {Hauler: mod.exports, game};
}

// Hauler 10 tiles from storage in its colony room. `found` is what locateEnergy returns.
function runTick(opts) {
    const o = opts || {};
    const {Hauler} = loadHauler();
    const hubPos = {x: 25, y: 25, roomName: 'W1N1'};
    const room = {
        name: 'W1N1',
        energyAvailable: 0,
        energyCapacityAvailable: 0,
        controller: {my: true},
        myCreeps: [],
        storage: o.storageEnergy != null
            ? {pos: hubPos, store: {energy: o.storageEnergy}}
            : {pos: hubPos},
        memory: o.temple ? {temple: true} : {},
        _container: o.pad || null,
    };
    const carried = o.carried || 0;
    const calls = {locate: 0, withdraw: 0, idle: [], moves: [], tWithdraw: [], tTransfer: []};
    const creep = {
        name: 'h1',
        memory: {role: 'hauler', colony: 'W1N1'},
        room: room,
        spawning: false,
        ticksToLive: 1500,
        pos: {
            x: 10,
            y: 10,
            roomName: 'W1N1',
            getRangeTo: () => 10,
            isExit: () => false,
            isNearTo: () => !!o.near,
        },
        store: {
            energy: carried,
            getUsedCapacity: () => carried,
            getCapacity: () => 50,
            getFreeCapacity: () => 50 - carried,
        },
        locateEnergy: () => {
            calls.locate++;
            return !!o.found;
        },
        withdrawResource: () => {
            calls.withdraw++;
        },
        haulerDelivery: () => false,
        withdraw: (src, res, amt) => {
            calls.tWithdraw.push({src, res, amt});
            return 0;
        },
        transfer: (dest, res) => {
            calls.tTransfer.push({dest, res});
            return 0;
        },
        opportunisticFill: () => {},
        idleFor: (n) => {
            calls.idle.push(n);
        },
        shibMove: (target) => {
            calls.moves.push(target);
        },
    };
    new Hauler(creep);
    return calls;
}

function testEmptyNoEnergyIdlesInPlace() {
    const calls = runTick({found: false, carried: 0});
    assert.strictEqual(calls.locate, 1, 'empty hauler runs one locateEnergy search');
    assert.strictEqual(calls.moves.length, 0, 'empty hauler with no energy does not walk to the hub');
    assert.deepStrictEqual(calls.idle, [5], 'empty hauler with no energy idles');
}

function testEmptyWithEnergyWithdraws() {
    const calls = runTick({found: true, carried: 0});
    assert.strictEqual(calls.withdraw, 1, 'hauler withdraws when energy appears');
    assert.strictEqual(calls.moves.length, 0, 'hauler does not walk to the hub when it can withdraw');
}

function testLoadedNoDestinationStillWalksToHub() {
    const calls = runTick({found: false, carried: 20});
    assert.strictEqual(calls.moves.length, 1, 'loaded hauler with nowhere to deliver walks to the hub');
}

function testHarnessRoomIsNotTemple() {
    const temple = require(path.join(__dirname, '..', 'default', 'modules', 'temple.js'));
    const room = {name: 'W1N1', controller: {my: true}, memory: {}};
    assert.strictEqual(temple.isTempleRoom(room), false,
        'harness room has no temple flag, so the generic hauler path is exercised');
}

function makePad(energy, free) {
    return {id: 'pad1', store: {energy: energy, getFreeCapacity: () => free}};
}

function testTempleHaulerDrawsFromStorageAndFillsPad() {
    // Empty, next to storage, pad has 500 free: withdraw capped by the pad, no generic search.
    const pad = makePad(0, 500);
    let calls = runTick({temple: true, pad, storageEnergy: 5000, near: true, carried: 0});
    assert.strictEqual(calls.locate, 0, 'temple hauler does not search for remote energy');
    assert.strictEqual(calls.tWithdraw.length, 1, 'temple hauler withdraws from storage');
    assert.strictEqual(calls.tWithdraw[0].amt, 50, 'withdraw is capped by the hauler free capacity');
    assert.deepStrictEqual(calls.idle, [], 'temple hauler with work to do does not idle');

    // Pad nearly full: take only what the pad accepts.
    calls = runTick({temple: true, pad: makePad(1980, 20), storageEnergy: 5000, near: true, carried: 0});
    assert.strictEqual(calls.tWithdraw[0].amt, 20, 'withdraw is capped by the pad free capacity');

    // Empty and away from storage: walk to it.
    calls = runTick({temple: true, pad, storageEnergy: 5000, near: false, carried: 0});
    assert.strictEqual(calls.moves.length, 1, 'temple hauler walks to storage when not adjacent');
    assert.strictEqual(calls.tWithdraw.length, 0, 'temple hauler does not withdraw out of range');

    // Loaded and next to the pad: transfer into the pad.
    calls = runTick({temple: true, pad, storageEnergy: 5000, near: true, carried: 40});
    assert.strictEqual(calls.tTransfer.length, 1, 'loaded temple hauler fills the controller pad');
    assert.strictEqual(calls.tTransfer[0].dest, pad, 'transfer goes to the controller pad');
    assert.strictEqual(calls.tWithdraw.length, 0, 'loaded temple hauler does not withdraw');
}

testHarnessRoomIsNotTemple();
testTempleHaulerDrawsFromStorageAndFillsPad();
testEmptyNoEnergyIdlesInPlace();
testEmptyWithEnergyWithdraws();
testLoadedNoDestinationStillWalksToHub();
console.log('hauler-empty-idle-harness: all tests passed');
