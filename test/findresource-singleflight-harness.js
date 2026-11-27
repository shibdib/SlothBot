'use strict';
/*
 * findresource-singleflight harness.
 * Runs the real Hauler.findResource and RemoteHauler.findResource with stubbed
 * dependencies and asserts:
 * (a) same-tick haulers share the search work (lookForAt / locateEnergy counters),
 * (b) targets stay valid and are not shared across different assignments,
 * (c) a new tick recomputes,
 * (d) behavior is the same as an unshared run beyond the shared search.
 */

const path = require('path');
const Module = require('module');

const root = path.join(__dirname, '..', 'default');
const findsflPath = path.join(root, 'modules', 'findsfl.js');
const findsfl = require(findsflPath);

let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const world = {time: 1000, objects: Object.create(null)};
global.Game = {
    get time() { return world.time; },
    getObjectById(id) { return (id && world.objects[id]) || null; },
    cpu: {getUsed() { return 0; }},
};
global.RESOURCE_ENERGY = 'energy';
global.CARRY_CAPACITY = 50;
global.LOOK_RESOURCES = 'resource';
global.RoomPosition = class {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
};

function loadRole(file, stubs) {
    const orig = Module._load;
    Module._load = function (request) {
        if (request === 'findsfl') {
            return orig.apply(this, [findsflPath].concat(Array.prototype.slice.call(arguments, 1)));
        }
        if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
        return orig.apply(this, arguments);
    };
    try {
        return require(path.join(root, 'roles', file));
    } finally {
        Module._load = orig;
    }
}

const profiler = {registerClass() {}};
const Hauler = loadRole('role.hauler.js', {
    'tools.profiler': profiler,
    'module.lowPower': {},
    spawnFlow: {},
    spawnHub: {},
    'role.labTech': {},
});
const RemoteHauler = loadRole('role.remoteHauler.js', {
    'tools.profiler': profiler,
    spawnCounts: {},
    remoteMining: {bestEnergyPile() { return null; }},
    bodyHelpers: {},
    pathRoute: {},
    pathPathCache: {},
    spawnFlow: {},
    pathTraffic: {},
    pathFormation: {},
    lootValue: {skipOpportunistic() { return false; }, ASSIGNED_RANGE: 3},
});

// ---- findsfl primitives ----------------------------------------------------

function testOncePrimitive() {
    world.time++;
    let n = 0;
    const a = findsfl.once('k', () => { n++; return null; });
    const b = findsfl.once('k', () => { n++; return null; });
    assert(n === 1, 'once computes a key one time per tick, even for a null result');
    assert(a === null && b === null, 'once returns the shared value');
    findsfl.once('other', () => { n++; return 1; });
    assert(n === 2, 'a different key computes separately');
    world.time++;
    findsfl.once('k', () => { n++; return null; });
    assert(n === 3, 'once recomputes on a new tick');

    const saved = global.Game;
    global.Game = undefined;
    let m = 0;
    findsfl.once('k', () => ++m);
    findsfl.once('k', () => ++m);
    global.Game = saved;
    assert(m === 2, 'with no clock nothing is cached');
}

// ---- Hauler.findResource ---------------------------------------------------

function mkHauler(room, free, spy, memory) {
    return {
        room,
        memory: memory || {role: 'hauler'},
        store: {getFreeCapacity() { return free; }},
        locateEnergy() { spy.locate++; return spy.found; },
        withdrawResource() { spy.withdraw++; },
        idleFor(n) { spy.idle.push(n); },
    };
}

function runHauler(creep) {
    Hauler.prototype.findResource.call({creep});
}

