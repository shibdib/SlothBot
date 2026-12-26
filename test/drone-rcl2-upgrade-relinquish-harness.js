'use strict';
// Regression test for bug-20261223-090131979-5:
// A full RCL2 drone whose 'upgrade' task is relinquished (ineligible to
// praise / upgradeBlocked) must fall through to productive work in the
// same tick -- building an extension site or filling spawn/extensions --
// instead of sitting idle. PR #717 cleared the task and returned,
// idling the drone; the pre-fix fall-through also re-ran the expensive
// construction/hauling scans every tick when no work existed, which
// is the CPU/bucket regression behind the rollback. The fix preserves
// the productive fallback when cheap per-tick flags signal work and
// skips the scans when they do not.
// Run: node test/drone-rcl2-upgrade-relinquish-harness.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROLE_PATH = path.join(__dirname, '..', 'default', 'roles', 'role.drone.js');
const ROLE_CODE = fs.readFileSync(ROLE_PATH, 'utf8');

let failures = 0;
function check(name, actual, expected) {
    if (actual !== expected) {
        failures++;
        console.log('FAIL ' + name + ': expected ' + expected + ', got ' + actual);
    } else {
        console.log('ok ' + name);
    }
}
function checkTrue(name, cond) {
    check(name, !!cond, true);
}

function makeCreep(opts) {
    const calls = {
        constructionWork: 0, builderFunction: 0, upgradeController: 0,
        transfer: 0, shibMove: 0, idleFor: 0, opportunisticFill: 0, say: 0,
    };
    const creep = {
        id: 'drone1',
        name: 'drone1',
        room: null,
        memory: {role: 'drone', working: true, task: 'upgrade', other: {}},
        spawning: false,
        hits: 1000,
        hitsMax: 1000,
        isFull: true,
        store: {
            energy: 100,
            getUsedCapacity(resourceType) {
                if (resourceType) return this[resourceType] || 0;
                let total = 0;
                for (const k in this) {
                    if (typeof this[k] === 'number') total += this[k];
                }
                return total;
            },
            getFreeCapacity() { return 0; },
        },
        pos: {
            x: 10, y: 10, roomName: 'W1N1',
            getRangeTo() { return 5; },
            isNearTo() { return false; },
            findClosestByRange(list) { return (list && list[0]) || null; },
            getDirectionTo() { return 1; },
        },
        _calls: calls,
        say() { calls.say++; },
        tryToBoost() { return false; },
        skSafety() { return false; },
        hasActiveBodyparts() { return true; },
        getActiveBodyparts() { return 1; },
        opportunisticFill() { calls.opportunisticFill++; return false; },
        goToHub() { return false; },
        idleFor() { calls.idleFor++; },
        locateEnergy() { return false; },
        withdrawResource() { return 0; },
        harvest() { return 0; },
        transfer() {
            calls.transfer++;
            if (this.store.energy > 0) this.store.energy -= 10;
            return 0;
        },
        upgradeController() {
            calls.upgradeController++;
            if (this.store.energy > 0) this.store.energy -= 10;
            return 0;
        },
        repair() { return 0; },
        shibMove() { calls.shibMove++; return true; },
        clearShibMove() {},
        holdRangedWork() {},
        recycleCreep() { return false; },
        constructionWork() {
            calls.constructionWork++;
            if (opts.hasSite) {
                this.memory.constructionSite = 'site1';
                this.memory.task = 'build';
                return true;
            }
            return false;
        },
        builderFunction() {
            calls.builderFunction++;
            if (this.store.energy > 0) this.store.energy -= 50;
            return true;
        },
    };
    return creep;
}

function makeRoom(creep, opts) {
    const room = {
        name: 'W1N1',
        memory: {},
        controller: {
            my: true, level: 2, ticksToDowngrade: 100000,
            upgradeBlocked: !!opts.upgradeBlocked, safeMode: 0,
            pos: {x: 25, y: 25, roomName: 'W1N1'},
        },
        storage: null,
        terminal: null,
        spawns: [{
            id: 'spawn1', structureType: 'spawn', my: true,
            pos: {x: 10, y: 10, roomName: 'W1N1'},
            store: {
                energy: 0,
                getFreeCapacity() { return 300; },
                getUsedCapacity(r) { return this[r] || 0; },
            },
        }],
        extensions: [],
        constructionSites: opts.hasSite ? [{
            id: 'site1', structureType: 'extension',
            pos: {x: 12, y: 12, roomName: 'W1N1'}, hits: 0, hitsMax: 1000,
        }] : [],
        sources: [],
        myCreeps: [creep],
        barriers: [],
        energyAvailable: opts.energyAvailable,
        energyCapacityAvailable: 550,
        find() { return []; },
        visual: {},
    };
    creep.room = room;
    return room;
}

