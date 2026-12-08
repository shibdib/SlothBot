/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Shared body-generation helpers, per-tick caches, and route/hauler utilities.
 */

const {findRoute} = require('pathRoute');
const {getMiningRouteRooms} = require('remoteMining');

let _cacheTick = -1;
let _roadsBuiltCache = {};
let _haulersBySource = {};
let _haulersScanned = false;
let _siegeDuoCache = {};
let _roleDestCache = {};
let _recoveryCache = {};
let _starvedCache = {};
let _ownedExitRoadCache = {};

function ensureTickCaches() {
    if (_cacheTick === Game.time) return;
    _cacheTick = Game.time;
    _roadsBuiltCache = {};
    _haulersBySource = {};
    _haulersScanned = false;
    _siegeDuoCache = {};
    _roleDestCache = {};
    _recoveryCache = {};
    _starvedCache = {};
    _ownedExitRoadCache = {};
}

function eachLiveCreep(fn) {
    const list = typeof global !== 'undefined' && global.world && global.world.allCreeps;
    if (list) {
        for (let i = 0; i < list.length; i++) fn(list[i]);
        return;
    }
    if (typeof Game === 'undefined' || !Game.creeps) return;
    for (const name in Game.creeps) fn(Game.creeps[name]);
}

function colonyRoadsBuilt(roomName) {
    ensureTickCaches();
    if (!Object.prototype.hasOwnProperty.call(_roadsBuiltCache, roomName)) {
        // C2: owned rooms use plan.layers.roads.extra.complete (via getRoadsBuiltFlag).
        // Remotes still resolve through INTEL inside getRoadsBuiltFlag.
        try {
            _roadsBuiltCache[roomName] = !!require('planUtils').getRoadsBuiltFlag(roomName);
        } catch (e) {
            _roadsBuiltCache[roomName] = !!(INTEL[roomName] && INTEL[roomName].roadsBuilt);
        }
    }
    return _roadsBuiltCache[roomName];
}

// Half-MOVE only after the owned room is allowed to place roads. Adjacent
// mining routes omit the colony, so a paved remote used to count as roaded
// while the bunker was still plains.
function ownedColonyAllowsHalfMove(colonyName) {
    const room = Game.rooms[colonyName];
    if (!room) return false;
    try {
        const roads = require('planGeomRoads');
        if (roads.isOwnedRoomRoadEligible(room)) return true;
        if (!roads.isOwnedHaulSpineEligible(room)) return false;
        return !!require('planUtils').getRoadsBuiltFlag(room);
    } catch (e) {
        const roadLevel = typeof ROAD_LEVEL !== 'undefined' ? ROAD_LEVEL : 4;
        return !!(room.storage
            && room.spawns && room.spawns.length
            && room.controller && room.controller.my
            && (room.controller.level || room.level || 0) >= roadLevel);
    }
}

function isSkRoom(roomName) {
    return !!(INTEL[roomName] && INTEL[roomName].sk)
        || (global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(roomName));
}

function stableCreepInfoKey(creepInfo) {
    if (!creepInfo) return '';
    const other = creepInfo.other || {};
    const misc = creepInfo.misc || {};
    return [
        creepInfo.destination || '',
        creepInfo.operation || '',
        creepInfo.assignment || other.assignment || '',
        other.source || '',
        other.remoteRoom || '',
        other.distanceToHub || '',
        other.haulUrgent ? 'urgent' : '',
        Math.round(other.harvestRate || 0),
        Math.round(other.harvestAmount || 0),
        other.haulSlot != null ? other.haulSlot : '',
        other.power || '',
        misc.waitFor || '',
        (misc.boosts || []).slice().sort().join('+'),
        misc.press || '',
        creepInfo.military ? 'mil' : '',
    ].join('|');
}

function maxBodyNonMoveParts(halfMove, moveFactor = 1) {
    const factor = (moveFactor && moveFactor > 1) ? moveFactor : (halfMove ? 2 : 1);
    return Math.floor(50 * factor / (factor + 1));
}

const CRITICAL_BUILD_STRUCTURE_TYPES = [
    STRUCTURE_SPAWN, STRUCTURE_EXTENSION, STRUCTURE_STORAGE,
    STRUCTURE_LINK, STRUCTURE_TERMINAL, STRUCTURE_TOWER, STRUCTURE_LAB,
    STRUCTURE_FACTORY, STRUCTURE_POWER_SPAWN,
];

function roomHasCriticalBuildSites(room) {
    if (!room || !room.constructionSites || !room.constructionSites.length) return false;
    return _.some(room.constructionSites, s => CRITICAL_BUILD_STRUCTURE_TYPES.includes(s.structureType));
}

function isCriticalBuildStructureType(structureType) {
    return !!structureType && CRITICAL_BUILD_STRUCTURE_TYPES.includes(structureType);
}

function liveControllerLink(room) {
    if (!room) return null;
    // Upgraders used to re-walk room.links once per body. Keep the same
    // result, but memoize the pad lookup on the room for this tick.
    if (room._upgraderLinkTick === Game.time && Object.prototype.hasOwnProperty.call(room, '_upgraderLink')) {
        return room._upgraderLink;
    }
    let link = null;
    const remembered = room.memory && Game.getObjectById(room.memory.controllerLink);
    if (remembered && remembered.structureType === STRUCTURE_LINK) {
        link = remembered;
    } else {
        // Memory is cleared when linkController rejects a hub-dual or inactive
        // candidate. A link still in upgrade range is a live pad — do not treat
        // that as missing or 0-MOVE upgraders suicide after a few praise ticks.
        const ctrl = room.controller;
        const links = room.links;
        if (ctrl && links && links.length) {
            let bestRange = 4;
            for (let i = 0; i < links.length; i++) {
                const l = links[i];
                if (!l || l.structureType !== STRUCTURE_LINK) continue;
                if (l.isActive && !l.isActive()) continue;
                const range = l.pos.getRangeTo(ctrl);
                if (range <= 3 && range < bestRange) {
                    bestRange = range;
                    link = l;
                }
            }
        }
    }
    room._upgraderLinkTick = Game.time;
    room._upgraderLink = link;
    return link;
}