function testHaulerShares() {
    world.time++;
    const spy = {locate: 0, withdraw: 0, idle: [], found: false};
    const room = {name: 'W1N1', controller: {my: true}};
    runHauler(mkHauler(room, 100, spy));
    assert(spy.locate === 1, 'first hauler searches');
    runHauler(mkHauler(room, 100, spy));
    runHauler(mkHauler(room, 200, spy));
    assert(spy.locate === 1, 'same-tick haulers with at least that free capacity reuse the empty result');
    assert(spy.idle.length === 3 && spy.idle.every(n => n === 5), 'every hauler still idles 5 as before');
    runHauler(mkHauler(room, 50, spy));
    assert(spy.locate === 2, 'a hauler with less free capacity still searches (looser thresholds)');
    runHauler(mkHauler({name: 'W9N9', controller: {my: true}}, 100, spy));
    assert(spy.locate === 3, 'another room is searched independently');
    runHauler(mkHauler(room, 100, spy, {role: 'hauler', energyDestination: 'x'}));
    assert(spy.locate === 4, 'a hauler already holding a destination is never short-circuited');

    const stranger = {name: 'W5N5', controller: {my: false}};
    runHauler(mkHauler(stranger, 100, spy));
    runHauler(mkHauler(stranger, 100, spy));
    assert(spy.locate === 6, 'rooms that are not owned are never shared');

    world.time++;
    runHauler(mkHauler(room, 100, spy));
    assert(spy.locate === 7, 'a new tick recomputes (no stale empty result from tick N-1)');
}

function testHaulerFoundIsNotShared() {
    world.time++;
    const spy = {locate: 0, withdraw: 0, idle: [], found: true};
    const room = {name: 'W3N3', controller: {my: true}};
    runHauler(mkHauler(room, 100, spy));
    runHauler(mkHauler(room, 100, spy));
    assert(spy.locate === 2, 'a successful search is never shared: each hauler claims for itself');
    assert(spy.withdraw === 2 && spy.idle.length === 0, 'found energy is withdrawn, not idled');
    spy.found = false;
    runHauler(mkHauler(room, 100, spy));
    assert(spy.locate === 3, 'an earlier success does not suppress a later search');
}

// ---- RemoteHauler.findResource ---------------------------------------------

function mkRoom(name, piles, counter) {
    return {
        name,
        // Owned flag short-circuits lootAbandonedStores, which is not under test.
        controller: {my: true},
        droppedEnergy: [],
        lookForAt(type, x, y) {
            counter.looks++;
            return piles[x + ',' + y] || [];
        },
    };
}

function mkRemote(name, room, pos, assignment, spy) {
    const memory = {
        role: 'remoteHauler',
        colony: 'W1N1',
        other: Object.assign({remoteRoom: room.name}, assignment),
    };
    return {
        name,
        room,
        memory,
        store: {
            getUsedCapacity() { return 0; },
            getFreeCapacity() { return 100; },
        },
        pos: {
            x: pos.x,
            y: pos.y,
            roomName: room.name,
            isExit() { return false; },
            isEqualTo() { return false; },
            getRangeTo(t) {
                const p = t.pos || t;
                return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
            },
        },
        withdrawResource() { spy.withdraw.push(name); return true; },
        shibMove() { return true; },
    };
}

function runRemote(creep) {
    const self = Object.create(RemoteHauler.prototype);
    self.creep = creep;
    self.room = creep.room;
    self.store = creep.store;
    self.memory = creep.memory;
    return self.findResource();
}

function mkHarvester(id, x, y, roomName) {
    const h = {id, pos: {x, y, roomName}, memory: {}, store: {energy: 0}};
    world.objects[id] = h;
    return h;
}