function loadRole(game, memory) {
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
            TOWER_FILL_URGENT: 100,
        },
        hcAuxiliaryOps: {rebuildIsSafe: () => true},
    };
    const sandbox = {
        module: {exports: {}},
        require: (name) => {
            if (!(name in stubs)) throw new Error('require not stubbed: ' + name);
            return stubs[name];
        },
        console: console,
        Game: game,
        Memory: memory,
        INTEL: {},
        MY_USERNAME: 'me',
        RESOURCE_ENERGY: 'energy',
        WORK: 'work', CARRY: 'carry', MOVE: 'move',
        ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack',
        STRUCTURE_SPAWN: 'spawn', STRUCTURE_TOWER: 'tower',
        STRUCTURE_EXTENSION: 'extension', STRUCTURE_WALL: 'wall',
        STRUCTURE_RAMPART: 'rampart', STRUCTURE_ROAD: 'road',
        STRUCTURE_CONTAINER: 'container', STRUCTURE_LINK: 'link',
        SPAWN_ENERGY_CAPACITY: 300,
        CONTROLLER_DOWNGRADE: {1: 20000, 2: 20000, 8: 200000},
        RAMPART_HITS_MAX: {2: 300000, 8: 300000},
        HARVEST_POWER: 2,
        ICONS: {castle: 'castle'},
        OK: 0, ERR_NOT_IN_RANGE: -9, ERR_NOT_ENOUGH_RESOURCES: -6, ERR_INVALID_TARGET: -7,
        FIND_HOSTILE_CREEPS: 2,
        RoomPosition: function (x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; },
        PathFinder: {search: () => ({path: []})},
        _: {
            filter: (arr, fn) => arr.filter(fn),
            sample: (arr) => arr[0],
        },
    };
    sandbox.exports = sandbox.module.exports;
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(ROLE_CODE, sandbox, {filename: 'role.drone.js'});
    return sandbox.module.exports;
}

function runCase(opts) {
    const memory = {};
    const creep = makeCreep(opts);
    const room = makeRoom(creep, opts);
    const game = {
        time: 1000,
        creeps: {},
        rooms: {W1N1: room},
        getObjectById: (id) => id === 'site1'
            ? {id: 'site1', structureType: 'extension', pos: {x: 12, y: 12, roomName: 'W1N1'}}
            : null,
        map: {describeExits: () => ({})},
        cpu: {getUsed: () => 0},
    };
    const RoleDrone = loadRole(game, memory);
    new RoleDrone(creep);
    return creep;
}

// Case 1: full RCL2 drone, upgrade relinquished, extension site exists.
// Must spend energy building this tick, not idle.
const c1 = runCase({hasSite: true, upgradeBlocked: true, energyAvailable: 550});
checkTrue('RCL2 relinquished-upgrade drone builds extension site', c1._calls.builderFunction >= 1);
check('RCL2 builder does not idle', c1._calls.idleFor, 0);
checkTrue('RCL2 builder spends energy', c1.store.energy < 100);

// Case 2: full RCL2 drone, upgrade relinquished, no work anywhere.
// Must not re-run the expensive construction scan (CPU/bucket), and
// must idle cheaply instead. Fails on the pre-fix fall-through, which
// called constructionWork() via the unconditional building() scan.
const c2 = runCase({hasSite: false, upgradeBlocked: true, energyAvailable: 550});
check('relinquished upgrade with no work skips construction scan', c2._calls.constructionWork, 0);
check('relinquished upgrade with no work does not build', c2._calls.builderFunction, 0);
checkTrue('relinquished upgrade with no work idles cheaply', c2._calls.idleFor >= 1);

// Case 3: full RCL2 drone, upgrade relinquished, spawn needs fill.
// Must spend energy filling spawn/extensions this tick, not idle.
const c3 = runCase({hasSite: false, upgradeBlocked: true, energyAvailable: 0});
checkTrue('RCL2 relinquished-upgrade drone fills spawn/extension', c3._calls.transfer >= 1);
check('spawn-fill drone does not idle', c3._calls.idleFor, 0);
checkTrue('spawn-fill drone spends energy', c3.store.energy < 100);

if (failures) {
    console.log(failures + ' failure(s)');
    process.exit(1);
}
console.log('PASS drone-rcl2-upgrade-relinquish-harness');