function liveControllerContainer(room) {
    return (global.resolveControllerContainer && global.resolveControllerContainer(room)) || null;
}

/** RCL2+ runs a parked upgrader on a controller container and/or link. */
function roomExpectsUpgradePad(room) {
    if (!room) return false;
    if (room._upgraderExpectsPadTick === Game.time
        && Object.prototype.hasOwnProperty.call(room, '_upgraderExpectsPad')) {
        return room._upgraderExpectsPad;
    }
    const rcl = (room.controller && room.controller.level) || 0;
    room._upgraderExpectsPadTick = Game.time;
    room._upgraderExpectsPad = rcl >= 2;
    return room._upgraderExpectsPad;
}

function roomHasUpgradePad(room) {
    return !!(liveControllerLink(room) || liveControllerContainer(room));
}

function roomMissingUpgradePad(room) {
    // A bootstrapping room has nobody to park on a pad. The missing pad used
    // to make the 5k controller container "critical" at RCL2 (E43S9).
    if (roomBootstrapping(room)) return false;
    return roomExpectsUpgradePad(room) && !roomHasUpgradePad(room);
}

/*
 * Bootstrap: one rule for a fresh claim, or a pre-storage room that lost its
 * workforce. Until the room has its own spawn and enough local WORK to drain
 * its sources, it only spends on what makes more workforce: spawn,
 * extensions, towers and the spawn seal. Containers, roads, links, labs and
 * remotes wait. Gated in four places: site placement (planSiteBudget
 * tryPlace), builder site pick (prototype.creep collectConstructionBuckets),
 * drone builder flags (role.drone droneRoomFlags) and remote claims
 * (spawnRemote remoteCreepQueue / remoteMining colonyRemoteHardBlocked).
 * E43S9 (shardX, Nov 2026) sat at RCL2 with two 1-WORK drones, three
 * container sites (one 529/5000 at the controller), three paper remotes and
 * a spawn at 92 energy that could not form a replacement.
 */
// Full drain of one 3000/300 source at HARVEST_POWER 2.
const BOOTSTRAP_WORK_PER_SOURCE = 5;
// RCL4+ has storage. Recovery there is roomNeedsSpawnReboot's job.
const BOOTSTRAP_MAX_LEVEL = 3;
const BOOTSTRAP_BUILD_TYPES = new Set(['spawn', 'extension', 'tower', 'rampart', 'constructedWall']);
let _bootstrapTick = -1;
let _bootstrapCache = {};

function roomLocalWorkParts(room) {
    let work = 0;
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.military) continue;
        work += c.getActiveBodyparts ? c.getActiveBodyparts(WORK) : 0;
    }
    return work;
}

/**
 * True while an owned RCL1-3 room has no spawn, or too little local WORK to
 * drain its sources. Enters at half the drain line and leaves at the full
 * line (room.memory.bootstrap) so drones aging out do not flip the gate.
 */
function roomBootstrapping(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (_bootstrapTick !== Game.time) {
        _bootstrapTick = Game.time;
        _bootstrapCache = {};
    }
    const hit = _bootstrapCache[room.name];
    if (hit !== undefined) return hit;
    let active = false;
    const level = room.controller.level || 0;
    const ownStorage = room.storage && room.storage.my;
    if (level <= BOOTSTRAP_MAX_LEVEL && !ownStorage) {
        const spawns = (room.spawns || []).length;
        const sources = Math.max(1, (room.sources || []).length);
        const needWork = sources * BOOTSTRAP_WORK_PER_SOURCE;
        const work = roomLocalWorkParts(room);
        const mem = room.memory || {};
        if (!spawns) active = true;
        else if (mem.bootstrap) active = work < needWork;
        else active = work < needWork / 2;
    }
    if (room.memory) {
        if (active && !room.memory.bootstrap) room.memory.bootstrap = Game.time;
        else if (!active && room.memory.bootstrap) delete room.memory.bootstrap;
    }
    _bootstrapCache[room.name] = active;
    return active;
}

/** Site types a bootstrapping room neither places nor builds. */
// Support drones walk to another room (claim pioneers, rebuild, builders).
// They must arrive as a real body with most of a life left: E43S9 got
// 350-energy drones from economy-trimmed bodies. Origins need RCL 4 capacity
// and SUPPORT_MIN_USEFUL_LIFE after ~1 tile/tick across each route room.
const SUPPORT_DRONE_MIN_ENERGY = 1300;
const SUPPORT_MIN_USEFUL_LIFE = 600;
const SUPPORT_TICKS_PER_ROOM = 50;

function isSupportDrone(creepInfo, room) {
    return !!(creepInfo && creepInfo.role === 'drone' && creepInfo.destination
        && room && creepInfo.destination !== room.name);
}

function supportArrivalLife(routeRooms) {
    return CREEP_LIFE_TIME - routeRooms * SUPPORT_TICKS_PER_ROOM;
}

function supportOriginOk(room, routeRooms) {
    if (!room || (room.energyCapacityAvailable || 0) < SUPPORT_DRONE_MIN_ENERGY) return false;
    return Number.isFinite(routeRooms) && supportArrivalLife(routeRooms) >= SUPPORT_MIN_USEFUL_LIFE;
}

