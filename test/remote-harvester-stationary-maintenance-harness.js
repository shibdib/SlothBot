'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./screeps-constants.js');

let failures = 0;
function assert(cond, msg) {
    if (!cond) {
        failures++;
        console.error('FAIL ' + msg);
    } else {
        console.log('ok - ' + msg);
    }
}

function makePos(x, y, roomName) {
    const pos = {
        x, y, roomName,
        isEqualTo(other) { return !!other && this.x === other.x && this.y === other.y; },
        isNearTo(other) { return !!other && Math.max(Math.abs(this.x - other.x), Math.abs(this.y - other.y)) <= 1; },
        checkForCreep() { return null; },
        lookFor() { return []; },
        findInRange() { return []; },
        lookForAtArea() { return []; },
    };
    return pos;
}

class FakeRoomPosition {
    constructor(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
    isEqualTo(other) { return !!other && this.x === other.x && this.y === other.y; }
    isNearTo(other) { return !!other && Math.max(Math.abs(this.x - other.x), Math.abs(this.y - other.y)) <= 1; }
}

function loadRole(opts) {
    const o = opts || {};
    const spies = {travel: 0, harvest: 0, resolveContainer: 0, resolveSite: 0, findInRange: 0, lookForAtArea: 0};
    const dest = 'W2N2';
    const colony = 'W1N1';
    const source = {id: 'source1', pos: makePos(11, 10, dest), energy: 1000, ticksToRegeneration: 10};
    const container = {
        id: 'container1',
        pos: makePos(10, 10, dest),
        hits: 1600,
        hitsMax: 2000,
        store: {energy: 0, getUsedCapacity: () => 0, getFreeCapacity: () => 2000},
    };
    const objectsById = {source1: source, container1: container};
    const room = {
        name: dest,
        memory: {},
        roads: [],
        spawns: [],
        myCreeps: [],
        hostileCreeps: [],
        getTerrain: () => ({get: () => 0}),
        cacheRoomIntel() {},
        lookForAtArea() { spies.lookForAtArea++; return []; },
    };
    room.structures = [];
    const structureTypes = [C.STRUCTURE_EXTENSION, C.STRUCTURE_WALL, C.STRUCTURE_RAMPART, C.STRUCTURE_TOWER];
    for (let i = 0; i < 200; i++) {
        room.structures.push({
            structureType: structureTypes[i % structureTypes.length],
            pos: {x: i % 50, y: Math.floor(i / 50), roomName: dest},
        });
    }
    const creepPos = makePos(10, 10, dest);
    creepPos.findInRange = function () { spies.findInRange++; return []; };
    creepPos.lookForAtArea = function () { spies.lookForAtArea++; return []; };
    const memory = Object.assign({
        colony,
        destination: dest,
        onContainer: true,
        containerID: 'container1',
        role: 'remoteHarvester',
        other: {source: 'source1', haulingRequired: 100},
    }, o.memory || {});
    const creep = {
        id: 'creep1',
        name: 'RH1',
        memory,
        room,
        pos: creepPos,
        store: {energy: 0, getFreeCapacity: () => 50, getUsedCapacity: () => 0},
        harvest() { spies.harvest++; return C.OK; },
        getActiveBodyparts() { return 2; },
        fleeHome() { spies.flee = (spies.flee || 0) + 1; },
        recycleCreep() { spies.recycle = (spies.recycle || 0) + 1; return true; },
        idleFor() {},
        shibMove() {},
        skSafety() { return false; },
        parkOffBunkerTraffic() { return false; },
    };
    room.myCreeps = [creep];
    const Game = {
        time: o.time !== undefined ? o.time : 100,
        cpu: {getUsed: () => 0, limit: 20, bucket: 9000},
        getObjectById: (id) => objectsById[id] || null,
        rooms: {[colony]: {name: colony, level: 5, memory: {}}, [dest]: room},
        creeps: {RH1: creep},
    };
    const remoteMining = {
        haulWalkTicks: () => 10,
        noteHaulPath() {},
        cachedHaulTicks: () => 0,
        carryEnergyForRate: () => 0,
        keeperTombstoneShare: () => 0,
        getMiningRouteRooms: () => [],
        skGuardRoom: () => undefined,
        isKeeperYieldRoom: () => false,
        noteKeeperHarvest() {},
        hasSkAttackerOnSite: () => false,
        skGuardBlocksWork: () => false,
        remoteCombatBlocksMining: () => false,
        remoteEconomySuspended: () => false,
        remoteClosedToCivilians: () => false,
        civilianShouldFlee: () => false,
        obstaclesBlockMining: () => false,
        keeperSourceRate: () => ({maxRate: 0, actualRate: 0}),
    };
    const modules = {
        'tools.profiler': {registerClass() {}, registerObject() {}},
        bodyHelpers: {routeHasBuiltRoads: () => false, isSkRoom: () => false},
        remoteMining,
        remoteBudget: {noteSourceHarvest() {}, noteSkHarvest() {}},
        pathRoute: {travelRouteHops() { spies.travel++; }},
        planUtils: {findBestContainerPos: () => null, ensureSourceContainerSite() {}},
        pathTraffic: {isBumperCandidate: () => false},
        spawnCounts: {getCreepCount: () => 0},
        skThreat: {noteSkRoleCpu() {}, noteSkAvoid() {}, trySkIdle() {}, skAvoidTicks: () => 0},
        skSizing: {skHaulerCarryTotal: () => 0},
    };
    const lodashStub = {
        find(arr, pred) {
            if (!arr) return undefined;
            if (typeof pred === 'function') return arr.find(pred);
            if (pred && typeof pred === 'object') return arr.find((o) => Object.keys(pred).every((k) => o && o[k] === pred[k]));
            return undefined;
        },
    };
    const sandbox = Object.assign({}, C, {
        module: {exports: {}},
        exports: {},
        require(name) {
            if (!(name in modules)) throw new Error('unexpected require: ' + name);
            return modules[name];
        },
        console: {log() {}, error() {}},
        Game,
        Memory: {},
        INTEL: {},
        ROOM_REMOTE_TARGETS: {[colony]: [{source: 'source1', room: dest, score: 10}]},
        RoomPosition: FakeRoomPosition,
        _: lodashStub,
    });
    sandbox.global = sandbox;
    sandbox.resolveSourceContainer = () => { spies.resolveContainer++; return null; };
    sandbox.resolveSourceContainerSite = () => { spies.resolveSite++; return null; };
    const rolePath = path.join(__dirname, '..', 'default', 'roles', 'role.remoteHarvester.js');
    const code = fs.readFileSync(rolePath, 'utf8');
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, {filename: rolePath});
    return {Role: sandbox.module.exports, spies, creep, room, source, container, Game, sandbox};
}

