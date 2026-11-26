'use strict';
/**
 * Memo harness for the waller per-tick room cache (wallmemo2).
 * Covers minRampartHitsOf and barrierSitesOf in default/roles/role.waller.js.
 * Plain Node. Stubs live in memory only (Module._load hook).
 * Run: node test/waller-memo-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

const stubs = {
    'tools.profiler': {registerClass: () => {}},
    spawnFlow: {
        spawnEnergyState: () => 0,
        RCL8_BARRIER_FLOOR: 100000,
        barrierHitsTarget: () => 300000000,
        barrierHitsFor: () => 300000000,
        nukeHitsAt: (room, pos, hits) => hits,
        nukeDefenseStatus: () => ({short: 0, eta: 0}),
        widestNukeGap: () => null,
        hasRampartPressure: () => false,
        lowestAdjusted: (room, list) => list[0],
        pickLowestRampart: () => null,
        HUNGRY_POOR_WALL_CHUNK: 50000,
    },
    'module.threatDecay': {readThreat: () => 0},
};

const realLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return realLoad.apply(this, arguments);
};

global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;
global.WORK = 'work';
global.CARRY = 'carry';
global.RESOURCE_ENERGY = 'energy';
global.ICONS = {castle: 'castle'};
global.SAFE_RAMPART_HITS = 100000;
global.RAMPART_BOOTSTRAP_HITS = 3000;
global.RAMPART_HITS_MAX = {8: 300000000};
global.INTEL = {};
global.Game = {time: 1, creeps: {}};

let RoleWaller = null;
try {
    RoleWaller = require(path.join(__dirname, '..', 'default', 'roles', 'role.waller.js'));
} catch (e) {
    console.log('FAIL load role.waller.js: ' + e.message);
    process.exit(1);
}

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ' - ' + e.message);
    }
}

let seed = 12345;
function rand() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
}

function refMinHits(list) {
    let m = Infinity;
    for (let i = 0; i < list.length; i++) {
        if (list[i].hits < m) m = list[i].hits;
    }
    return m;
}

function makeRoom(name, ramparts) {
    return {
        name,
        ramparts,
        barriers: ramparts,
        controller: {my: true, level: 8},
        memory: {},
        constructionSites: [],
    };
}

// Room whose ramparts getter counts how often the rampart list is read.
function countedRoom(name, list) {
    const box = {reads: 0};
    const room = {
        name,
        controller: {my: true, level: 8},
        memory: {},
        barriers: list,
        constructionSites: [],
    };
    Object.defineProperty(room, 'ramparts', {
        get() {
            box.reads++;
            return list;
        },
    });
    return {room, box};
}

// Site list whose own filter method counts barrier-site filter runs.
function countedSites(list, box) {
    const arr = list.slice();
    Object.defineProperty(arr, 'filter', {
        value: function (fn, thisArg) {
            box.filters++;
            return Array.prototype.filter.call(this, fn, thisArg);
        },
    });
    return arr;
}

function makeWaller(room) {
    const w = Object.create(RoleWaller.prototype);
    w.room = room;
    w.creep = {
        memory: {},
        pos: {findClosestByRange: (list) => (list.length ? list[0] : null)},
        say() {},
        builderFunction: () => true,
    };
    return w;
}

const SITE_FIXTURE = () => [
    {id: 'r1', structureType: 'road'},
    {id: 'w1', structureType: STRUCTURE_WALL},
    {id: 'e1', structureType: 'extension'},
    {id: 'p1', structureType: STRUCTURE_RAMPART},
    {id: 'w2', structureType: STRUCTURE_WALL},
    {id: 'c1', structureType: 'container'},
];

check('minRampartHitsOf matches an uncached reference over many fixtures', () => {
    const fixtures = [[], [{hits: 5}]];
    for (let n = 0; n < 60; n++) {
        const list = [];
        const count = Math.floor(rand() * 12);
        for (let i = 0; i < count; i++) list.push({hits: Math.floor(rand() * 300000000)});
        fixtures.push(list);
    }
    fixtures.forEach((list, idx) => {
        Game.time = 100 + idx;
        const room = makeRoom('F' + idx, list);
        assert.strictEqual(RoleWaller.minRampartHitsOf(room), refMinHits(list), 'fixture ' + idx);
    });
    Game.time = 100 + fixtures.length;
    assert.strictEqual(RoleWaller.minRampartHitsOf({name: 'none'}), Infinity, 'room without ramparts');
});

check('rooms in the same tick keep separate minimum values', () => {
    Game.time = 500;
    const a = makeRoom('A', [{hits: 10}, {hits: 20}]);
    const b = makeRoom('B', [{hits: 7}, {hits: 900}]);
    assert.strictEqual(RoleWaller.minRampartHitsOf(a), 10);
    assert.strictEqual(RoleWaller.minRampartHitsOf(b), 7);
    assert.strictEqual(RoleWaller.minRampartHitsOf(a), 10);
});

check('minRampartHitsOf scans each room once per tick and rescans after Game.time advances', () => {
    Game.time = 600;
    const first = countedRoom('C1', [{hits: 400}, {hits: 200}, {hits: 600}]);
    const second = countedRoom('C2', [{hits: 900}, {hits: 800}]);
    for (let i = 0; i < 3; i++) {
        assert.strictEqual(RoleWaller.minRampartHitsOf(first.room), 200);
        assert.strictEqual(RoleWaller.minRampartHitsOf(second.room), 800);
    }
    assert.strictEqual(first.box.reads, 1, 'first room scanned once this tick');
    assert.strictEqual(second.box.reads, 1, 'second room scanned once this tick');

    Game.time = 601;
    first.room.barriers[1].hits = 350;
    first.room.barriers[1].hits = 350;
    assert.strictEqual(RoleWaller.minRampartHitsOf(first.room), 350);
    assert.strictEqual(first.box.reads, 2, 'rescans after the tick advances');
});

check('barrier-site list equals the old filter (same objects, same order)', () => {
    Game.time = 700;
    const sites = SITE_FIXTURE();
    const room = makeRoom('S1', []);
    room.constructionSites = sites;
    const expected = sites.filter(
        (s) => s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL
    );
    const actual = RoleWaller.barrierSitesOf(room);
    assert.strictEqual(actual.length, expected.length, 'same length');
    for (let i = 0; i < expected.length; i++) {
        assert.strictEqual(actual[i], expected[i], 'same object at index ' + i);
    }
    assert.deepStrictEqual(actual.map((s) => s.id), ['w1', 'p1', 'w2']);
});

check('barrier-site filter runs once per room per tick across several wallers', () => {
    Game.time = 800;
    const box = {filters: 0};
    const room = makeRoom('S2', []);
    room.constructionSites = countedSites(SITE_FIXTURE(), box);
    for (let i = 0; i < 4; i++) {
        const w = makeWaller(room);
        assert.ok(w.walling(), 'waller ' + i + ' walls a barrier site');
        assert.strictEqual(w.creep.memory.constructionSite, 'w1', 'waller ' + i + ' picks the same site');
    }
    assert.strictEqual(box.filters, 1, 'built once for four wallers');

    Game.time = 801;
    makeWaller(room).walling();
    assert.strictEqual(box.filters, 2, 'rebuilt after the tick advances');
});

if (failed) {
    console.log('FAILED ' + failed);
    process.exit(1);
}
console.log('ALL TESTS PASSED');
process.exit(0);
