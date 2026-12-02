'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const stubs = {
    'tools.profiler': {
        registerClass() {},
        registerObject() {},
        registerFN(fn) { return fn; },
        wrap(fn) { return fn(); },
    },
    'pathRoute': {
        findRoute() { return [1, 1]; },
    },
    'hcReadiness': {
        canSpareCpuForRoom() { return global.__cpuSpare || {ok: true}; },
        averageTickCpu() { return global.__tickCpu || 0; },
    },
    'module.season': {
        seasonForceClaimOk() { return true; },
        roomNorthValue() { return 0; },
    },
    'remoteMining': {
        allyHoldsRemote() { return false; },
    },
    'hcUtils': {
        roomNameToWorld() { return {x: 0, y: 0}; },
    },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.call(this, request, parent, isMain);
};

global.CREEP_LIFE_TIME = 1500;
global.RESOURCE_ENERGY = 'energy';
global.MY_USERNAME = 'me';
global.FRIENDLIES = ['me'];
global.HOSTILES = [];
global.MY_MINERALS = {};
global.INTEL = {};
global.TERRAIN_MASK_SWAMP = 2;
global.RESOURCE_OXYGEN = 'O';
global.RESOURCE_HYDROGEN = 'H';
global.RESOURCE_LEMERGIUM = 'L';
global.RESOURCE_KEANIUM = 'K';
global.AVOID_ALLIED_SECTORS = false;
global.MY_ROOMS = [];
global.FORCE_CLAIM = null;
global.MAX_LEVEL = 8;
global.PRIORITIES = {priority: 4};
global.ROOM_REMOTE_TARGETS = {};
global.log = {a() {}};
global.roomLink = (name) => name;
global.roomStatus = () => 'normal';
global.myRoomInSectorCheck = () => false;
global.Memory = {};
global.Game = {
    time: 1000,
    gcl: {level: 30},
    cpu: {limit: 292, bucket: 10000, getUsed() { return 0; }},
    rooms: {},
    creeps: {},
    map: {
        getRoomLinearDistance() { return 2; },
        describeExits(name) { return global.__exits[name] || {}; },
        getRoomTerrain() {
            return {get() { return 0; }};
        },
    },
    getObjectById(id) { return global.__objects[id] || null; },
};
global.__exits = {};
global.__objects = {};
global.__cpuSpare = {ok: true};
global.__tickCpu = 0;

const Expansion = require(path.join(ROOT, 'default/modules/module.expansion.js'));
const profile = require(path.join(ROOT, 'default/modules/module.colonyProfile.js'));

function ownedRoom(name, level, energy) {
    return {
        name,
        level,
        controller: {my: true, level, progress: 0, progressTotal: 1000},
        storage: {store: {energy: energy == null ? 100000 : energy}},
        terminal: {store: {energy: 0}},
        memory: {},
        sources: [],
        myCreeps: [],
    };
}

function resetWorld() {
    global.Game.time += 1;
    global.Memory = {auxiliaryTargets: {}, claimTarget: {}};
    global.INTEL = {};
    global.MY_ROOMS = [];
    global.Game.rooms = {};
    global.FORCE_CLAIM = null;
    global.__exits = {};
    global.__objects = {};
    global.__cpuSpare = {ok: true};
    global.__tickCpu = 0;
    global.MY_MINERALS = {};
}

test('rooms that cannot fit dual-square fastfill rank lower', () => {
    resetWorld();
    global.__exits = {W1N1: {N: 'W1N2'}, W2N1: {N: 'W2N2'}};
    global.INTEL.W1N2 = {sources: 2};
    global.INTEL.W2N2 = {sources: 2};
    const exp = new Expansion();
    const friends = [{name: 'W0N0', owner: 'me', level: 8}];
    const open = exp.calculateRoomScore({name: 'W1N1', sources: 2, mineral: 'H'}, friends, []);
    const skinny = exp.calculateRoomScore(
        {name: 'W2N1', sources: 2, mineral: 'H', fastfillFit: false}, friends, []);
    assert.ok(open.claimValue > 0);
    assert.equal(open.claimValue - skinny.claimValue, Expansion.FASTFILL_NO_DUAL_SQUARE_PENALTY);
});

