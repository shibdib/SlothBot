/*
 * Recursive spawn-exit vacate, in-range yield, and long-haul portal shortcuts.
 * Run: node test/pathing-vacate-push-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/prototypes'),
];

const TOP = 1;
const TOP_RIGHT = 2;
const RIGHT = 3;
const BOTTOM_RIGHT = 4;
const BOTTOM = 5;
const BOTTOM_LEFT = 6;
const LEFT = 7;
const TOP_LEFT = 8;
const DIR_DELTA = {
    1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1],
    5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1],
};

global.TOP = TOP;
global.TOP_RIGHT = TOP_RIGHT;
global.RIGHT = RIGHT;
global.BOTTOM_RIGHT = BOTTOM_RIGHT;
global.BOTTOM = BOTTOM;
global.BOTTOM_LEFT = BOTTOM_LEFT;
global.LEFT = LEFT;
global.TOP_LEFT = TOP_LEFT;
global.OK = 0;
global.ERR_TIRED = -11;
global.ERR_NO_PATH = -2;
global.TERRAIN_MASK_WALL = 1;
global.MOVE = 'move';
global.CREEP_LIFE_TIME = 1500;
global.COMBAT_ROLES = ['attacker', 'defender', 'longbow'];
global.PRIORITIES = {
    stationaryHarvester: 1,
    upgrader: 6,
    drone: 3,
    hauler: 2,
    hubManager: 2,
    fastFiller: 2,
    longbow: 4,
};
global.FRIENDLIES = [];
global.MY_USERNAME = 'Sloth';
global.Memory = {};
global.INTEL = {};
global.CACHE = {ROUTE_CACHE: {}};
global.roomStatus = function () { return 'normal'; };

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
global.RoomPosition = RoomPosition;

const world = {open: new Set()};

RoomPosition.prototype.getAdjacentPosition = function (direction) {
    const d = DIR_DELTA[direction];
    if (!d) return undefined;
    const x = this.x + d[0];
    const y = this.y + d[1];
    if (x < 0 || x > 49 || y < 0 || y > 49) return undefined;
    return new RoomPosition(x, y, this.roomName);
};
RoomPosition.prototype.getRangeTo = function (other) {
    const o = other && other.pos ? other.pos : other;
    return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y));
};
RoomPosition.prototype.getDirectionTo = function (other) {
    const o = other && other.pos ? other.pos : other;
    const dx = Math.sign(o.x - this.x);
    const dy = Math.sign(o.y - this.y);
    const key = dx + ',' + dy;
    const map = {
        '0,-1': TOP, '1,-1': TOP_RIGHT, '1,0': RIGHT, '1,1': BOTTOM_RIGHT,
        '0,1': BOTTOM, '-1,1': BOTTOM_LEFT, '-1,0': LEFT, '-1,-1': TOP_LEFT,
    };
    return map[key] || 0;
};
RoomPosition.prototype.isExit = function () {
    return this.x < 1 || this.x > 48 || this.y < 1 || this.y > 48;
};
RoomPosition.prototype.checkIfOutOfBounds = function () {
    return this.x < 0 || this.x > 49 || this.y < 0 || this.y > 49;
};
RoomPosition.prototype.checkForWall = function () {
    return !world.open.has(this.x + ',' + this.y);
};
RoomPosition.prototype.checkForObstacleStructure = function () { return false; };
RoomPosition.prototype.checkForRoad = function () { return false; };
RoomPosition.prototype.isNearTo = function (other) {
    return this.getRangeTo(other) <= 1;
};

global.PathFinder = {CostMatrix: function CostMatrix() { this.set = function () {}; this.get = function () { return 0; }; this.clone = function () { return new global.PathFinder.CostMatrix(); }; }};
global.RawMemory = {};
[
    'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
    'PowerCreep', 'Resource', 'Room', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
    'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
].forEach((name) => {
    if (global[name] == null) global[name] = function () {};
});
global.Room.Terrain = function Terrain() {};

function roomCoords(roomName) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
    if (!m) return null;
    let x = parseInt(m[2], 10);
    let y = parseInt(m[4], 10);
    if (m[1] === 'W') x = -x - 1;
    if (m[3] === 'S') y = -y - 1;
    return {x, y};
}
function coordsToName(x, y) {
    return (x < 0 ? 'W' + (-x - 1) : 'E' + x) + (y < 0 ? 'S' + (-y - 1) : 'N' + y);
}

const objects = Object.create(null);
const room = {
    name: 'E5N5',
    creeps: [],
    powerCreeps: [],
    spawns: [],
    hub: null,
    memory: {},
    controller: {pos: new RoomPosition(10, 10, 'E5N5')},
};

global.Game = {
    time: 1000,
    market: {},
    cpu: {getUsed() { return 0; }, tickLimit: 500, limit: 500},
    map: {
        describeExits(roomName) {
            const c = roomCoords(roomName);
            if (!c) return null;
            return {
                1: coordsToName(c.x, c.y + 1),
                3: coordsToName(c.x + 1, c.y),
                5: coordsToName(c.x, c.y - 1),
                7: coordsToName(c.x - 1, c.y),
            };
        },
        getRoomLinearDistance(a, b) {
            const ca = roomCoords(a);
            const cb = roomCoords(b);
            if (!ca || !cb) return Infinity;
            return Math.max(Math.abs(ca.x - cb.x), Math.abs(ca.y - cb.y));
        },
        getRoomTerrain() { return {get() { return 0; }}; },
        findExit() { throw new Error('findExit should not run'); },
        findRoute(origin, destination, opts) {
            if (origin === destination) return [];
            const cb = opts && opts.routeCallback;
            const prev = new Map();
            const queue = [origin];
            const seen = new Set([origin]);
            let found = false;
            while (queue.length) {
                const here = queue.shift();
                if (here === destination) {
                    found = true;
                    break;
                }
                const exits = this.describeExits(here);
                const dirs = [TOP, RIGHT, BOTTOM, LEFT];
                for (let i = 0; i < dirs.length; i++) {
                    const next = exits && exits[dirs[i]];
                    if (!next || seen.has(next)) continue;
                    if (cb && next !== origin && next !== destination) {
                        const cost = cb(next, here);
                        if (cost === Infinity) continue;
                    }
                    seen.add(next);
                    prev.set(next, here);
                    queue.push(next);
                    if (seen.size > 400) break;
                }
            }
            if (!found) return ERR_NO_PATH;
            const out = [];
            let cur = destination;
            while (cur !== origin) {
                const back = prev.get(cur);
                if (!back) return ERR_NO_PATH;
                out.push({room: cur});
                cur = back;
            }
            out.reverse();
            return out;
        },
    },
    getObjectById(id) { return objects[id] || null; },
    rooms: {E5N5: room},
    creeps: {},
};
global.roomExits = global.Game.map.describeExits;

const cache = Object.create(null);
function resolve(name) {
    for (let i = 0; i < DIRS.length; i++) {
        const file = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(file)) return file;
    }
    throw new Error('missing module ' + name);
}
function localRequire(name) {
    if (cache[name]) return cache[name].exports;
    const file = resolve(name);
    const module = {exports: {}};
    cache[name] = module;
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, localRequire, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const traffic = localRequire('pathTraffic');
const pathRoute = localRequire('pathRoute');
const pathMove = localRequire('pathMove');

function openTiles(list) {
    world.open = new Set(list);
}
function makeCreep(name, x, y, memory) {
    const creep = {
        name,
        id: name,
        pos: new RoomPosition(x, y, room.name),
        room,
        my: true,
        fatigue: 0,
        spawning: false,
        memory: memory || {},
        moves: [],
        move(dir) {
            this.moves.push(dir);
            if (this.moves.length > 6) throw new Error('move loop on ' + name);
            return OK;
        },
        hasActiveBodyparts(type) { return type === MOVE; },
    };
    return creep;
}
function land(creep) {
    const dir = creep.moves[0];
    const d = DIR_DELTA[dir];
    return {x: creep.pos.x + d[0], y: creep.pos.y + d[1]};
}
function fresh(creeps) {
    Game.time++;
    room.creeps = creeps;
    room.powerCreeps = [];
    for (let i = 0; i < creeps.length; i++) creeps[i].moves = [];
}

const spawn = {
    id: 'spawn1',
    my: true,
    pos: new RoomPosition(10, 10, room.name),
    spawning: null,
};
room.spawns = [spawn];

// --- recursive spawn-exit chain ---
openTiles(['10,11', '10,12', '10,13', '10,14']);
const chainA = makeCreep('a', 10, 11, {role: 'hauler', idle: Game.time + 50});
const chainB = makeCreep('b', 10, 12, {role: 'hauler', idle: Game.time + 50});
const chainC = makeCreep('c', 10, 13, {role: 'hauler', idle: Game.time + 50});
fresh([chainA, chainB, chainC]);
spawn.spawning = {remainingTime: 1, directions: [BOTTOM], name: 'egg'};
assert(traffic.vacateSpawnExits(room) === true, 'spawn exit vacates a blocked chain');
assert(chainA.moves.length === 1 && chainB.moves.length === 1 && chainC.moves.length === 1,
    'each creep in the chain steps once');
assert(land(chainA).x === 10 && land(chainA).y === 12, 'head of the chain steps into the next tile');
assert(land(chainB).y === 13 && land(chainC).y === 14, 'the tail steps onto the open tile');
assert(chainA.memory.moveBlocked === Game.time, 'vacated creep keeps the yield for this tick');

fresh([chainA, chainB, chainC]);
spawn.spawning = {remainingTime: 5, directions: [BOTTOM], name: 'egg'};
assert(traffic.vacateSpawnExits(room) === false, 'an early egg does not shove the exit');
assert(chainA.moves.length === 0 && chainB.moves.length === 0, 'early egg leaves the chain standing');

// Cycle: the only open tiles are each other. Must return, not recurse forever.
openTiles(['10,11', '10,12']);
const loopA = makeCreep('loopA', 10, 11, {role: 'hauler'});
const loopB = makeCreep('loopB', 10, 12, {role: 'hauler'});
fresh([loopA, loopB]);
let looped = false;
try {
    looped = traffic.vacatePos(loopA.pos, {reason: 'spawn', room});
} catch (e) {
    assert(false, 'cycle threw ' + e.message);
}
assert(looped === false, 'a closed chain does not report success');
assert(loopA.moves.length === 0 && loopB.moves.length === 0, 'a cycle does not move anyone');

// An already-open direction is left alone.
openTiles(['15,16', '16,15']);
const parked = makeCreep('parked', 15, 16, {role: 'hauler'});
fresh([parked]);
spawn.pos = new RoomPosition(15, 15, room.name);
spawn.spawning = {remainingTime: 1, directions: [BOTTOM, RIGHT]};
assert(traffic.vacateSpawnExits(room) === false, 'an open spawn direction is not a shove');
assert(parked.moves.length === 0, 'a creep off the open direction stays put');
spawn.pos = new RoomPosition(10, 10, room.name);

// --- seats and packed quads ---
openTiles(['10,11', '10,12']);
const filler = makeCreep('filler', 10, 12, {
    role: 'fastFiller',
    seat: {x: 10, y: 12},
    other: {stationary: true},
});
const blockedBySeat = makeCreep('blocked', 10, 11, {role: 'hauler'});
fresh([filler, blockedBySeat]);
spawn.spawning = {remainingTime: 0, directions: [BOTTOM]};
assert(traffic.isVacateProtected(filler) === true, 'seated fastFiller is protected');
assert(traffic.vacateSpawnExits(room) === false, 'spawn vacate refuses a fastFiller seat');
assert(filler.moves.length === 0 && blockedBySeat.moves.length === 0, 'fastFiller seat is not shoved');

room.hub = {x: 10, y: 12};
const hub = makeCreep('hub', 10, 12, {role: 'hubManager', other: {stationary: true}});
fresh([hub, blockedBySeat]);
spawn.spawning = {remainingTime: 1, directions: [BOTTOM]};
assert(traffic.isVacateProtected(hub) === true, 'hub manager on the anchor is protected');
assert(traffic.vacatePos(blockedBySeat.pos, {reason: 'spawn', room}) === false, 'chain into the hub anchor fails');
assert(hub.moves.length === 0, 'hub manager stays on the anchor');
room.hub = null;

openTiles(['10,11', '10,12']);
const quad = makeCreep('quad', 10, 11, {role: 'longbow', grouped: true});
fresh([quad]);
spawn.spawning = {remainingTime: 1, directions: [BOTTOM]};
assert(traffic.isVacateProtected(quad) === true, 'packed squad member is protected');
assert(traffic.vacateSpawnExits(room) === false, 'spawn vacate does not break a packed quad');
assert(quad.moves.length === 0, 'quad member keeps its square');

// --- push while staying in range ---
openTiles(['10,13', '10,14', '9,13', '11,14']);
const upgrader = makeCreep('up', 10, 13, {role: 'upgrader', other: {stationary: true}});
const hauler = makeCreep('haul', 10, 14, {role: 'hauler'});
fresh([upgrader, hauler]);
const bumped = pathMove.creepBumping(hauler, {path: String(TOP)}, {}, TOP, upgrader.pos, upgrader);
assert(bumped === true, 'hauler pushes a stationary upgrader');
assert(upgrader.moves.length === 1, 'upgrader yields one tile');
const upLand = land(upgrader);
const upRange = Math.max(Math.abs(upLand.x - 10), Math.abs(upLand.y - 10));
assert(upRange <= 3, 'upgrader yield stays in range 3 of the controller, landed ' + upLand.x + ',' + upLand.y + ' range ' + upRange);
assert(!(upLand.x === 11 && upLand.y === 14), 'upgrader does not take the out-of-range tile');
assert(hauler.moves[0] === TOP, 'hauler steps onto the vacated tile');

openTiles(['30,16', '30,15', '30,17']);
objects.site1 = {id: 'site1', pos: new RoomPosition(30, 13, room.name)};
const builder = makeCreep('builder', 30, 16, {role: 'drone', constructionSite: 'site1'});
fresh([builder]);
assert(traffic.vacatePos(builder.pos, {reason: 'want', room}) === true, 'builder yields');
const buildLand = land(builder);
const buildRange = Math.max(Math.abs(buildLand.x - 30), Math.abs(buildLand.y - 13));
assert(buildRange <= 3, 'builder yield stays in range 3 of the site');
assert(buildLand.y === 15, 'builder steps toward the site, not away');

openTiles(['21,20', '20,21', '22,20']);
objects.src1 = {id: 'src1', pos: new RoomPosition(20, 20, room.name)};
const miner = makeCreep('miner', 21, 20, {role: 'stationaryHarvester', assignment: 'src1', other: {stationary: true}});
fresh([miner]);
assert(traffic.workAnchor(miner) && traffic.workAnchor(miner).range === 1, 'miner anchor is range 1');
assert(traffic.vacatePos(miner.pos, {reason: 'want', room}) === true, 'miner yields');
const mineLand = land(miner);
const mineRange = Math.max(Math.abs(mineLand.x - 20), Math.abs(mineLand.y - 20));
assert(mineRange <= 1, 'miner yield stays in range 1 of the source, range ' + mineRange);

// --- long-haul portals ---
function portal(dest, ticks) {
    return JSON.stringify({destination: dest, ticks: ticks});
}

const from = 'E0N0';
const to = 'E12N0';
global.INTEL = {};
Game.time += 1;
const plain = pathRoute.longHaulRoute(from, to);
assert(!plain.portal, 'no portal falls back to the walk');
assert(Array.isArray(plain.route) && plain.route.length > 8, 'fallback route is the long walk');
assert(plain.route[0] === 'E1N0' && plain.route[plain.route.length - 1] === to, 'fallback still starts next door and ends at the target');
const cached = pathRoute.getRoute(from, to);
assert(Array.isArray(cached) && cached.length === plain.route.length, 'route cache stores the walk, not a portal object');

global.INTEL[from] = {};
global.INTEL['E6N0'] = {isHighway: true, cached: Game.time};
global.INTEL['E2N0'] = {
    cached: Game.time,
    portal: portal({x: 25, y: 25, roomName: 'E10N0'}, null),
};
Game.time += 1;
const hauled = pathRoute.longHaulRoute(from, to);
assert(hauled.portal && hauled.portal.room === 'E2N0' && hauled.portal.destRoom === 'E10N0',
    'a stable portal is selected');
assert(hauled.hops < hauled.route.length, 'portal route is shorter than the walk (' + hauled.hops + ' vs ' + hauled.route.length + ')');
assert(hauled.via[0] === from && hauled.via[hauled.via.length - 1] === to, 'shortcut still starts and ends on the trip');
assert(hauled.via.indexOf('E10N0') !== -1, 'shortcut lands in the portal destination');
assert(hauled.route.indexOf('E6N0') !== -1, 'the cached walk still crosses the highway');
const stillCached = pathRoute.getRoute(from, to);
assert(Array.isArray(stillCached) && stillCached.length === plain.route.length,
    'arming a portal does not replace the cached highway route');

global.INTEL['E2N0'] = {cached: Game.time, portal: portal({roomName: 'E10N0'}, 10)};
Game.time += 1;
const dying = pathRoute.longHaulRoute(from, to);
assert(!dying.portal, 'a low-TTL portal is ignored');
assert(dying.hops === dying.route.length, 'low TTL keeps the plain hop count');

global.INTEL['E2N0'] = {cached: Game.time - 400, portal: portal({roomName: 'E10N0'}, 800)};
Game.time += 1;
const aged = pathRoute.considerPortalShortcut(from, to);
assert(!aged, 'a portal whose snapshot TTL has aged below the floor is ignored');

global.INTEL['E2N0'] = {cached: Game.time, portal: portal({roomName: 'E10N0'}, 5000)};
global.INTEL['E10N0'] = {towers: 2, owner: 'enemy', cached: Game.time};
Game.time += 1;
const hostile = pathRoute.considerPortalShortcut(from, to);
assert(!hostile, 'a portal into a tower room is not safe');

const near = pathRoute.considerPortalShortcut('E0N0', 'E4N0');
assert(!near, 'a trip inside the long-haul floor does not consult a shortcut');

global.INTEL['E1N1'] = {
    cached: Game.time,
    portal: portal({shard: 'shard2', room: 'W20N20'}, null),
};
Game.time += 1;
const noShard = pathRoute.considerPortalShortcut(from, to);
assert(!noShard || !noShard.shard, 'a cross-shard portal is not taken by default');
const withShard = pathRoute.considerPortalShortcut(from, to, {crossShard: true});
assert(withShard && withShard.shard === 'shard2', 'cross-shard is available when asked');

// Dojo SB-24 r14/r15: only an OPEN claim pins. r17: a finished body is not
// shoved either — vacateBoostPad / the assemble engine already move it, and
// a hauler yield the same tick is a multi-move (seeds 1/2/7/9/10).
(function finishedBoostBodyDoesNotYield() {
    function squadBody(extra) {
        const mem = {
            role: 'longbowSquad', grouped: true, colony: room.name,
            misc: {waitFor: 5, formColony: room.name},
            boosts: {requestedBoosts: {XZHO2: {boost: 'XZHO2', amount: 300, type: 'move'}}},
        };
        Object.assign(mem, extra);
        return {my: true, room, memory: mem, name: 'sq'};
    }
    assert(traffic.isHomeRoomYieldingSquad(squadBody({})) === false,
        'a body with an open boost claim stays pinned to the labs');
    assert(traffic.isHomeRoomYieldingSquad(squadBody({hasBoosted: ['XZHO2']})) === false,
        'a finished body is not shoved; vacate and the engine own the step');
    assert(traffic.isHomeRoomYieldingSquad(squadBody({boostAttempt: true, boosts: undefined})) === false,
        'a body that finished boosting is not shoved');
    assert(traffic.isHomeRoomYieldingSquad(squadBody({boosts: undefined})) === true,
        'an unboosted forming body still yields');

    openTiles(['20,20', '20,21', '21,20', '19,20', '20,19']);
    const done = makeCreep('lsqDone', 20, 20, {
        role: 'longbowSquad', grouped: true, colony: room.name,
        misc: {waitFor: 4, formColony: room.name},
        hasBoosted: ['XZHO2'],
        boosts: {requestedBoosts: {XZHO2: {boost: 'XZHO2', amount: 300, type: 'move'}}},
    });
    const hau = makeCreep('hau', 21, 20, {role: 'hauler'});
    fresh([done, hau]);
    const contested = {x: 20, y: 20, roomName: room.name, isEqualTo: function (o) {
        return !!(o && o.x === 20 && o.y === 20);
    }};
    assert(traffic.yieldOccupant(done, contested) === false,
        'traffic does not move a finished squad body');
    assert(done.moves.length === 0, 'the finished body issued no yield step');
})();
if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('pathing vacate/push harness ok');
