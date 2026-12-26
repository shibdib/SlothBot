'use strict';

// Regression harness for the RCL2 drone idle bug.
//
// Scenario: a full RCL2 drone carries a stale 'upgrade' task, but another drone
// holds the praise cap, so this drone is not eligible to praise. The drone must
// clear the task and continue into normal selection, so it spends its energy on
// the pending construction site (builderFunction) instead of ending the tick idle.
//
// Run: node test/drone-relinquish-harness.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROLE_PATH = path.join(__dirname, '..', 'default', 'roles', 'role.drone.js');

function loadRole(game) {
    const stubs = {
        'tools.profiler': {registerClass() {}, registerFN: (fn) => fn},
        'module.expansion': {claimSupportLive: () => null},
        bodyHelpers: {
            isCriticalBuildStructureType: () => false,
            roomHasCriticalBuildSites: () => false,
            roomMissingUpgradePad: () => false,
            isSourcePadConstructionSite: () => false,
            droneDefersSourcePadSites: () => false,
            roomBootstrapping: () => false,
            bootstrapDefersStructure: () => false,
        },
        spawnFlow: {
            towerFillFloor: () => 0,
            closestTowerUnder: () => null,
            lowestTowerUnder: () => null,
            TOWER_FILL_URGENT: 0,
        },
        hcAuxiliaryOps: {rebuildIsSafe: () => true},
    };

    const module = {exports: {}};
    const sandbox = {
        module,
        exports: module.exports,
        require: (name) => {
            if (!(name in stubs)) throw new Error('require not stubbed: ' + name);
            return stubs[name];
        },
        console: {log() {}, error() {}},
        Game: game,
        Memory: {},
        INTEL: {},
        MY_USERNAME: 'me',
        MY_ROOMS: [],
        PathFinder: {},
        RESOURCE_ENERGY: 'energy',
        WORK: 'work',
        CARRY: 'carry',
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        FIND_HOSTILE_CREEPS: 'hostileCreeps',
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        SPAWN_ENERGY_CAPACITY: 300,
        STRUCTURE_SPAWN: 'spawn',
        STRUCTURE_TOWER: 'tower',
        STRUCTURE_EXTENSION: 'extension',
        STRUCTURE_WALL: 'constructedWall',
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_ROAD: 'road',
        STRUCTURE_CONTAINER: 'container',
        STRUCTURE_LINK: 'link',
        CONTROLLER_DOWNGRADE: {1: 20000, 2: 10000, 3: 20000, 4: 40000, 5: 80000, 6: 120000, 7: 150000, 8: 200000},
        RAMPART_HITS_MAX: {},
        ICONS: {castle: ''},
    };
    sandbox.global = sandbox;

    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(ROLE_PATH, 'utf8'), sandbox, {filename: ROLE_PATH});
    return sandbox.module.exports;
}

function makeCreep(id, room, memory, calls) {
    const store = {
        energy: 50,
        getUsedCapacity(resource) {
            if (resource === undefined) return this.energy;
            return resource === 'energy' ? this.energy : 0;
        },
    };
    return {
        id,
        name: id,
        memory,
        store,
        room,
        pos: {
            getRangeTo: () => 3,
            isNearTo: () => false,
            findClosestByRange: (list) => list[0],
        },
        hits: 100,
        hitsMax: 100,
        spawning: false,
        isFull: false,
        say() {},
        tryToBoost: () => false,
        hasActiveBodyparts: () => true,
        getActiveBodyparts: () => 1,
        constructionWork: () => true,
        builderFunction() {
            calls.builder++;
            return true;
        },
        upgradeController() {
            calls.upgrade++;
            return 0;
        },
        shibMove() {},
        clearShibMove() {},
        transfer: () => -9,
        idleFor() { calls.idle++; },
        goToHub() {},
        opportunisticFill() {},
        locateEnergy: () => false,
        withdrawResource() {},
        harvest() {},
        holdRangedWork() {},
        repair() {},
        move() {},
    };
}

function testIneligibleUpgradeFallsThroughToBuilding() {
    const game = {time: 100, getObjectById: () => null, map: {}};
    const RoleDrone = loadRole(game);

    const room = {
        name: 'W1N1',
        memory: {},
        sources: [],
        spawns: [],
        extensions: [],
        constructionSites: [{id: 'site1', structureType: 'road', pos: {}}],
        energyCapacityAvailable: 300,
        energyAvailable: 300,
        controller: {my: true, level: 2, ticksToDowngrade: undefined, upgradeBlocked: undefined},
        myCreeps: [],
    };

    const calls = {builder: 0, upgrade: 0, idle: 0};
    // The other drone holds the praise cap, so this drone's upgrade is ineligible.
    const praiser = makeCreep('drone-b', room, {role: 'drone', task: 'upgrade', working: true}, {builder: 0, upgrade: 0, idle: 0});
    const mine = makeCreep('drone-a', room, {role: 'drone', task: 'upgrade', working: true}, calls);
    room.myCreeps = [mine, praiser];

    new RoleDrone(mine);

    assert.notStrictEqual(mine.memory.task, 'upgrade', 'ineligible upgrade task must be cleared');
    assert.strictEqual(calls.upgrade, 0, 'ineligible drone must not upgrade');
    assert.strictEqual(calls.builder, 1, 'drone must fall through and build with its energy');
    assert.strictEqual(calls.idle, 0, 'drone must not idle when work is available');
}

function run() {
    const tests = [testIneligibleUpgradeFallsThroughToBuilding];
    let failed = 0;
    for (const t of tests) {
        try {
            t();
            console.log('PASS ' + t.name);
        } catch (e) {
            failed++;
            console.log('FAIL ' + t.name + ' - ' + e.message);
        }
    }
    return failed;
}

if (require.main === module) {
    process.exitCode = run() ? 1 : 0;
}

module.exports = {run};