function testRemoteShares() {
    world.time++;
    const looks = {looks: 0};
    const spy = {withdraw: []};
    const p1 = {id: 'p1', pos: {x: 10, y: 10}, resourceType: 'energy', amount: 300};
    const p2 = {id: 'p2', pos: {x: 30, y: 30}, resourceType: 'energy', amount: 400};
    const room = mkRoom('W2N2', {'10,10': [p1], '30,30': [p2]}, looks);
    mkHarvester('h1', 11, 10, 'W2N2');
    mkHarvester('h2', 31, 30, 'W2N2');
    const A = {harvester: 'h1', pickupX: 10, pickupY: 10};
    const B = {harvester: 'h2', pickupX: 30, pickupY: 30};

    const c1 = mkRemote('c1', room, {x: 40, y: 40}, A, spy);
    const c2 = mkRemote('c2', room, {x: 45, y: 45}, A, spy);
    const c1Shared = runRemote(c1);
    const cost = looks.looks;
    assert(cost > 0, 'first remote hauler pays for the pile search');
    const c2Shared = runRemote(c2);
    assert(looks.looks === cost, 'second remote hauler on the same assignment does no new lookForAt');
    assert(c1Shared === true && c2Shared === true, 'both haulers still get a pickup');
    assert(c1.memory.energyDestination === 'p1' && c2.memory.energyDestination === 'p1',
        'both aim at the same pile, as the unshared code does (no exclusive claim exists)');
    assert(spy.withdraw.join(',') === 'c1,c2', 'each hauler still withdraws for itself');

    // A different assignment must not borrow another pad's result.
    const c3 = mkRemote('c3', room, {x: 45, y: 45}, B, spy);
    const before = looks.looks;
    runRemote(c3);
    assert(looks.looks > before, 'a different assignment runs its own search');
    assert(c3.memory.energyDestination === 'p2', 'the other assignment gets its own pile, not p1');
    const c4 = mkRemote('c4', room, {x: 46, y: 46}, B, spy);
    const afterB = looks.looks;
    runRemote(c4);
    assert(looks.looks === afterB, 'a second hauler on the other assignment shares that result');

    // Near the harvester the waiting check is creep specific: not shared.
    const c5 = mkRemote('c5', room, {x: 12, y: 10}, A, spy);
    assert(findsfl.waitKey(c5) !== findsfl.waitKey(c1), 'a creep within 3 of the harvester has its own key');
    assert(findsfl.waitKey(c2) === findsfl.waitKey(c1), 'creeps far from the harvester share a key');
    const beforeNear = looks.looks;
    runRemote(c5);
    assert(looks.looks > beforeNear, 'a creep near the harvester re-runs the waiting check');
    assert(c5.memory.energyDestination === 'p1', 'and still lands on the same pile');

    // (c)/(d) new tick: recompute, and the answer matches the shared one.
    world.time++;
    const looksBefore = looks.looks;
    const c6 = mkRemote('c6', room, {x: 40, y: 40}, A, spy);
    runRemote(c6);
    assert(looks.looks - looksBefore === cost, 'a new tick recomputes the full search');
    assert(c6.memory.energyDestination === c1.memory.energyDestination,
        'the recomputed target matches what the shared run gave');
}

function testRemoteEmptyIsShared() {
    world.time++;
    const looks = {looks: 0};
    const spy = {withdraw: []};
    const room = mkRoom('W3N3', {}, looks);
    mkHarvester('h3', 11, 10, 'W3N3');
    const A = {harvester: 'h3', pickupX: 10, pickupY: 10};
    const c1 = mkRemote('e1', room, {x: 40, y: 40}, A, spy);
    const c2 = mkRemote('e2', room, {x: 42, y: 42}, A, spy);
    const r1 = runRemote(c1);
    const cost = looks.looks;
    const r2 = runRemote(c2);
    assert(cost > 0, 'an empty pad still costs the first hauler a search');
    assert(looks.looks === cost, 'an empty result is shared with the next hauler');
    assert(r1 === false && r2 === false, 'no pile means no pickup, for both');
    assert(!c1.memory.energyDestination && !c2.memory.energyDestination, 'no destination is invented');
    assert(spy.withdraw.length === 0, 'nothing is withdrawn');
}

function testKeys() {
    const room = {name: 'W2N2'};
    const mk = (src) => ({room, memory: {other: {source: src}}, pos: {}});
    const k1 = findsfl.pileKey(mk('s1'), {source: 's1'}, {id: 'h1'});
    const k2 = findsfl.pileKey(mk('s1'), {source: 's1'}, {id: 'h1'});
    const k3 = findsfl.pileKey(mk('s2'), {source: 's2'}, {id: 'h1'});
    const k4 = findsfl.pileKey(mk('s1'), {source: 's1'}, {id: 'h2'});
    assert(k1 === k2, 'same assignment, same pile key');
    assert(k1 !== k3 && k1 !== k4, 'different source or harvester, different pile key');
}

testOncePrimitive();
testHaulerShares();
testHaulerFoundIsNotShared();
testRemoteShares();
testRemoteEmptyIsShared();
testKeys();

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('findresource-singleflight-harness: all assertions passed');
