/*
 * Source-keeper picker, guard decisions, civilian lair flee, and SK-1 epc ranking
 * (SK and normal remotes share one ranked list via remoteEstimate / remoteBudget).
 * Run: node test/sk-mining-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/modules/spawning'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/prototypes'),
];

global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.TERRAIN_MASK_WALL = 1;
global.CARRY = 'carry';
global.MOVE = 'move';
global.WORK = 'work';
global.CLAIM = 'claim';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.HEAL = 'heal';
global.CARRY_CAPACITY = 50;
global.CREEP_LIFE_TIME = 1500;
global.CREEP_CLAIM_LIFE_TIME = 600;
global.ENERGY_REGEN_TIME = 300;
global.SOURCE_ENERGY_CAPACITY = 3000;
global.SOURCE_ENERGY_NEUTRAL_CAPACITY = 1500;
global.SOURCE_ENERGY_KEEPER_CAPACITY = 4000;
global.BODYPART_COST = {
    move: 50, work: 100, carry: 50, claim: 600,
    attack: 80, ranged_attack: 150, heal: 250,
};
global.MY_USERNAME = 'Sloth';
global.FRIENDLIES = ['Sloth', 'Pal'];
global.INTEL = {};
global.BUCKET_MAX = 10000;
global.ROOM_REMOTE_TARGETS = {};
global.Memory = {};
global.CACHE = {ROUTE_CACHE: {}, PATH_CACHE: {}};
global.RESOURCE_ENERGY = 'energy';
global.SK_MINING = true;
global.SK_MINING_LEVEL = 7;
global.SK_MINING_MAX_ROOMS = 2;

function roomCoords(roomName) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
    if (!m) return null;
    let x = parseInt(m[2], 10);
    let y = parseInt(m[4], 10);
    if (m[1] === 'W') x = -x - 1;
    if (m[3] === 'S') y = -y - 1;
    return {x, y};
}

function roomNameFrom(x, y) {
    return (x < 0 ? 'W' + (-x - 1) : 'E' + x) + (y < 0 ? 'S' + (-y - 1) : 'N' + y);
}

global.isSourceKeeperRoomName = function (roomName) {
    const parsed = roomCoords(roomName);
    if (!parsed) return false;
    const xm = ((parsed.x % 10) + 10) % 10;
    const ym = ((parsed.y % 10) + 10) % 10;
    if (xm < 4 || xm > 6 || ym < 4 || ym > 6) return false;
    return !(xm === 5 && ym === 5);
};

global.Room = function Room() {};
global.Room.Terrain = function Terrain() {};
global.PathFinder = {CostMatrix: function CostMatrix() {}};
global.RawMemory = {};
[
    'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
    'PowerCreep', 'Resource', 'RoomObject', 'RoomPosition', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
    'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
].forEach((name) => {
    if (global[name] == null) global[name] = function () {};
});

global.Game = {
    time: 30000,
    shard: {name: 'shard'},
    market: {},
    cpu: {bucket: 10000, getUsed() { return 0; }, tickLimit: 500},
    map: {
        describeExits(roomName) {
            const c = roomCoords(roomName);
            if (!c) return null;
            return {
                1: roomNameFrom(c.x, c.y + 1),
                3: roomNameFrom(c.x + 1, c.y),
                5: roomNameFrom(c.x, c.y - 1),
                7: roomNameFrom(c.x - 1, c.y),
            };
        },
        getRoomLinearDistance(a, b) {
            const ca = roomCoords(a);
            const cb = roomCoords(b);
            if (!ca || !cb) return 1;
            return Math.max(Math.abs(ca.x - cb.x), Math.abs(ca.y - cb.y));
        },
        getRoomTerrain() {
            return {get() { return 0; }};
        },
        findRoute() {
            return [];
        },
        findExit() {
            return 1;
        },
    },
    rooms: {},
    creeps: {},
    getObjectById() {
        return null;
    },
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

const remote = localRequire('remoteMining');
const estimate = localRequire('remoteEstimate');
const budget = localRequire('remoteBudget');

const skThreat = localRequire('skThreat');

function colony(name, level) {
    const room = {
        name,
        level,
        energyCapacityAvailable: level >= 8 ? 12900 : (level >= 7 ? 5600 : 1800),
        energyState: 2,
        memory: {},
        controller: {level, my: true},
    };
    global.Game.rooms[name] = room;
    return room;
}

function skIntel(name, sources) {
    global.INTEL[name] = {name, sk: true, sources: sources, shardName: 'shard'};
}

function roomsOf(colonyName) {
    const targets = global.ROOM_REMOTE_TARGETS[colonyName] || [];
    const seen = {};
    const out = [];
    for (let i = 0; i < targets.length; i++) {
        const room = targets[i] && targets[i].room;
        if (!room || seen[room]) continue;
        seen[room] = true;
        out.push(room);
    }
    return out;
}

assert(remote.SK_ATTACKER_COST === 4410, 'keeper guard body costs 4410, got ' + remote.SK_ATTACKER_COST);
assert(remote.SK_GUARD_ATTACK === 17 && remote.SK_GUARD_RANGED === 2 && remote.SK_GUARD_HEAL === 6,
    'guard part counts match keeperGuard2');

// E23N24 is not a keeper room. E24N24 shares its east exit. E25N24 is two hops.
const home = colony('E23N24', 7);
skIntel('E24N24', 1);
skIntel('E25N24', 3);
remote.storeMiningRoute('E25N24', 'E23N24', ['E24N24', 'E25N24'], true);
assert(remote.skRouteHops('E23N24', 'E24N24') === 1, 'exit SK is 1 hop');
assert(remote.skRouteHops('E23N24', 'E25N24') === 2, 'cached route is 2 hops');
assert(remote.skWithinHopRange('E23N24', 'E25N24') === true, '2 hops is in range');
skIntel('E26N24', 3);
remote.storeMiningRoute('E26N24', 'E23N24', ['E24N24', 'E25N24', 'E26N24'], true);
assert(remote.skWithinHopRange('E23N24', 'E26N24') === false, '3 hops is out of range');

const share = remote.keeperTombstoneShare('E25N24');
assert(Math.abs(share - 8 / 3) < 1e-9, 'tombstone credit is 8 e/t split across sources, got ' + share);
const haul = remote.estimateHaulingRequired('E23N24', 'E25N24', 50, 10);
const sourceOnly = 10;
const expectedHaulRate = sourceOnly + 8 / 3;
// Keeper rooms use the pooled 1.15 margin on the round trip (walk floors at 2 hops * 50).
const walk = 100;
const expectedCarry = remote.carryEnergyForRate(expectedHaulRate, walk, {pooled: true});
assert(Math.abs(haul - expectedCarry) < 1, 'haulers include tombstone energy, got ' + haul + ' want ' + expectedCarry);

global.Game.time = 30010;
const weakEst = estimate.forRemote(home, 'E24N24', {force: true, keeper: true, sources: 1, hops: 1, walk: 50});
const strongEst = estimate.forRemote(home, 'E25N24', {force: true, keeper: true, sources: 3, hops: 2, walk: 100});
assert(strongEst && weakEst && strongEst.epc > 0 && weakEst.epc > 0,
    'SK rooms rank on remoteEstimate epc, got ' + (strongEst && strongEst.epc) + ' / ' + (weakEst && weakEst.epc));

global.ROOM_REMOTE_TARGETS.E23N24 = [
    {room: 'E24N24', source: 'weak', score: 32},
    {room: 'E25N24', source: 'strong', score: 52},
];
// SK count cap is gone; both pickable rooms stay. Ranking drops one only when
// the colony allowance binds (see SK-1 cases below).
remote.pruneExcessSkRooms('E23N24');
const kept = roomsOf('E23N24');
assert(kept.indexOf('E24N24') !== -1 && kept.indexOf('E25N24') !== -1,
    'no SK-only room cap: both pickable keeper rooms stay, got ' + kept.join(','));

global.ROOM_REMOTE_TARGETS.E23N24 = [{room: 'E24N24', source: 'weak', score: 32}];
skIntel('E24N24', 0);
assert(remote.skRoomPickable(home, 'E24N24') === true, 'no sources yet is still pickable');
assert(remote.skPickScore(home, 'E24N24', true) > 0,
    'assigned SK with no sources keeps a sticky score, got ' + remote.skPickScore(home, 'E24N24', true));
remote.pruneExcessSkRooms('E23N24');
assert(roomsOf('E23N24')[0] === 'E24N24',
    'prune keeps the only assigned SK through a source-count gap, got ' + roomsOf('E23N24').join(','));
delete global.INTEL.E24N24;
assert(remote.skRoomPickable(home, 'E24N24') === true, 'missing INTEL is still pickable for an SK name');
assert(remote.skPickScore(home, 'E24N24', true) > 0, 'assigned SK with missing INTEL keeps a sticky score');
global.ROOM_REMOTE_TARGETS.E23N24 = [{room: 'E24N24', source: 'weak', score: 32}];
remote.pruneExcessSkRooms('E23N24');
assert(roomsOf('E23N24')[0] === 'E24N24',
    'prune keeps assigned SK when INTEL is gone, got ' + roomsOf('E23N24').join(','));
skIntel('E24N24', 1);

global.Game.time = 30015;
global.ROOM_REMOTE_TARGETS.E23N24 = [{room: 'E24N24', source: 'weak', score: 32}];
assert(remote.isAllowedSkRoom('E23N24', 'E25N24') === true, 'a pickable 2-hop SK is allowed when the budget is open');
assert(remote.isAllowedSkRoom('E23N24', 'E26N24') === false, 'a 3-hop room stays out of the candidate list');

// Core above level 0 is not a candidate. Level 0 still is.
global.Game.time = 30020;
skIntel('E24N24', 3);
global.INTEL.E24N24.invaderCore = global.Game.time + 10000;
global.INTEL.E24N24.invaderCoreLevel = 2;
assert(remote.skRoomPickable(home, 'E24N24') === false, 'level 2 core is skipped');
global.INTEL.E24N24.invaderCoreLevel = 0;
assert(remote.skRoomPickable(home, 'E24N24') === true, 'level 0 core is still mineable');

function skCoreRoom(name, opts) {
    opts = opts || {};
    global.Game.time += 1;
    skIntel(name, opts.sources != null ? opts.sources : 3);
    const intel = global.INTEL[name];
    if (opts.coreUntil) intel.invaderCore = opts.coreUntil;
    if (opts.level !== undefined) intel.invaderCoreLevel = opts.level;
    if (opts.towers !== undefined) intel.towers = opts.towers;
    if (opts.vision) {
        global.Game.rooms[name] = {
            name,
            towers: opts.visTowers || [],
            invaderCore: opts.visCore,
            hostileCreeps: opts.hostiles || [],
        };
    } else if (global.Game.rooms[name] && global.Game.rooms[name].controller && global.Game.rooms[name].controller.my) {
        // leave owned colony rooms
    } else {
        delete global.Game.rooms[name];
    }
    return {
        block: remote.coreBlocksRoom(name),
        persistent: remote.remotePersistentBlock(name),
        combat: remote.skCombatBlocksMining(name),
        pickable: remote.skRoomPickable(home, name),
        clearable: remote.clearableInvaderCore(name),
        suspended: remote.remoteEconomySuspended(name),
    };
}

function dropSkVision(name) {
    if (global.Game.rooms[name] && !(global.Game.rooms[name].controller && global.Game.rooms[name].controller.my)) {
        delete global.Game.rooms[name];
    }
}

// (1) SK room + visible L0 core: persistent/combat open, pickable.
global.Game.time = 30400;
let g = skCoreRoom('E24N24', {
    coreUntil: global.Game.time + 10000, level: 0, vision: true,
    visCore: {level: 0},
});
assert(g.block.block === false && g.block.reason === 'l0', '(1) visible L0 core does not block');
assert(g.persistent === false, '(1) SK visible L0 is not a persistent block');
assert(g.combat === false, '(1) SK visible L0 is not a combat block');
assert(remote.remoteCombatBlocksMining('E24N24') === false,
    '(1) SK visible L0 does not combat-block haulers');
assert(g.pickable === true, '(1) SK visible L0 stays pickable');
assert(g.suspended === false, '(1) SK visible L0 does not suspend economy');
assert(remote.skCoreCivilianAction('E24N24') === 'stay', '(1) civilians stay next to a visible L0 core');
g = skCoreRoom('E24N24', {
    coreUntil: global.Game.time + 10000, level: 0, vision: true,
    visCore: {level: 0},
    hostiles: [{owner: {username: 'Invader'}, hasActiveBodyparts: (p) => p === 'attack'}],
});
assert(g.persistent === false, '(1) armed invaders are not a persistent (core) block');
assert(g.combat === true, '(1) armed invaders still combat-block next to an L0 core');

// (2) L1 core: blocked.
g = skCoreRoom('E24N24', {
    coreUntil: global.Game.time + 10000, level: 1, vision: true,
    visCore: {level: 1},
});
assert(g.block.block === true && g.block.reason === 'core', '(2) visible L1 core blocks');
assert(g.combat === true, '(2) SK L1 is a combat block');
assert(remote.remoteCombatBlocksMining('E24N24') === true, '(2) SK L1 combat-blocks haulers');
assert(g.pickable === false, '(2) SK L1 is not pickable');
assert(g.suspended === true, '(2) SK L1 suspends economy');
assert(remote.skCoreCivilianAction('E24N24') === 'flee', '(2) civilians flee a formed core');

// (3) any core + hostile tower: blocked.
g = skCoreRoom('E24N24', {
    coreUntil: global.Game.time + 10000, level: 0, vision: true,
    visCore: {level: 0}, visTowers: [{my: false}],
});
assert(g.block.block === true && g.block.reason === 'tower', '(3) L0 + visible hostile tower blocks');
assert(g.persistent === true, '(3) towers are a persistent block');
assert(g.combat === true, '(3) towers are a combat block');
assert(g.pickable === false, '(3) SK with a hostile tower is not pickable');
g = skCoreRoom('E24N24', {
    coreUntil: global.Game.time + 10000, level: 1, towers: 2,
});
assert(g.block.block === true && g.block.reason === 'tower', '(3) intel towers block any core');

// (4) intel-only L0 (no vision): not blocked; level unknown: blocked (safe).
dropSkVision('E24N24');
g = skCoreRoom('E24N24', {coreUntil: global.Game.time + 10000, level: 0});
assert(g.block.block === false && g.block.reason === 'l0', '(4) intel-only L0 does not block');
assert(g.persistent === false, '(4) intel-only L0 is not a persistent block');
assert(g.combat === false, '(4) intel-only L0 is not a combat block');
assert(g.pickable === true, '(4) intel-only L0 stays pickable');
g = skCoreRoom('E24N24', {coreUntil: global.Game.time + 10000});
assert(g.block.block === true && g.block.reason === 'unknown', '(4) unknown core level blocks (safe)');
assert(g.persistent === true, '(4) unknown core level is a persistent block');
assert(g.pickable === false, '(4) unknown core level is not pickable');

// (5) normal remote behaviour unchanged: L0/L1 without towers stay clearable.
const normal = 'E22N24';
global.Game.time = 30500;
global.INTEL[normal] = {name: normal, sources: 2, shardName: 'shard'};
global.INTEL[normal].invaderCore = global.Game.time + 10000;
global.INTEL[normal].invaderCoreLevel = 0;
assert(remote.clearableInvaderCore(normal) === true, '(5) normal remote L0 is still clearable');
assert(remote.remotePersistentBlock(normal) === false, '(5) clearable L0 is not a persistent block');
global.Game.time += 1;
global.INTEL[normal].invaderCore = global.Game.time + 10000;
global.INTEL[normal].invaderCoreLevel = 1;
assert(remote.clearableInvaderCore(normal) === true, '(5) normal remote L1 with no towers is still clearable');
assert(remote.remotePersistentBlock(normal) === false, '(5) clearable L1 is not a persistent block');
global.Game.time += 1;
global.INTEL[normal].invaderCore = global.Game.time + 10000;
global.INTEL[normal].invaderCoreLevel = 2;
assert(remote.clearableInvaderCore(normal) === false, '(5) normal remote L2 is not clearable');
assert(remote.remotePersistentBlock(normal) === true, '(5) L2 is a persistent block');
global.Game.time += 1;
global.INTEL[normal].invaderCore = global.Game.time + 10000;
global.INTEL[normal].invaderCoreLevel = 0;
assert(remote.remoteCombatBlocksMining(normal) === false,
    '(5) normal remote L0 does not combat-block haulers');
delete global.INTEL[normal];
dropSkVision('E24N24');
skIntel('E24N24', 3);

// Dojo #301: harvesters mined next to the L0 core but haulers never entered
// (remoteCombatBlocksMining treated any visible core as closed).
global.Game.time = 30510;
global.Game.creeps = global.Game.creeps || {};
global.Game.creeps.skaL0haul = {
    my: true,
    spawning: false,
    room: {name: 'E24N24'},
    memory: {role: 'SKAttacker', destination: 'E24N24', arrived: true},
};
g = skCoreRoom('E24N24', {
    coreUntil: global.Game.time + 10000, level: 0, vision: true,
    visCore: {level: 0},
});
assert(remote.remoteCombatBlocksMining('E24N24') === false,
    'hauler dest: visible L0 SK is not combat-closed');
assert(remote.remoteEconomySuspended('E24N24') === false,
    'hauler dest: visible L0 SK is not economy-suspended');
assert(remote.skGuardBlocksWork('E23N24', 'E24N24') === false,
    'hauler dest: on-site guard + L0 is not a work block');
assert(remote.remoteHaulerCap('E24N24', 2) === 2,
    'hauler spawn demand stays on an L0 SK, got ' + remote.remoteHaulerCap('E24N24', 2));
assert(!remote.remoteCombatBlocksMining('E24N24')
    && !remote.remoteEconomySuspended('E24N24')
    && !remote.skGuardBlocksWork('E23N24', 'E24N24')
    && remote.remoteHaulerCap('E24N24', 2) > 0,
    'haulers are assigned to and admitted into an SK room with a level-0 core');
delete global.Game.creeps.skaL0haul;
dropSkVision('E24N24');
skIntel('E24N24', 3);

const skaSrcCore = fs.readFileSync(path.join(ROOT, 'default/roles/role.SKAttacker.js'), 'utf8');
assert(skaSrcCore.indexOf('coreBlocksRoom(this.room.name).block') !== -1,
    'SKAttacker only recycles on a core that actually shuts the room');
const creepSrc = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
assert(creepSrc.indexOf('coreBlocksRoom(this.room.name).block') !== -1,
    'skSafety flee uses coreBlocksRoom so an L0 core does not send civilians home');
const haulerSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.remoteHauler.js'), 'utf8');
assert(haulerSrc.indexOf('remoteCombatBlocksMining(remoteRoom)') !== -1,
    'hauler destination selection still goes through remoteCombatBlocksMining');
const miningSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/remoteMining.js'), 'utf8');
assert(miningSrc.indexOf('let blocked = coreBlocksRoom(remoteName).block;') !== -1,
    'remoteCombatBlocksMining uses coreBlocksRoom, not visHasInvaderCore');
const routeSrc = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathRoute.js'), 'utf8');
assert(routeSrc.indexOf('coreBlocksRoom') !== -1, 'SK transit uses coreBlocksRoom');
const cacheSrc = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathPathCache.js'), 'utf8');
assert(cacheSrc.indexOf('coreBlocksRoom') !== -1, 'haul threatOnRoute uses coreBlocksRoom');
const spawnSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemote.js'), 'utf8');
assert(spawnSrc.indexOf('coreBlocksRoom(remoteName).block') !== -1,
    'scout/spawn threat uses coreBlocksRoom, not any-core');

// Ally and a neighbor stronghold.
global.Game.time = 30030;
global.INTEL.E24N24.owner = 'Pal';
global.INTEL.E24N24.invaderCore = undefined;
global.INTEL.E24N24.invaderCoreLevel = undefined;
assert(remote.skRoomPickable(home, 'E24N24') === false, 'an ally room is skipped');
delete global.INTEL.E24N24.owner;
global.Game.time = 30031;
global.INTEL.E24N25 = {invaderCore: global.Game.time + 50000, towers: 2, sk: true};
assert(remote.neighborStrongholdSuspends('E24N24') === false,
    'a neighbor stronghold does not suspend when the mining route does not cross it');
assert(remote.skRoomPickable(home, 'E24N24') === true, 'SK neighbour of a stronghold stays pickable off-route');
remote.storeMiningRoute('E24N24', 'E23N24', ['E24N25', 'E24N24'], true);
global.Game.time = 30032;
assert(remote.neighborStrongholdSuspends('E24N24') === true, 'a route through the stronghold room suspends the SK remote');
delete global.INTEL.E24N24.miningRoutes;
delete global.INTEL.E24N25;

// RCL still gates SK. The SK room-count cap is gone; ranking is the limit.
const low = colony('E23N14', 6);
skIntel('E24N14', 3);
assert(remote.skRoomPickable(low, 'E24N14') === false, 'RCL6 does not mine SK');
const rich = colony('E23N34', 8);
skIntel('E24N34', 3);
assert(remote.maxSkRoomsPerColony('E23N34') >= 2, 'RCL8 uses the colony room cap, not an SK count');
global.Game.cpu.bucket = 10000;
rich.memory.cpuOverage = 40;
global.Game.time = 30041;
assert(remote.skRoomPickable(rich, 'E24N34') === true, 'cpuOverage 40 with bucket 10000 does not block SK pickable');
assert(remote.isAllowedSkRoom('E23N34', 'E24N34') === true, 'cpuOverage 40 with bucket 10000 does not block SK admission');
rich.memory.cpuOverage = 0;

// Guard: retreat only under 1/3, hold a small invader pack, leave a player or a pack it cannot beat.
const keeper = [{owner: 'Source Keeper', attack: 19, ranged: 2, heal: 7}];
assert(remote.guardCombatDecision(keeper, 3000, 3000) === 'fight', 'a healthy guard fights the keeper');
assert(remote.guardCombatDecision(keeper, 1000, 3000) === 'fight', 'exactly 1/3 HP still fights');
assert(remote.guardCombatDecision(keeper, 999, 3000) === 'retreat', 'under 1/3 HP retreats from the keeper');
assert(remote.skGuardHealsInMelee(2000, 3000, 1) === true, 'hurt and in melee, the guard heals');
assert(remote.skGuardHealsInMelee(3000, 3000, 1) === false, 'full HP in melee does not spend the heal');
const lone = [{owner: 'Invader', attack: 6, ranged: 0, heal: 0}];
assert(remote.guardCombatDecision(lone, 3000, 3000) === 'hold', 'a lone melee invader is held');
const kite = [
    {owner: 'Invader', attack: 0, ranged: 8, heal: 4, hits: 2400, ticksToLive: 1400},
    {owner: 'Invader', attack: 0, ranged: 8, heal: 4, hits: 2400, ticksToLive: 1400},
    {owner: 'Invader', attack: 0, ranged: 6, heal: 2, hits: 1600, ticksToLive: 1400},
];
assert(remote.skRangedFleeRange(kite) === 4, 'ranged hostiles are fled to range 4');
assert(remote.skRangedFleeRange(lone) === 0, 'a melee hold is not a flee');
const meleePack = [
    {owner: 'Invader', attack: 5, ranged: 0, heal: 0},
    {owner: 'Invader', attack: 4, ranged: 0, heal: 0},
];
assert(remote.guardCombatDecision(meleePack, 3000, 3000) === 'hold', 'a melee group with no heal is held');
const healedPair = [
    {owner: 'Invader', attack: 4, ranged: 0, heal: 2, hits: 1600, ticksToLive: 1400},
    {owner: 'Invader', attack: 4, ranged: 0, heal: 1, hits: 1600, ticksToLive: 1400},
];
assert(remote.guardCombatDecision(healedPair, 3000, 3000) === 'hold',
    'two melee invaders that heal are held when TTK still wins');
const boosted = {body: [{type: 'ranged_attack', hits: 100, boost: 'XKHO2'}]};
global.BOOSTS = {ranged_attack: {XKHO2: {rangedAttack: 4}}};
assert(remote.skBoostedParts(boosted, 'ranged_attack') === 4, 'a T3 ranged part counts as four');
assert(remote.guardCombatDecision([{owner: 'Invader', attack: 0, ranged: 4, heal: 0, hits: 1600, ticksToLive: 1400}], 3000, 3000) === 'hold',
    'boosted ranged that cannot break guard heal is still a fight');
global.Game.time = 30050;
assert(remote.logSkWave('E24N24', 'leave') === true, 'the first wave decision is logged');
assert(remote.logSkWave('E24N24', 'leave') === false, 'the same wave is not logged again');
const player = [{owner: 'Someone', attack: 1, ranged: 0, heal: 0}];
assert(remote.guardCombatDecision(player, 3000, 3000) === 'leave', 'a player squad is left');
assert(remote.skGuardReplaceLead(50, 80, 100) === 270, 'lead is spawn time plus a sane walk plus a small margin');
assert(remote.skGuardReplaceLead(50, 950, 100) === 290, 'an age of 950 is not travel; the hop estimate caps the lead');
global.INTEL.E25N24.skTravel = 90;
assert(remote.skMeasuredTravel('E25N24') === 90, 'measured travel is stored on the room');

// Civilian flee: range 4, under 13 ticks, then 14 ticks even after the lair is quiet.
function lairPos(range) {
    return {x: 10, y: 10, inRangeTo(pos, max) { return range <= max; }};
}
function lairCreep(ticks, range, full, roomName) {
    const name = roomName || 'E25N24';
    const lair = {id: 'lair-' + name, ticksToSpawn: ticks, pos: lairPos(range)};
    const room = {
        name,
        memory: {sk: true},
        keeperLairs: [lair],
        sources: [],
        creeps: [],
        hostileCreeps: [],
        myCreeps: [],
    };
    global.Game.rooms[name] = room;
    global.INTEL[name] = {name, sk: true};
    return {
        memory: {role: 'remoteHarvester'},
        pos: {x: 10, y: 10},
        room,
        hits: 100,
        hitsMax: 100,
        store: {
            energy: full ? 50 : 10,
            getFreeCapacity() { return full ? 0 : 40; },
        },
    };
}
global.Game.time = 30100;
skThreat.reset();
const spooked = lairCreep(12, 4, true, 'E25N24');
const started = remote.civilianSkSpook(spooked);
assert(started && started.fleeHome === true, 'no guard means fleeHome');
assert(started.drop === false, 'a full creep keeps cargo unless under fire');
assert(spooked.memory.skSpook === global.Game.time + remote.SK_SPOOK_FLEE, 'flee lasts 14 ticks');
skThreat.reset();
const quiet = lairCreep(13, 4, false, 'E24N24');
assert(remote.civilianSkSpook(quiet) === null, '13 ticks to spawn is not yet a flee');
skThreat.reset();
const far = lairCreep(5, 5, false, 'E26N24');
assert(remote.civilianSkSpook(far) === null, 'a lair outside range 4 does not spook');
spooked.room.keeperLairs[0].ticksToSpawn = 200;
const still = remote.civilianSkSpook(spooked);
assert(still && still.fleeHome === true, 'the flee continues after the lair timer moves out');
assert(still.drop === false, 'ongoing flee still does not drop unless under fire');
assert(remote.skCoreCivilianAction() === 'flee', 'an invader core sends civilians home');

// Unknown source count: rank on the default (3 for ring names). Same estimate
// decides guard and civilians — pickable is no longer a separate -1 score.

function cheb(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function makeSkFixture(name, opts) {
    const o = opts || {};
    const lairXY = o.lair || {x: 10, y: 10};
    const srcXY = o.source || {x: 12, y: 10};
    const lair = {
        id: 'lair-' + name,
        ticksToSpawn: o.ticksToSpawn == null ? 120 : o.ticksToSpawn,
        pos: {
            x: lairXY.x,
            y: lairXY.y,
            inRangeTo(pos, max) { return cheb(this, pos) <= max; },
        },
    };
    const source = {
        id: 'src-' + name,
        ticksToRegeneration: o.regen == null ? 200 : o.regen,
        energy: o.energy == null ? 0 : o.energy,
        pos: {x: srcXY.x, y: srcXY.y},
    };
    const guard = {
        id: 'ska-' + name,
        spawning: false,
        pos: o.guardPos || {x: lairXY.x, y: lairXY.y + 1},
        memory: {
            role: 'SKAttacker',
            destination: name,
            arrived: true,
            lair: lair.id,
        },
    };
    const keepers = o.keeper ? [{
        id: 'sk-' + name,
        owner: {username: 'Source Keeper'},
        pos: o.keeperPos || {x: srcXY.x, y: srcXY.y},
        body: [{type: 'attack', hits: 100}],
        hasActiveBodyparts() { return true; },
    }] : [];
    const hostiles = o.hostile ? [{
        id: 'inv-' + name,
        owner: {username: 'Invader'},
        pos: {x: 20, y: 20},
        hasActiveBodyparts(part) { return part === 'attack' || part === 'ranged_attack'; },
    }] : [];
    const room = {
        name,
        memory: {sk: true},
        keeperLairs: [lair],
        sources: [source],
        creeps: keepers.slice(),
        hostileCreeps: hostiles.slice(),
        myCreeps: o.noGuard ? [] : [guard],
        invaderCore: null,
    };
    global.Game.rooms[name] = room;
    global.INTEL[name] = {name, sk: true, sources: 1};
    const creep = {
        memory: {role: o.role || 'remoteHarvester', other: {source: source.id}},
        pos: o.creepPos || {x: srcXY.x, y: srcXY.y},
        room,
        hits: 100,
        hitsMax: 100,
        idleFor(n) { this.idleTicks = n; this.idle = global.Game.time + n; },
        store: {
            energy: o.full ? 50 : 10,
            getFreeCapacity() { return o.full ? 0 : 40; },
        },
    };
    return {room, lair, source, guard, creep};
}

// (1) SK harvester, source empty, guard on site, lair spawn in 120 => idle <= 120-13-1
global.Game.time = 31000;
skThreat.reset();
const idleFix = makeSkFixture('E24N14', {ticksToSpawn: 120, regen: 200});
const idleN = skThreat.civilianIdleTicks(idleFix.creep, idleFix.source);
const idleCap = 120 - remote.SK_SPOOK_SPAWN - 1;
assert(idleN > 0 && idleN <= idleCap,
    'SK idle is bounded by lair spawn minus spook lead, got ' + idleN + ' cap ' + idleCap);
assert(skThreat.trySkIdle(idleFix.creep, idleFix.source) === true, 'trySkIdle idles when the bound is positive');
assert(idleFix.creep.idleTicks === idleN, 'idleFor receives the lair-timed bound');

// (2) live keeper in room => no idle
skThreat.reset();
const liveFix = makeSkFixture('E24N15', {ticksToSpawn: 120, regen: 200, keeper: true});
assert(skThreat.civilianIdleTicks(liveFix.creep, liveFix.source) === 0, 'a live keeper blocks idle');
assert(skThreat.trySkIdle(liveFix.creep, liveFix.source) === false, 'trySkIdle refuses a live keeper');

// (3) spook with our guard camping the lair => step aside, keep cargo, no fleeHome
skThreat.reset();
const campFix = makeSkFixture('E26N14', {ticksToSpawn: 12, full: true});
const campSpook = remote.civilianSkSpook(campFix.creep);
assert(campSpook && campSpook.stepAside === true, 'guard camping the lair steps aside');
assert(campSpook.fleeHome !== true, 'guard camping does not fleeHome');
assert(campSpook.drop === false, 'step-aside keeps cargo');
assert(!campFix.creep.memory.skSpook, 'step-aside does not start a 14-tick flee timer');

// (4) spook with no guard => fleeHome as today
skThreat.reset();
const noguardFix = makeSkFixture('E26N15', {ticksToSpawn: 12, full: true, noGuard: true});
const noguardSpook = remote.civilianSkSpook(noguardFix.creep);
assert(noguardSpook && noguardSpook.fleeHome === true, 'no guard still fleeHome');
assert(noguardSpook.stepAside !== true, 'no guard is not a step-aside');
assert(noguardFix.creep.memory.skSpook === global.Game.time + remote.SK_SPOOK_FLEE,
    'no-guard flee lasts 14 ticks');

// (5) skRoomThreat computed once per room per tick for N creeps
skThreat.reset();
const onceFix = makeSkFixture('E24N16', {ticksToSpawn: 80});
const before = skThreat.computeCalls();
for (let i = 0; i < 8; i++) skThreat.skRoomThreat(onceFix.room);
assert(skThreat.computeCalls() - before === 1, 'skRoomThreat is once per room per tick, got '
    + (skThreat.computeCalls() - before));
global.Game.time = 31001;
skThreat.skRoomThreat(onceFix.room);
assert(skThreat.computeCalls() - before === 2, 'a new tick rebuilds the threat picture');

// (6) skRoleCpu: null until sampled, then a decayed average
skThreat.reset();
assert(skThreat.skRoleCpu('remoteHarvester') === null, 'skRoleCpu is null before a sample');
skThreat.noteSkRoleCpu('remoteHarvester', 0.40);
const first = skThreat.skRoleCpu('remoteHarvester');
assert(Math.abs(first - 0.40) < 1e-9, 'first sample is stored, got ' + first);
skThreat.noteSkRoleCpu('remoteHarvester', 0.10);
const blended = skThreat.skRoleCpu('remoteHarvester');
assert(blended > 0.10 && blended < 0.40, 'later samples decay toward the new value, got ' + blended);
skThreat.noteSkIdle('remoteHarvester', 5);
const afterIdle = skThreat.skRoleCpu('remoteHarvester');
assert(afterIdle < blended, 'idle ticks pull the average down, got ' + afterIdle);

// Micro-benchmark: old per-creep scan vs cached threat (proxy CPU units).
skThreat.reset();
const bench = makeSkFixture('E26N16', {ticksToSpawn: 90});
const nCreeps = 6;
let oldOps = 0;
for (let c = 0; c < nCreeps; c++) {
    for (let i = 0; i < bench.room.hostileCreeps.length; i++) oldOps++;
    for (let i = 0; i < bench.room.keeperLairs.length; i++) oldOps++;
    oldOps += 2; // hasActiveBodyparts x2 on a find
}
const tOps = skThreat.computeCalls();
const threat = skThreat.skRoomThreat(bench.room);
let newOps = skThreat.computeCalls() - tOps;
for (let c = 0; c < nCreeps; c++) {
    skThreat.inShot(bench.creep.pos, threat, 3);
    newOps++;
}
assert(newOps < oldOps, 'cached threat does fewer scans than per-creep SK safety, '
    + newOps + ' vs ' + oldOps);

// Modeled per-role CPU over a 300-tick lair cycle (harvester 100 work / 200 wait).
const OLD_HV = 0.40;
const NEW_HV_ACTIVE = 0.22;
const harvestTicks = 100;
const waitTicks = 200;
const spookLead = remote.SK_SPOOK_SPAWN + 1;
const newIdle = Math.max(0, Math.min(waitTicks, 300 - spookLead));
const oldHvCpu = (harvestTicks + waitTicks) * OLD_HV;
const newHvCpu = harvestTicks * NEW_HV_ACTIVE + (waitTicks - newIdle) * NEW_HV_ACTIVE;
const oldSkaCpu = 300 * 1.0;
const newSkaCpu = 20 * 1.0; // combat near spawn; idle the rest of the camp
console.log('sk cpu model (300-tick cycle, 1 harvester): old '
    + oldHvCpu.toFixed(1) + ' / new ' + newHvCpu.toFixed(1)
    + ' (idle ' + newIdle + ' ticks, -' + Math.round(100 * (1 - newHvCpu / oldHvCpu)) + '%)');
console.log('sk cpu model (SKAttacker camp): old ' + oldSkaCpu.toFixed(1)
    + ' / new ~' + newSkaCpu.toFixed(1) + ' plus fight ticks');
console.log('skRoomThreat scans: 1 per room per tick vs ' + nCreeps + ' per-creep full scans');

const rhSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.remoteHarvester.js'), 'utf8');
assert(rhSrc.indexOf('trySkIdle') !== -1, 'remoteHarvester uses trySkIdle for SK empty-source waits');
assert(rhSrc.indexOf('idle skips the role (and skSafety / combatFlee)') === -1,
    'the SK early-return that skipped idle is gone');
const skaSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.SKAttacker.js'), 'utf8');
assert(skaSrc.indexOf('idleFor(ticks - 1)') !== -1, 'SKAttacker camps with a pre-spawn idle');
const safetySrc = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
assert(safetySrc.indexOf('spook.stepAside') !== -1, 'skSafety steps aside when the guard is camping');
assert(safetySrc.indexOf('delete move.path') === -1, 'skSafety no longer wipes the cached path on step-out');

// The guard is what fills source ids. An adjacent SK with no source count yet stays eligible.
global.Game.time = 30200;
global.INTEL.E24N24 = {name: 'E24N24', sk: true};
assert(estimate.sourceCount('E24N24') === 3, 'keeper rooms default to 3 sources until vision stamps INTEL.sources');
// One lair is the mineral, so 3 lairs is 2 energy sources, not 3.
global.INTEL.E24N25 = {name: 'E24N25', sk: true, skLairs: 3};
assert(estimate.sourceCount('E24N25') === 2, '3 keeper lairs default to 2 sources (mineral lair excluded)');
assert(estimate.defaultKeeperSources('E24N25') === 2, 'defaultKeeperSources is lairs minus 1');
global.INTEL.E24N26 = {name: 'E24N26', sk: true, skLairs: 4};
assert(estimate.sourceCount('E24N26') === 3, '4 keeper lairs default to 3 sources');
const twoSrcEst = estimate.forRemote(home, 'E24N25', {force: true, keeper: true, hops: 1, walk: 50});
assert(twoSrcEst && twoSrcEst.sources === 2,
    'a 3-lair keeper room ranks on 2 sources, got ' + (twoSrcEst && twoSrcEst.sources));
assert(remote.skRoomPickable(home, 'E24N24') === true, 'an unscored adjacent SK stays pickable on hard filters');
const unknownEst = estimate.forRemote(home, 'E24N24', {force: true, keeper: true, hops: 1, walk: 50});
assert(unknownEst && unknownEst.sources === 3 && unknownEst.epc >= budget.ENERGY_PER_CPU_FLOOR,
    'unknown keeper rooms rank on the default count, epc ' + (unknownEst && unknownEst.epc));
assert(unknownEst.defense > 0 && unknownEst.harvesters === 3,
    'the same estimate covers the guard and civilians; no guard-only admit');

// SK-1 ranking: one list, SK vs normal on blended epc, hysteresis, allowance.
(function skSelectionEpc() {
    const normal = {
        room: 'E35S18', cpu: 3.1, energyPerCpu: 3.4, measured: false, held: true, sources: 2,
    };
    const skHigh = {
        room: 'E35S16', cpu: 4.1, energyPerCpu: 4.5, measured: false, held: false, keeper: true, sources: 3,
    };
    const one = budget.selectRows([normal, skHigh], 20, {
        hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2, roomCap: 1, colony: 'E35S17',
    });
    assert(one.rooms.indexOf('E35S16') !== -1 && one.rooms.indexOf('E35S18') === -1,
        '(1) SK replaces the normal remote when the allowance fits one');
    assert(one.swaps && one.swaps.length === 1 && one.swaps[0].add === 'E35S16',
        '(1) the swap is recorded');
    const both = budget.selectRows([normal, skHigh], 20, {
        hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2, roomCap: 2,
    });
    assert(both.rooms.indexOf('E35S16') !== -1 && both.rooms.indexOf('E35S18') !== -1,
        '(1) both are held when the allowance fits both');

    const skLow = {
        room: 'E35S16', cpu: 4.1, energyPerCpu: 3.0, measured: false, held: false, keeper: true, sources: 3,
    };
    const noSwap = budget.selectRows([normal, skLow], 20, {
        hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2, roomCap: 1,
    });
    assert(noSwap.rooms.indexOf('E35S18') !== -1 && noSwap.rooms.indexOf('E35S16') === -1,
        '(2) SK below the held epc does not swap');
    const why = noSwap.skip && noSwap.skip.E35S16;
    assert(why === 'hysteresis' || why === 'allowance',
        '(2) the skipped SK is marked hysteresis or allowance, got ' + why);

    let heldName = 'E35S18';
    for (let p = 0; p < 10; p++) {
        const nEpc = 3.8 + (p % 2 ? 0.1 : -0.1);
        const sEpc = 3.9 + (p % 2 ? -0.1 : 0.1);
        const pick = budget.selectRows([
            {room: 'E35S18', cpu: 3.1, energyPerCpu: nEpc, measured: false, held: heldName === 'E35S18', sources: 2},
            {room: 'E35S16', cpu: 4.1, energyPerCpu: sEpc, measured: false, held: heldName === 'E35S16', sources: 3, keeper: true},
        ], 20, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2, roomCap: 1});
        assert(pick.rooms.length === 1, '(3) noisy epc keeps a single remote, pass ' + p);
        assert(pick.rooms[0] === heldName, '(3) hysteresis does not flip-flop, pass ' + p + ' held ' + pick.rooms[0]);
    }
})();

// E34S16 is the live miss: a camped guard with ~550 TTL must not look expired,
// a spawning or queued body is the one replacement, and one normal pre-spawn still happens.
const hop = 100;
const guardRoom = 'E34S16';
global.Game.time = 30300;
global.INTEL[guardRoom] = {name: guardRoom, sk: true, sources: 3, skTravel: 950};
const camped = {
    memory: {role: 'SKAttacker', destination: guardRoom, arrived: true, skTravel: 950},
    ticksToLive: 550,
};
assert(remote.noteSkArrival(camped) === 950, 'an already-arrived guard does not rewrite travel from its age');
assert(camped.memory.skTravel === 950, 'the creep keeps the sample it already stored');
assert(remote.skMeasuredTravel(guardRoom) === 0, 'a 950-tick sample is dropped');
assert(global.INTEL[guardRoom].skTravel === undefined, 'the bad room sample is cleared');
assert(remote.skShouldPrespawn('SKAttacker', guardRoom, 550, 50, hop) === false,
    'a camped guard with 550 TTL does not pre-spawn');

const arrival = {memory: {role: 'SKAttacker', destination: guardRoom}, ticksToLive: 1420};
assert(remote.noteSkArrival(arrival) === 80, 'first arrival records the walk, not a later age');
assert(arrival.memory.arrived === true && arrival.memory.skTravel === 80, 'arrival is marked and stored');
assert(global.INTEL[guardRoom].skTravel === 80, 'the room keeps the first-arrival sample');
const aged = {memory: {role: 'SKAttacker', destination: guardRoom}, ticksToLive: 550};
assert(remote.noteSkArrival(aged) === 0, 'a camped guard with no arrival flag still refuses an age of 950');
assert(!aged.memory.skTravel, 'the refused sample is not stored');

global.Game.creeps = {
    ska8390: {
        my: true,
        spawning: false,
        ticksToLive: 200,
        memory: {role: 'SKAttacker', destination: guardRoom},
    },
};
global.CREEP_QUEUES = {};
assert(remote.skShouldPrespawn('SKAttacker', guardRoom, 200, 50, hop) === true,
    'one replacement starts when TTL is inside spawn plus the walk');
global.Game.creeps.ska8251 = {
    my: true,
    spawning: true,
    memory: {role: 'SKAttacker', destination: guardRoom},
};
assert(remote.skReplacementInFlight('SKAttacker', guardRoom) === true, 'a spawning body is already in flight');
assert(remote.skShouldPrespawn('SKAttacker', guardRoom, 200, 50, hop) === false,
    'a spawning replacement blocks a second body');
delete global.Game.creeps.ska8251;
global.CREEP_QUEUES.E34S17 = {
    ska: {role: 'SKAttacker', destination: guardRoom},
};
assert(remote.skReplacementInFlight('SKAttacker', guardRoom) === true, 'a queued body is already in flight');
assert(remote.skShouldPrespawn('SKAttacker', guardRoom, 200, 50, hop) === false,
    'a queued replacement blocks a second body');
global.CREEP_QUEUES = {};
global.Game.creeps = {
    skaFollower: {
        my: true,
        spawning: true,
        memory: {role: 'invaderKillerSk', destination: guardRoom},
    },
};
assert(remote.skShouldPrespawn('invaderKillerSk', guardRoom, 200, 50, hop) === false,
    'a spawning invader follower blocks its own second body');

// SK-2: no successor for a parked / unadmitted room. The live body is
// reassigned or recycled after its current kill, never replaced.
global.Game.creeps = {};
global.CREEP_QUEUES = {};
global.Memory._netPark = {[guardRoom]: {probe: 99999, reset: 0, floor: 1}};
assert(remote.skShouldPrespawn('SKAttacker', guardRoom, 200, 50, hop) === false,
    'a parked keeper room does not pre-spawn a successor');
assert(remote.skDestinationAdmitted(guardRoom) === false,
    'a floor-parked keeper room is not admitted');
delete global.Memory._netPark;
// Time-to-kill: one rule for the guard and the ranged follower.
const follower = {ranged: 22, heal: 2};
const healerPair = [
    {owner: 'Invader', attack: 0, ranged: 6, heal: 0, hits: 1600, ticksToLive: 1400},
    {owner: 'Invader', attack: 0, ranged: 0, heal: 2, hits: 1600, ticksToLive: 1400},
];
assert(remote.skTimeToKill(1600, 220, 24) === 9, '22 RA vs 2 HEAL drops 1600 hp in 9 ticks');
assert(remote.skFollowerCanBeat(healerPair, follower, 5000) === true,
    'a 22/2 follower fights a ranged+heal pair');
assert(remote.guardCombatDecision(healerPair, 5000, 5000) === 'hold',
    'the melee guard also fights a pair it out-TTKs');
assert(remote.skFollowerShouldSpawn(healerPair, 5600) === false,
    'the follower is not spawned when the guard already wins');

const waitHeal = [{owner: 'Invader', attack: 0, ranged: 6, heal: 25, hits: 1600, ticksToLive: 1400}];
assert(remote.skShouldFight(waitHeal, follower, 5000) === false,
    'heal that holds our damage is a wait');
const waitGuard = [{owner: 'Invader', attack: 0, ranged: 6, heal: 45, hits: 1600, ticksToLive: 1400}];
assert(remote.guardCombatDecision(waitGuard, 5000, 5000) === 'wait',
    'a pack we cannot break heal on is a wait, not a leave');

const shortTtl = [{owner: 'Invader', attack: 0, ranged: 6, heal: 2, hits: 1600, ticksToLive: 3}];
assert(remote.skShouldFight(shortTtl, follower, 5000) === false,
    'TTK longer than remaining TTL is a wait');

const boostedHeal = [{owner: 'Invader', attack: 0, ranged: 6, heal: 20, hits: 1600, ticksToLive: 1400}];
assert(remote.skShouldFight(boostedHeal, follower, 5000) === false,
    'T3-weighted heal that exceeds our shot is a wait');
const boostedRanger = [{owner: 'Invader', attack: 0, ranged: 16, heal: 0, hits: 1600, ticksToLive: 1400}];
assert(remote.skShouldFight(boostedRanger, follower, 5000) === true,
    'boosted ranged we still out-TTK is a fight');

assert(remote.skInvadersNeedPatrol(waitGuard) === true, 'a wait wave can still go to remote defense');

// Pooled SK fleet vs per-source top-ups. 3-source keeper, 110-tick one-way
// (round trip 226 with overhead), RCL8 road body 32 CARRY.
const fleetHome = colony('E23N44', 8);
skIntel('E24N44', 3);
remote.storeMiningRoute('E24N44', 'E23N44', ['E24N44'], true);
global.ROOM_REMOTE_TARGETS.E23N44 = [
    {room: 'E24N44', source: 'skA', score: 40},
    {room: 'E24N44', source: 'skB', score: 40},
    {room: 'E24N44', source: 'skC', score: 40},
];
['skA', 'skB', 'skC'].forEach((id) => {
    remote.rememberHaulTicks('E23N44', id, true, 110);
    remote.rememberHaulTicks('E23N44', id, false, 110);
});
const skRate = global.SOURCE_ENERGY_KEEPER_CAPACITY / global.ENERGY_REGEN_TIME
    + remote.keeperTombstoneShare('E24N44');
const perNeed = remote.carryEnergyForRate(skRate, 110, {keeper: true, onRoads: true});
const beforeEach = remote.planHaulerCount(skRate, 110, perNeed, 32, true, 8);
const beforeFleet = beforeEach * 3;
const pooledNeed = remote.carryEnergyForRate(skRate * 3, 110, {pooled: true, onRoads: true});
const after32 = remote.planHaulerCount(skRate * 3, 110, pooledNeed, 32, true, 8);
const afterFleet = remote.roomHaulersNeeded(fleetHome, 'E24N44');
assert(beforeFleet === 9, 'per-source top-ups field 9 haulers, got ' + beforeFleet + ' (each ' + beforeEach + ')');
assert(after32 >= 4 && after32 <= 8 && after32 < beforeFleet,
    'pooled 32-CARRY fleet is 4-8 and under 9, got ' + after32);
assert(afterFleet === after32 || afterFleet === remote.planHaulerCount(skRate * 3, 110,
    remote.carryEnergyForRate(skRate * 3, 110, {pooled: true}), 24, false, 8),
    'roomHaulersNeeded matches the pooled count, got ' + afterFleet);

// Normal remotes stay per-source: a 1-hop reserved pair matches pooling to rounding,
// a far pair does not, so pooling is keeper-only.
const nearNeed = remote.carryEnergyForRate(10, 50, {onRoads: true});
const nearEach = remote.planHaulerCount(10, 50, nearNeed, 32, true, 8);
const nearPooledNeed = remote.carryEnergyForRate(20, 50, {pooled: true, onRoads: true});
const nearPooled = remote.planHaulerCount(20, 50, nearPooledNeed, 32, true, 8);
assert(nearEach * 2 === nearPooled || Math.abs(nearEach * 2 - nearPooled) <= 1,
    'near normal remotes match pooled counts to rounding, ' + (nearEach * 2) + ' vs ' + nearPooled);
const midNeedN = remote.carryEnergyForRate(10, 80, {onRoads: true});
const midEachN = remote.planHaulerCount(10, 80, midNeedN, 32, true, 8);
const midPooledNeed = remote.carryEnergyForRate(20, 80, {pooled: true, onRoads: true});
const midPooled = remote.planHaulerCount(20, 80, midPooledNeed, 32, true, 8);
assert(midEachN * 2 !== midPooled,
    'a 2-source normal remote at 80-tick walk would change count (' + (midEachN * 2) + ' vs ' + midPooled + '), so pooling stays on keeper rooms');

// Pooled keeper fleet is total CARRY, full-size bodies, never the 4-CARRY scoop.
const offCarry = remote.maxHaulerCarryParts(8, false, 12900);
assert(offCarry >= 16, 'RCL8 off-road max carry is a real body, got ' + offCarry);
assert(remote.pooledHaulerCarryParts(0, 4600, offCarry) === offCarry,
    'first pooled body is full-size, got ' + remote.pooledHaulerCarryParts(0, 4600, offCarry));
const remain = remote.pooledHaulerCarryParts(offCarry * CARRY_CAPACITY * 3, 4600, offCarry);
assert(remain > 4 && remain <= offCarry,
    'last pooled body is the remainder, not the 4-CARRY scoop, got ' + remain);
assert(remote.pooledHaulerCarryParts(4600, 4600, offCarry) === 0,
    'pooled spawn stops once live carry meets the target');

const overlap = [
    {memory: {destination: 'E24N44', other: {source: 'skA', haulingRequired: 1500, harvestRate: 16, haulingWalk: 60}}},
    {memory: {destination: 'E24N44', other: {source: 'skA', haulingRequired: 1500, harvestRate: 16, haulingWalk: 60}}},
    {memory: {destination: 'E24N44', other: {source: 'skB', haulingRequired: 1500, harvestRate: 16, haulingWalk: 60}}},
    {memory: {destination: 'E24N44', other: {source: 'skC', haulingRequired: 1500, harvestRate: 16, haulingWalk: 60}}},
];
const folded = remote.pooledHaulFromHarvesters(overlap, 'E24N44');
assert(folded.sources === 3 && folded.need === 4500 && folded.rate === 48,
    'overlapping replacement harvesters do not double a source, got sources=' + folded.sources
        + ' need=' + folded.need + ' rate=' + folded.rate);

const walk60 = 60;
function pooledFleet(rate) {
    const need = remote.carryEnergyForRate(rate, walk60, {pooled: true});
    const n = remote.planHaulerCount(rate, walk60, need, offCarry, false, 8);
    const first = remote.pooledHaulerCarryParts(0, need, offCarry);
    let have = 0;
    const bodies = [];
    for (let i = 0; i < n; i++) {
        const parts = remote.pooledHaulerCarryParts(have, need, offCarry);
        if (!(parts > 0)) break;
        bodies.push(parts);
        have += parts * CARRY_CAPACITY;
    }
    return {need: need, n: n, bodies: bodies, carry: have, first: first};
}
const fleet32 = pooledFleet(32);
const fleet48 = pooledFleet(48);
assert(fleet32.first === offCarry && fleet32.n >= 3 && fleet32.n <= 5,
    '32 e/t at 60-tick off-road is a handful of full bodies, got n=' + fleet32.n + ' first=' + fleet32.first);
assert(fleet48.n >= fleet32.n && fleet48.n <= 6,
    '48 e/t at 60-tick off-road stays a small full-size fleet, got n=' + fleet48.n);
assert(fleet32.bodies.every((p) => p > 4) && fleet48.bodies.every((p) => p > 4),
    'no 4-CARRY scoop in the pooled fleet, bodies ' + fleet32.bodies.join(',') + ' / ' + fleet48.bodies.join(','));

['skA', 'skB', 'skC'].forEach((id) => {
    remote.rememberHaulTicks('E23N44', id, true, 60);
    remote.rememberHaulTicks('E23N44', id, false, 60);
});
remote.resetPoolHaulStats();
const paper60 = remote.carryEnergyForRate(skRate * 3, 60, {pooled: true, onRoads: false});
const coldNeed = remote.roomHaulingRequired(fleetHome, 'E24N44');
assert(Math.abs(coldNeed - paper60) < 1,
    'a cold pooled room matches the model, got ' + coldNeed + ' vs ' + paper60);

remote.seedPoolHaul('E24N44', {lap: 153, fill: 0.9, harvest: 31, ticks: 400});
const measuredNeed = remote.roomHaulingRequired(fleetHome, 'E24N44');
const expectMeasured = 31 * 153 / 0.9 * remote.HAUL_POOL_MEASURED_MARGIN;
assert(Math.abs(measuredNeed - expectMeasured) < 1,
    'a recorded 153/0.9 lap sizes from the measurements, got ' + measuredNeed + ' vs ' + expectMeasured);

remote.resetPoolHaulStats();
remote.roomHaulingRequired(fleetHome, 'E24N44');
remote.notePoolLap('E24N44', 800);
remote.notePoolFill('E24N44', 0.2);
const outlier = remote.roomHaulingRequired(fleetHome, 'E24N44');
assert(outlier <= paper60 * remote.HAUL_POOL_BOUND_HI + 1
    && outlier >= paper60 * remote.HAUL_POOL_BOUND_LO - 1,
    'one outlier lap stays inside the feedback bound, got ' + outlier + ' model ' + paper60);
const locked = remote.roomHaulingRequired(fleetHome, 'E24N44');
remote.notePoolLap('E24N44', 800);
const stillLocked = remote.roomHaulingRequired(fleetHome, 'E24N44');
assert(stillLocked === locked, 'a second sample within 300 ticks does not restep the target');

remote.resetPoolHaulStats();
remote.seedPoolHaul('E24N44', {lap: 153, fill: 0.5});
const fillBefore = remote.poolHaulFill('E24N44');
for (let i = 0; i < 12; i++) remote.notePoolFill('E24N44', 1);
const fillAfter = remote.poolHaulFill('E24N44');
assert(fillBefore === 0.5 && fillAfter > fillBefore && fillAfter > 0.85,
    'the fill EMA moves toward 1.0 when all departures are full, got ' + fillBefore + ' -> ' + fillAfter);
remote.seedPoolHaul('E24N44', {lap: 153, fill: 0.9, applied: 5500, stepAt: Game.time});
Game.time += 500;
assert(remote.peekPooledCarryNeed('E24N44') === 5500,
    'peekPooledCarryNeed does not step applied, got ' + remote.peekPooledCarryNeed('E24N44'));
remote.notePoolTrim('E24N44');
assert(remote.poolTrimReady('E24N44') === false, 'notePoolTrim blocks a second trim in the step window');
Game.time += remote.HAUL_POOL_STEP_TICKS;
assert(remote.poolTrimReady('E24N44') === true, 'the next step window allows another trim');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('sk mining harness ok');
