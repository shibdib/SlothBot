const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROLE_FILE = path.join(__dirname, '..', 'default', 'roles', 'role.drone.js');

function newCalls() {
    return {
        build: 0,
        constructionWork: 0,
        idle: 0,
        move: 0,
        towerScans: 0,
        transfer: 0,
        upgrade: 0,
    };
}

function loadRole(calls) {
    const module = {exports: {}};
    const stubs = {
        'tools.profiler': {registerClass() {}, registerFN: (fn) => fn},
        'module.expansion': {claimSupportLive: () => false},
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
            closestTowerUnder: () => {
                calls.towerScans++;
                return null;
            },
            lowestTowerUnder: () => null,
            TOWER_FILL_URGENT: 100,
        },
        'hcAuxiliaryOps': {rebuildIsSafe: () => true},
    };

    const sandbox = {
        module,
        exports: module.exports,
        require(name) {
            if (Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
            throw new Error(`require not stubbed: ${name}`);
        },
        console: {log() {}, error() {}},
        Game: {time: 100, getObjectById: () => null},
        Memory: {},
        INTEL: {},
        MY_USERNAME: 'me',
        MY_ROOMS: ['W1N1'],
        RESOURCE_ENERGY: 'energy',
        WORK: 'work',
        CARRY: 'carry',
        STRUCTURE_SPAWN: 'spawn',
        STRUCTURE_TOWER: 'tower',
        STRUCTURE_EXTENSION: 'extension',
        STRUCTURE_WALL: 'constructedWall',
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_ROAD: 'road',
        STRUCTURE_CONTAINER: 'container',
        STRUCTURE_LINK: 'link',
        SPAWN_ENERGY_CAPACITY: 300,
        CONTROLLER_DOWNGRADE: {1: 1000, 2: 1000, 8: 200000},
        HARVEST_POWER: 2,
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        ERR_NOT_ENOUGH_RESOURCES: -6,
        ERR_NOT_ENOUGH_ENERGY: -6,
        FIND_HOSTILE_CREEPS: 'hostileCreeps',
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        RoomPosition: function (x, y, roomName) {
            this.x = x;
            this.y = y;
            this.roomName = roomName;
        },
        PathFinder: {search: () => ({path: []})},
        _: {
            filter: (list, fn) => (list || []).filter(fn),
            sample: (list) => list[0],
        },
    };
    sandbox.global = sandbox;

    vm.runInNewContext(fs.readFileSync(ROLE_FILE, 'utf8'), sandbox, {filename: ROLE_FILE});
    return {RoleDrone: module.exports, sandbox};
}

function makeRoom(options) {
    const opts = options || {};
    return {
        name: 'W1N1',
        memory: {},
        controller: {my: true, level: 2, upgradeBlocked: !!opts.upgradeBlocked},
        constructionSites: opts.site ? [{
            id: 'site',
            structureType: 'extension',
            pos: {x: 11, y: 10, roomName: 'W1N1'},
        }] : [],
        myCreeps: [],
        sources: [],
        spawns: [],
        extensions: [],
        barriers: [],
        storage: opts.storage ? {id: 'storage', store: {energy: 1000}} : null,
        terminal: null,
        energyAvailable: 300,
        energyCapacityAvailable: 300,
    };
}

function makeCreep(id, room, calls, task) {
    return {
        id,
        name: id,
        room,
        spawning: false,
        memory: {role: 'drone', task, other: {}},
        isFull: true,
        store: {
            energy: 100,
            getUsedCapacity() { return this.energy; },
            getFreeCapacity() { return 0; },
        },
        pos: {
            x: 10,
            y: 10,
            roomName: room.name,
            getRangeTo: () => 1,
            isNearTo: () => true,
        },
        getActiveBodyparts: () => 1,
        constructionWork() {
            calls.constructionWork++;
            this.memory.task = 'build';
            this.memory.constructionSite = 'site';
            return true;
        },
        builderFunction() {
            this.build({id: this.memory.constructionSite});
            return true;
        },
        build() {
            calls.build++;
            this.store.energy = 0;
            return 0;
        },
        transfer() {
            calls.transfer++;
            this.store.energy = 0;
            return 0;
        },
        upgradeController() {
            calls.upgrade++;
            this.store.energy = 0;
            return 0;
        },
        shibMove() {
            calls.move++;
            return true;
        },
        idleFor() { calls.idle++; },
        clearShibMove() {},
        say() {},
    };
}