(function () {
    const ctx = loadRole({time: 100});
    const role = new ctx.Role(ctx.creep);
    assert(ctx.spies.harvest >= 1, 'stationary: harvest() called during construction at Game.time%50===0');
    assert(ctx.spies.travel === 0, 'stationary: travelRouteHops not called at %50 tick');
    assert(ctx.creep.memory.onContainer === true, 'stationary: onContainer stays set');
    ctx.spies.harvest = 0;
    const result = role.stationaryHarvest();
    assert(result === true, 'stationary: stationaryHarvest returns true at Game.time%50===0');
    assert(ctx.spies.harvest === 1, 'stationary: stationaryHarvest harvests once');
    assert(ctx.spies.travel === 0, 'stationary: stationaryHarvest does not travel');
})();

(function () {
    const ctx = loadRole({time: 100, memory: {containerSite: 'staleSite'}});
    const role = new ctx.Role(ctx.creep);
    assert(ctx.spies.resolveContainer === 0 && ctx.spies.resolveSite === 0,
        'constructor: no refreshContainerTarget (global resolve) when containerID resolves');
    assert(role.container === ctx.container, 'constructor: container is the live container from containerID');
    assert(ctx.spies.harvest >= 1, 'constructor: parked RH harvests without refresh');
})();

(function () {
    const ctx = loadRole({time: 100});
    const role = new ctx.Role(ctx.creep);
    role.container = {id: 'site1', pos: ctx.creep.pos, hits: 0, progressTotal: 100};
    ctx.spies.harvest = 0;
    ctx.spies.resolveContainer = 0;
    const result = role.stationaryHarvest();
    assert(result === true, 'stationary re-resolve: returns true when containerID now resolves to a live pad');
    assert(ctx.spies.harvest === 1, 'stationary re-resolve: harvest() called');
    assert(ctx.spies.resolveContainer === 0, 'stationary re-resolve: no refreshContainerTarget/global resolve');
    assert(ctx.spies.travel === 0, 'stationary re-resolve: travelRouteHops not called');
})();

