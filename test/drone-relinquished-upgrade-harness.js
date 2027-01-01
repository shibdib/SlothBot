'use strict';
// Regression: a full RCL2 drone whose upgrade task is relinquished (not eligible
// to praise) must spend its energy this tick on a build/upgrade/haul action,
// not idle.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DRONE_FILE = path.join(__dirname, '..', 'default', 'roles', 'role.drone.js');

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeModules() {
    return {
        'tools.profiler': {registerClass() {}},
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
        hcAuxiliaryOps: {rebuildIsSafe: () => true, rebuildWaitForGuard: () => false},
    };
}

function loadDrone(game, log) {
    const modules = makeModules();
    const sandbox = {
        module: {exports: {}},
        require(name) {
            if (!(name in modules)) throw new Error('unexpected require: ' + name);
            return modules[name];
        },
        console: {log() {}, error() {}},
        Game: game,
        Memory: {},
        INTEL: {},
        MY_USERNAME: 'me',
        RESOURCE_ENERGY: 'energy',
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        ERR_NOT_ENOUGH_ENERGY: -6,
        STRUCTURE_ROAD: 'road',
        STRUCTURE_SPAWN: 'spawn',
        STRUCTURE_TOWER: 'tower',
        STRUCTURE_WALL: 'constructedWall',
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_EXTENSION: 'extension',
        STRUCTURE_CONTAINER: 'container',
        STRUCTURE_LINK: 'link',
        SPAWN_ENERGY_CAPACITY: 300,
        CONTROLLER_DOWNGRADE: {2: 20000},
        RAMPART_HITS_MAX: {2: 300000},
        WORK: 'work',
        CARRY: 'carry',
        MOVE: 'move',
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        FIND_HOSTILE_CREEPS: 1,
        ICONS: {castle: ''},
        HARVEST_POWER: 2,
        PathFinder: {search: () => ({path: []})},
        RoomPosition: function () {},
        _: {},
        log,
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(DRONE_FILE, 'utf8'), sandbox, {filename: DRONE_FILE});
    return sandbox.module.exports;
}

function makeCreep(id, memory, room, energy, log) {
    return {
        id,
        name: id,
        memory,
        room,
        spawning: false,
        hits: 100,
        hitsMax: 100,
        isFull: false,
        store: {
            energy,
            getUsedCapacity(resource) {
                return (resource === undefined || resource === 'energy') ? this.energy : 0;
            },
        },
        pos: {
            x: 10,
            y: 10,
            roomName: room.name,
            getRangeTo: () => 5,
            isNearTo: () => false,
            getDirectionTo: () => 1,
            findClosestByRange: (arr) => arr[0] || null,
        },
        say() {},
        opportunisticFill() {},
        tryToBoost: () => false,
        skSafety: () => false,
        hasActiveBodyparts: () => true,
        getActiveBodyparts: () => 0,
        shibMove() {},
        clearShibMove() {},
        goToHub() {},
        move: () => 0,
        idleFor() {
            log.idle.push(id);
            return 0;
        },
        constructionWork: () => true,
        builderFunction() {
            log.built.push(id);
            return true;
        },
        upgradeController() {
            log.upgraded.push(id);
            return 0;
        },
        transfer: () => -9,
        harvest: () => -9,
        repair: () => 0,
        holdRangedWork() {},
        locateEnergy: () => false,
        withdrawResource: () => false,
        recycleCreep: () => false,
    };
}

function runScenario() {
    const log = {built: [], idle: [], upgraded: []};
    const game = {time: 100, getObjectById: () => null};
    const RoleDrone = loadDrone(game, log);

    const room = {
        name: 'W1N1',
        memory: {},
        controller: {my: true, level: 2, ticksToDowngrade: 20000, safeMode: 0},
        storage: undefined,
        terminal: undefined,
        sources: [],
        spawns: [],
        extensions: [],
        constructionSites: [{id: 'site1', structureType: 'road', pos: {x: 12, y: 12, roomName: 'W1N1'}}],
        energyCapacityAvailable: 300,
        energyAvailable: 300,
        find: () => [],
    };

    // Two drones both mid-upgrade. 'a' holds the single praise slot, so 'b'
    // is not eligible to praise and its upgrade task gets relinquished.
    const subject = makeCreep('b', {role: 'drone', task: 'upgrade', working: true}, room, 50, log);
    const other = makeCreep('a', {role: 'drone', task: 'upgrade', working: true}, room, 0, log);
    room.myCreeps = [subject, other];
    game.creeps = {a: other, b: subject};

    new RoleDrone(subject);
    return {log, subject};
}

const {log, subject} = runScenario();

check(log.built.indexOf('b') !== -1, 'full drone with relinquished upgrade task builds this tick');
check(log.idle.indexOf('b') === -1, 'full drone with relinquished upgrade task does not idle');
check(subject.memory.task !== 'upgrade', 'relinquished upgrade task is cleared');

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exitCode = 1;
} else {
    console.log('All drone relinquished-upgrade checks passed');
}
