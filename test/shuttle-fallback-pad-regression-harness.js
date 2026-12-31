/*
 * Regression: an E2N27-style shuttle whose assigned pad is empty must
 * re-point to a room container that holds energy, and must only clear its
 * assignment when no such container exists.
 *
 * Run: node -r ./test/screeps-resolve.js test/shuttle-fallback-pad-regression-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const IDLE_REUSE_FILE = path.join(__dirname, '..', 'default', 'modules', 'spawning', 'idleReuse.js');

const SHUTTLE_FILE = path.join(__dirname, '..', 'default', 'roles', 'role.shuttle.js');
const code = fs.readFileSync(SHUTTLE_FILE, 'utf8');

function pos(x, y) {
    return {
        x, y,
        // Structures and creeps carry their coordinates on .pos; plain positions do not.
        getRangeTo(o) { const t = o && o.pos ? o.pos : o; return Math.max(Math.abs(this.x - t.x), Math.abs(this.y - t.y)); },
        isNearTo(o) { return this.getRangeTo(o) <= 1; },
        lookFor() { return []; },
    };
}

function container(id, x, y, energy) {
    return {id, structureType: 'container', pos: pos(x, y), store: {energy}};
}

function loadShuttle(objects) {
    const stubs = {
        'tools.profiler': {registerClass() {}, registerFN: (fn) => fn},
        'module.lowPower': {workerShouldIdle: () => false, isOn: () => false},
        pathMove: {settleWaiter() {}},
        spawnFlow: {
            towerFillFloor: () => 0,
            closestTowerUnder: () => null,
            lowestTowerUnder: () => null,
            TOWER_FILL_URGENT: 0,
            roomTowerThreat: () => false,
            colonyControllerPadDump: () => null,
            resolveColonyWarehouse: () => null,
            shouldPreferControllerPad: () => false,
            spawnEnergyHungry: () => false,
        },
    };
    const sandbox = {
        module: {exports: {}},
        require(name) {
            if (!(name in stubs)) throw new Error('unexpected require: ' + name);
            return stubs[name];
        },
        Game: {time: 100, cpu: {getUsed: () => 0}, getObjectById: (id) => objects[id] || null},
        FIND_STRUCTURES: 1,
        STRUCTURE_CONTAINER: 'container',
        RESOURCE_ENERGY: 'energy',
        LOOK_RESOURCES: 'resources',
        ICONS: {haul: 'haul'},
        CREEP_LIFE_TIME: 1500,
        resolveSourceContainer: (source) => objects[source.padId] || undefined,
    };
    sandbox.global = sandbox;
    vm.runInNewContext(code, sandbox, {filename: SHUTTLE_FILE});
    return sandbox.module.exports;
}

// Assigned pad (north, range 2 from the source) is empty.
// Fallback container (south, range 1 from the source) holds fallbackEnergy.
function runShuttle(scenario) {
    const objects = {};
    const source = {id: 'srcA', memory: {}, pos: pos(25, 25), padId: 'padN'};
    const pad = container('padN', 25, 23, scenario.padEnergy);
    const fallback = container('padS', 24, 26, scenario.fallbackEnergy);
    objects[source.id] = source;
    if (!scenario.missingPad) objects[pad.id] = pad;
    objects[fallback.id] = fallback;

    const room = {
        name: 'E2N27', level: 8,
        sources: [source], containers: scenario.missingPad ? [fallback] : [pad, fallback],
        droppedEnergy: [], storage: undefined, controller: undefined, memory: {},
    };
    const calls = [];
    const memory = {role: 'shuttle', colony: 'E2N27'};
    if (!scenario.unassigned) memory.assignment = 'srcA';
    const creep = {
        name: 'shuttle1',
        memory,
        room,
        pos: pos(25, 24),
        store: {energy: 0, getUsedCapacity: () => 0},
        say() {},
        opportunisticFill() {},
        withdrawResource() { calls.push('withdrawResource'); return true; },
        withdraw() { return -9; },
        transfer() { return -9; },
        shibMove() { calls.push('move'); },
        idleFor() { calls.push('idle'); },
    };
    const RoleShuttle = loadShuttle(objects);
    new RoleShuttle(creep);
    return {creep, calls, RoleShuttle, objects, source, pad, fallback};
}

let failures = 0;
function test(name, fn) {
    try {
        fn();
        console.log('ok - ' + name);
    } catch (e) {
        failures++;
        console.log('not ok - ' + name + '\n  ' + e.message);
    }
}

test('empty assigned pad re-points to a room container with energy', () => {
    const r = runShuttle({padEnergy: 0, fallbackEnergy: 500});
    assert.strictEqual(r.creep.memory.assignment, 'srcA');
    assert.strictEqual(r.creep.memory.energyDestination, 'padS');
    assert.strictEqual(r.creep.memory.noPadTicks, 0);
    assert.deepStrictEqual(r.calls, ['withdrawResource']);
});

test('fallback container below the minimum energy is not used', () => {
    const r = runShuttle({padEnergy: 0, fallbackEnergy: 50});
    assert.strictEqual(r.creep.memory.assignment, 'srcA');
    assert.strictEqual(r.creep.memory.noPadTicks, 1);
    assert.ok(!r.calls.includes('withdrawResource'));
});

test('assignment is cleared only after NO_PAD_LIMIT ticks with no energy anywhere', () => {
    const r = runShuttle({padEnergy: 0, fallbackEnergy: 0});
    const limit = r.RoleShuttle.NO_PAD_LIMIT;
    assert.strictEqual(typeof limit, 'number');
    // runShuttle already ran the first no-pad tick, so ticks 2..limit-1 follow.
    assert.strictEqual(r.creep.memory.noPadTicks, 1, 'first tick counts one no-pad tick');
    for (let tick = 2; tick < limit; tick++) {
        new r.RoleShuttle(r.creep);
        assert.strictEqual(r.creep.memory.assignment, 'srcA', 'cleared early on tick ' + tick);
    }
    assert.strictEqual(r.creep.memory.noPadTicks, limit - 1, 'counter reaches limit - 1 before clearing');
    new r.RoleShuttle(r.creep);
    assert.strictEqual(r.creep.memory.assignment, undefined);
    assert.strictEqual(r.creep.memory.noPadTicks, 0);
    assert.ok(!r.calls.includes('withdrawResource'));
});

test('missing assigned pad re-points to a room container with energy', () => {
    const r = runShuttle({missingPad: true, fallbackEnergy: 500});
    assert.strictEqual(r.creep.memory.assignment, 'srcA');
    assert.strictEqual(r.creep.memory.energyDestination, 'padS');
    assert.deepStrictEqual(r.calls, ['withdrawResource']);
});

test('empty pad with no energy anywhere idles beside the pad and keeps the assignment', () => {
    const r = runShuttle({padEnergy: 0, fallbackEnergy: 0});
    assert.strictEqual(r.creep.memory.assignment, 'srcA');
    assert.strictEqual(r.creep.memory.energyDestination, undefined);
    assert.deepStrictEqual(r.calls, ['idle']);
});

test('unassigned shuttle picks the south container with 654 energy when the north source has no container', () => {
    const r = runShuttle({unassigned: true, missingPad: true, fallbackEnergy: 654});
    assert.strictEqual(r.creep.memory.assignment, 'srcA');
    assert.strictEqual(r.creep.memory.energyDestination, 'padS');
    assert.deepStrictEqual(r.calls, ['withdrawResource']);
});

test('a shuttle whose assignment was cleared re-picks the south container with 654 energy', () => {
    const r = runShuttle({padEnergy: 0, fallbackEnergy: 0});
    const limit = r.RoleShuttle.NO_PAD_LIMIT;
    for (let i = 1; i < limit; i++) new r.RoleShuttle(r.creep);
    new r.RoleShuttle(r.creep);
    assert.strictEqual(r.creep.memory.assignment, undefined);
    r.fallback.store.energy = 654;
    r.calls.length = 0;
    new r.RoleShuttle(r.creep);
    assert.strictEqual(r.creep.memory.assignment, 'srcA');
    assert.strictEqual(r.creep.memory.energyDestination, 'padS');
    assert.deepStrictEqual(r.calls, ['withdrawResource']);
});

test('unstaffed-source shuttle is eligible for idle reuse when its container holds energy', () => {
    // No harvester creeps exist in the room, so the source is unstaffed.
    const r = runShuttle({missingPad: true, fallbackEnergy: 654});
    assert.strictEqual(r.creep.memory.assignment, 'srcA');
    assert.strictEqual(r.creep.memory.energyDestination, 'padS');
    assert.deepStrictEqual(r.calls, ['withdrawResource']);
});

test('reused shuttle drops a stale pad pointer and takes the new assignment', () => {
    const idleReuse = require(IDLE_REUSE_FILE);
    idleReuse.resetIdleRegistry();
    const now = 200;
    const creep = {
        name: 'shuttle9',
        body: ['carry', 'carry', 'move', 'move'],
        ticksToLive: 1500,
        pos: pos(25, 24),
        room: {name: 'E2N27', find: () => []},
        store: {energy: 0},
        memory: {
            role: 'shuttle', colony: 'E2N27', assignment: 'srcOld',
            energyDestination: 'padN', noPadTicks: 3,
        },
    };
    global.Game = {time: now, creeps: {shuttle9: creep}};
    global.CREEP_HEAP = {shuttle9: {idle: now + 50, idleSince: now - 100}};
    idleReuse.noteIdle(creep);
    const queued = {
        role: 'shuttle', body: creep.body, destination: '',
        assignment: 'srcA', other: {}, misc: {},
    };
    const took = idleReuse.tryReassignIdle({name: 'E2N27'}, queued, creep.body);
    assert.strictEqual(took, true);
    assert.strictEqual(creep.memory.assignment, 'srcA');
    assert.strictEqual(creep.memory.energyDestination, undefined);
    assert.strictEqual(creep.memory.noPadTicks, undefined);
});

// Shuttle harvester-coverage gate in spawnBuild.pickQueueItem: with two
// sources and one stationary harvester, an E2N27 shuttle must not be picked.
const SPAWN_BUILD_FILE = path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnBuild.js');
const spawnBuildCode = fs.readFileSync(SPAWN_BUILD_FILE, 'utf8');

function loadSpawnBuild(harvesterCount) {
    const stubs = {
        spawnState: {energyOrder: {}, orderStored: {}, lastBuilt: {}, buildTick: {}, waveHud: {}},
        spawnFlow: {usableEnergyState: () => 2, rcl8SurplusUpgradeWork: () => 0},
        spawnCounts: {getCreepCount: () => harvesterCount, notePendingSpawn() {}},
        bodyHelpers: {
            ownedSpawnCount: () => 1, isColonyEarlyRush: () => false, roomInSpawnRecovery: () => false,
            recoverySpawnEnergy: () => 0, SPAWN_STALL_TICKS: 10,
        },
        'module.bodyGenerator': function () {},
        remoteMining: {isExitNeighbor: () => false},
        spawnQueue: {
            getQueue: () => [], generateCreepName: () => 'x', queueCacheKey: () => '',
            isWaitForLongbowWave: () => false, pickActiveWave: () => null, waveSpawnDemand: () => 0,
            maxMilitaryReserve: () => 0, clearQueueEntry() {},
        },
        spawnHub: {spawnDirectionsForRole: () => null, hubSlotSpawnDirection: () => null},
        idleReuse: {tryReassignIdle: () => false, REASSIGNED: 'reassigned'},
        termKeep: {warehouseAmount: () => 0},
        bodyEconomic: {assessSourceHaulBacklog: () => ({haulUrgent: false}), hubManagerNeedsBiggerBody: () => false},
    };
    const sandbox = {
        module: {exports: {}},
        require(name) {
            if (!(name in stubs)) throw new Error('unexpected require: ' + name);
            return stubs[name];
        },
        console: {log() {}, error() {}},
        Game: {time: 100, getObjectById: () => null, creeps: {}},
        Memory: {},
        STRUCTURE_SPAWN: 'spawn',
        MOVE: 'move', CARRY: 'carry', WORK: 'work', TOUGH: 'tough',
        ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack', HEAL: 'heal', CLAIM: 'claim',
        RESOURCE_ENERGY: 'energy',
        LAB_BOOST_MINERAL: 30,
        UNIT_COST: () => 100,
    };
    sandbox.global = sandbox;
    vm.runInNewContext(spawnBuildCode, sandbox, {filename: SPAWN_BUILD_FILE});
    return sandbox.module.exports;
}

function shuttleQueue() {
    return [{role: 'shuttle', body: ['carry', 'move'], cacheKey: 'shuttleSrcA', remaining: 1}];
}

test('shuttle is blocked while stationary harvesters are fewer than sources', () => {
    const sb = loadSpawnBuild(1);
    const room = {name: 'E2N27', sources: [{id: 'srcA'}, {id: 'srcB'}]};
    const pick = sb.pickQueueItem(shuttleQueue(), 1000, 1300, {spawned: {}, room, spawn: null});
    assert.strictEqual(pick.item, null);
});

test('shuttle is picked once stationary harvesters cover every source', () => {
    const sb = loadSpawnBuild(2);
    const room = {name: 'E2N27', sources: [{id: 'srcA'}, {id: 'srcB'}]};
    const pick = sb.pickQueueItem(shuttleQueue(), 1000, 1300, {spawned: {}, room, spawn: null});
    assert.ok(pick.item, 'shuttle should be picked');
    assert.strictEqual(pick.item.role, 'shuttle');
});

test('shuttle is picked when a source container holds energy even with fewer harvesters than sources', () => {
    const sb = loadSpawnBuild(1);
    const room = {
        name: 'E2N27',
        sources: [{id: 'srcA'}, {id: 'srcB'}],
        containers: [{id: 'padS', structureType: 'container', store: {energy: 654}}],
    };
    const pick = sb.pickQueueItem(shuttleQueue(), 1000, 1300, {spawned: {}, room, spawn: null});
    assert.ok(pick.item, 'shuttle should be picked when a container holds energy');
    assert.strictEqual(pick.item.role, 'shuttle');
});

test('E2N27: unassigned shuttle with fewer harvesters is picked and hauls from the south container', () => {
    const sb = loadSpawnBuild(1);
    const room = {
        name: 'E2N27',
        sources: [{id: 'srcA'}, {id: 'srcB'}],
        containers: [{id: 'padS', structureType: 'container', store: {energy: 654}}],
    };
    const pick = sb.pickQueueItem(shuttleQueue(), 1000, 1300, {spawned: {}, room, spawn: null});
    assert.ok(pick.item, 'shuttle should be picked');
    const r = runShuttle({unassigned: true, missingPad: true, fallbackEnergy: 654});
    assert.strictEqual(r.creep.memory.assignment, 'srcA');
    assert.strictEqual(r.creep.memory.energyDestination, 'padS');
    assert.deepStrictEqual(r.calls, ['withdrawResource']);
});

if (failures) {
    console.log(failures + ' failing');
    process.exitCode = 1;
} else {
    console.log('all passed');
}
