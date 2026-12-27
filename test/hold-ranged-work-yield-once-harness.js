'use strict';
/*
 * Shared harness for the holdRangedWork / waller yield regression tests.
 * Loads the real default/prototypes/prototype.creep.js and
 * default/roles/role.waller.js with their bare requires stubbed, and gives
 * them a fake room, position and creep with a counted lookAtArea.
 */
const path = require('path');
const Module = require('module');
const assert = require('node:assert/strict');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const PROTOTYPE_FILE = path.join(ROOT, 'default', 'prototypes', 'prototype.creep.js');
const WALLER_FILE = path.join(ROOT, 'default', 'roles', 'role.waller.js');
const BASE_TIME = 1000;

const DIRS = {
    1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1],
    5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1],
};
const ERR_INVALID_ARGS = -10;

// Overrides for the bare requires the two modules actually call at runtime.
// Everything else resolves to a permissive stub.
const STUB_OVERRIDES = {
    pathUtils: {
        clearShibMove: () => {},
        getShibMove: () => null,
        noteExitArrival: () => false,
        creepTravelRoom: () => null,
        pathLeavesForSameRoomTarget: () => false,
        pathIsSameRoomDetour: () => false,
        exitBounceActive: () => false,
    },
    pathTraffic: {
        isTileWalkable: () => true,
        markMoveBlocked: (creep) => {
            creep.memory.moveBlocked = Game.time;
        },
        findYieldDirection: () => 0,
    },
    pathFormation: {
        isSquadCreep: () => false,
        isQuadCreep: () => false,
        stepInlandOffExit: () => false,
    },
    spawnFlow: {
        RCL8_BARRIER_FLOOR: 0,
        nukeHitsAt: () => 0,
    },
    'module.threatDecay': {
        readThreat: () => 0,
    },
};

function makeStub(overrides) {
    const target = function () {
        return makeStub();
    };
    return new Proxy(target, {
        apply() {
            return makeStub();
        },
        get(_t, key) {
            if (key === 'then') return undefined;
            if (key === Symbol.toPrimitive) return () => 0;
            if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
            return makeStub();
        },
    });
}

let hookInstalled = false;

function installRequireStubs() {
    if (hookInstalled) return;
    hookInstalled = true;
    const realLoad = Module._load;
    const builtins = new Set(Module.builtinModules);
    Module._load = function (request, parent, isMain) {
        const bare = typeof request === 'string'
            && !request.startsWith('.')
            && !request.startsWith('node:')
            && !path.isAbsolute(request)
            && !builtins.has(request);
        if (bare) return makeStub(STUB_OVERRIDES[request]);
        return realLoad.apply(this, arguments);
    };
}

let globalsReady = false;

function setupGlobals() {
    if (globalsReady) return;
    globalsReady = true;
    global.Creep = class Creep {};
    global.Game = {time: BASE_TIME, rooms: {}, creeps: {}, getObjectById: () => null};
    global.Memory = {creeps: {}, rooms: {}};
    global.INTEL = {};
    global.MY_USERNAME = 'tester';
    global.FRIENDLIES = [];
    global.log = {a() {}, d() {}, e() {}, w() {}};
    Object.assign(global, {
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        ERR_TIRED: -11,
        TOP: 1,
        TOP_RIGHT: 2,
        RIGHT: 3,
        BOTTOM_RIGHT: 4,
        BOTTOM: 5,
        BOTTOM_LEFT: 6,
        LEFT: 7,
        TOP_LEFT: 8,
        RESOURCE_ENERGY: 'energy',
        TERRAIN_MASK_WALL: 1,
        STRUCTURE_ROAD: 'road',
        STRUCTURE_WALL: 'constructedWall',
        STRUCTURE_RAMPART: 'rampart',
        STRUCTURE_CONTAINER: 'container',
        STRUCTURE_SPAWN: 'spawn',
        STRUCTURE_EXTENSION: 'extension',
        STRUCTURE_TOWER: 'tower',
        STRUCTURE_CONTROLLER: 'controller',
        STRUCTURE_POWER_BANK: 'powerBank',
        STRUCTURE_INVADER_CORE: 'invaderCore',
        OBSTACLE_OBJECT_TYPES: [
            'spawn', 'extension', 'constructedWall', 'tower', 'storage', 'link', 'lab',
            'terminal', 'factory', 'nuker', 'observer', 'powerSpawn', 'extractor',
        ],
        RAMPART_HITS_MAX: {8: 300000000},
        SAFE_RAMPART_HITS: 10000,
        ICONS: {castle: 'castle', boost: 'boost', greenCheck: 'ok', testFinished: 'done'},
    });
}

let worldReady = false;

function ensureWorld() {
    if (worldReady) return;
    worldReady = true;
    installRequireStubs();
    setupGlobals();
    require(PROTOTYPE_FILE);
}

ensureWorld();

function setTime(t) {
    Game.time = t;
}

function makePos(room, x, y) {
    const roomName = room.name;
    return {
        x,
        y,
        roomName,
        getRangeTo(t) {
            const p = t.pos || t;
            return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
        },
        isNearTo(t) {
            return Math.max(Math.abs(x - t.x), Math.abs(y - t.y)) <= 1;
        },
        getAdjacentPosition(dir) {
            const d = DIRS[dir];
            return d ? makePos(room, x + d[0], y + d[1]) : null;
        },
        checkForRoad() {
            room.roadChecks = (room.roadChecks || 0) + 1;
            return room.roads.has(`${x},${y}`);
        },
        checkForWall() {
            return false;
        },
        checkForObstacleStructure() {
            return null;
        },
        checkForCreep() {
            return null;
        },
        checkForRampart() {
            return null;
        },
        checkForContainer() {
            return null;
        },
        isExit() {
            return x === 0 || x === 49 || y === 0 || y === 49;
        },
        checkIfOutOfBounds() {
            return x < 0 || x > 49 || y < 0 || y > 49;
        },
    };
}

