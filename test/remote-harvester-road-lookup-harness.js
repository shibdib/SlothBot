'use strict';

// Parked remote harvesters: road repair lookup stays bounded to room.roads,
// and maintenance ticks (%50) stay on the stationary harvest path.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('./screeps-constants');

let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function loadRole(game, spy) {
    const noopMod = new Proxy({}, {get: () => () => false});
    const modules = {
        'tools.profiler': {registerClass() {}, registerObject() {}},
        bodyHelpers: noopMod,
        remoteMining: noopMod,
        remoteBudget: noopMod,
        pathRoute: {travelRouteHops() { spy.travel++; }},
        planUtils: noopMod,
        pathTraffic: noopMod,
        spawnCounts: noopMod,
        skThreat: noopMod,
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
    });
    const file = path.join(__dirname, '..', 'default', 'roles', 'role.remoteHarvester.js');
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, {filename: file});
    return module.exports;
}

function makeRoad(x, y, hits, counter) {
    const road = {structureType: C.STRUCTURE_ROAD, pos: {x, y}, hitsMax: 5000};
    Object.defineProperty(road, 'hits', {
        enumerable: true,
        get() { if (counter) counter.n++; return hits; },
    });
    return road;
}

function testRoadLookup() {
    const Role = loadRole({time: 50}, {travel: 0});
    const worst = makeRoad(11, 11, 1000);
    const outReads = {n: 0};
    const roads = [
        makeRoad(9, 9, 3000), worst, makeRoad(10, 12, 4000), makeRoad(13, 10, 5000),
        makeRoad(14, 10, 100, outReads), makeRoad(30, 30, 100, outReads),
        makeRoad(10, 20, 100, outReads), makeRoad(2, 2, 100, outReads),
    ];
    let scans = 0;
    const creep = {
        room: {roads},
        pos: {
            x: 10, y: 10,
            findInRange() {
                scans++;
                return [];
            },
        },
    };
    assert(Role.decayingRoadInRange(creep, 3, 0.75) === worst, 'returns the worst in-range road');
    assert(scans === 0, 'does not scan FIND_STRUCTURES when room.roads exists');
    assert(outReads.n === 0, 'never reads hits on out-of-range roads');
}

function testParkedMaintenanceTick() {
    const spy = {travel: 0, harvest: 0, refresh: 0};
    const source = {id: 'src', energy: 3000, pos: {roomName: 'W2N1'}};
    const container = {
        id: 'box', hits: 250000, hitsMax: 250000, pos: {x: 10, y: 10},
        store: {getUsedCapacity: () => 0, getFreeCapacity: () => 2000},
    };
    const objects = {src: source, box: container};
    const game = {time: 100, cpu: {getUsed: () => 0}, getObjectById: (id) => objects[id] || null};
    const Role = loadRole(game, spy);
    Role.prototype.refreshContainerTarget = () => spy.refresh++;
    const creep = {
        room: {name: 'W2N1', memory: {}},
        memory: {
            colony: 'W1N1', destination: 'W2N1', onContainer: true,
            containerID: 'box', other: {source: 'src'},
        },
        store: {[C.RESOURCE_ENERGY]: 0},
        pos: {isEqualTo: () => true, lookFor: () => []},
        harvest() {
            spy.harvest++;
            return C.OK;
        },
    };
    new Role(creep);
    assert(spy.harvest === 1, 'harvests on a maintenance tick');
    assert(spy.travel === 0, 'does not travel while parked');
    assert(spy.refresh === 0, 'does not refresh a resolving container');
}

testRoadLookup();
testParkedMaintenanceTick();

if (failed) process.exit(1);
console.log('remote-harvester-road-lookup-harness: ok');
