'use strict';

/*
 * Hub search used to flood the 2-wide trunk once per bunker stamp tile of
 * every candidate (and skip the no-hub cache write), which timed out before
 * commitCoreHub. This is the no-stored-hub, structures-present path that
 * construction-direct misses because those rooms already have a hub.
 *
 * Run: node -r ./test/screeps-resolve.js test/trunk-lanes-cpu-harness.js
 */

require('./screeps-resolve');

const Module = require('module');
const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'remoteMining') {
        return {
            getMiningRouteRooms: () => [],
            skGuardBlocksWork: () => false,
            remoteCombatBlocksMining: () => false,
        };
    }
    return origLoad.apply(this, arguments);
};

for (const k of ['SPAWN', 'STORAGE', 'TERMINAL', 'TOWER', 'EXTENSION', 'ROAD', 'LINK',
    'CONTAINER', 'OBSERVER', 'FACTORY', 'POWER_SPAWN', 'NUKER', 'LAB', 'RAMPART',
    'WALL', 'EXTRACTOR']) {
    global['STRUCTURE_' + k] = k === 'WALL' ? 'constructedWall'
        : k === 'POWER_SPAWN' ? 'powerSpawn' : k.toLowerCase();
}
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.OBSTACLE_OBJECT_TYPES = [
    'spawn', 'extension', 'link', 'storage', 'tower', 'terminal', 'factory',
    'observer', 'powerSpawn', 'nuker', 'lab', 'constructedWall',
];
global.LOOK_STRUCTURES = 'structure';
global.LOOK_CONSTRUCTION_SITES = 'constructionSite';
global.FIND_EXIT = 10;
global.FIND_SOURCES = 105;
global.OK = 0;
global.MY_USERNAME = 'me';
function OwnedStructure() {}
global.OwnedStructure = OwnedStructure;
global.INTEL = {};
global.Memory = {rooms: {}};
global.CREEP_LIFE_TIME = 1500;
global.CONTROLLER_STRUCTURES = {extension: {1: 0, 2: 5, 3: 10, 4: 20, 5: 30, 6: 40, 7: 50, 8: 60}};
global._ = {
    max(list, key) {
        let best = list[0];
        for (let i = 1; i < list.length; i++) {
            if (!best || (list[i] && list[i][key] > best[key])) best = list[i];
        }
        return best;
    },
};

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
RoomPosition.prototype.checkForWall = function () {
    const room = Game.rooms[this.roomName];
    const terrain = room && room._terrain;
    return !!(terrain && terrain.get(this.x, this.y) === TERRAIN_MASK_WALL);
};
RoomPosition.prototype.checkForImpassible = function () { return false; };
RoomPosition.prototype.checkForConstructionSites = function () { return null; };
RoomPosition.prototype.checkForAllStructure = function () { return null; };
RoomPosition.prototype.getRangeTo = function (target) {
    const p = target && target.pos ? target.pos : target;
    if (!p || p.x == null) return 99;
    return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
};
RoomPosition.prototype.lookFor = function () { return []; };
RoomPosition.prototype.findClosestByRange = function () { return null; };
global.RoomPosition = RoomPosition;

let cpuUsed = 0;
global.Game = {
    time: 1000,
    cpu: {
        getUsed() { return cpuUsed; },
        tickLimit: 500,
    },
    rooms: {},
    creeps: {},
    map: {
        getRoomTerrain(name) {
            const room = Game.rooms[name];
            return (room && room._terrain) || {get() { return 0; }};
        },
    },
};

function watchIterates(arr) {
    let n = 0;
    const proxy = new Proxy(arr, {
        get(target, prop, receiver) {
            if (prop === Symbol.iterator) n++;
            return Reflect.get(target, prop, receiver);
        },
    });
    return {
        arr: proxy,
        get n() { return n; },
        reset() { n = 0; },
    };
}

function pos(x, y, roomName) {
    return new RoomPosition(x, y, roomName);
}

function makeStructures(n) {
    const out = [];
    for (let i = 0; i < n; i++) {
        out.push({
            structureType: i % 3 === 0 ? STRUCTURE_EXTENSION : STRUCTURE_ROAD,
            pos: {x: i % 50, y: (Math.floor(i / 50) % 50)},
        });
    }
    return out;
}