function bootstrapDefersStructure(room, structureType) {
    if (!structureType || BOOTSTRAP_BUILD_TYPES.has(structureType)) return false;
    return roomBootstrapping(room);
}

function isSourcePadConstructionSite(room, site) {
    if (!room || !site || site.structureType !== STRUCTURE_CONTAINER) return false;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        if (site.pos && site.pos.isNearTo(sources[i])) return true;
    }
    return false;
}

/** Drones skip source pads at RCL2 and while this RCL's extensions are still incomplete. */
function droneDefersSourcePadSites(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (room.controller.level < 3) return true;
    return getOwnedExtensionDeficit(room) > 0;
}

/** Built + sited extensions still short of this RCL's cap. */
function getOwnedExtensionDeficit(room) {
    if (!room || !room.controller) return 0;
    const table = typeof CONTROLLER_STRUCTURES !== 'undefined' ? CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION] : null;
    const need = table ? (table[room.controller.level] || 0) : 0;
    if (!need) return 0;
    let have = (room.extensions || []).length;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === STRUCTURE_EXTENSION) have++;
    }
    return Math.max(0, need - have);
}

/**
 * RCL3 just unlocked 5 more extensions and the first tower. Starve extra
 * upgraders until those are built so drones dump harvest into the sites.
 * Sites do not count — energy must land in completed structures.
 */
function roomNeedsRcl3StructureDump(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (room.controller.level !== 3) return false;
    const extTable = typeof CONTROLLER_STRUCTURES !== 'undefined'
        ? CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION] : null;
    const extNeed = extTable ? (extTable[3] || 10) : 10;
    if ((room.extensions || []).length < extNeed) return true;
    const towerTable = typeof CONTROLLER_STRUCTURES !== 'undefined'
        ? CONTROLLER_STRUCTURES[STRUCTURE_TOWER] : null;
    const towerNeed = towerTable ? (towerTable[3] || 1) : 1;
    return (room.towers || []).length < towerNeed;
}

function ownedSpawnCount(room) {
    if (!room) return 1;
    if (global.roomMySpawns) {
        const mine = global.roomMySpawns(room);
        if (mine && mine.length) return mine.length;
    }
    const spawns = room.spawns || [];
    let n = 0;
    for (let i = 0; i < spawns.length; i++) {
        try {
            if (spawns[i] && spawns[i].my) n++;
        } catch (e) {
            // ignore broken spawn objects
        }
    }
    return Math.max(1, n);
}

function creepRoleInRoom(room, role) {
    const creeps = room && room.myCreeps;
    if (!creeps || !creeps.length) return false;
    for (let i = 0; i < creeps.length; i++) {
        const mem = creeps[i] && creeps[i].memory;
        if (mem && mem.role === role) return true;
    }
    return false;
}

function countRoleInRoom(room, role) {
    const creeps = room && room.myCreeps;
    if (!creeps || !creeps.length) return 0;
    let n = 0;
    for (let i = 0; i < creeps.length; i++) {
        const mem = creeps[i] && creeps[i].memory;
        if (mem && mem.role === role) n++;
    }
    return n;
}

const RECOVERY_SPAWN_ROLES = {
    drone: true,
    stationaryHarvester: true,
    hauler: true,
    shuttle: true,
    defender: true,
};

function isRecoverySpawnRole(role) {
    return !!(role && RECOVERY_SPAWN_ROLES[role]);
}

function countRecoveryEconomyCreeps(room) {
    const creeps = room && room.myCreeps;
    if (!creeps || !creeps.length) return 0;
    let n = 0;
    for (let i = 0; i < creeps.length; i++) {
        const role = creeps[i] && creeps[i].memory && creeps[i].memory.role;
        if (role === 'drone' || role === 'stationaryHarvester' || role === 'hauler' || role === 'shuttle') n++;
    }
    return n;
}

/** Skeleton harvest+haul count a collapsed room rebuilds before extras resume. */
function recoveryEconomyTarget(room) {
    const sources = (room && room.sources && room.sources.length) || 0;
    const harvest = (sources && room.level >= 2) ? sources : 1;
    return harvest + 2;
}

// One spawn load per trip. A 3C reboot hauler (150) cannot refill an RCL8 bank.
const REFILL_CARRY_ENERGY = 300;
// Extension bank. Bodies shrink to this before they shrink to the 300 reboot.
const STARVE_BODY_FLOOR = 550;
// Fee energy left in the terminal when the bank has to spend below the buffer.
const TERMINAL_FEE_RESERVE = 1000;
// Storage dust is not a warehouse. Below this, terminal energy is the pile.
const STORAGE_EMPTY_ENERGY = 1000;
// Head stayed unaffordable this long, and the bank did not rise: shrink it.
const SPAWN_STALL_TICKS = 10;

function energyStoreKey() {
    return typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
}

function structureEnergy(structure) {
    const store = structure && structure.store;
    if (!store) return 0;
    return store[energyStoreKey()] || 0;
}

function creepCarryEnergy(creep) {
    if (!creep || creep.spawning) return 0;
    const body = creep.body;
    if (!body || !body.length) return 0;
    const carry = typeof CARRY !== 'undefined' ? CARRY : 'carry';
    const packet = typeof CARRY_CAPACITY === 'number' ? CARRY_CAPACITY : 50;
    let n = 0;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part || part.hits === 0 || part.type !== carry) continue;
        n++;
    }
    return n * packet;
}

/**
 * Local hauler or shuttle that can put a spawn load into extensions.
 * A 300-energy 3C body keeps the working set from looking staffed.
 */
