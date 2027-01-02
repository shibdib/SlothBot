'use strict';
/*
 * Regression harness for remote harvester maintenance-tick handling:
 *  - a parked onContainer harvester keeps the stationary path on Game.time % 50 === 0
 *  - the constructor reuses the cached container instead of refreshing it
 *  - decayingRoadInRange filters room.roads and never uses FIND_STRUCTURES
 * Preloads test/screeps-constants.js in full.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failed = 0;
function assert(cond, msg) {
    if (cond) {
        console.log('ok   ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const ROLE_FILE = path.join(__dirname, '..', 'default', 'roles', 'role.remoteHarvester.js');
const CONSTANTS_FILE = path.join(__dirname, 'screeps-constants.js');

function loadConstants() {
    const mod = {exports: {}};
    const code = fs.readFileSync(CONSTANTS_FILE, 'utf8');
    vm.runInNewContext(code, {module: mod, exports: mod.exports});
    return mod.exports;
}

function loadRole(game) {
    const C = loadConstants();
    const spy = {travel: 0};
    const noopMod = new Proxy({}, {get: () => () => false});
    const modules = {
        'tools.profiler': {registerClass() {}, registerObject() {}},
        bodyHelpers: {routeHasBuiltRoads: () => false, isSkRoom: () => false},
        remoteMining: noopMod,
        remoteBudget: {noteSourceHarvest() {}, noteSkHarvest() {}},
        pathRoute: {travelRouteHops() { spy.travel++; }},
        planUtils: {findBestContainerPos: () => null, ensureSourceContainerSite() {}},
        pathTraffic: {isBumperCandidate: () => false},
        spawnCounts: {getCreepCount: () => 0},
        skThreat: {noteSkRoleCpu() {}, noteSkAvoid() {}, trySkIdle() {}, skAvoidTicks: () => 0},
    };
    const module = {exports: {}};
    const sandbox = Object.assign({}, C, {
        module,
        exports: module.exports,
        require(name) {
            if (!(name in modules)) throw new Error('unexpected require: ' + name);
            return modules[name];
        },
        console: {log() {}, error() {}},
        Game: game,
        Memory: {},
        INTEL: {},
        MY_ROOMS: [],
    });
    sandbox.global = sandbox;
    vm.runInNewContext(fs.readFileSync(ROLE_FILE, 'utf8'), sandbox, {filename: ROLE_FILE});
    return {Role: module.exports, spy};
}

function makePos(x, y, roomName) {
    return {
        x,
        y,
        roomName,
        isEqualTo(other) { return !!other && other.x === x && other.y === y; },
        isNearTo() { return true; },
    };
}

function testParkedStaysStationaryOnMaintenanceTick() {
    const room = {name: 'W1N1', memory: {}};
    const container = {
        id: 'c1', hits: 250000, hitsMax: 250000, pos: makePos(10, 10, 'W1N1'),
        store: {getUsedCapacity: () => 0, getFreeCapacity: () => 2000},
    };
    const source = {id: 's1', energy: 3000, pos: makePos(11, 10, 'W1N1')};
    const objects = {c1: container, s1: source};
    const game = {time: 100, cpu: {getUsed: () => 0}, getObjectById: (id) => objects[id] || null};
    const {Role, spy} = loadRole(game);

    const harvests = [];
    const creep = {
        name: 'rh1',
        pos: makePos(10, 10, 'W1N1'),
        room,
        memory: {onContainer: true, other: {source: 's1'}, destination: 'W1N1', colony: 'W1N1'},
        store: {energy: 0},
        harvest(target) { harvests.push(target); return 0; },
    };

    let harvestSourceCalls = 0;
    Role.prototype.harvestSource = function () { harvestSourceCalls++; };

    const role = Object.create(Role.prototype);
    role.creep = creep;
    role.room = room;
    role.source = source;
    role.container = container;

    const result = role.stationaryHarvest();
    assert(result === true, 'parked onContainer harvester stays stationary on a Game.time % 50 tick');
    assert(harvests.length === 1 && harvests[0] === source, 'parked harvester calls harvest() on its source');
    assert(harvestSourceCalls === 0, 'parked harvester does not fall into harvestSource()');
    assert(spy.travel === 0, 'parked harvester does not call travelRouteHops');
}

function testConstructorUsesCachedContainer() {
    const room = {name: 'W1N1', memory: {}};
    const container = {
        id: 'c1', hits: 250000, hitsMax: 250000, pos: makePos(10, 10, 'W1N1'),
        store: {getUsedCapacity: () => 0, getFreeCapacity: () => 2000},
    };
    const source = {id: 's1', energy: 3000, pos: makePos(11, 10, 'W1N1')};
    const objects = {c1: container, s1: source};
    const game = {time: 100, cpu: {getUsed: () => 0}, getObjectById: (id) => objects[id] || null};
    const {Role} = loadRole(game);

    let refreshCalls = 0;
    const origRefresh = Role.prototype.refreshContainerTarget;
    Role.prototype.refreshContainerTarget = function () {
        refreshCalls++;
        return origRefresh.call(this);
    };
    Role.prototype.performRoleActions = function () {};

    const creep = {
        name: 'rh2',
        pos: makePos(10, 10, 'W1N1'),
        room,
        memory: {
            onContainer: true, other: {source: 's1'}, destination: 'W1N1',
            colony: 'W1N1', containerID: 'c1',
        },
        store: {energy: 0},
    };

    const made = new Role(creep);
    assert(made.container === container, 'constructor resolves the cached container by containerID');
    assert(refreshCalls === 0, 'constructor does not refresh the container target when containerID resolves');
}

function testConstructorParkedMaintenanceTick() {
    const room = {name: 'W1N1', memory: {}};
    const container = {
        id: 'c1', hits: 250000, hitsMax: 250000, pos: makePos(10, 10, 'W1N1'),
        store: {getUsedCapacity: () => 0, getFreeCapacity: () => 2000},
    };
    const source = {id: 's1', energy: 3000, pos: makePos(11, 10, 'W1N1')};
    const objects = {c1: container, s1: source};
    const game = {time: 150, cpu: {getUsed: () => 0}, getObjectById: (id) => objects[id] || null};
    const {Role, spy} = loadRole(game);

    let refreshCalls = 0;
    let harvestSourceCalls = 0;
    Role.prototype.refreshContainerTarget = function () { refreshCalls++; };
    Role.prototype.harvestSource = function () { harvestSourceCalls++; };

    const harvests = [];
    const creep = {
        name: 'rh4',
        pos: makePos(10, 10, 'W1N1'),
        room,
        memory: {
            onContainer: true, other: {source: 's1', haulingRequired: 100}, destination: 'W1N1',
            colony: 'W1N1', containerID: 'c1', containerSite: 'stale-site',
        },
        store: {energy: 0},
        harvest(target) { harvests.push(target); return 0; },
    };

    new Role(creep);
    assert(game.time % 50 === 0, 'constructor test runs on a maintenance tick');
    assert(refreshCalls === 0, 'constructor on a %50 tick does not refresh a resolving container');
    assert(harvests.length === 1 && harvests[0] === source, 'constructed parked harvester harvests on a %50 tick');
    assert(harvestSourceCalls === 0, 'constructed parked harvester does not fall into harvestSource()');
    assert(spy.travel === 0, 'constructed parked harvester does not call travelRouteHops');
}

function testDecayingRoadInRange() {
    const game = {time: 100, cpu: {getUsed: () => 0}, getObjectById: () => null};
    const {Role} = loadRole(game);

    const structures = [];
    for (let i = 0; i < 200; i++) {
        structures.push({
            structureType: i % 2 ? 'extension' : 'constructedWall',
            hits: 1, hitsMax: 1000,
            pos: makePos(i % 50, Math.floor(i / 50), 'W1N1'),
        });
    }
    const outOfRangeReads = {n: 0};
    const inRangeReads = {n: 0};
    const road = (id, x, y, hits, counter = inRangeReads) => {
        const r = {id, structureType: 'road', hitsMax: 5000, pos: makePos(x, y, 'W1N1')};
        Object.defineProperty(r, 'hits', {
            enumerable: true,
            get() { if (counter) counter.n++; return hits; },
        });
        return r;
    };
    const roads = [
        road('r1', 26, 25, 1000),
        road('r2', 24, 24, 3000),
        road('r3', 27, 25, 4000),
        road('r4', 10, 10, 100, outOfRangeReads),
        road('r5', 25, 22, 2000),
        road('r6', 25, 28, 500),
        road('r7', 30, 30, 5000, outOfRangeReads),
        road('r8', 20, 25, 4500, outOfRangeReads),
    ];

    const findCalls = [];
    const areaCalls = [];
    const room = {
        name: 'W1N1',
        roads,
        structures,
        lookForAtArea() { areaCalls.push(1); return []; },
    };
    const creep = {
        name: 'rh3',
        room,
        pos: Object.assign(makePos(25, 25, 'W1N1'), {
            findInRange(type, range, opts) {
                findCalls.push(type);
                return structures.filter(opts.filter);
            },
            lookForAtArea() { areaCalls.push(1); return []; },
        }),
    };

    const result = Role.decayingRoadInRange(creep, 3, 0.75);
    assert(result === roads[5], 'decayingRoadInRange returns the lowest-ratio in-range road below 0.75');
    assert(findCalls.length === 0, 'decayingRoadInRange does not use FIND_STRUCTURES when room.roads exists');
    assert(areaCalls.length === 0, 'decayingRoadInRange does not use lookForAtArea when room.roads exists');
    assert(outOfRangeReads.n === 0, 'decayingRoadInRange never reads hits on out-of-range roads');
    assert(inRangeReads.n <= 5, 'decayingRoadInRange reads hits at most once per in-range road');
}

testParkedStaysStationaryOnMaintenanceTick();
testConstructorUsesCachedContainer();
testConstructorParkedMaintenanceTick();
testDecayingRoadInRange();

if (failed) {
    console.error(failed + ' remote-harvester maintenance check(s) failed');
    process.exit(1);
}
console.log('all remote-harvester maintenance checks passed');