function makeRoom(name, opts) {
    const o = opts || {};
    const spawnPos = o.spawn || {x: 25, y: 25};
    const spawn = {
        name: 'Spawn1',
        structureType: STRUCTURE_SPAWN,
        pos: pos(spawnPos.x, spawnPos.y, name),
        my: true,
    };
    const sources = (o.sources || [{x: 10, y: 12}, {x: 40, y: 37}]).map((s, i) => ({
        id: 'src' + i,
        pos: pos(s.x, s.y, name),
    }));
    const controller = {
        my: true,
        level: o.rcl || 8,
        owner: {username: MY_USERNAME},
        pos: pos((o.controller && o.controller.x) || 12, (o.controller && o.controller.y) || 40, name),
    };
    const mineral = {
        pos: pos((o.mineral && o.mineral.x) || 35, (o.mineral && o.mineral.y) || 20, name),
    };
    const raw = o.structures || makeStructures(o.structureCount || 2000);
    const watched = watchIterates(raw);
    const room = {
        name,
        memory: o.memory || {},
        spawns: o.noSpawn ? [] : [spawn],
        sources,
        controller,
        mineral,
        constructionSites: o.constructionSites || [],
        extensions: [],
        roads: [],
        hub: o.hub || undefined,
        _terrain: o.terrain || {get() { return 0; }},
        _structWatch: watched,
        get structures() { return watched.arr; },
        find() { return sources; },
    };
    Game.rooms[name] = room;
    return room;
}

const roads = require('planGeomRoads');
const ext = require('planGeomExtensions');
const anchors = require('planAnchors');

let trunkExportCalls = 0;
const origGetTrunk = roads.getTrunkRoadTiles;
const origReserve = roads.reserveTrunkLanes;
const origAvoid = ext.extensionRoadAvoid;
roads.getTrunkRoadTiles = function (room) {
    trunkExportCalls++;
    return origGetTrunk(room);
};
roads.reserveTrunkLanes = function (room) {
    trunkExportCalls++;
    return origReserve(room);
};

function resetCounts() {
    trunkExportCalls = 0;
}

let failed = 0;
function check(name, cond) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + name);
    }
}

function testScoringSkipsTrunk() {
    Game.time = 2000;
    cpuUsed = 1;
    resetCounts();
    const room = makeRoom('W0N1', {structureCount: 2500});
    room._structWatch.reset();
    const candidates = [];
    for (let y = 18; y <= 32; y += 2) {
        for (let x = 18; x <= 32; x += 2) {
            candidates.push({x, y});
        }
    }
    check('scoring uses many bunker candidates', candidates.length >= 40);
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        const r = ext.countPlaceableBunkerExtensionsAt(room, c.x, c.y);
        check('candidate scores a stamp', r.total >= 50 && r.placeable >= 0);
    }
    check('scoring does not call getTrunkRoadTiles/reserveTrunkLanes, got ' + trunkExportCalls,
        trunkExportCalls === 0);
    check('scoring does not iterate room.structures for a trunk fingerprint, got '
        + room._structWatch.n, room._structWatch.n === 0);
}

function testAvoidCachesWithoutHub() {
    Game.time = 3000;
    cpuUsed = 1;
    resetCounts();
    const room = makeRoom('W1N1', {structureCount: 1800});
    check('no stored hub', !room.hub && !(room.memory.plan && room.memory.plan.anchors));
    const a = origAvoid(room);
    const firstTrunk = trunkExportCalls;
    const firstIter = room._structWatch.n;
    check('no-hub avoid computed a set', a instanceof Set);
    check('no-hub avoid called trunk once, got ' + firstTrunk, firstTrunk === 1);
    const b = origAvoid(room);
    check('second no-hub avoid is the same object', b === a);
    check('second no-hub avoid does not flood again, trunk=' + trunkExportCalls,
        trunkExportCalls === firstTrunk);
    check('second no-hub avoid does not walk structures again, walks='
        + room._structWatch.n, room._structWatch.n === firstIter);

    room.hub = pos(22, 22, room.name);
    const c = origAvoid(room);
    check('hub commit uses a new origin key', c !== a);
    check('post-hub avoid floods once more, trunk=' + trunkExportCalls,
        trunkExportCalls === firstTrunk + 1);
    const d = origAvoid(room);
    check('post-hub avoid is tick-cached', d === c && trunkExportCalls === firstTrunk + 1);
}

