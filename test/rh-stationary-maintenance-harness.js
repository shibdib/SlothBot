'use strict';

// A parked remote harvester must stay on the stationary path on %50 ticks.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./screeps-constants.js');

const calls = {harvest: 0, harvestSource: 0, travel: 0, resolve: 0};
const noop = () => false;

const pos = {x: 10, y: 10, roomName: 'W2N1', isEqualTo: () => true, lookFor: () => []};
const source = {id: 'source1', energy: 3000, pos: {x: 11, y: 10, roomName: 'W2N1'}};
const container = {
    id: 'container1', pos, hits: 250000, hitsMax: 250000,
    store: {getUsedCapacity: () => 0, getFreeCapacity: () => 2000},
};
const objects = {source1: source, container1: container};

const modules = {
    'tools.profiler': {registerClass() {}, registerObject() {}},
    bodyHelpers: {routeHasBuiltRoads: noop, isSkRoom: noop},
    remoteMining: {
        haulWalkTicks: () => 10,
        noteHaulPath() {},
        cachedHaulTicks: () => 0,
        carryEnergyForRate: () => 0,
        keeperTombstoneShare: () => 0,
        getMiningRouteRooms: () => [],
        skGuardRoom: () => undefined,
        isKeeperYieldRoom: noop,
        noteKeeperHarvest() {},
        hasSkAttackerOnSite: noop,
        skGuardBlocksWork: noop,
        remoteCombatBlocksMining: noop,
        remoteEconomySuspended: noop,
        remoteClosedToCivilians: noop,
        civilianShouldFlee: noop,
        obstaclesBlockMining: noop,
        keeperSourceRate: () => ({maxRate: 0, actualRate: 0}),
    },
    pathRoute: {travelRouteHops: () => calls.travel++},
    planUtils: {findBestContainerPos: () => null, ensureSourceContainerSite() {}},
    pathTraffic: {isBumperCandidate: noop},
    spawnCounts: {getCreepCount: () => 0},
    skThreat: {noteSkRoleCpu() {}, noteSkAvoid() {}, trySkIdle() {}, skAvoidTicks: () => 0},
    remoteBudget: {noteSourceHarvest() {}, noteSkHarvest() {}},
};

const module_ = {exports: {}};
const sandbox = Object.assign({}, C, {
    module: module_,
    exports: module_.exports,
    require(name) {
        if (!(name in modules)) throw new Error('unexpected require: ' + name);
        return modules[name];
    },
    console: {log() {}, error() {}},
    Game: {time: 5000, cpu: {getUsed: () => 0}, getObjectById: (id) => objects[id] || null},
    Memory: {},
    INTEL: {},
    ROOM_REMOTE_TARGETS: {W1N1: [{room: 'W2N1', source: 'source1'}]},
    _: {find: (list, fn) => (list || []).find(fn)},
    global: {
        resolveSourceContainer() {
            calls.resolve++;
            return container;
        },
    },
});

const file = path.join(__dirname, '..', 'default', 'roles', 'role.remoteHarvester.js');
vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, {filename: file});
const Role = module_.exports;
Role.prototype.harvestSource = () => calls.harvestSource++;

const creep = {
    id: 'creep1',
    name: 'rh1',
    room: {name: 'W2N1', memory: {}},
    pos,
    store: {[C.RESOURCE_ENERGY]: 0},
    memory: {
        colony: 'W1N1', destination: 'W2N1', onContainer: true,
        containerID: 'container1', containerSite: 'stale-site',
        other: {source: 'source1', haulingRequired: 100},
    },
    harvest() {
        calls.harvest++;
        return C.OK;
    },
};

new Role(creep);

assert.strictEqual(calls.resolve, 0, 'a resolving containerID must not trigger refreshContainerTarget');
assert.strictEqual(calls.harvest, 1, 'parked harvester harvests on a %50 tick');
assert.strictEqual(calls.harvestSource, 0, 'parked harvester stays on the stationary path');
assert.strictEqual(calls.travel, 0, 'parked harvester does not route');
console.log('ok - parked remote harvester stays stationary on %50 ticks');