function roomHasRefillHauler(room) {
    const creeps = room && room.myCreeps;
    if (!creeps || !creeps.length) return false;
    if (typeof Game !== 'undefined' && room._refillTick === Game.time && room._refillHauler != null) {
        return !!room._refillHauler;
    }
    let found = false;
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (!creep || creep.spawning || !creep.memory) continue;
        const role = creep.memory.role;
        if (role !== 'hauler' && role !== 'shuttle') continue;
        if (creep.memory.onContainer || creep.memory.inPlace) continue;
        if (creepCarryEnergy(creep) >= REFILL_CARRY_ENERGY) {
            found = true;
            break;
        }
    }
    if (room && typeof Game !== 'undefined') {
        room._refillTick = Game.time;
        room._refillHauler = found ? 1 : 0;
    }
    return found;
}

function energyRecoveryLatched(room) {
    if (!room || typeof Memory === 'undefined' || !Memory || !Memory._energyRecovery) return false;
    return !!Memory._energyRecovery[room.name];
}

/** Spawn bank under a quarter of capacity. 834/12900 is short; half a bank is not. */
function spawnBankShort(room) {
    if (!room) return false;
    const cap = room.energyCapacityAvailable || 0;
    const avail = room.energyAvailable || 0;
    if (cap < STARVE_BODY_FLOOR) return false;
    return avail * 4 < cap;
}

/**
 * Named recovery with a spawn bank that cannot pay a normal body.
 * The latch stays on until 50k, which is not the same as a filled bank.
 */
function roomRecoveryBankLow(room) {
    return energyRecoveryLatched(room) && spawnBankShort(room);
}

/**
 * Harvest + haul needed before cheap 300-energy recovery can end.
 * Storage rooms need a hauler that can refill; a reboot 3C does not.
 * Pre-storage drones haul. Stationary harvesters once the room can
 * spawn them (level 2 / 550).
 */
function roomHasRecoveryWorkingSet(room) {
    if (!room || !room.controller) return false;
    const hasHaul = roomHasRefillHauler(room)
        || (!roomUsesDedicatedHauler(room) && creepRoleInRoom(room, 'drone'));
    if (!hasHaul) return false;
    const sources = (room.sources && room.sources.length) || 0;
    if (sources && room.level >= 2) {
        return countRoleInRoom(room, 'stationaryHarvester') >= sources;
    }
    return creepRoleInRoom(room, 'drone') || creepRoleInRoom(room, 'stationaryHarvester');
}

/**
 * Local harvest and haul are actually staffed. New rooms skip explorers
 * until drones (or stationary harvesters) and a hauler/shuttle are working.
 */
function roomHasStableWorkingSet(room) {
    if (!room || !room.controller) return false;
    if (roomInSpawnRecovery(room)) return false;
    if (!creepRoleInRoom(room, 'shuttle') && !creepRoleInRoom(room, 'hauler')) return false;

    const sources = (room.sources && room.sources.length) || 0;
    if (sources && room.level >= 2) {
        return countRoleInRoom(room, 'stationaryHarvester') >= sources;
    }
    return creepRoleInRoom(room, 'drone') || creepRoleInRoom(room, 'stationaryHarvester');
}

// 5 WORK + 1 CARRY. 0-MOVE harvesters wait until some truck body can pull that.
const MIN_HARVESTER_TOW_WEIGHT = 6;

/** Live shuttle/hauler whose MOVE can pull `trailerWeight` on plains when empty. */
function roomCanTowWeight(room, trailerWeight) {
    const creeps = room && room.myCreeps;
    if (!creeps || !creeps.length) return false;
    const {canHaulEmptyWeight, haulReservedForPad} = require('pathUtils');
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory) continue;
        const role = c.memory.role;
        // Drones are the build/upgrade crew. Counting them parked 0-MOVE
        // harvesters on the spawn while they sat on construction.
        if (role !== 'shuttle' && role !== 'hauler') continue;
        if (c.memory.onContainer || c.memory.inPlace) continue;
        if (haulReservedForPad(c)) continue;
        if (canHaulEmptyWeight(c, trailerWeight)) return true;
    }
    return false;
}

/** Live shuttle/hauler whose MOVE can pull a 5W harvester on plains. */
function roomHasLiveTowTruck(room) {
    return roomCanTowWeight(room, MIN_HARVESTER_TOW_WEIGHT);
}

/** A 0-MOVE harvester is already waiting off the pad — do not stack another tow. */
function roomHasOffPadImmobileHarvester(room) {
    const creeps = room && room.myCreeps;
    if (!creeps || !creeps.length) return false;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory) continue;
        if (c.memory.role !== 'stationaryHarvester') continue;
        if (c.memory.onContainer) continue;
        if (c.hasActiveBodyparts(MOVE)) continue;
        return true;
    }
    return false;
}

/** A 0-MOVE upgrader is already waiting off its stand — do not stack another tow. */
function roomHasOffPadImmobileUpgrader(room) {
    const creeps = room && room.myCreeps;
    if (!creeps || !creeps.length) return false;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory) continue;
        if (c.memory.role !== 'upgrader') continue;
        if (c.memory.inPosition) continue;
        if (c.hasActiveBodyparts(MOVE)) continue;
        return true;
    }
    return false;
}

/** Incumbent is locked on this source pad — a 0-MOVE replacement can overlap a tow. */
function sourceHasOnPadHarvester(room, sourceId) {
    if (!room || !sourceId) return false;
    const creeps = room.myCreeps;
    if (!creeps || !creeps.length) return false;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory) continue;
        if (c.memory.role !== 'stationaryHarvester') continue;
        if (!c.memory.onContainer) continue;
        const sid = (c.memory.other && c.memory.other.source) || c.memory.assignment;
        if (sid === sourceId) return true;
    }
    return false;
}