function testReserveTickAndEmptyCache() {
    Game.time = 4000;
    cpuUsed = 1;
    resetCounts();
    const terrain = {
        get(x, y) {
            if (Math.abs(x - 25) <= 1 && Math.abs(y - 25) <= 1) return 0;
            return TERRAIN_MASK_WALL;
        },
    };
    const room = makeRoom('W2N2', {
        structureCount: 2200,
        terrain,
        sources: [{x: 10, y: 10}, {x: 40, y: 40}],
    });
    const first = origReserve(room);
    check('unreachable harvest stores an empty flood', first instanceof Set && first.size === 0);
    const firstTrunk = trunkExportCalls;
    const firstIter = room._structWatch.n;
    check('empty flood walked structures once, walks=' + firstIter, firstIter >= 1);
    const second = origReserve(room);
    check('same-tick empty flood is the same set', second === first);
    check('same-tick empty flood does not recompute, trunk=' + trunkExportCalls,
        trunkExportCalls === firstTrunk);
    check('same-tick empty flood does not walk structures, walks=' + room._structWatch.n,
        room._structWatch.n === firstIter);

    Game.time = 4001;
    room._structWatch.reset();
    resetCounts();
    const third = origReserve(room);
    check('next-tick empty flood is a cache hit with the same tiles',
        third instanceof Set && third.size === 0);
    check('next-tick empty flood does not walk structures, walks=' + room._structWatch.n,
        room._structWatch.n === 0);
}

function testFindHubFinishesWithoutTrunkStorm() {
    Game.time = 5000;
    cpuUsed = 5;
    resetCounts();
    const spawn = {x: 25, y: 25};
    const room = makeRoom('W3N3', {
        structureCount: 2400,
        spawn,
        memory: {},
    });
    const blocked = new Set([
        (spawn.x + 1) + ',' + (spawn.y + 1),
        spawn.x + ',' + (spawn.y + 1),
        (spawn.x - 1) + ',' + (spawn.y + 1),
    ]);
    RoomPosition.prototype.lookFor = function () {
        if (this.roomName === room.name && blocked.has(this.x + ',' + this.y)) {
            return [{structureType: STRUCTURE_WALL}];
        }
        return [];
    };
    const t0 = Date.now();
    const result = anchors.ensureCoreHub(room);
    const ms = Date.now() - t0;
    RoomPosition.prototype.lookFor = function () { return []; };
    check('ensureCoreHub finished, ok=' + (result && result.ok) + ' hub='
        + JSON.stringify(result && result.hub), !!(result && result.ok && result.hub));
    check('ensureCoreHub is well under a Screeps tick (500ms budget), took ' + ms + 'ms',
        ms < 500);
    // Scoring must not flood per candidate×stamp. A single post-commit
    // avoid/trunk compute (or none, if the search never classified roads)
    // is the O(1) ceiling.
    const stampTiles = 60;
    const candidateFloor = 20;
    check('trunk export calls stay O(1) during hub search, got ' + trunkExportCalls,
        trunkExportCalls <= 4);
    check('trunk calls are not per-candidate×stamp, got ' + trunkExportCalls,
        trunkExportCalls < candidateFloor * stampTiles / 10);
    console.log('findHub hub=' + JSON.stringify(result && result.hub)
        + ' source=' + (result && result.source)
        + ' trunkCalls=' + trunkExportCalls
        + ' ms=' + ms);
}

testScoringSkipsTrunk();
testAvoidCachesWithoutHub();
testReserveTickAndEmptyCache();
testFindHubFinishesWithoutTrunkStorm();

if (failed) {
    console.error(failed + ' failure(s)');
    process.exit(1);
}
console.log('ok');