test('duplicate mineral adjusts only the mineral term', () => {
    resetWorld();
    global.MY_MINERALS = {H: true};
    global.__exits = {W1N1: {N: 'W1N2'}, W2N1: {N: 'W2N2'}};
    global.INTEL.W1N2 = {sources: 2};
    global.INTEL.W2N2 = {sources: 2};
    const exp = new Expansion();
    const friends = [{name: 'W0N0', owner: 'me', level: 8}];
    const owned = exp.calculateRoomScore({name: 'W1N1', sources: 2, mineral: 'H'}, friends, []);
    const fresh = exp.calculateRoomScore({name: 'W2N1', sources: 2, mineral: 'O'}, friends, []);
    assert.ok(owned.claimValue > 0);
    assert.equal(fresh.claimValue - owned.claimValue, 750);
});

test('source-keeper neighbors count at the remote weight', () => {
    resetWorld();
    global.__exits = {W5N5: {N: 'W5N6'}};
    global.INTEL.W5N6 = {sources: 2, sk: true};
    const exp = new Expansion();
    const sk = exp.getClaimRemoteAccess('W5N5');
    global.INTEL.W5N6 = {sources: 2};
    const plain = exp.getClaimRemoteAccess('W5N5');
    assert.equal(sk.sources, 2 * Expansion.SK_REMOTE_SOURCE_WEIGHT);
    assert.equal(plain.sources, 2);
    assert.equal(exp.noRemoteReject('W5N5'), null);
});

test('an RCL7 room holds the next claim once CPU is past 80 percent', () => {
    resetWorld();
    const limit = global.Game.cpu.limit;
    global.MY_ROOMS = ['E44S23', 'E45S23'];
    global.Game.rooms.E44S23 = ownedRoom('E44S23', 7, 10000);
    global.Game.rooms.E45S23 = ownedRoom('E45S23', 8, 200000);
    global.__exits = {W9N9: {N: 'W9N8'}};
    global.INTEL.W9N9 = {name: 'W9N9', sources: 2};
    global.INTEL.W9N8 = {sources: 1};
    const exp = new Expansion();

    global.__tickCpu = limit * Expansion.UNFINISHED_CLAIM_CPU_RATIO + 1;
    exp.claimOperation({room: 'W9N9', tick: global.Game.time});
    assert.equal(global.Memory.auxiliaryTargets.W9N9, undefined);
    assert.equal(global.Memory.claimTarget.room, 'W9N9');

    global.Game.time += 600;
    global.Memory.auxiliaryTargets = {};
    global.Memory.claimTarget = {};
    global.__tickCpu = limit * Expansion.UNFINISHED_CLAIM_CPU_RATIO;
    exp.claimOperation({room: 'W9N9', tick: global.Game.time});
    assert.equal(global.Memory.auxiliaryTargets.W9N9.type, 'claim');
});

test('a finished empire can still claim when the spare check passes', () => {
    resetWorld();
    global.MY_ROOMS = ['E45S23'];
    global.Game.rooms.E45S23 = ownedRoom('E45S23', 8, 200000);
    global.__tickCpu = global.Game.cpu.limit * 0.95;
    global.__exits = {W8N8: {N: 'W8N7'}};
    global.INTEL.W8N8 = {sources: 2};
    global.INTEL.W8N7 = {sources: 2};
    const exp = new Expansion();
    exp.claimOperation({room: 'W8N8', tick: global.Game.time});
    assert.equal(global.Memory.auxiliaryTargets.W8N8.type, 'claim');
    assert.equal(exp.unfinishedRoomHoldsClaim(), null);
});