function roomUsesDedicatedHauler(room) {
    return !!(room && (room.storage || (room.memory && room.memory.protoStorage)));
}

/**
 * Energy a recovering room can actually assemble: one spawn's auto-regen
 * (300). Extra spawns are not a refill source without a hauler.
 */
function recoverySpawnEnergy(room) {
    const capacity = (room && room.energyCapacityAvailable) || SPAWN_ENERGY_CAPACITY;
    return Math.min(capacity, SPAWN_ENERGY_CAPACITY);
}

/** Haulers refill extensions. Pre-storage drones haul spawn energy themselves. */
function roomHasExtensionFiller(room) {
    if (!room) return false;
    if (creepRoleInRoom(room, 'hauler')) return true;
    if (roomUsesDedicatedHauler(room)) return false;
    if (creepRoleInRoom(room, 'drone')) return true;
    if (!creepRoleInRoom(room, 'shuttle')) return false;
    const regen = recoverySpawnEnergy(room);
    return (room.energyAvailable || 0) > regen + 100;
}

/** Storage holds enough energy to refill spawns and extensions. */
function roomStorageStocked(room) {
    return !!room && structureEnergy(room.storage) >= STORAGE_EMPTY_ENERGY;
}

/**
 * Stocked storage plus a live creep that can carry it to the spawns and
 * extensions (hubManager, drone, or any existing filler). Stock alone does
 * not refill the bank; without a carrier the room still needs the reboot.
 */
function roomStorageCanFillSpawns(room) {
    if (!roomStorageStocked(room)) return false;
    return creepRoleInRoom(room, 'hubManager')
        || creepRoleInRoom(room, 'drone')
        || roomHasExtensionFiller(room);
}

/**
 * Room cannot grow energy past spawn regen. Used for body caps, reboot
 * flags, and "skip this queue item" — not for waiting on extensions.
 */
function roomNeedsSpawnReboot(room, creepInfo) {
    if (!room) return false;
    if (creepInfo && creepInfo.other && creepInfo.other.reboot) return true;
    // Stocked storage with a creep that can carry it refills the bank, so a
    // missing hauler is a normal-size spawn, not a collapse.
    const stockedCarrier = roomStorageCanFillSpawns(room);
    // A live drone can fill the spawn. <=3 used to keep every RCL 1–2 room
    // on 300-energy bodies even with 550 capacity.
    if (!stockedCarrier && !creepRoleInRoom(room, 'drone') && room.myCreeps && room.myCreeps.length <= 3) return true;
    if (roomHasExtensionFiller(room)) return false;
    if (stockedCarrier) return false;
    const regen = recoverySpawnEnergy(room);
    const capacity = room.energyCapacityAvailable || 0;
    return capacity > regen + 50;
}

function roomSpawnEnergyStuck(room) {
    return roomNeedsSpawnReboot(room);
}

function computeRoomInSpawnRecovery(room) {
    if (roomNeedsSpawnReboot(room)) return true;
    // Early rooms grow with extension capacity once a drone can fill the spawn.
    if (isColonyEarlyRush(room)) return false;
    // Latched and the bank is a fraction of capacity. A 3C hauler plus two
    // miners used to clear the working set and size bodies at 12900.
    if (roomRecoveryBankLow(room)) return true;
    if (roomHasRecoveryWorkingSet(room)) return false;
    // A bank that is not short, backed by a stocked storage, is not a collapse.
    if (!spawnBankShort(room) && structureEnergy(room.storage) >= STORAGE_EMPTY_ENERGY) return false;
    // Healthy rooms missing one harvester stay on full-size replacements.
    return countRecoveryEconomyCreeps(room) < recoveryEconomyTarget(room);
}

/**
 * Energy the room can assemble into one body while the bank is short.
 * At least the extension floor (550) when capacity allows, otherwise the
 * 300 reboot body, and never more than what is already in the bank when
 * that is the larger number.
 */
function starveSpawnBudget(room) {
    const cap = (room && room.energyCapacityAvailable) || 0;
    const avail = (room && room.energyAvailable) || 0;
    const reboot = Math.min(cap || SPAWN_ENERGY_CAPACITY, typeof SPAWN_ENERGY_CAPACITY === 'number' ? SPAWN_ENERGY_CAPACITY : 300);
    const floor = Math.min(cap || STARVE_BODY_FLOOR, Math.max(reboot, STARVE_BODY_FLOOR));
    const onHand = avail > floor ? avail : floor;
    return Math.min(cap || onHand, onHand);
}

/**
 * The bank will not fill on its own: no refill hauler, storage is empty,
 * or named recovery still has a short spawn bank.
 */
function roomSpawnStarved(room) {
    if (!room || !room.name) return false;
    ensureTickCaches();
    if (Object.prototype.hasOwnProperty.call(_starvedCache, room.name)) {
        return _starvedCache[room.name];
    }
    let starved = false;
    const cap = room.energyCapacityAvailable || 0;
    const avail = room.energyAvailable || 0;
    // Half a bank can still pay a normal body. Below that, an empty warehouse
    // or a hauler that cannot refill will not catch up before the spawn idles.
    if (cap >= STARVE_BODY_FLOOR && avail + 50 < cap) {
        if (roomRecoveryBankLow(room)) {
            starved = true;
        } else if (avail * 2 < cap
            && (!roomHasRefillHauler(room) || structureEnergy(room.storage) < STORAGE_EMPTY_ENERGY)) {
            starved = true;
        }
    }
    _starvedCache[room.name] = starved;
    return starved;
}

