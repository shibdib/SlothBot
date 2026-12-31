/*
 * Regression harness: E2N27 shuttle assignment.
 * The assigned pad is empty while another container beside a different
 * source holds energy. The shuttle must re-point its assignment there
 * instead of idling on the empty pad.
 */

const assert = require('assert');
const path = require('path');
const Module = require('module');

const RESOURCE_ENERGY = 'energy';
const STRUCTURE_CONTAINER = 'container';

const objects = Object.create(null);

function range(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function makePos(x, y, roomName) {
    return {
        x, y, roomName,
        getRangeTo(other) {
            return range(this, other.pos || other);
        },
        isNearTo(other) {
            return range(this, other.pos || other) <= 1;
        },
        lookFor() {
            return [];
        },
        findInRange() {
            return [];
        },
    };
}

function makeContainer(id, x, y, energy) {
    const pos = makePos(x, y, 'E2N27');
    const c = {
        id,
        structureType: STRUCTURE_CONTAINER,
        pos,
        store: {[RESOURCE_ENERGY]: energy, getUsedCapacity: () => energy},
    };
    objects[id] = c;
    return c;
}

function makeSource(id, x, y, memory) {
    const s = {id, pos: makePos(x, y, 'E2N27'), memory};
    objects[id] = s;
    return s;
}

const stubs = {
    'tools.profiler': {registerClass() {}, registerFN: (fn) => fn},
    'module.lowPower': {
        workerShouldIdle: () => false,
        isOn: () => false,
    },
    pathMove: {settleWaiter() {}},
    spawnFlow: {
        TOWER_FILL_URGENT: 0,
        towerFillFloor: () => 0,
        closestTowerUnder: () => null,
        lowestTowerUnder: () => null,
        roomTowerThreat: () => false,
        colonyControllerPadDump: () => null,
        resolveColonyWarehouse: () => null,
        shouldPreferControllerPad: () => false,
        spawnEnergyHungry: () => false,
    },
};

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

global.RESOURCE_ENERGY = RESOURCE_ENERGY;
global.STRUCTURE_CONTAINER = STRUCTURE_CONTAINER;
global.FIND_STRUCTURES = 1;
global.LOOK_RESOURCES = 'resources';
global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;
global.ICONS = {haul: 'h'};
global.RoomPosition = function (x, y, roomName) {
    return makePos(x, y, roomName);
};
global.resolveSourceContainer = () => undefined;
global.Game = {
    time: 1000,
    cpu: {getUsed: () => 0},
    getObjectById: (id) => objects[id] || null,
};

const RoleShuttle = require(path.join(__dirname, '..', 'default', 'roles', 'role.shuttle.js'));

function makeScenario() {
    // Harvester-side source S1 owns an empty pad; source S2 has a full container beside it.
    const s1Memory = {container: 'pad1'};
    const s1 = makeSource('s1', 10, 10, s1Memory);
    const s2 = makeSource('s2', 30, 30, {});
    const pad1 = makeContainer('pad1', 11, 10, 0);
    const pad2 = makeContainer('pad2', 31, 30, 500);

    const room = {
        name: 'E2N27',
        level: 3,
        sources: [s1, s2],
        containers: [pad1, pad2],
        droppedEnergy: [],
        storage: undefined,
        controller: null,
    };

    const calls = {withdraw: 0, idle: 0};
    const creep = {
        name: 'shuttle1',
        room,
        pos: makePos(10, 11, 'E2N27'),
        memory: {role: 'shuttle', colony: 'E2N27', assignment: 's1'},
        store: {
            [RESOURCE_ENERGY]: 0,
            getUsedCapacity: () => 0,
        },
        say() {},
        opportunisticFill() {},
        withdrawResource() {
            calls.withdraw++;
            return true;
        },
        withdraw() {
            return OK;
        },
        transfer() {
            return OK;
        },
        shibMove() {},
        idleFor() {
            calls.idle++;
        },
    };
    creep.pos.isNearTo = () => true;
    return {creep, room, s1, s2, pad1, pad2, calls};
}

function testReassignsToFullContainer() {
    const {creep, s2, pad2, calls} = makeScenario();
    new RoleShuttle(creep);
    assert.strictEqual(creep.memory.assignment, s2.id, 'assignment should move to the source with energy');
    assert.strictEqual(creep.memory.energyDestination, pad2.id, 'should withdraw from the full container');
    assert.strictEqual(creep.memory.noPadTicks, 0, 'no-pad counter should reset');
    assert.strictEqual(calls.withdraw, 1, 'should attempt a withdraw');
    assert.strictEqual(calls.idle, 0, 'should not idle on the empty pad');
}

function testClearsAssignmentWhenNoEnergyAnywhere() {
    const {creep, room, pad2, calls} = makeScenario();
    pad2.store[RESOURCE_ENERGY] = 0;
    for (let i = 0; i < 5; i++) new RoleShuttle(creep);
    assert.strictEqual(creep.memory.assignment, undefined, 'assignment should clear after NO_PAD_LIMIT ticks');
    assert.strictEqual(calls.withdraw, 0, 'nothing to withdraw');
    assert.strictEqual(calls.idle, 5, 'should wait while no container holds energy');
    assert.ok(room.containers.length === 2);
}

const tests = [testReassignsToFullContainer, testClearsAssignmentWhenNoEnergyAnywhere];
let failed = 0;
for (const t of tests) {
    try {
        t();
        console.log('PASS ' + t.name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + t.name + ': ' + e.message);
    }
}
process.exitCode = failed ? 1 : 0;
