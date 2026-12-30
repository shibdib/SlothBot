'use strict';
// Regression: an empty hauler that found no energy must idle in place, not walk
// toward a distant hub. A loaded hauler with nowhere to stand still walks there.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROLE_PATH = path.join(__dirname, '..', 'default', 'roles', 'role.hauler.js');
const ROLE_SRC = fs.readFileSync(ROLE_PATH, 'utf8');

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
        storage: {pos: hubPos},
    };
    const carried = o.carried || 0;
    const calls = {locate: 0, withdraw: 0, idle: [], moves: []};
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
            isNearTo: () => false,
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

testHarnessRoomIsNotTemple();
testEmptyNoEnergyIdlesInPlace();
testEmptyWithEnergyWithdraws();
testLoadedNoDestinationStillWalksToHub();
console.log('hauler-empty-idle-harness: all tests passed');