function makeRunner(RoleDrone, creep) {
    const role = Object.create(RoleDrone.prototype);
    role.creep = creep;
    role.room = creep.room;
    return role;
}

// The RCL2 praise cap makes drone B's upgrade ineligible. It must fall through
// to the available extension site and spend its cargo instead of returning idle.
function testFullRcl2DroneFallsBackToBuild() {
    const calls = newCalls();
    const {RoleDrone} = loadRole(calls);
    const room = makeRoom({site: true});
    // The praise cap tie-break prefers the highest id, so 'z' holds the cap.
    const capDrone = makeCreep('z', room, newCalls(), 'upgrade');
    const drone = makeCreep('b', room, calls, 'upgrade');
    room.myCreeps = [capDrone, drone];

    makeRunner(RoleDrone, drone).jobManager();

    assert.strictEqual(calls.constructionWork, 1, 'relinquished drone did not look for build work');
    assert.strictEqual(calls.build, 1, 'relinquished drone did not build');
    assert.strictEqual(calls.upgrade, 0, 'ineligible drone upgraded instead of falling back');
    assert.strictEqual(drone.store.energy, 0, 'full drone retained its energy while idle');
    assert.strictEqual(calls.idle, 0, 'full drone idled instead of spending energy');
}

// With no affordable work, fallback must not repeat tower/construction scans or
// pathfinding. It should still reach the normal idle deposit handling.
function testRelinquishedUpgradeWithoutWorkAvoidsScans() {
    const calls = newCalls();
    const {RoleDrone} = loadRole(calls);
    const room = makeRoom({upgradeBlocked: true, storage: true});
    const drone = makeCreep('a', room, calls, 'upgrade');
    room.myCreeps = [drone];

    makeRunner(RoleDrone, drone).jobManager();

    assert.strictEqual(calls.transfer, 1, 'drone did not reach normal idle deposit handling');
    assert.strictEqual(calls.towerScans, 0, 'fallback repeated a tower scan without work');
    assert.strictEqual(calls.constructionWork, 0, 'fallback repeated a construction scan without work');
    assert.strictEqual(calls.build, 0, 'drone built despite having no work');
    assert.strictEqual(calls.move, 0, 'drone pathfound despite having no work');
    assert.strictEqual(calls.upgrade, 0, 'blocked drone upgraded');
    assert.strictEqual(calls.idle, 0, 'successful deposit should finish the tick');
}

// The scan guard is per tick, not a permanent property of a reused role object.
function testConstructionScanGuardIsPerTick() {
    const calls = newCalls();
    const {RoleDrone, sandbox} = loadRole(calls);
    const room = makeRoom({site: true});
    const drone = makeCreep('a', room, calls);
    room.myCreeps = [drone];
    const role = makeRunner(RoleDrone, drone);

    role.building();
    role.building();
    assert.strictEqual(calls.constructionWork, 1, 'construction scan repeated within one tick');

    sandbox.Game.time++;
    drone.memory.task = undefined;
    drone.memory.constructionSite = undefined;
    drone.store.energy = 100;
    role.building();
    assert.strictEqual(calls.constructionWork, 2, 'construction scan remained disabled on the next tick');
}

testFullRcl2DroneFallsBackToBuild();
testRelinquishedUpgradeWithoutWorkAvoidsScans();
testConstructionScanGuardIsPerTick();
console.log('drone relinquish fallback regression harness: ok');
