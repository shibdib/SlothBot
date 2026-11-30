/*
 * Source-keeper picker, guard decisions, and civilian lair flee.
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
// Off-road keeper buffer is 1.55. Walk floors at 2 hops * 50.
const walk = 100;
const expectedCarry = expectedHaulRate * walk * 2 * 1.55;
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
    {owner: 'Invader', attack: 0, ranged: 8, heal: 4},
    {owner: 'Invader', attack: 0, ranged: 8, heal: 4},
    {owner: 'Invader', attack: 0, ranged: 6, heal: 2},
];
assert(remote.guardCombatDecision(kite, 3000, 3000) === 'leave', 'a ranged+heal kite squad is left');
assert(remote.skRangedFleeRange(kite) === 4, 'ranged hostiles are fled to range 4');
assert(remote.skRangedFleeRange(lone) === 0, 'a melee hold is not a flee');
assert(remote.skInvadersNeedPatrol(kite) === true, 'a kite wave goes to remote defense');
assert(remote.skFollowerShouldSpawn(kite, 5600) === false, 'one ranged follower does not take a kite squad');
const meleePack = [
    {owner: 'Invader', attack: 5, ranged: 0, heal: 0},
    {owner: 'Invader', attack: 4, ranged: 0, heal: 0},
];
assert(remote.guardCombatDecision(meleePack, 3000, 3000) === 'hold', 'a melee group with no heal is held');
const healedPair = [
    {owner: 'Invader', attack: 4, ranged: 0, heal: 2},
    {owner: 'Invader', attack: 4, ranged: 0, heal: 1},
];
assert(remote.guardCombatDecision(healedPair, 3000, 3000) === 'leave', 'two invaders that heal are not chased');
const boosted = {body: [{type: 'ranged_attack', hits: 100, boost: 'XKHO2'}]};
global.BOOSTS = {ranged_attack: {XKHO2: {rangedAttack: 4}}};
assert(remote.skBoostedParts(boosted, 'ranged_attack') === 4, 'a T3 ranged part counts as four');
assert(remote.guardCombatDecision([{owner: 'Invader', attack: 0, ranged: 4, heal: 0}], 3000, 3000) === 'leave',
    'boosted ranged parts still count as ranged');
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
function lairCreep(ticks, range, full) {
    const lair = {
        ticksToSpawn: ticks,
        pos: {inRangeTo(pos, max) { return range <= max; }},
    };
    return {
        memory: {role: 'remoteHarvester'},
        pos: {x: 10, y: 10},
        room: {name: 'E25N24', keeperLairs: [lair]},
        store: {
            energy: full ? 50 : 10,
            getFreeCapacity() { return full ? 0 : 40; },
        },
    };
}
global.Game.time = 30100;
const spooked = lairCreep(12, 4, true);
const started = remote.civilianSkSpook(spooked);
assert(started && started.drop === true, 'a full creep drops when the lair is inside 13 ticks');
assert(spooked.memory.skSpook === global.Game.time + remote.SK_SPOOK_FLEE, 'flee lasts 14 ticks');
const quiet = lairCreep(13, 4, false);
assert(remote.civilianSkSpook(quiet) === null, '13 ticks to spawn is not yet a flee');
const far = lairCreep(5, 5, false);
assert(remote.civilianSkSpook(far) === null, 'a lair outside range 4 does not spook');
spooked.room.keeperLairs[0].ticksToSpawn = 200;
const still = remote.civilianSkSpook(spooked);
assert(still && still.drop === true, 'the flee continues after the lair timer moves out');
assert(remote.skCoreCivilianAction() === 'flee', 'an invader core sends civilians home');

// Unknown source count: rank on the default (3 for ring names). Same estimate
// decides guard and civilians — pickable is no longer a separate -1 score.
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

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('sk mining harness ok');