/**
 * Terminal energy the hub and lab tech may spend. The 15k buffer stays
 * while storage can feed the bank. Recovery, an empty storage, or a short
 * spawn bank keep only the fee reserve.
 */
function terminalEnergyFloor(room) {
    const buffer = typeof TERMINAL_ENERGY_BUFFER === 'number' ? TERMINAL_ENERGY_BUFFER : 15000;
    const fee = TERMINAL_FEE_RESERVE < buffer ? TERMINAL_FEE_RESERVE : buffer;
    if (!room) return buffer;
    if (energyRecoveryLatched(room)) return fee;
    if (structureEnergy(room.storage) < STORAGE_EMPTY_ENERGY) return fee;
    if (spawnBankShort(room)) return fee;
    return buffer;
}

/**
 * Collapsed developed room rebuilding at spawn-regen energy. Cheap bodies
 * and local income only until harvest+haul are staffed. A reboot item still
 * caps that one body even after the room itself has left recovery.
 */
function roomInSpawnRecovery(room, creepInfo) {
    if (creepInfo && creepInfo.other && creepInfo.other.reboot) return true;
    if (!room) return false;
    ensureTickCaches();
    if (Object.prototype.hasOwnProperty.call(_recoveryCache, room.name)) {
        return _recoveryCache[room.name];
    }
    const result = computeRoomInSpawnRecovery(room);
    _recoveryCache[room.name] = result;
    return result;
}

function isColonyEarlyRush(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    return !room.storage && room.controller.level <= 5;
}

function harvesterWorkCapUnlocked(room) {
    if (!room) return false;
    if (room.controller && room.controller.level >= 2) return true;
    return (room.energyCapacityAvailable || 0) >= 550;
}

function clampWorkCarryPair(work, carry, maxNonMove) {
    work = Math.floor(work) || 1;
    carry = Math.floor(carry) || 1;
    if (work + carry <= maxNonMove) return {work, carry};
    const scale = maxNonMove / (work + carry);
    work = Math.max(1, Math.floor(work * scale));
    carry = Math.max(1, Math.floor(carry * scale));
    while (work + carry > maxNonMove && carry > 1) carry--;
    while (work + carry > maxNonMove && work > 1) work--;
    return {work, carry};
}

function routeRoomNames(route) {
    if (!route || !route.length) return [];
    if (typeof route[0] === 'string') return route;
    return route.map(step => step.room);
}

/** First owned-room neighbor on the haul to dest. Adjacent remotes omit the colony on the mining route. */
function firstHaulNeighbor(colonyName, destName, routeRooms) {
    // Exits are stable; use the shared roomExits cache when available.
    const exits = typeof global.roomExits === 'function' ? global.roomExits(colonyName) : Game.map.describeExits(colonyName);
    if (!exits) return null;
    const neighborSet = new Set(Object.values(exits));
    if (neighborSet.has(destName)) return destName;
    const rooms = routeRooms && routeRooms.length
        ? routeRooms
        : getMiningRouteRooms(colonyName, destName);
    if (!rooms || !rooms.length) return null;
    const idx = rooms.indexOf(colonyName);
    const hop = idx >= 0 && idx < rooms.length - 1 ? rooms[idx + 1]
        : (idx < 0 ? rooms[0] : null);
    return hop && neighborSet.has(hop) ? hop : null;
}

function inwardExitTile(edge) {
    if (!edge) return null;
    const x = edge.x <= 0 ? 1 : (edge.x >= 49 ? 48 : edge.x);
    const y = edge.y <= 0 ? 1 : (edge.y >= 49 ? 48 : edge.y);
    return new RoomPosition(x, y, edge.roomName);
}

/**
 * Live road on the owned-room haul exit toward dest. Eligibility / remote
 * roadsBuilt used to half-MOVE while the bunker-to-exit path was still plains.
 */
function ownedHaulExitHasRoad(colonyName, destName, routeRooms) {
    ensureTickCaches();
    const cacheKey = colonyName + '>' + destName;
    if (Object.prototype.hasOwnProperty.call(_ownedExitRoadCache, cacheKey)) {
        return _ownedExitRoadCache[cacheKey];
    }
    const room = Game.rooms[colonyName];
    if (!room) return _ownedExitRoadCache[cacheKey] = false;
    const hop = firstHaulNeighbor(colonyName, destName, routeRooms);
    if (!hop) return _ownedExitRoadCache[cacheKey] = false;

    let goal = null;
    try {
        goal = require('planGeomRoads').getOwnedExitGoal(room, hop);
    } catch (e) { /* optional at boot */
    }
    if (!goal) {
        const dir = Game.map.findExit(room.name, hop);
        if (!(dir > 0)) return _ownedExitRoadCache[cacheKey] = false;
        const tiles = room.find(dir);
        if (!tiles || !tiles.length) return _ownedExitRoadCache[cacheKey] = false;
        goal = inwardExitTile(tiles[Math.floor((tiles.length - 1) / 2)]);
    }
    if (!goal) return _ownedExitRoadCache[cacheKey] = false;

    // Owned room.roads skips unowned roads (Game.structures). Look at the
    // haul-exit tiles; a construction site is still plains for fatigue.
    const hasRoad = (pos) => !!(pos && pos.checkForRoad && pos.checkForRoad());
    if (hasRoad(goal)) return _ownedExitRoadCache[cacheKey] = true;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = goal.x + dx;
            const y = goal.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (hasRoad(new RoomPosition(x, y, room.name))) {
                return _ownedExitRoadCache[cacheKey] = true;
            }
        }
    }
    return _ownedExitRoadCache[cacheKey] = false;
}

