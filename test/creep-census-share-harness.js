/*
 * World.allCreeps is filled in the existing Game.creeps walk. Count rebuilds,
 * haulBalanceFor, upgrader WORK, SK attackers, and role/hauler indexes reuse
 * that array so they do not pay another special-object enumeration. Outputs
 * match a fresh Game.creeps walk. Order matches for-in.
 * Run: node test/creep-census-share-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'module.bodyGenerator') {
        return function BodyGenerator() {
            this.generateBody = function () { return {body: []}; };
        };
    }
    if (id === 'hcCombatAdapt') {
        return {
            launchPull: function () { return 0; },
            decayLevel: function (level) { return {level: level}; },
        };
    }
    if (id === 'tools.profiler') {
        return {registerObject() {}, registerFN: (fn) => fn, registerClass() {}};
    }
    return origRequire.apply(this, arguments);
};

require('./screeps-resolve');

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
global.WORK = 'work';
global.MOVE = 'move';
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.CLAIM = 'claim';
global.RANGED_ATTACK = 'ranged_attack';
global.CARRY_CAPACITY = 50;
global.CREEP_LIFE_TIME = 1500;
global.CREEP_CLAIM_LIFE_TIME = 600;
global.RESOURCE_ENERGY = 'energy';
global.ENERGY_REGEN_TIME = 300;
global.SOURCE_ENERGY_CAPACITY = 3000;
global.CONTAINER_CAPACITY = 2000;
global.BODYPART_COST = {
    move: 50, work: 100, carry: 50, claim: 600,
    attack: 80, ranged_attack: 150, heal: 250,
};
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_EXTRACTOR = 'extractor';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_NUKER = 'nuker';
global.MY_ROOMS = [];
global.INTEL = {};
global.Memory = {targetRooms: {}};
global.log = {d() {}, e() {}, w() {}, a() {}};
global.CREEP_QUEUES = {};
global.ROOM_REMOTE_TARGETS = {};
global.CACHE = {ROUTE_CACHE: {}, PATH_CACHE: {}};
global._ = {
    some: function (list, fn) {
        if (!list) return false;
        for (let i = 0; i < list.length; i++) if (fn(list[i])) return true;
        return false;
    },
};
global.Game = {
    time: 1,
    creeps: {},
    rooms: {},
    map: {getRoomLinearDistance: function () { return 1; }, describeExits: function () { return {}; }},
    cpu: {getUsed: function () { return 0; }, bucket: 10000},
    getObjectById: function () { return null; },
};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const MEMS = require(path.join(ROOT, 'test/fixtures/creeps-memory-20261120.json'));

function hash(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return h >>> 0;
}

function buildCreeps() {
    const creeps = {};
    const byId = {};
    for (const name in MEMS) {
        const mem = JSON.parse(JSON.stringify(MEMS[name]));
        const h = hash(name);
        const atDest = mem.destination && (h % 3 !== 0);
        const roomName = atDest ? mem.destination : (mem.colony || 'E1N1');
        const spawning = h % 29 === 0;
        const body = [];
        const carryN = 1 + (h % 8);
        for (let i = 0; i < carryN; i++) body.push({type: 'carry'});
        for (let i = 0; i < 2; i++) body.push({type: 'work'});
        for (let i = 0; i < 4; i++) body.push({type: 'move'});
        const creep = {
            name: name,
            id: 'id' + name,
            my: true,
            spawning: spawning,
            memory: mem,
            body: body,
            pos: {roomName: roomName},
            room: {name: roomName},
            ticksToLive: spawning ? undefined : 1 + (h % 1500),
            getActiveBodyparts: function (part) {
                let n = 0;
                for (let i = 0; i < body.length; i++) if (body[i].type === part) n++;
                return n;
            },
        };
        creeps[name] = creep;
        byId[creep.id] = creep;
    }
    return {creeps, byId};
}

function instrument(creeps) {
    let walks = 0;
    const bag = new Proxy(creeps, {
        ownKeys: function (target) {
            walks++;
            return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor: function (target, prop) {
            return Object.getOwnPropertyDescriptor(target, prop);
        },
    });
    return {
        bag: bag,
        walks: function () { return walks; },
        reset: function () { walks = 0; },
    };
}

function fillCensus(creeps) {
    const all = [];
    for (const name in creeps) all.push(creeps[name]);
    return all;
}

function namesFromForIn(creeps) {
    const names = [];
    for (const name in creeps) names.push(name);
    return names;
}

function naiveHaul(roomName, creeps) {
    const out = {need: 0, have: 0};
    for (const name in creeps) {
        const creep = creeps[name];
        const mem = creep && creep.memory;
        if (!mem) continue;
        if (mem.role === 'remoteHarvester' && mem.destination === roomName && mem.other) {
            if (mem.other.haulingRequired > 0) out.need += mem.other.haulingRequired;
        } else if (mem.role === 'remoteHauler' && mem.other && mem.other.remoteRoom === roomName) {
            let parts = 0;
            const body = creep.body;
            if (body && body.length) {
                for (let i = 0; i < body.length; i++) {
                    if (body[i] && body[i].type === 'carry') parts++;
                }
            }
            out.have += parts * 50;
        }
    }
    return out;
}

function naiveUpgraderWork(roomName, creeps) {
    let n = 0;
    for (const name in creeps) {
        const c = creeps[name];
        if (!c || c.spawning || !c.pos) continue;
        const mem = c.memory;
        if (!mem || mem.role !== 'upgrader') continue;
        if (c.pos.roomName !== roomName) continue;
        n += c.getActiveBodyparts('work');
    }
    return n;
}

function naiveSk(remoteName, creeps) {
    let live = false;
    for (const name in creeps) {
        const creep = creeps[name];
        if (!creep.my || creep.memory.role !== 'SKAttacker') continue;
        if (creep.memory.recycling) continue;
        const dest = creep.memory.destination || creep.room.name;
        if (dest === remoteName) live = true;
    }
    return live;
}

function naiveHaulersBySource(creeps) {
    const map = {};
    for (const name in creeps) {
        const c = creeps[name];
        if (c.my && !c.memory.recycling && c.memory.role === 'remoteHauler'
            && c.memory.other && c.memory.other.source) {
            const sid = c.memory.other.source;
            if (!map[sid]) map[sid] = [];
            map[sid].push(c.name);
        }
    }
    for (const sid in map) map[sid].sort();
    return map;
}

function naiveRoleDest(dest, role, creeps) {
    let n = 0;
    for (const name in creeps) {
        const c = creeps[name];
        if (!c.my) continue;
        const r = c.memory.oldRole || c.memory.role;
        if (role && r !== role) continue;
        if (dest && c.memory.destination !== dest) continue;
        if (c.memory.misc && c.memory.misc.sealed) continue;
        if (c.memory.initialFormUp) continue;
        n++;
    }
    return n;
}

function haulerMapNames(map) {
    const out = {};
    for (const sid in map) {
        out[sid] = (map[sid] || []).map((c) => c.name).sort();
    }
    return out;
}

const world = buildCreeps();
const counted = instrument(world.creeps);

global.Game = {
    time: 1000,
    creeps: counted.bag,
    rooms: {},
    map: {getRoomLinearDistance: function () { return 1; }},
    cpu: {getUsed: function () { return 0; }},
    getObjectById: function (id) { return world.byId[id] || null; },
};

const spawnCounts = require(path.join(ROOT, 'default/modules/spawning/spawnCounts.js'));
const et = require(path.join(ROOT, 'default/modules/module.energyTracker.js'));
const bodyHelpers = require(path.join(ROOT, 'default/modules/bodies/bodyHelpers.js'));
const remoteMining = require(path.join(ROOT, 'default/modules/spawning/remoteMining.js'));

function pickRemoteRoom(creeps) {
    for (const name in creeps) {
        const mem = creeps[name].memory;
        if (mem.role === 'remoteHauler' && mem.other && mem.other.remoteRoom) return mem.other.remoteRoom;
        if (mem.role === 'remoteHarvester' && mem.destination) return mem.destination;
    }
    return 'E45S21';
}

function pickUpgraderRoom(creeps) {
    for (const name in creeps) {
        const c = creeps[name];
        if (c.memory.role === 'upgrader' && c.pos) return c.pos.roomName;
    }
    return 'E1N1';
}

function pickSkRoom(creeps) {
    for (const name in creeps) {
        const c = creeps[name];
        if (c.memory.role === 'SKAttacker') return c.memory.destination || c.room.name;
    }
    return 'E45S21';
}

function pickDestRole(creeps) {
    for (const name in creeps) {
        const mem = creeps[name].memory;
        if (mem.destination && mem.role) return {dest: mem.destination, role: mem.role};
    }
    return {dest: 'E9N9', role: 'longbow'};
}

const remoteRoom = pickRemoteRoom(world.creeps);
const upgRoom = pickUpgraderRoom(world.creeps);
const skRoom = pickSkRoom(world.creeps);
const destRole = pickDestRole(world.creeps);

function runConsumers() {
    spawnCounts.invalidateCreepCountCache();
    spawnCounts.primeCreepCounts();
    const cache = spawnCounts._cacheForTest();
    const counts = {};
    for (const k of Object.keys(cache.counts).sort()) {
        const e = cache.counts[k];
        counts[k] = [e.count, e.minTTL, e.bodyLen, e.minTTLAtDest, e.bodyLenAtDest];
    }
    const eachNames = [];
    spawnCounts.eachGameCreep((name) => eachNames.push(name));
    const liveNames = [];
    bodyHelpers.eachLiveCreep((c) => liveNames.push(c && c.name));
    return {
        counts: JSON.stringify(counts),
        haul: remoteMining.haulBalanceFor(remoteRoom),
        upg: et.upgraderWorkIn(upgRoom),
        sk: remoteMining.hasLiveSkAttacker(skRoom),
        roleN: bodyHelpers.countRoleForDestination(destRole.dest, destRole.role),
        haulers: JSON.stringify(haulerMapNames(bodyHelpers.getHaulersBySource())),
        eachNames: eachNames.join(','),
        liveNames: liveNames.join(','),
    };
}

const rawNames = namesFromForIn(world.creeps).join(',');
const naiveHaulOut = naiveHaul(remoteRoom, world.creeps);
const naiveUpg = naiveUpgraderWork(upgRoom, world.creeps);
const naiveSkOut = naiveSk(skRoom, world.creeps);
const naiveHaulers = JSON.stringify(naiveHaulersBySource(world.creeps));
const naiveRoleN = naiveRoleDest(destRole.dest, destRole.role, world.creeps);

global.world = undefined;
Game.time = 2000;
counted.reset();
const without = runConsumers();
const walksWithout = counted.walks();

assert(without.eachNames === rawNames, 'eachGameCreep without census matches for-in order');
assert(without.liveNames === rawNames, 'eachLiveCreep without census matches for-in order');
assert(without.haul.need === naiveHaulOut.need && without.haul.have === naiveHaulOut.have,
    'haulBalanceFor without census matches naive, got ' + JSON.stringify(without.haul));
assert(without.upg === naiveUpg, 'upgraderWorkIn without census matches naive, got ' + without.upg);
assert(without.sk === naiveSkOut, 'hasLiveSkAttacker without census matches naive');
assert(without.haulers === naiveHaulers, 'getHaulersBySource without census matches naive');
assert(without.roleN === naiveRoleN, 'countRoleForDestination without census matches naive, got ' + without.roleN);
assert(walksWithout >= 4, 'Game.creeps is enumerated at least once per consumer without census (got ' + walksWithout + ')');

Game.time = 2001;
counted.reset();
const allCreeps = fillCensus(counted.bag);
const censusFillWalks = counted.walks();
global.world = {allCreeps: allCreeps};
counted.reset();
const withCensus = runConsumers();
const walksWith = counted.walks();

assert(withCensus.counts === without.counts, 'spawnCounts with census match Game.creeps rebuild');
assert(withCensus.eachNames === without.eachNames, 'eachGameCreep order matches for-in via allCreeps');
assert(withCensus.liveNames === without.liveNames, 'eachLiveCreep order matches for-in via allCreeps');
assert(withCensus.haul.need === without.haul.need && withCensus.haul.have === without.haul.have,
    'haulBalanceFor with census matches without');
assert(withCensus.upg === without.upg, 'upgraderWorkIn with census matches without');
assert(withCensus.sk === without.sk, 'hasLiveSkAttacker with census matches without');
assert(withCensus.haulers === without.haulers, 'getHaulersBySource with census matches without');
assert(withCensus.roleN === without.roleN, 'countRoleForDestination with census matches without');
assert(censusFillWalks === 1, 'filling allCreeps walks Game.creeps once (got ' + censusFillWalks + ')');
assert(walksWith === 0, 'consumers do not enumerate Game.creeps when allCreeps is set (got ' + walksWith + ')');
assert(walksWith < walksWithout, 'census path enumerates Game.creeps fewer times (' + walksWith + ' < ' + walksWithout + ')');

if (failed) {
    console.error('creep-census-share-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('creep-census-share-harness: PASS (walks ' + walksWithout + ' -> ' + walksWith + ' after 1 census fill)');
process.exit(0);