function makeRoom(opts) {
    const roads = new Set(opts.roads || []);
    const room = {
        name: opts.name || 'W1N1',
        roads,
        spawns: [],
        extensions: [],
        storage: undefined,
        terminal: undefined,
        hub: undefined,
        controller: {level: 8, my: true, safeMode: 0},
        sources: [],
        ramparts: [],
        barriers: [],
        constructionSites: [],
        myCreeps: [],
        hostileCreeps: [],
        memory: {},
        lookAtAreaCalls: 0,
        roadChecks: 0,
        lookAtArea(top, left, bottom, right) {
            room.lookAtAreaCalls++;
            const out = [];
            for (let y = top; y <= bottom; y++) {
                for (let x = left; x <= right; x++) {
                    out.push({type: 'terrain', terrain: 'plain', x, y});
                    if (roads.has(`${x},${y}`)) {
                        out.push({type: 'structure', structure: {structureType: 'road'}, x, y});
                    }
                }
            }
            return out;
        },
    };
    return room;
}

function makeTarget(room, x, y) {
    return {
        id: 'target-1',
        structureType: 'rampart',
        pos: makePos(room, x, y),
        hits: 1000,
        hitsMax: 300000000,
    };
}

function makeCreep(room, x, y, opts) {
    const o = opts || {};
    const creep = Object.create(Creep.prototype);
    Object.assign(creep, {
        id: o.id || 'creep-1',
        name: o.name || 'waller1',
        room,
        pos: makePos(room, x, y),
        memory: {},
        fatigue: 0,
        hits: 1000,
        hitsMax: 1000,
        moves: [],
        repairs: 0,
    });
    creep.move = function (dir) {
        this.moves.push(dir);
        const d = DIRS[dir];
        if (!d) return ERR_INVALID_ARGS;
        this.pos = makePos(room, this.pos.x + d[0], this.pos.y + d[1]);
        return OK;
    };
    creep.repair = function () {
        this.repairs++;
        return OK;
    };
    creep.clearShibMove = () => {};
    creep.shibMove = () => true;
    creep._holdCalls = 0;
    const protoHold = creep.holdRangedWork;
    if (typeof protoHold === 'function') {
        creep.holdRangedWork = function (...args) {
            this._holdCalls++;
            return protoHold.apply(this, args);
        };
    }
    return creep;
}

// Creep on a road, rampart at range 2. The first tick yields off the road;
// later ticks should be a cheap no-op with no lookAtArea scan.
function runYieldScenario(ticks) {
    const room = makeRoom({roads: ['10,10']});
    const target = makeTarget(room, 12, 10);
    const creep = makeCreep(room, 10, 10);
    const results = [];
    const lookScans = [];
    for (let t = 0; t < ticks; t++) {
        setTime(BASE_TIME + t);
        const before = room.lookAtAreaCalls;
        results.push(creep.holdRangedWork(target, 3));
        lookScans.push(room.lookAtAreaCalls - before);
    }
    return {results, lookScans, moves: creep.moves.slice(), room, creep, roadChecks: room.roadChecks || 0, holdCalls: creep._holdCalls || 0};
}

// Same layout driven through the real waller continueWall path.
function runWallerScenario(ticks) {
    const RoleWaller = require(WALLER_FILE);
    const room = makeRoom({roads: ['10,10']});
    const rampart = {
        id: 'rampart-1',
        structureType: 'rampart',
        pos: makePos(room, 12, 10),
        hits: 100000,
        hitsMax: 300000000,
    };
    room.ramparts = [rampart];
    room.barriers = [rampart];
    const creep = makeCreep(room, 10, 10);
    creep.memory.currentTarget = rampart.id;
    creep.memory.targetWallHits = 500000;
    creep.memory.task = 'waller';
    Game.getObjectById = (id) => (id === rampart.id ? rampart : null);

    const waller = Object.create(RoleWaller.prototype);
    waller.creep = creep;
    waller.room = room;

    const results = [];
    const lookScans = [];
    for (let t = 0; t < ticks; t++) {
        setTime(BASE_TIME + t);
        const before = room.lookAtAreaCalls;
        results.push(waller.continueWall(false));
        lookScans.push(room.lookAtAreaCalls - before);
    }
    return {results, lookScans, moves: creep.moves.slice(), repairs: creep.repairs, room, creep, roadChecks: room.roadChecks || 0, holdCalls: creep._holdCalls || 0};
}

test('harness: a creep on a road yields once over 10 ticks and stops rescanning', () => {
    const run = runYieldScenario(10);
    assert.equal(run.results[0], true);
    assert.equal(run.moves.length, 1);
    assert.deepEqual(run.lookScans.slice(1), new Array(9).fill(0));
    assert.ok(run.roadChecks <= 1, `roadChecks=${run.roadChecks}`);
});

module.exports = {
    BASE_TIME,
    ensureWorld,
    setTime,
    makePos,
    makeRoom,
    makeTarget,
    makeCreep,
    runYieldScenario,
    runWallerScenario,
};