function routeHasBuiltRoads(colonyName, destName, options = {}) {
    if (!colonyName || !destName) return false;

    let rooms;
    if (!options.forceVanillaRoute) {
        rooms = getMiningRouteRooms(colonyName, destName);
    }
    if (!rooms || !rooms.length) {
        // Default: never live Game.map.findRoute here — that undoes remoteMining's
        // empire probe budget and spikes spawn/body/hauler ticks on cache miss.
        // Opt-in only: forceVanillaRoute / usePathRoute for rare explicit callers.
        if (!(options.forceVanillaRoute || options.usePathRoute)) {
            return false;
        }
        const route = findRoute(
            colonyName,
            destName,
            options.pathRouteOpts || (options.usePathRoute ? {shortest: true} : {})
        );
        rooms = routeRoomNames(route);
    }
    if (!rooms.length) return false;
    if (!ownedColonyAllowsHalfMove(colonyName)) return false;
    if (!ownedHaulExitHasRoad(colonyName, destName, rooms)) return false;
    // Mining route is transit + remote. Adjacent remotes omit the colony.
    // extra.complete can still be false for labs/minerals; the haul-exit road
    // is the owned-room gate, not leftover extra.
    let hops = 0;
    for (let i = 0; i < rooms.length; i++) {
        if (rooms[i] === colonyName) continue;
        hops++;
        if (!colonyRoadsBuilt(rooms[i])) return false;
    }
    return hops > 0;
}

function getHaulersBySource() {
    ensureTickCaches();
    if (_haulersScanned) return _haulersBySource;
    _haulersScanned = true;

    eachLiveCreep((c) => {
        if (c.my && !c.memory.recycling && c.memory.role === 'remoteHauler'
            && c.memory.other && c.memory.other.source) {
            const sid = c.memory.other.source;
            if (!_haulersBySource[sid]) _haulersBySource[sid] = [];
            _haulersBySource[sid].push(c);
        }
    });
    return _haulersBySource;
}

const PAD_HAULER_CARRY_ROADS = 6;
const PAD_HAULER_CARRY_OFFROAD = 4;

function remoteSourcePadBuilt(sourceId) {
    if (!sourceId) return false;
    const source = Game.getObjectById(sourceId);
    if (!source) return false;
    try {
        return !!require('planUtils').resolveSourceContainer(source, source.room);
    } catch (e) {
        const id = source.memory && (source.memory.container || source.memory.containerID);
        const obj = id && Game.getObjectById(id);
        return !!(obj && obj.structureType === STRUCTURE_CONTAINER && obj.hits);
    }
}

function remoteHaulerMinCarry(roomLevel, onRoads, padBuilt) {
    const normal = roomLevel >= 7
        ? (onRoads ? 12 : 8)
        : Math.max(2, roomLevel * 2);
    if (padBuilt) return normal;
    const pad = onRoads ? PAD_HAULER_CARRY_ROADS : PAD_HAULER_CARRY_OFFROAD;
    return Math.min(normal, pad);
}


/**
 * Single carry-sizing path for a remote hauler body. Spawn bodies and any
 * caller that needs "how much CARRY would this room build" use this, so the
 * pad / top-up / CPU-carry rules cannot drift apart.
 *
 * opts: energyAmount, roomLevel, onRoads, padBuilt, harvestAmount, cpuCarry
 * Returns {work, carry, halfMove}. Haulers never carry WORK.
 */
function remoteHaulerBodyCarry(opts) {
    const energyAmount = opts.energyAmount || 0;
    const onRoads = !!opts.onRoads;
    const padBuilt = !!opts.padBuilt;
    const work = 0;
    const minCarryParts = remoteHaulerMinCarry(opts.roomLevel, onRoads, padBuilt);
    const harvestAmount = opts.harvestAmount || 0;
    const explicitParts = harvestAmount > 0 ? Math.ceil(harvestAmount / CARRY_CAPACITY) : 0;
    // A top-up is sized to uncovered regen. Flooring it to minCarry made
    // the body cost more than the energy it would pick up.
    const topUp = padBuilt && explicitParts > 0 && explicitParts < minCarryParts;
    let desiredCarry = explicitParts > 0
        ? (topUp ? Math.max(2, explicitParts) : Math.max(minCarryParts, explicitParts))
        : minCarryParts;
    if (!topUp && padBuilt && opts.cpuCarry > desiredCarry) desiredCarry = opts.cpuCarry;

    const moveCost = onRoads ? BODYPART_COST[MOVE] * 0.5 : BODYPART_COST[MOVE];
    const halfMove = onRoads ? true : undefined;
    let carry = Math.floor((energyAmount - (work * BODYPART_COST[WORK])) / (BODYPART_COST[CARRY] + moveCost)) || 1;
    carry = Math.min(carry, desiredCarry);

    // Affordable carry comes from energyAmount above. A level*2 cap
    // (10 CARRY at RCL5) spawned extra creeps the room could have merged.
    const maxCarry = Math.max(1, maxBodyNonMoveParts(!!halfMove) - work);
    carry = Math.min(carry, maxCarry);
    if (!padBuilt) carry = Math.min(carry, minCarryParts);
    if (!topUp) carry = Math.max(minCarryParts, carry);
    return {work, carry, halfMove};
}

/**
 * Max concurrent remote haulers for one source of destName served by `room`.
 * Shared by the spawn queue accounting and the energy digest so both read the
 * same cap.
 */
