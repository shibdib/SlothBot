'use strict';
// Regression: nuke rampart targets must use the real blast radius (2), include
// towers and labs inside it, exclude storage outside it, and order by priority.
const assert = require('assert');
const path = require('path');
const {nukeRampartTargets, NUKE_DAMAGE_RANGE} = require(
    path.join(__dirname, '..', 'default', 'modules', 'module.nukeTargets.js')
);

let failed = 0;
let passed = 0;

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + name + ': ' + e.message);
    }
}

function structure(type, x, y) {
    return {structureType: type, pos: {x, y}};
}

const nukes = [{pos: {x: 25, y: 25}}];

check('blast radius is 2', () => {
    assert.strictEqual(NUKE_DAMAGE_RANGE, 2);
});

check('tower at range 2 is included', () => {
    const out = nukeRampartTargets(nukes, [structure('tower', 27, 25)]);
    assert.deepStrictEqual(out, [{x: 27, y: 25}]);
});

check('lab at range 1 is included', () => {
    const out = nukeRampartTargets(nukes, [structure('lab', 26, 26)]);
    assert.deepStrictEqual(out, [{x: 26, y: 26}]);
});

check('storage at range 4 is excluded', () => {
    const out = nukeRampartTargets(nukes, [structure('storage', 29, 25)]);
    assert.deepStrictEqual(out, []);
});

check('structure at range 3 is excluded', () => {
    const out = nukeRampartTargets(nukes, [structure('tower', 28, 25)]);
    assert.deepStrictEqual(out, []);
});

check('already covered tiles are skipped', () => {
    const out = nukeRampartTargets(nukes, [structure('lab', 26, 26)], new Set(['26x26']));
    assert.deepStrictEqual(out, []);
});

check('spawn is ordered before lab and tower', () => {
    const out = nukeRampartTargets(nukes, [
        structure('lab', 24, 25),
        structure('tower', 25, 26),
        structure('spawn', 23, 25),
    ]);
    assert.deepStrictEqual(out, [{x: 23, y: 25}, {x: 25, y: 26}, {x: 24, y: 25}]);
});

check('non-target types are ignored', () => {
    const out = nukeRampartTargets(nukes, [structure('road', 25, 26), structure('container', 24, 24)]);
    assert.deepStrictEqual(out, []);
});

check('duplicate tiles are returned once', () => {
    const out = nukeRampartTargets(nukes, [structure('tower', 26, 25), structure('lab', 26, 25)]);
    assert.deepStrictEqual(out, [{x: 26, y: 25}]);
});

// Integration tests for DefenseManager.prototype.handleNukeAttack
const Module = require('module');

global.OK = 0;
global.ERR_FULL = -8;
global.FIND_NUKES = 117;
global.CREEP_LIFE_TIME = 1500;
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.HEAL = 'heal';
global.WORK = 'work';
global.CLAIM = 'claim';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_RAMPART = 'rampart';
global.Game = {time: 1000, rooms: {}, creeps: {}};
global.INTEL = {};
global.RoomPosition = class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
};

const placedSites = [];
let createSiteResult = () => OK;

const nukeTargetsPath = path.join(__dirname, '..', 'default', 'modules', 'module.nukeTargets.js');
const defensePath = path.join(__dirname, '..', 'default', 'modules', 'module.defense.js');
const stubs = {
    'tools.profiler': {registerClass() {}},
    'module.colonyProfile': {getColonyRole: () => 'core'},
    'module.towerController': {towerController() {}, noteIncomingDamage() {}, combatProfile() { return {}; }},
    'hcNukes': {addToMad() {}},
    'spawnFlow': {getFlowContext() { return {}; }, noteNukeRepair() {}, clearNukeRepair() {}},
    'module.notifications': {notify() {}, formatElapsed() { return '0m'; }, compactNumber(n) { return String(n); }},
    'module.threatDecay': {
        readThreat() { return 0; },
        threatHolds() { return false; },
        threatClear() { return true; },
        assistStillNeeded() { return false; },
        ASSIST_UNSEEN_TICKS: 100,
    },
    'module.homeDefense': {},
    'planUtils': {
        tryCreateConstructionSite(pos, type) {
            const res = createSiteResult(pos, type);
            placedSites.push({x: pos.x, y: pos.y, type, res});
            return res;
        },
    },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'module.nukeTargets') return origLoad.call(this, nukeTargetsPath, parent, isMain);
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.call(this, request, parent, isMain);
};

try {
    const DefenseManager = require(defensePath);

    const makeRoom = (opts = {}) => ({
        name: 'W1N1',
        memory: {},
        storage: opts.storage || null,
        terminal: null,
        factory: null,
        powerSpawn: null,
        spawns: opts.spawns || [],
        labs: opts.labs || [],
        towers: opts.towers || [],
        ramparts: opts.ramparts || [],
        constructionSites: opts.constructionSites || [],
        myCreeps: [],
        find(type) {
            return type === FIND_NUKES ? (opts.nukes || []) : [];
        },
    });

    check('DefenseManager re-exports nukeRampartTargets', () => {
        assert.strictEqual(DefenseManager.nukeRampartTargets, nukeRampartTargets);
    });

    check('handleNukeAttack places ramparts on tower@2 and lab@1, excludes storage@4', () => {
        placedSites.length = 0;
        createSiteResult = () => OK;
        const room = makeRoom({
            nukes: [{pos: {x: 25, y: 25}, timeToLand: 500, launchRoomName: 'W2N2'}],
            towers: [structure('tower', 27, 25)],
            labs: [structure('lab', 26, 26)],
            storage: structure('storage', 29, 25),
        });
        assert.strictEqual(new DefenseManager(room).handleNukeAttack(true), true);
        assert.deepStrictEqual(
            placedSites.map((s) => ({x: s.x, y: s.y, type: s.type})),
            [
                {x: 27, y: 25, type: STRUCTURE_RAMPART},
                {x: 26, y: 26, type: STRUCTURE_RAMPART},
            ]
        );
    });

    check('done-when: tower@2 and lab@1 included, storage@4 excluded via handleNukeAttack', () => {
        placedSites.length = 0;
        createSiteResult = () => OK;
        const room = makeRoom({
            nukes: [{pos: {x: 25, y: 25}, timeToLand: 500, launchRoomName: 'W2N2'}],
            towers: [structure('tower', 27, 25)],
            labs: [structure('lab', 25, 26)],
            storage: structure('storage', 29, 25),
        });
        new DefenseManager(room).handleNukeAttack(true);
        const placed = placedSites.map((s) => `${s.x}x${s.y}`).sort();
        assert.deepStrictEqual(placed, ['25x26', '27x25']);
        assert.ok(!placed.includes('29x25'), 'storage at range 4 must not get a rampart');
    });

    check('handleNukeAttack stops early on ERR_FULL and respects placeRamparts=false', () => {
        placedSites.length = 0;
        createSiteResult = () => OK;
        const room = makeRoom({
            nukes: [{pos: {x: 25, y: 25}, timeToLand: 500, launchRoomName: 'W2N2'}],
            towers: [structure('tower', 27, 25)],
            labs: [structure('lab', 26, 26)],
        });
        new DefenseManager(room).handleNukeAttack(false);
        assert.strictEqual(placedSites.length, 0);

        createSiteResult = () => ERR_FULL;
        new DefenseManager(room).handleNukeAttack(true);
        assert.strictEqual(placedSites.length, 1);
    });
} finally {
    Module._load = origLoad;
}

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