(function () {
    const ctx = loadRole({time: 100});
    const outCounter = {n: 0};
    function makeRoad(x, y, hits, id, counter) {
        const road = {id, structureType: 'road', type: 'road', pos: {x, y, roomName: 'W2N2'}, hitsMax: 5000};
        Object.defineProperty(road, 'hits', {
            enumerable: true,
            get() { if (counter) counter.n++; return hits; },
        });
        return road;
    }
    ctx.room.roads = [
        makeRoad(10, 10, 3000, 'road1'),
        makeRoad(12, 11, 2000, 'road2'),
        makeRoad(10, 12, 4500, 'road3'),
        makeRoad(40, 40, 500, 'roadOut', outCounter),
        makeRoad(41, 40, 4000, 'road5'),
        makeRoad(42, 40, 4000, 'road6'),
        makeRoad(43, 40, 4000, 'road7'),
        makeRoad(44, 40, 4000, 'road8'),
    ];
    ctx.creep.room = ctx.room;
    ctx.creep.pos = {
        x: 10, y: 10, roomName: 'W2N2',
        findInRange() { ctx.spies.findInRange++; return []; },
        lookForAtArea() { ctx.spies.lookForAtArea++; return []; },
    };
    ctx.spies.findInRange = 0;
    ctx.spies.lookForAtArea = 0;
    const found = ctx.Role.decayingRoadInRange(ctx.creep, 3, 0.75);
    assert(found && found.id === 'road2', 'decayingRoadInRange: returns lowest-ratio in-range road below 0.75');
    assert(ctx.spies.findInRange === 0, 'decayingRoadInRange: FIND_STRUCTURES findInRange not used when room.roads available');
    assert(ctx.spies.lookForAtArea === 0, 'decayingRoadInRange: lookForAtArea not used when room.roads available');
    assert(outCounter.n === 0, 'decayingRoadInRange: only in-range roads have hits examined');
})();

(function () {
    const ctx = loadRole({time: 100});
    const calls = [];
    const near = {id: 'near', structureType: 'road', pos: {x: 11, y: 11}, hits: 1000, hitsMax: 5000};
    const ok = {id: 'ok', structureType: 'road', pos: {x: 9, y: 10}, hits: 4900, hitsMax: 5000};
    const creep = {
        room: {name: 'W2N2'},
        pos: {
            x: 10, y: 10, roomName: 'W2N2',
            findInRange(type, range, opts) {
                calls.push({type, range});
                return [near, ok].filter(opts.filter);
            },
        },
    };
    const found = ctx.Role.decayingRoadInRange(creep, 3, 0.75);
    assert(found === near, 'fallback: no room.roads returns the decaying in-range road');
    assert(calls.length === 1 && calls[0].type === C.FIND_STRUCTURES && calls[0].range === 3,
        'fallback: no room.roads uses one bounded findInRange(FIND_STRUCTURES, 3)');
})();

if (failures) {
    console.error(failures + ' assertion(s) failed');
    process.exit(1);
}
console.log('all assertions passed');