function remoteHaulerCap(room, home, destName) {
    const rm = require('remoteMining');
    const keeper = rm.isKeeperYieldRoom && rm.isKeeperYieldRoom(destName);
    let hops = 1;
    if (home && destName && Game.map.getRoomLinearDistance) {
        hops = Game.map.getRoomLinearDistance(home, destName) || 1;
        const route = rm.getMiningRouteRooms && rm.getMiningRouteRooms(home, destName);
        if (route && route.length) hops = Math.max(hops, route.length);
    }
    let cap = keeper
        ? (rm.isSectorCenterRoomName(destName) ? 6 : 4)
        : (hops >= 3 || (room.level || 0) < 6 ? 3 : 2);
    if (rm.applyCpuOverageCap) cap = rm.applyCpuOverageCap(room, cap);
    if (keeper && cap < 2) cap = 2;
    if (room.memory && room.memory.remotePenalty) cap = 1;
    return cap;
}

function haulerExpiringSoon(creep, remoteRoom) {
    if (!creep || creep.spawning) return false;
    const ttl = creep.ticksToLive;
    if (!ttl || ttl === Infinity) return false;
    const origin = creep.memory && creep.memory.colony;
    let hops = (origin && remoteRoom) ? Game.map.getRoomLinearDistance(origin, remoteRoom) : 0;
    if (origin && remoteRoom) {
        const route = getMiningRouteRooms(origin, remoteRoom);
        if (route && route.length) hops = Math.max(hops, route.length);
    }
    const spawnTime = 3 * ((creep.body && creep.body.length) || 0);
    return ttl <= spawnTime + (hops + 1) * 50;
}

function creepBodyHas(c, part) {
    const body = c && c.body;
    if (!body) return false;
    for (let i = 0; i < body.length; i++) {
        if (body[i].type === part) return true;
    }
    return false;
}

function isMeleeSquadCreep(c) {
    if (!c || !c.memory) return false;
    const role = c.memory.oldRole || c.memory.role;
    if (role === 'siegeDuo') return true;
    const load = c.memory.misc && c.memory.misc.loadout;
    return role === 'longbowSquad' && (load === 'melee' || load === 'dismantle');
}

function meleeStillForming(c) {
    if (!c || !c.memory) return false;
    if (c.memory.initialFormUp) return false;
    if (c.memory.misc && c.memory.misc.sealed) return false;
    return true;
}

function getSiegeDuoUnpaired(dest) {
    ensureTickCaches();
    if (_siegeDuoCache[dest]) return _siegeDuoCache[dest];

    let unpairedHealers = 0;
    let unpairedAttackers = 0;
    eachLiveCreep((c) => {
        if (!c.my || c.memory.destination !== dest) return;
        if (!isMeleeSquadCreep(c)) return;
        // A committed wave already has its attackers. Counting it made every
        // later spawn a healer, and longbow melee never sets memory.partner.
        if (c.memory.role === 'siegeDuo' && c.memory.partner && Game.getObjectById(c.memory.partner)) return;
        if (!meleeStillForming(c)) return;
        // Spawned this tick. pendingAdds already counts that body. Counting
        // it here as well turned the next slot into a second healer.
        if (c.memory._eb === Game.time) return;
        const slot = c.memory.misc && c.memory.misc.squadSlot;
        if (slot === 'weapon') {
            unpairedAttackers++;
            return;
        }
        if (slot === 'heal') {
            unpairedHealers++;
            return;
        }
        const weapon = creepBodyHas(c, ATTACK) || (creepBodyHas(c, WORK) && !creepBodyHas(c, HEAL));
        if (weapon) unpairedAttackers++;
        else if (creepBodyHas(c, HEAL)) unpairedHealers++;
    });

    _siegeDuoCache[dest] = {unpairedHealers, unpairedAttackers};
    return _siegeDuoCache[dest];
}

module.exports = {
    CRITICAL_BUILD_STRUCTURE_TYPES,
    colonyRoadsBuilt,
    eachLiveCreep,
    isSkRoom,
    stableCreepInfoKey,
    maxBodyNonMoveParts,
    clampWorkCarryPair,
    roomHasCriticalBuildSites,
    isCriticalBuildStructureType,
    liveControllerLink,
    liveControllerContainer,
    roomExpectsUpgradePad,
    roomHasUpgradePad,
    roomMissingUpgradePad,
    roomBootstrapping,
    bootstrapDefersStructure,
    isSupportDrone,
    supportOriginOk,
    supportArrivalLife,
    isSourcePadConstructionSite,
    droneDefersSourcePadSites,
    getOwnedExtensionDeficit,
    roomNeedsRcl3StructureDump,
    roomUsesDedicatedHauler,
    roomHasExtensionFiller,
    roomNeedsSpawnReboot,
    roomStorageCanFillSpawns,
    roomSpawnEnergyStuck,
    roomInSpawnRecovery,
    roomHasRecoveryWorkingSet,
    roomHasRefillHauler,
    roomSpawnStarved,
    roomRecoveryBankLow,
    starveSpawnBudget,
    terminalEnergyFloor,
    spawnBankShort,
    REFILL_CARRY_ENERGY,
    STARVE_BODY_FLOOR,
    TERMINAL_FEE_RESERVE,
    STORAGE_EMPTY_ENERGY,
    SPAWN_STALL_TICKS,
    isRecoverySpawnRole,
    recoverySpawnEnergy,
    isColonyEarlyRush,
    roomHasLiveTowTruck,
    roomCanTowWeight,
    roomHasOffPadImmobileHarvester,
    roomHasOffPadImmobileUpgrader,
    sourceHasOnPadHarvester,
    roomHasStableWorkingSet,
    harvesterWorkCapUnlocked,
    routeHasBuiltRoads,
    remoteSourcePadBuilt,
    remoteHaulerMinCarry,
    remoteHaulerBodyCarry,
    remoteHaulerCap,
    getHaulersBySource,
    haulerExpiringSoon,
    creepBodyHas,
    getSiegeDuoUnpaired,
    ownedSpawnCount,
};