test('a manual claim still launches while a room is climbing', () => {
    resetWorld();
    global.MY_ROOMS = ['E44S23'];
    global.Game.rooms.E44S23 = ownedRoom('E44S23', 7, 1000);
    global.__tickCpu = global.Game.cpu.limit;
    global.FORCE_CLAIM = 'W7N7';
    global.__exits = {W7N7: {}, W6N6: {N: 'W6N5'}};
    global.INTEL.W7N7 = {sources: 1};
    global.INTEL.W6N6 = {sources: 2};
    global.INTEL.W6N5 = {sources: 1};
    const exp = new Expansion();
    exp.claimOperation({room: 'W7N7', tick: global.Game.time});
    assert.equal(global.Memory.auxiliaryTargets.W7N7.type, 'claim');
    exp.claimOperation({room: 'W6N6', tick: global.Game.time}, {fromSiege: true});
    assert.equal(global.Memory.auxiliaryTargets.W6N6.type, 'claim');
});

test('a short RCL7 stock stays the funnel sink when pads are full', () => {
    resetWorld();
    const pad = {store: {energy: 2000}};
    global.__objects.pad = pad;
    const room = ownedRoom('E44S23', 7, 4000);
    room.terminal.store.energy = 1000;
    room.sources = [{memory: {container: 'pad'}}];
    room.myCreeps = [];
    global.MY_ROOMS = ['E44S23'];
    global.Game.rooms.E44S23 = room;
    assert.equal(profile.funnelLiquidEnergy(room), 5000);
    assert.equal(profile.roomHomeReadyForFunnel(room), true);
    assert.equal(profile.pickFunnelRoom(), 'E44S23');

    global.Game.time += 1;
    global.Memory._funnelRoom = undefined;
    room.storage.store.energy = 80000;
    room.terminal.store.energy = 0;
    assert.equal(profile.roomHomeReadyForFunnel(room), false);
    assert.equal(profile.pickFunnelRoom(), null);

    global.Game.time += 1;
    room.myCreeps = [{spawning: false, memory: {role: 'stationaryHarvester', onContainer: true}}];
    pad.store.energy = 0;
    assert.equal(profile.roomHomeReadyForFunnel(room), true);
    assert.equal(profile.pickFunnelRoom(), 'E44S23');
});

test('funnel upgrader pack stays at one body near the CPU cap or while the governor is off', () => {
    assert.equal(profile.funnelUpgraderPackCap(3, true, profile.FUNNEL_TIGHT_CPU + 0.01, true), 1);
    assert.equal(profile.funnelUpgraderPackCap(3, true, 0.5, true), 4);
    assert.equal(profile.funnelUpgraderPackCap(3, true, 0.5, false), 1);
    assert.equal(profile.funnelUpgraderPackCap(1, false, 0.5, true), 2);
    assert.equal(profile.funnelUpgraderPackCap(1, true, 0.5, true), 3);
});

test('claim travel and pioneer count are wired', () => {
    assert.equal(Expansion.claimSupportLive({type: 'claim'}), true);
    assert.equal(Expansion.claimSupportLive({type: 'rebuild'}), true);
    assert.equal(Expansion.claimSupportLive({type: 'scout'}), false);
    assert.equal(Expansion.claimSupportLive(null), false);
    assert.equal(Expansion.CLAIM_PIONEER_COUNT, 2);
    const spawn = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnGlobal.js'), 'utf8');
    const drone = fs.readFileSync(path.join(ROOT, 'default/roles/role.drone.js'), 'utf8');
    const bodies = fs.readFileSync(path.join(ROOT, 'default/modules/bodies/bodyEconomic.js'), 'utf8');
    assert.match(spawn, /CLAIM_PIONEER_COUNT/);
    assert.match(drone, /claimSupportLive/);
    assert.match(bodies, /funnelUpgraderPackCap/);
});
