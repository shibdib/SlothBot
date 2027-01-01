'use strict';
/*
 * Regression test for rampartThreat scanNeighbors cost.
 * 3000 INTEL rooms + 5 hostile owners: scanNeighbors must only visit
 * byOwner hostile entries (never enumerate INTEL) and must only call
 * Game.map.getRoomLinearDistance for bounding-box candidates, while
 * matching a filtered full walk. Fails on dev, passes after the fix.
 * Run: node test/rampart-threat-scan-neighbors-harness.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}
function eq(got, want, msg) {
    check(got === want, msg + ' (got ' + got + ', want ' + want + ')');
}

// Full standard Screeps constants list, preloaded into the sandbox so any
// constant the module (or a future revision) references resolves.
const CONSTANTS = {
    OK: 0,
    ERR_NOT_OWNER: -1, ERR_NO_PATH: -2, ERR_NAME_EXISTS: -3, ERR_BUSY: -4,
    ERR_NOT_FOUND: -5, ERR_NOT_ENOUGH_RESOURCES: -6, ERR_INVALID_TARGET: -7,
    ERR_FULL: -8, ERR_NOT_IN_RANGE: -9, ERR_INVALID_ARGS: -10, ERR_TIRED: -11,
    ERR_NO_BODYPART: -12, ERR_RCL_NOT_ENOUGH: -14, ERR_GCL_NOT_ENOUGH: -15,
    FIND_EXIT_TOP: 1, FIND_EXIT_RIGHT: 3, FIND_EXIT_BOTTOM: 5, FIND_EXIT_LEFT: 7,
    FIND_EXIT: 10, FIND_CREEPS: 101, FIND_MY_CREEPS: 102, FIND_HOSTILE_CREEPS: 103,
    FIND_SOURCES_ACTIVE: 104, FIND_SOURCES: 105, FIND_DROPPED_RESOURCES: 106,
    FIND_STRUCTURES: 107, FIND_MY_STRUCTURES: 108, FIND_HOSTILE_STRUCTURES: 109,
    FIND_FLAGS: 110, FIND_CONSTRUCTION_SITES: 111, FIND_MY_CONSTRUCTION_SITES: 112,
    FIND_HOSTILE_CONSTRUCTION_SITES: 113, FIND_MINERALS: 114, FIND_NUKES: 115,
    FIND_TOMBSTONES: 116, FIND_POWER_CREEPS: 117, FIND_MY_POWER_CREEPS: 118,
    FIND_HOSTILE_POWER_CREEPS: 119, FIND_DEPOSITS: 120, FIND_RUINS: 121,
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
    COLOR_RED: 0, COLOR_PURPLE: 1, COLOR_BLUE: 2, COLOR_CYAN: 3, COLOR_GREEN: 4,
    COLOR_YELLOW: 5, COLOR_ORANGE: 6, COLOR_BROWN: 7, COLOR_GREY: 8, COLOR_WHITE: 9,
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
    RESOURCE_ENERGY: 'energy', RESOURCE_POWER: 'power',
    RESOURCE_HYDROGEN: 'H', RESOURCE_OXYGEN: 'O', RESOURCE_UTRIUM: 'U',
    RESOURCE_LEMERGIUM: 'L', RESOURCE_KEANIUM: 'K', RESOURCE_ZYNTHIUM: 'Z',
    RESOURCE_CATALYST: 'X', RESOURCE_GHODIUM: 'G', RESOURCE_SILICON: 'S',
    RESOURCE_METAL: 'M', RESOURCE_BIOMASS: 'B', RESOURCE_MIST: 'M',
    RESOURCE_COMPOSITE: 'X', RESOURCE_CRYSTAL: 'X', RESOURCE_LIQUID: 'X',
    RESOURCE_WIRE: 'W', RESOURCE_SWITCH: 'W', RESOURCE_TRANSISTOR: 'W',
    RESOURCE_MICROCHIP: 'W', RESOURCE_CIRCUIT: 'W', RESOURCE_DEVICE: 'W',
    RESOURCE_CELL: 'C', RESOURCE_PHLEGM: 'C', RESOURCE_TISSUE: 'C',
    RESOURCE_MUSCLE: 'C', RESOURCE_ORGANOID: 'C', RESOURCE_ADDITIVE: 'A',
    RESOURCE_ALKALOID: 'A', RESOURCE_ACID: 'A', RESOURCE_CONCENTRATE: 'A',
    RESOURCE_EXTRACT: 'A', RESOURCE_SPIRIT: 'E', RESOURCE_EMANATION: 'E', RESOURCE_ESSENCE: 'E',
    SUBSCRIPTION_TOKEN: 'token',
    WORK: 'work', MOVE: 'move', CARRY: 'carry', ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack', TOUGH: 'tough', HEAL: 'heal', CLAIM: 'claim', RANGED_HEAL: 'ranged_heal',
    OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'wall', 'rampart', 'link', 'storage', 'tower', 'observer', 'powerSpawn', 'powerBank', 'lab', 'terminal', 'nuker', 'factory', 'extractor', 'constructedWall', 'constructionSite', 'mineral'],
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_EXTENSION: 'extension', STRUCTURE_ROAD: 'road',
    STRUCTURE_WALL: 'constructedWall', STRUCTURE_RAMPART: 'rampart', STRUCTURE_KEEPER_LAIR: 'keeperLair',
    STRUCTURE_PORTAL: 'portal', STRUCTURE_CONTROLLER: 'controller', STRUCTURE_LINK: 'link',
    STRUCTURE_STORAGE: 'storage', STRUCTURE_TOWER: 'tower', STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_POWER_BANK: 'powerBank', STRUCTURE_POWER_SPAWN: 'powerSpawn', STRUCTURE_EXTRACTOR: 'extractor',
    STRUCTURE_LAB: 'lab', STRUCTURE_TERMINAL: 'terminal', STRUCTURE_CONTAINER: 'container',
    STRUCTURE_NUKER: 'nuker', STRUCTURE_FACTORY: 'factory', STRUCTURE_INVADER_CORE: 'invaderCore',
    EVENT_ATTACK: 'attack', EVENT_OBJECT_HIT: 'objectHit', EVENT_OBJECT_DESTROYED: 'objectDestroyed',
    EVENT_ACTION: 'action', EVENT_BUILD: 'build', EVENT_HEAL: 'heal', EVENT_POWER: 'power',
    EVENT_HARVEST: 'harvest', EVENT_UPGRADE_CONTROLLER: 'upgradeController', EVENT_TRANSFER: 'transfer',
    EVENT_RESERVE_CONTROLLER: 'reserveController', EVENT_ATTACK_CONTROLLER: 'attackController',
    EVENT_REPAIR: 'repair', EVENT_RANGED_ATTACK: 'rangedAttack', EVENT_RANGED_ATTACK_CONTROLLER: 'rangedAttackController',
    EVENT_RANGED_MASS_ATTACK: 'rangedMassAttack', EVENT_WITHDRAW: 'withdraw', EVENT_SPAWN_CREEP: 'spawnCreep',
    CREEP_SPAWN_TIME: 3, CREEP_LIFE_TIME: 1500, CREEP_CLAIM_LIFE_TIME: 600, CREEP_CORPSE_TIME: 5,
    ENERGY_REGEN_TIME: 300, ENERGY_DECAY: 0.01, REPAIR_POWER: 100, RANGED_ATTACK_POWER: 10,
    ATTACK_POWER: 30, HEAL_POWER: 12, RANGED_HEAL_POWER: 4, BUILD_POWER: 5, HARVEST_POWER: 2,
    UPGRADE_CONTROLLER_POWER: 1, DISMANTLE_POWER: 50, CARRY_CAPACITY: 50,
    BODYPART_COST: {move: 50, work: 100, carry: 50, attack: 80, ranged_attack: 150, heal: 250, claim: 600, tough: 10},
    PIXEL_COST: 10000, PIXEL_COOLDOWN: 604800000,
    BOOSTS: {},
    CONTROLLER_LEVELS: [0, 200, 4500, 9000, 13500, 18000, 22500, 27000, 31500],
    GCL_MULTIPLY: 1000000, CREEP_CPU_COST: 0.2,
    TOWER_POWER_ATTACK: 600, TOWER_POWER_HEAL: 400, TOWER_POWER_REPAIR: 800,
    TOWER_ENERGY_COST_ATTACK: 10, TOWER_ENERGY_COST_HEAL: 10, TOWER_ENERGY_COST_REPAIR: 10,
    TOWER_OPTIMAL_RANGE: 5, TOWER_FALLOFF_RANGE: 20, TOWER_FALLOFF: 0.75,
    SPAWN_ENERGY_CAPACITY: 300, SPAWN_RENEW_RATIO: 1.2,
    SOURCE_ENERGY_CAPACITY: 3000, SOURCE_ENERGY_NEUTRAL_CAPACITY: 1500, SOURCE_ENERGY_KEEPER_CAPACITY: 4000,
    WALL_HITS: 1, WALL_HITS_MAX: 300000000, RAMPART_HITS: 1,
    ROAD_HITS: 5000, CONTAINER_HITS: 250000, CONTAINER_DECAY: 100, CONTAINER_DECAY_TIME: 100,
    LINK_CAPACITY: 800, LINK_COOLDOWN: 1, LINK_LOSS_RATIO: 0.03,
    STORAGE_CAPACITY: 1000000, TERMINAL_CAPACITY: 300000, LAB_ENERGY_CAPACITY: 2000, LAB_MINERAL_CAPACITY: 3000,
    EXTRACTOR_COOLDOWN: 5, FACTORY_CAPACITY: 50000, FACTORY_COOLDOWN: 5,
    NUKER_ENERGY_CAPACITY: 100000, NUKER_GHODIUM_CAPACITY: 5000, NUKER_COOLDOWN: 100000, NUKE_DAMAGE: [10000000, 5000000],
    POWER_SPAWN_ENERGY_CAPACITY: 5000, POWER_SPAWN_POWER_CAPACITY: 5000, POWER_BANK_HITS: 2000000,
    INVADER_CORE_HITS: 2000000, INVADER_CORE_CREEP_SPAWN_TIME: 3600,
    MINERAL_REGEN_TIME: 50000, MINERAL_MIN_AMOUNT: 1500, MINERAL_MAX_AMOUNT: 70000,
    DEPOSIT_EXHAUST_MULTIPLY: 0.001, DEPOSIT_DECAY: 0.001,
    CREEP_ATTACK_RANGE: 1, CREEP_RANGED_ATTACK_RANGE: 3, CREEP_RANGED_HEAL_RANGE: 3, CREEP_HEAL_RANGE: 1,
    CREEP_UPGRADE_RANGE: 3, CREEP_BUILD_RANGE: 3, CREEP_REPAIR_RANGE: 3, CREEP_DISMANTLE_RANGE: 3,
    CREEP_HARVEST_RANGE: 1, CREEP_TRANSFER_RANGE: 1, CREEP_WITHDRAW_RANGE: 1, CREEP_CLAIM_RANGE: 1,
    CREEP_RESERVE_RANGE: 1, CREEP_EXTRACT_RANGE: 1,
    SAFE_MODE_DURATION: 20000, SAFE_MODE_COOLDOWN: 50000, SAFE_MODE_PERIOD: 20000,
    CONTROLLER_DECAY: 100, CONTROLLER_DECAY_WHEN_UNOWNED: 1,
    CONTROLLER_DOWNGRADE: [0, 10000, 20000, 30000, 40000, 50000, 60000, 70000, 80000],
    CONTROLLER_DOWNGRADE_RESTORE: 10000, CONTROLLER_DOWNGRADE_SAFEMODE_THRESHOLD: 5000,
    CONTROLLER_CLAIM_DOWNGRADE: 100, CONTROLLER_RESERVE: 1, CONTROLLER_RESERVE_MAX: 5000,
    CONTROLLER_MAX_UPGRADE_PER_TICK: 15, CONTROLLER_ATTACK_BLOCKED_UPGRADE: [0, 800, 400, 200, 100, 50, 25, 10, 5],
    CONSTRUCTION_COST: {spawn: 15000, extension: 3000, road: 100, wall: 10, rampart: 10, link: 5000, storage: 30000, tower: 5000, observer: 8000, powerSpawn: 100000, powerBank: 5000, lab: 50000, terminal: 100000, container: 5000, nuker: 100000, factory: 100000, extractor: 5000, constructedWall: 10},
    CONSTRUCTION_COST_ROAD_SWAMP_RATIO: 5,
    ORDER_SELL: 'sell', ORDER_BUY: 'buy',
    MARKET_FEE: 0.05, MARKET_MAX_ORDERS: 100, MARKET_MIN_PRICE: 0.01,
    LOOK_CREEPS: 'creep', LOOK_ENERGY: 'energy', LOOK_RESOURCES: 'resource', LOOK_SOURCES: 'source',
    LOOK_MINERALS: 'mineral', LOOK_STRUCTURES: 'structure', LOOK_FLAGS: 'flag', LOOK_CONSTRUCTION_SITES: 'constructionSite',
    LOOK_TERRAIN: 'terrain', LOOK_TOMBSTONES: 'tombstone', LOOK_POWER_CREEPS: 'powerCreep', LOOK_DEPOSITS: 'deposit', LOOK_RUINS: 'ruin',
};

function parseCoords(name) {
    if (typeof name !== 'string') return null;
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!m) return null;
    return {
        x: m[1] === 'E' ? parseInt(m[2], 10) : -parseInt(m[2], 10) - 1,
        y: m[3] === 'N' ? parseInt(m[4], 10) : -parseInt(m[4], 10) - 1,
    };
}
function realLinearDistance(a, b) {
    const A = parseCoords(a);
    const B = parseCoords(b);
    if (!A || !B) return 99;
    return Math.max(Math.abs(A.x - B.x), Math.abs(A.y - B.y));
}
function isHostilePlayer(owner) {
    if (!owner) return false;
    if (owner === 'Invader' || owner === 'Source Keeper') return false;
    if (owner === 'me') return false;
    if (owner === 'friend1') return false;
    return true;
}
function expectedBand(intelTarget, origin, exclude) {
    const skip = Object.create(null);
    if (typeof exclude === 'string') skip[exclude] = true;
    else if (Array.isArray(exclude)) exclude.forEach(function (r) { skip[r] = true; });
    let near = false;
    let border = false;
    for (const roomName in intelTarget) {
        if (roomName === origin || skip[roomName]) continue;
        const intel = intelTarget[roomName];
        if (!isHostilePlayer(intel && intel.owner)) continue;
        const d = realLinearDistance(origin, roomName);
        if (d <= 5) near = true;
        if (d === 1) border = true;
    }
    if (border) return 2;
    if (near) return 1;
    return 0;
}

const ORIGIN = 'W10N10';
const HOSTILES = ['HostileA', 'HostileB', 'HostileC', 'HostileD', 'HostileE'];
const modulePath = path.join(__dirname, '..', 'default', 'modules', 'module.rampartThreat.js');

function buildWorld(opts) {
    const o = opts || {};
    const intelTarget = {};
    const byOwner = {};
    function addRoom(owner, roomName) {
        const intel = {owner: owner, threatLevel: 0, hostilePower: 0};
        intelTarget[roomName] = intel;
        if (!byOwner[owner]) byOwner[owner] = {};
        byOwner[owner][roomName] = intel;
        return intel;
    }
    intelTarget[ORIGIN] = {owner: 'me', threatLevel: 0, hostilePower: 0};
    byOwner.me = {};
    byOwner.me[ORIGIN] = intelTarget[ORIGIN];
    HOSTILES.forEach(function (owner, oi) {
        for (let i = 0; i < 100; i++) {
            addRoom(owner, 'W' + (60 + i) + 'N' + (60 + oi));
        }
    });
    addRoom('Invader', 'W11N11');
    addRoom('friend1', 'W11N10');
    if (o.nearRoom) addRoom('HostileA', o.nearRoom);
    if (o.borderRoom) addRoom('HostileB', o.borderRoom);
    if (o.friendlyNearRoom) addRoom('friend1', o.friendlyNearRoom);
    for (let i = 0; Object.keys(intelTarget).length < 3000; i++) {
        const roomName = 'W' + (100 + i) + 'N' + (1 + (i % 50));
        if (!intelTarget[roomName]) {
            intelTarget[roomName] = {owner: 'Invader', threatLevel: 0, hostilePower: 0};
        }
    }
    check(Object.keys(intelTarget).length >= 3000, 'fixture has 3000 INTEL rooms');
    const counters = {gets: 0, ownKeys: 0, index: 0};
    const intelProxy = new Proxy(intelTarget, {
        get(target, prop) {
            counters.gets++;
            return target[prop];
        },
        ownKeys(target) {
            counters.ownKeys++;
            return Reflect.ownKeys(target);
        },
    });
    const calls = [];
    const sandbox = Object.assign({}, CONSTANTS, {
        console: console,
        Game: {
            time: 1000,
            map: {
                getRoomLinearDistance(a, b) {
                    calls.push(b);
                    return realLinearDistance(a, b);
                },
            },
            rooms: {}, creeps: {}, spawns: {}, powerCreeps: {},
            gcl: {progress: 0},
            cpu: {getUsed: function () { return 1; }, limit: 20, bucket: 9000, tickLimit: 500},
            shard: {name: 'shard3'},
        },
        Memory: {},
        INTEL: intelProxy,
        MY_USERNAME: 'me',
        FRIENDLIES: ['friend1'],
        getIntelIndexes: function () { counters.index++; return {byOwner: byOwner}; },
        require: function (name) {
            if (name === 'module.threatDecay') return {readThreat: function (intel) { return (intel && intel.threatLevel) || 0; }};
            throw new Error('unexpected require: ' + name);
        },
        RoomPosition: function RoomPosition() {},
        PathFinder: {},
        RawMemory: {},
        module: {exports: {}},
        exports: {},
    });
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    const code = fs.readFileSync(modulePath, 'utf8');
    vm.runInContext(code, sandbox, {filename: modulePath});
    return {exports: sandbox.module.exports, calls: calls, counters: counters, intelTarget: intelTarget, byOwner: byOwner};
}

function ownedRoom() {
    return {name: ORIGIN, controller: {my: true, level: 8}};
}
function reset(world) {
    world.calls.length = 0;
    world.counters.gets = 0;
    world.counters.ownKeys = 0;
    world.counters.index = 0;
}

(function () {
    const world = buildWorld({});
    reset(world);
    const band = world.exports.rampartThreatLevelExcluding(ownedRoom(), null, 1000);
    eq(band, expectedBand(world.intelTarget, ORIGIN, null), 'far-only band matches filtered full walk');
    eq(band, 0, 'far-only band is peaceful');
    check(world.calls.length <= 5, 'far-only: linearDistance only for bounding-box candidates (got ' + world.calls.length + ')');
    eq(world.counters.ownKeys, 0, 'far-only: INTEL is not enumerated');
    check(world.counters.index >= 1, 'far-only: the player-owner index is consulted');
    check(world.counters.gets <= 2, 'far-only: INTEL only read for origin (got ' + world.counters.gets + ')');
})();

(function () {
    const world = buildWorld({nearRoom: 'W13N10'});
    reset(world);
    const band = world.exports.rampartThreatLevelExcluding(ownedRoom(), null, 1000);
    eq(band, expectedBand(world.intelTarget, ORIGIN, null), 'near band matches filtered full walk');
    eq(band, 1, 'near band is 1');
    check(world.calls.length <= 5, 'near: linearDistance calls are bounded (got ' + world.calls.length + ')');
    check(world.calls.indexOf('W13N10') !== -1, 'near: API called for the near candidate');
    eq(world.counters.ownKeys, 0, 'near: INTEL is not enumerated');
})();

(function () {
    const world = buildWorld({borderRoom: 'W10N11'});
    reset(world);
    const band = world.exports.rampartThreatLevelExcluding(ownedRoom(), null, 1000);
    eq(band, expectedBand(world.intelTarget, ORIGIN, null), 'border band matches filtered full walk');
    eq(band, 2, 'border band is frontline');
    check(world.calls.length <= 5, 'border: linearDistance calls are bounded (got ' + world.calls.length + ')');
})();

(function () {
    const world = buildWorld({nearRoom: 'W13N10'});
    reset(world);
    const band = world.exports.rampartThreatLevelExcluding(ownedRoom(), ['W13N10'], 1000);
    eq(band, expectedBand(world.intelTarget, ORIGIN, ['W13N10']), 'excluded band matches filtered full walk');
    eq(band, 0, 'excluded near room does not lift band');
    check(world.calls.indexOf('W13N10') === -1, 'excluded room is not API-checked');
})();

(function () {
    const world = buildWorld({borderRoom: 'W10N11'});
    const room = ownedRoom();
    reset(world);
    const band = world.exports.refreshRampartThreat(room, 1000);
    eq(band, 2, 'refreshRampartThreat border band is frontline');
    check(world.calls.length <= 5, 'refresh: linearDistance calls are bounded (got ' + world.calls.length + ')');
    eq(world.counters.ownKeys, 0, 'refresh: INTEL is not enumerated');
})();

(function () {
    const world = buildWorld({friendlyNearRoom: 'W12N10'});
    reset(world);
    const band = world.exports.rampartThreatLevelExcluding(ownedRoom(), null, 1000);
    eq(band, expectedBand(world.intelTarget, ORIGIN, null), 'friendly-near band matches filtered full walk');
    eq(band, 0, 'friendly near room does not lift band');
    check(world.calls.length <= 5, 'friendly-near: linearDistance calls are bounded (got ' + world.calls.length + ')');
})();

if (failed) {
    console.error(failed + ' FAILURES');
    process.exit(1);
}
console.log('ALL PASS');
