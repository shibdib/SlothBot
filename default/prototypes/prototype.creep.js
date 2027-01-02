/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Refactored & Deep-Dived by Grok (xAI) - May 2026
 *
 * Version 2.0 - Major CPU + Logic Improvements
 *
 * CPU Wins:
 * - Per-tick caches in locateEnergy / haulerDelivery (biggest win)
 * - Combined structure filters into single passes
 * - Reduced findClosestByRange calls
 * - Streamlined idle / borderCheck / constructionWork
 * - Faster random movement + early exits everywhere
 *
 * Logic Wins:
 * - More robust towing and renewal handling
 * - Better hauler group assignment caching
 * - Cleaner boost logic with early failure
 * - Improved edge-case handling (nukes, borders, stuck states)
 */

'use strict';

const {runTowTruck} = require('pathTow');
const lowPower = require('module.lowPower');
const {
    clearShibMove,
    getShibMove,
    pathLeavesForSameRoomTarget,
    noteExitArrival,
    exitBounceActive,
    pathIsSameRoomDetour,
    clearTrailerTowState,
    creepTravelRoom,
} = require('pathUtils');
const {findYieldDirection, markMoveBlocked, isTileWalkable} = require('pathTraffic');
const {stepInlandOffExit, isSquadCreep, isQuadCreep} = require('pathFormation');
const {skInShot, skStepOut} = require('pathMatrix');
const remoteMining = require('remoteMining');
const skThreat = require('skThreat');
const {
    roomCanBurnSurplus,
    usableEnergyState,
    roomCanAffordNukerEnergy,
    nukerEnergySpare,
    ENERGY_ACCRUAL_FLOOR,
    noteNukerEnergyDeposit,
    roomHasPositiveFlow,
    RCL8_CONTROLLER_LINK_MIN, towerFillFloor, closestTowerUnder, lowestTowerUnder,
    shouldPreferControllerPad, resolveColonyWarehouse, colonyControllerPadDump,
    controllerPadNeedsHaulerFill,
    barrierHitsTarget,
} = require('spawnFlow');
const {isOptionalSiegeBoost} = require('bodySiegeBoosts');
const {hasLiveHubManager, stepExtensionFill, haulerFillTargets} = require('spawnHub');
const {noteIdle, expireIdle, clearIdle, noteRecycling} = require('idleReuse');

// Split scaffold: code is moved into these modules in later steps. Required
// here, in this order, so Creep.prototype installation order is unchanged.
require('prototype.creep.movement');
require('prototype.creep.work');
require('prototype.creep.combat');


function factoryUnpackingEnergy(room) {
    const factory = room.factory;
    return factory && (factory.memory.producing === RESOURCE_ENERGY || !factory.memory.producing) && factory.store[RESOURCE_ENERGY] > 0;
}


// Module-level constants below use the literal Screeps values (STRUCTURE_* are
// fixed strings) so this file loads without the game's globals, e.g. in node harnesses.
const REMOTE_REPAIRABLE = new Set(['road', 'container', 'constructedWall', 'rampart']);
// Upgraders feed from their stand's adjacent link/container (role.upgrader feedSourcesHere)
// and never take remote pickup. A stationary upgrader keeps inPosition and stationary set while dry.
const NO_REMOTE_HAULER_PICKUP = new Set(['hauler', 'shuttle', 'remoteHauler', 'upgrader']);
const CONTAINER_ENERGY_ROLES = new Set(['shuttle', 'remoteHauler', 'drone']);

function hungrySpawnEnergy(room) {
    if (room._hungrySpawnTick === Game.time) return room._hungrySpawn;
    if ((room.energyAvailable || 0) >= (room.energyCapacityAvailable || 0)) {
        room._hungrySpawn = [];
        room._hungrySpawnTick = Game.time;
        return room._hungrySpawn;
    }
    const need = [];
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (s && s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0) need.push(s);
    }
    const extensions = room.extensions || [];
    for (let i = 0; i < extensions.length; i++) {
        const s = extensions[i];
        if (s && s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0) need.push(s);
    }
    room._hungrySpawn = need;
    room._hungrySpawnTick = Game.time;
    return need;
}

function stationaryUpgrader(room) {
    if (room._statUpgTick === Game.time) return room._statUpg;
    room._statUpgTick = Game.time;
    const creeps = room.myCreeps || [];
    let found = null;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.memory && c.memory.role === 'upgrader' && c.memory.other && c.memory.other.stationary) {
            found = c;
            break;
        }
    }
    room._statUpg = found;
    return found;
}

function roomEnergyPiles(room) {
    if (room._energyPilesTick === Game.time) return room._energyPiles;
    const piles = [];
    const tombs = room.tombstones || [];
    for (let i = 0; i < tombs.length; i++) {
        if (tombs[i].store[RESOURCE_ENERGY] > 0) piles.push(tombs[i]);
    }
    const ruins = room.ruins || [];
    for (let i = 0; i < ruins.length; i++) {
        if (ruins[i].store[RESOURCE_ENERGY] > 0) piles.push(ruins[i]);
    }
    room._energyPiles = piles;
    room._energyPilesTick = Game.time;
    return piles;
}

function roomHaulers(room) {
    if (room._haulerListTick === Game.time) return room._haulerList;
    const list = [];
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.memory && c.memory.role === 'hauler' && !c.spawning) list.push(c);
    }
    room._haulerListTick = Game.time;
    room._haulerList = list;
    return list;
}

function isRoomStockpile(room, dest) {
    if (!room || !dest) return false;
    if (room.storage && dest.id === room.storage.id) return true;
    if (room.terminal && dest.id === room.terminal.id) return true;
    return !!(room.memory && room.memory.protoStorage && dest.id === room.memory.protoStorage);
}

/**
 * True when a hauler should withdraw energy from storage/terminal/protoStorage.
 * Mirrors the non-stockpile sinks in haulerDelivery. Without this, empty rooms
 * pull from storage and dump straight back into it.
 */
function haulerNeedsStockpileEnergy(room) {
    if (!room) return false;
    if (room._haulerStockpileTick === Game.time) return room._haulerStockpileNeed;
    room._haulerStockpileTick = Game.time;
    room._haulerStockpileNeed = computeHaulerNeedsStockpileEnergy(room);
    return room._haulerStockpileNeed;
}

function haulerShouldFillNuker(room) {
    const nuker = room && room.nuker;
    if (!nuker || !nuker.store) return false;
    const need = nuker.store.getFreeCapacity(RESOURCE_ENERGY) || 0;
    return need > 0 && nukerEnergySpare(room) > 0 && roomCanAffordNukerEnergy(room, need);
}

function computeHaulerNeedsStockpileEnergy(room) {
    // Hub-adjacent spawn/extensions belong to the hub manager. Pulling storage
    // for those tiles makes the hauler withdraw and dump back into storage.
    if (haulerFillTargets(room, hungrySpawnEnergy(room)).length) return true;
    if (lowestTowerUnder(room, towerFillFloor(room))) return true;

    const storageEnergy = room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0;
    if (room.terminal && storageEnergy > 0
        && room.terminal.store.getFreeCapacity() > 0
        && (room.terminal.store[RESOURCE_ENERGY] || 0) < terminalEnergyTarget()) {
        return true;
    }

    if (haulerShouldFillNuker(room)) return true;

    const hubLink = Game.getObjectById(room.memory.hubLink);
    const controllerLink = Game.getObjectById(room.memory.controllerLink);
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    const hubManagerLive = hasLiveHubManager(room);
    const controllerEnergy = controllerLink ? (controllerLink.store[RESOURCE_ENERGY] || 0) : 0;
    const hubOpen = hubLink && controllerLink && hubLink.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
    if (hubOpen && (
        (rcl < 8 && usableEnergyState(room) >= 2 && roomHasPositiveFlow(room))
        || (rcl >= 8 && !hubManagerLive && controllerEnergy < RCL8_CONTROLLER_LINK_MIN
            && (room.rawEnergy || 0) > 10000)
    )) {
        return true;
    }

    if ((rcl < 8 || roomCanBurnSurplus(room)) && controllerPadNeedsHaulerFill(room)) return true;

    const haulerEnergyInfo = room.energyInfo;
    const haulerTrend = (haulerEnergyInfo && haulerEnergyInfo.trend) || 0;
    if ((room.energyState || 0) >= 2 && haulerTrend >= 0) {
        const allLabs = room.labs || [];
        const producingBoost = room.memory.producingBoost;
        const labStructMem = room.memory._structureMemory;
        for (let i = 0; i < allLabs.length; i++) {
            const s = allLabs[i];
            if (s.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) continue;
            if (producingBoost) return true;
            const mem = labStructMem && labStructMem[s.id];
            if (mem && (mem.itemNeeded || mem.neededBoost)) return true;
        }
    }

    return false;
}

// Spawn/storage/extractor must land before we spend energy on the RCL dump.
// Extensions/labs are not urgent enough to let roads and containers finish decaying.
const URGENT_BUILD_TYPES = [
    'spawn', 'storage', 'extractor', 'terminal',
    'container', 'link',
];
const PRIORITY_BUILD_TYPES = [
    'spawn', 'extension', 'storage', 'extractor', 'terminal',
    'container', 'link', 'lab', 'factory', 'powerSpawn',
];
const INFRA_DECAY_RATIO = 0.5;
const CONTAINER_REPAIR_RATIO = 0.75;

function constructionSiteOwner(site) {
    if (site.safeOwnerName) return site.safeOwnerName();
    try {
        return site.owner && site.owner.username;
    } catch (e) {
        return undefined;
    }
}

function isFriendlyConstructionSite(site) {
    const owner = constructionSiteOwner(site);
    return !owner || _.includes(FRIENDLIES, owner);
}

function getClaimedConstructionIds(room) {
    const claimed = new Set();
    for (const c of room.myCreeps) {
        if (c.memory.constructionSite) claimed.add(c.memory.constructionSite);
    }
    return claimed;
}

function collectConstructionBuckets(room) {
    const byType = {};
    const roads = [];
    const barriers = [];
    let misc = [];
    // Bootstrap rooms leave container/road/link sites alone until the
    // workforce exists (bodyHelpers roomBootstrapping).
    const bootstrap = require('bodyHelpers');
    const gate = bootstrap.roomBootstrapping(room);
    for (const s of room.constructionSites) {
        if (!isFriendlyConstructionSite(s)) continue;
        if (gate && bootstrap.bootstrapDefersStructure(room, s.structureType)) continue;
        (byType[s.structureType] = byType[s.structureType] || []).push(s);
        if (s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART) barriers.push(s);
        else if (s.structureType === STRUCTURE_ROAD) roads.push(s);
    }
    for (const t in byType) {
        if (t !== STRUCTURE_WALL && t !== STRUCTURE_RAMPART && t !== STRUCTURE_ROAD) {
            misc = misc.concat(byType[t]);
        }
    }
    return {byType, misc, roads, barriers};
}

let repairCapTick = -1;
const repairCapCache = Object.create(null);

function wallRepairCap(room, structure) {
    if (repairCapTick !== Game.time) {
        repairCapTick = Game.time;
        for (const key in repairCapCache) delete repairCapCache[key];
    }
    let entry = repairCapCache[room.name];
    if (!entry) {
        const targetLimit = barrierHitsTarget(room, false);
        entry = {
            targetLimit,
            quadTrap: new Set((room.memory.quadTrapWalls || []).map(p => `${p.x},${p.y}`)),
            combatFaces: new Set((room.memory.quadTrapCombatFaces || []).map(p => `${p.x},${p.y}`)),
        };
        repairCapCache[room.name] = entry;
    }
    if (structure && entry.quadTrap.has(`${structure.pos.x},${structure.pos.y}`)
        && !entry.combatFaces.has(`${structure.pos.x},${structure.pos.y}`)) {
        return Math.min(entry.targetLimit, 20000);
    }
    return entry.targetLimit;
}

function addDamagedStructures(list, dest, claimedIds) {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || claimedIds.has(s.id) || s.hits >= s.hitsMax) continue;
        dest.push(s);
    }
}

function emptyStructureDamage() {
    return {
        walls: [],
        ramparts: [],
        containers: [],
        roads: [],
        other: [],
        allBarriers: [],
        _barriers: false,
        _containers: false,
        _roads: false,
        _other: false,
    };
}

function fillDamageBarriers(room, claimedIds, damage) {
    if (damage._barriers) return;
    damage._barriers = true;
    const barriers = room.barriers || [];
    for (let i = 0; i < barriers.length; i++) {
        const s = barriers[i];
        damage.allBarriers.push(s);
        if (claimedIds.has(s.id)) continue;
        if (s.structureType === STRUCTURE_WALL) {
            if (s.hits < wallRepairCap(room, s)) damage.walls.push(s);
        } else if (s.structureType === STRUCTURE_RAMPART && s.hits < s.hitsMax) {
            damage.ramparts.push(s);
        }
    }
}

function fillDamageContainers(room, claimedIds, damage) {
    if (damage._containers) return;
    damage._containers = true;
    addDamagedStructures(room.containers, damage.containers, claimedIds);
}

function fillDamageRoads(room, claimedIds, damage) {
    if (damage._roads) return;
    damage._roads = true;
    addDamagedStructures(room.roads, damage.roads, claimedIds);
}

function fillDamageOther(room, claimedIds, damage) {
    if (damage._other) return;
    damage._other = true;
    if (!room.controller || !room.controller.my) return;
    const extras = (room.spawns || []).concat(room.extensions || [], room.towers || [], room.labs || [], room.links || []);
    if (room.storage) extras.push(room.storage);
    if (room.terminal) extras.push(room.terminal);
    addDamagedStructures(extras, damage.other, claimedIds);
}

function fillScanDamage(scan, room, need) {
    const damage = scan.damage;
    const claimedIds = scan.claimedIds;
    if (need.barriers) fillDamageBarriers(room, claimedIds, damage);
    if (need.containers) fillDamageContainers(room, claimedIds, damage);
    if (need.roads) fillDamageRoads(room, claimedIds, damage);
    if (need.other) fillDamageOther(room, claimedIds, damage);
}

let constructionScanTick = -1;
const constructionScanCache = Object.create(null);

function getConstructionScan(room) {
    if (constructionScanTick !== Game.time) {
        constructionScanTick = Game.time;
        for (const key in constructionScanCache) delete constructionScanCache[key];
    }
    if (constructionScanCache[room.name]) return constructionScanCache[room.name];
    const intel = INTEL[room.name];
    const ownedByMe = !!(intel && intel.owner === MY_USERNAME);
    const claimedIds = getClaimedConstructionIds(room);
    let roadKeep = null;
    try {
        roadKeep = require('planGeomRoads').getOwnedRoadKeepSet(room);
    } catch (e) { /* planner optional during bootstrap */
    }
    constructionScanCache[room.name] = {
        intel,
        ownedByMe,
        claimedIds,
        damage: emptyStructureDamage(),
        sites: collectConstructionBuckets(room),
        roadKeep,
    };
    return constructionScanCache[room.name];
}

function weakestByHitsRatio(structures) {
    return structures.length ? _.min(structures, s => s.hits / s.hitsMax) : null;
}

function weakestBarrierNearHostiles(barriers, hostiles) {
    let weakest = null;
    for (let i = 0; i < barriers.length; i++) {
        const s = barriers[i];
        const sp = s.pos;
        let near = false;
        for (let j = 0; j < hostiles.length; j++) {
            const hostile = hostiles[j];
            if (!hostile || !hostile.pos) continue;
            const hp = hostile.pos;
            if (hp.roomName !== sp.roomName) continue;
            if (Math.max(Math.abs(sp.x - hp.x), Math.abs(sp.y - hp.y)) <= 5) {
                near = true;
                break;
            }
        }
        if (!near) continue;
        if (!weakest || s.hits < weakest.hits) weakest = s;
    }
    return weakest;
}

function clearConstructionMemory(creep) {
    creep.memory.constructionSite = undefined;
    creep.memory.task = undefined;
    creep.memory.sitePos = undefined;
    creep.memory.targetHits = undefined;
}

// Owned roads wait for ROAD_LEVEL + storage. Use controller.level so incomplete
// extensions do not freeze paving after storage exists.
function ownedRoomRepairsRoads(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (!room.storage || !(room.spawns && room.spawns.length)) return false;
    const roadLevel = typeof ROAD_LEVEL !== 'undefined' ? ROAD_LEVEL : 4;
    return (room.controller.level || room.level || 0) >= roadLevel;
}

function allowRoadMaintenance(room, roadsOnly) {
    if (roadsOnly) return true;
    if (!room || !room.controller || !room.controller.my) return true;
    return ownedRoomRepairsRoads(room);
}

function isSourceAdjacentContainer(room, structure) {
    if (!room || !structure || structure.structureType !== STRUCTURE_CONTAINER) return false;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        if (structure.pos.isNearTo(sources[i])) return true;
    }
    return false;
}

function droneDefersSourcePadSites(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (room.controller.level < 3) return true;
    try {
        return require('bodyHelpers').getOwnedExtensionDeficit(room) > 0;
    } catch (e) {
        return false;
    }
}

function isNearRoomSource(creep) {
    const sources = creep.room.sources;
    for (let i = 0; i < sources.length; i++) {
        if (creep.pos.isNearTo(sources[i])) return true;
    }
    return false;
}

// Parked work tiles: 0-MOVE harvesters/upgraders and the hub manager.
function isIdleParked(creep) {
    const mem = creep.memory;
    if (!mem) return false;
    const role = mem.role;
    if ((role === 'remoteHarvester' || role === 'remoteBuilder' || role === 'roadBuilder' || role === 'reserver')
        && creep.room && creep.room.controller && creep.room.controller.my) {
        return false;
    }
    if (role === 'remoteHarvester' && mem.destination
        && creep.room && creep.room.name !== mem.destination) {
        return false;
    }
    return !!(mem.onContainer || mem.inPosition || mem.inPlace || mem.role === 'hubManager');
}

function ownedHubPos(room) {
    if (!room) return null;
    if (room.hub) return room.hub;
    if (room.storage) return room.storage.pos;
    if (room.terminal) return room.terminal.pos;
    const spawns = room.spawns;
    if (spawns && spawns.length && spawns[0] && spawns[0].pos) return spawns[0].pos;
    return null;
}

function spawnApronRange(room, x, y) {
    const spawns = room.spawns || [];
    let min = 99;
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!s || !s.my || !s.pos) continue;
        const r = Math.max(Math.abs(s.pos.x - x), Math.abs(s.pos.y - y));
        if (r < min) min = r;
    }
    return min;
}

// BEGIN spawnExitPark
function onSpawnExitTile(room, x, y) {
    return spawnApronRange(room, x, y) === 1;
}

function spawnExitParkScore(spawnRange, allowSpawnExit) {
    if (spawnRange === 1 && !allowSpawnExit) return -Infinity;
    if (spawnRange <= 2) return -12;
    return 0;
}

function spawnParkExempt(creep) {
    const mem = creep && creep.memory;
    if (!mem) return false;
    if (mem.military || mem.grouped || mem.holdPortal) return true;
    if (isSquadCreep(creep) || isQuadCreep(creep)) return true;
    if (mem.role === 'hubManager') return true;
    if (isIdleParked(creep)) return true;
    if (mem.role === 'fastFiller') {
        if (mem.inPlace) return true;
        const seat = mem.seat || (mem.other && mem.other.seatX != null
            ? {x: mem.other.seatX, y: mem.other.seatY} : null);
        if (seat && creep.pos && creep.pos.x === seat.x && creep.pos.y === seat.y) return true;
    }
    return false;
}
// END spawnExitPark

function parkTileScore(pos, hub, room, ignoreId, goal, allowSpawnExit) {
    if (!pos) return -Infinity;
    if (pos.checkForWall && pos.checkForWall()) return -Infinity;
    if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) return -Infinity;
    if (pos.isExit && pos.isExit()) return -Infinity;
    if (pos.checkIfOutOfBounds && pos.checkIfOutOfBounds()) return -Infinity;
    if (!isTileWalkable(pos, ignoreId)) return -Infinity;
    let score = 0;
    if (hub) score += pos.getRangeTo(hub) * 10;
    if (goal) score += (thisRangeDelta(pos, goal, hub)) * 8;
    if (pos.checkForRoad && pos.checkForRoad()) score -= 6;
    else score += 4;
    const spawnScore = spawnExitParkScore(spawnApronRange(room, pos.x, pos.y), allowSpawnExit);
    if (spawnScore === -Infinity) return -Infinity;
    return score + spawnScore;
}

function thisRangeDelta(pos, goal, hub) {
    if (!goal) return 0;
    const from = hub ? hub.getRangeTo(goal) : 0;
    return from - pos.getRangeTo(goal);
}

function nameSpread(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h + name.charCodeAt(i) * (i + 1)) | 0;
    return (Math.abs(h) % 9) - 4;
}

function destExitParkGoal(room, destRoom, creepName) {
    if (!room || !destRoom || destRoom === room.name) return null;
    const exits = Game.map.describeExits(room.name);
    if (!exits) return null;
    const dirs = [TOP, RIGHT, BOTTOM, LEFT];
    let bestDir = 0;
    let bestDist = Infinity;
    for (let i = 0; i < dirs.length; i++) {
        const n = exits[dirs[i]];
        if (!n) continue;
        const dist = n === destRoom ? -1 : Game.map.getRoomLinearDistance(n, destRoom);
        if (dist < bestDist) {
            bestDist = dist;
            bestDir = dirs[i];
        }
    }
    if (!bestDir) return null;
    const spread = nameSpread(creepName || '');
    let x = 25;
    let y = 25;
    if (bestDir === TOP) {
        x = 25 + spread;
        y = 4;
    } else if (bestDir === BOTTOM) {
        x = 25 + spread;
        y = 45;
    } else if (bestDir === LEFT) {
        x = 4;
        y = 25 + spread;
    } else {
        x = 45;
        y = 25 + spread;
    }
    x = Math.max(4, Math.min(45, x));
    y = Math.max(4, Math.min(45, y));
    return new RoomPosition(x, y, room.name);
}

function radialParkGoal(room, pos, hub, creepName) {
    if (!hub) return null;
    let dx = pos.x - hub.x;
    let dy = pos.y - hub.y;
    if (!dx && !dy) {
        const dirs = [[0, -1], [1, 0], [0, 1], [-1, 0]];
        const pick = dirs[Math.abs(nameSpread(creepName || '')) % 4];
        dx = pick[0];
        dy = pick[1];
    }
    const dist = Math.max(Math.abs(dx), Math.abs(dy), 1);
    const spread = nameSpread(creepName || '');
    const tx = Math.max(4, Math.min(45, Math.round(hub.x + (dx / dist) * 12) + (Math.abs(dx) < Math.abs(dy) ? spread : 0)));
    const ty = Math.max(4, Math.min(45, Math.round(hub.y + (dy / dist) * 12) + (Math.abs(dy) <= Math.abs(dx) ? spread : 0)));
    if (tx === hub.x && ty === hub.y) return null;
    return new RoomPosition(tx, ty, room.name);
}

// milcpu: the dest-facing park goal only depends on (room, dest, name) and the
// static map exits, so it is built once per creep per tick. A fresh
// RoomPosition is handed out each call so callers never share an object.
const milCpu = require('milCpu');
const PARK_GOAL_MEMO = milCpu.tickBag();

function parkExitGoal(room, dest, creepName) {
    if (!room || !dest || dest === room.name) return null;
    const hit = milCpu.memoTick(PARK_GOAL_MEMO, milCpu.parkGoalKey(room.name, dest, creepName), Game.time, () => {
        const g = destExitParkGoal(room, dest, creepName);
        return g ? {x: g.x, y: g.y} : null;
    });
    return hit ? new RoomPosition(hit.x, hit.y, room.name) : null;
}

/**
 * Keep waiting remotes off the hub ring, spawn apron, and bunker roads.
 * Returns true only if a move was issued that can change position.
 */
Creep.prototype.parkOffBunkerTraffic = function (allowPath) {
    const room = this.room;
    if (!room || !room.controller || !room.controller.my) return false;
    if (this.fatigue > 0) return false;

    if (this.pos.isExit && this.pos.isExit()) {
        if (stepInlandOffExit(this)) return true;
    }

    const hub = ownedHubPos(room);
    const hubRange = hub ? this.pos.getRangeTo(hub) : 99;
    const {x, y} = this.pos;
    const nearEdge = x <= 2 || x >= 47 || y <= 2 || y >= 47;
    const onApron = spawnApronRange(room, x, y) <= 2;
    const allowSpawnExit = spawnParkExempt(this);
    const onSpawnExit = !allowSpawnExit && onSpawnExitTile(room, x, y);
    // Cheap exit first: the road look and both goal builds are only needed
    // when the creep is not already clear of the bunker. Same decision as before.
    // A creep on a spawn's 8 tiles is not clear — spawning needs that exit.
    if (!onSpawnExit && milCpu.parkEarlyExit(hubRange, nearEdge, onApron,
        () => !!(this.pos.checkForRoad && this.pos.checkForRoad()))) return false;
    const dest = this.memory && this.memory.destination;
    const goal = parkExitGoal(room, dest, this.name) || radialParkGoal(room, this.pos, hub, this.name);
    if (!onSpawnExit && goal && this.pos.getRangeTo(goal) <= 1 && hubRange > 6 && !onApron) return false;

    let bestDir = 0;
    let bestScore = parkTileScore(this.pos, hub, room, this.id, goal, allowSpawnExit);
    for (let dir = 1; dir <= 8; dir++) {
        const pos = this.pos.getAdjacentPosition(dir);
        const score = parkTileScore(pos, hub, room, this.id, goal, allowSpawnExit);
        if (score > bestScore) {
            bestScore = score;
            bestDir = dir;
        }
    }
    if (bestDir) {
        const result = this.move(bestDir);
        return result === OK || result === ERR_TIRED;
    }
    if (!allowPath || !goal) return false;
    if (this.pos.getRangeTo(goal) <= 1) return false;
    this.shibMove(goal, {range: 1});
    return true;
};

// One look over the 3x3 around the creep. Walls, roads and blocking structures
// come from this single lookAtArea instead of per-tile checkFor* calls.
function rangedWorkArea(room, pos) {
    const area = Object.create(null);
    if (!room || !pos || !room.lookAtArea) return area;
    const top = Math.max(0, pos.y - 1);
    const bottom = Math.min(49, pos.y + 1);
    const left = Math.max(0, pos.x - 1);
    const right = Math.min(49, pos.x + 1);
    const looks = room.lookAtArea(top, left, bottom, right, true) || [];
    for (let i = 0; i < looks.length; i++) {
        const look = looks[i];
        const key = look.x + ',' + look.y;
        const cell = area[key] || (area[key] = {
            x: look.x, y: look.y,
            wall: false, road: false, obstacle: false, obstacleStructure: null,
            terrain: null, creeps: [], powerCreeps: [], structures: [], sites: [], sources: [], minerals: [],
        });
        if (look.type === 'terrain') {
            cell.terrain = look.terrain;
            if (look.terrain === 'wall') cell.wall = true;
        } else if (look.type === 'structure' && look.structure) {
            cell.structures.push(look.structure);
            const type = look.structure.structureType;
            if (type === STRUCTURE_ROAD) cell.road = true;
            else if (OBSTACLE_OBJECT_TYPES.includes(type)) {
                cell.obstacle = true;
                if (!cell.obstacleStructure) cell.obstacleStructure = look.structure;
            }
        } else if (look.type === 'creep') {
            const creep = look.creep || look.object || look;
            if (creep) cell.creeps.push(creep);
        } else if (look.type === 'powerCreep') {
            const powerCreep = look.powerCreep || look.creep || look.object || look;
            if (powerCreep) {
                cell.powerCreeps.push(powerCreep);
                cell.creeps.push(powerCreep);
            }
        } else if (look.type === 'constructionSite') {
            const site = look.constructionSite || look.object || look;
            if (site) cell.sites.push(site);
        } else if (look.type === 'source') {
            const source = look.source || look.object || look;
            if (source) cell.sources.push(source);
        } else if (look.type === 'mineral') {
            const mineral = look.mineral || look.object || look;
            if (mineral) cell.minerals.push(mineral);
        }
    }
    return area;
}

function roadAt(pos, area) {
    const cell = area && area[pos.x + ',' + pos.y];
    if (cell) return cell.road;
    return !!(pos.checkForRoad && pos.checkForRoad());
}

function isHaulTrafficTile(pos, room, area) {
    if (!pos || !room) return false;
    if (roadAt(pos, area)) return true;
    if (spawnApronRange(room, pos.x, pos.y) <= 2) return true;
    const hub = ownedHubPos(room);
    return !!(hub && pos.getRangeTo(hub) <= 1);
}

function rangedWorkParkScore(pos, target, room, ignoreId, area) {
    if (!pos) return -Infinity;
    const cell = area && area[pos.x + ',' + pos.y];
    if (cell) {
        if (cell.wall || cell.obstacle) return -Infinity;
        if (pos.x <= 0 || pos.x >= 49 || pos.y <= 0 || pos.y >= 49) return -Infinity;
        if (typeof isTileWalkable === 'function') {
            const view = Object.create(pos);
            const creeps = cell.creeps || [];
            const powerCreeps = cell.powerCreeps || [];
            const structures = cell.structures || [];
            const sites = cell.sites || [];
            view.lookFor = function (type) {
                const t = String(type);
                if (t === 'powerCreep') return powerCreeps.slice();
                if (t.indexOf('creep') !== -1) return creeps.slice();
                if (t === 'structure') return structures.slice();
                if (t.indexOf('constructionSite') !== -1) return sites.slice();
                if (t === 'terrain') return cell.terrain ? [cell.terrain] : [];
                if (t === 'source') return (cell.sources || []).slice();
                if (t === 'mineral') return (cell.minerals || []).slice();
                return pos.lookFor ? pos.lookFor(type) : [];
            };
            view.lookForNearby = function (type, asArray, range) {
                const t = String(type);
                const r = typeof range === 'number' ? range : 1;
                const cells = Object.values(area);
                const out = [];
                for (let i = 0; i < cells.length; i++) {
                    const c = cells[i];
                    if (c.x != null && c.y != null && Math.max(Math.abs(c.x - pos.x), Math.abs(c.y - pos.y)) > r) continue;
                    const objs = t === 'powerCreep' ? (c.powerCreeps || [])
                        : t.indexOf('creep') !== -1 ? (c.creeps || [])
                        : t === 'structure' ? (c.structures || [])
                        : t.indexOf('constructionSite') !== -1 ? (c.sites || [])
                        : t === 'source' ? (c.sources || [])
                        : t === 'mineral' ? (c.minerals || [])
                        : [];
                    for (let j = 0; j < objs.length; j++) {
                        if (asArray) {
                            const entry = {x: c.x != null ? c.x : pos.x, y: c.y != null ? c.y : pos.y, type: t};
                            entry[t] = objs[j];
                            out.push(entry);
                        } else {
                            out.push(objs[j]);
                        }
                    }
                }
                return out;
            };
            view.checkForWall = function () { return cell.wall; };
            view.checkForRoad = function () { return cell.road; };
            view.checkForObstacleStructure = function () { return cell.obstacleStructure || null; };
            view.checkForCreep = function () { return creeps[0] || null; };
            view.checkForPowerCreep = function () { return powerCreeps[0] || null; };
            view.checkForRampart = function () {
                for (let i = 0; i < structures.length; i++) {
                    if (structures[i].structureType === 'rampart') return structures[i];
                }
                return null;
            };
            view.checkForContainer = function () {
                for (let i = 0; i < structures.length; i++) {
                    if (structures[i].structureType === 'container') return structures[i];
                }
                return null;
            };
            view.checkForSource = function () { return (cell.sources || [])[0] || null; };
            view.checkForMineral = function () { return (cell.minerals || [])[0] || null; };
            let walkable;
            try {
                walkable = isTileWalkable(view, ignoreId);
            } catch (e) {
                walkable = true;
                for (let i = 0; i < creeps.length; i++) {
                    if (!creeps[i] || creeps[i].id !== ignoreId) { walkable = false; break; }
                }
                if (walkable) {
                    for (let i = 0; i < sites.length; i++) {
                        if (sites[i] && OBSTACLE_OBJECT_TYPES.includes(sites[i].structureType)) { walkable = false; break; }
                    }
                }
            }
            if (!walkable) return -Infinity;
        } else {
            for (let i = 0; i < (cell.creeps || []).length; i++) {
                const occupant = cell.creeps[i];
                if (!occupant || occupant.id !== ignoreId) return -Infinity;
            }
            for (let i = 0; i < (cell.sites || []).length; i++) {
                const site = cell.sites[i];
                if (site && OBSTACLE_OBJECT_TYPES.includes(site.structureType)) return -Infinity;
            }
        }
    } else {
        if (pos.checkForWall && pos.checkForWall()) return -Infinity;
        if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) return -Infinity;
        if (pos.isExit && pos.isExit()) return -Infinity;
        if (pos.checkIfOutOfBounds && pos.checkIfOutOfBounds()) return -Infinity;
        if (!isTileWalkable(pos, ignoreId)) return -Infinity;
    }
    let score = 0;
    score -= pos.getRangeTo(target) * 3;
    if (roadAt(pos, area)) score -= 8;
    else score += 6;
    if (spawnApronRange(room, pos.x, pos.y) <= 2) score -= 10;
    const hub = ownedHubPos(room);
    if (hub && pos.getRangeTo(hub) <= 1) score -= 8;
    return score;
}

/**
 * In-range repair/build: drop leftover path so traffic does not wait for a
 * move that will never happen, then step off roads/apron toward the target.
 */
// After a successful yield move, remember the destination tile for this
// target. Later ticks at that tile skip even the single-tile road check
// (and waller/drone callers skip re-entering holdRangedWork at all via
// hasRangedYieldFor), so a parked repairer does not rescan its 3x3.
const RANGED_YIELD_MEMO = Object.create(null);
const RANGED_YIELD_PRUNE_TICKS = 100;
const RANGED_YIELD_DIRS = {
    1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1],
    5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1],
};
let rangedYieldPruneTick = -1;

function pruneRangedYieldMemo() {
    if (typeof Game === 'undefined' || !Game || Game.time === rangedYieldPruneTick) return;
    if (Game.time % RANGED_YIELD_PRUNE_TICKS !== 0) return;
    rangedYieldPruneTick = Game.time;
    const creeps = Game.creeps;
    for (const name in RANGED_YIELD_MEMO) {
        const row = RANGED_YIELD_MEMO[name];
        if (!row) {
            delete RANGED_YIELD_MEMO[name];
            continue;
        }
        const live = creeps && creeps[name];
        if (!live && (row.tick === undefined || Game.time - row.tick > RANGED_YIELD_PRUNE_TICKS)) {
            delete RANGED_YIELD_MEMO[name];
        }
    }
}

function rangedYieldTargetKey(target) {
    if (!target) return '';
    if (target.id) return target.id;
    const p = target.pos || target;
    return (p.roomName || '') + ':' + p.x + ',' + p.y;
}

function rangedYieldMemoFor(creep, target, range) {
    if (!creep || !creep.name || !target || !creep.pos) return null;
    const memo = RANGED_YIELD_MEMO[creep.name];
    if (!memo) return null;
    if (memo.id && creep.id && memo.id !== creep.id) return null;
    if (memo.roomName && creep.pos.roomName && memo.roomName !== creep.pos.roomName) return null;
    if (range !== undefined && memo.range !== undefined && memo.range > range) return null;
    return memo.targetKey === rangedYieldTargetKey(target)
        && creep.pos.x === memo.x && creep.pos.y === memo.y ? memo : null;
}

Creep.prototype.hasRangedYieldFor = function (target, range = 3) {
    return !!rangedYieldMemoFor(this, target, range);
};

Creep.prototype.onHaulTrafficTile = function () {
    if (!this.pos || !this.room) return false;
    return isHaulTrafficTile(this.pos, this.room);
};

Creep.prototype.holdRangedWork = function (target, range = 3) {
    clearShibMove(this);
    if (!target || !target.pos) return false;
    if (this.fatigue > 0) return false;
    if (this.memory && this.memory.moveBlocked === Game.time) return false;
    if (this.pos.getRangeTo(target) > range) return false;
    if (rangedYieldMemoFor(this, target, range)) return false;
    const room = this.room;
    if (!isHaulTrafficTile(this.pos, room)) return false;
    const area = rangedWorkArea(room, this.pos);

    let bestDir = 0;
    let bestScore = rangedWorkParkScore(this.pos, target, room, this.id, area);
    for (let dir = 1; dir <= 8; dir++) {
        const pos = this.pos.getAdjacentPosition(dir);
        if (!pos || pos.getRangeTo(target) > range) continue;
        const score = rangedWorkParkScore(pos, target, room, this.id, area);
        if (score > bestScore) {
            bestScore = score;
            bestDir = dir;
        }
    }
    if (!bestDir) return false;
    // Destination before move: real Screeps pos updates next tick, test
    // doubles update immediately — either way this is the tile we land on.
    let destX = this.pos.x;
    let destY = this.pos.y;
    const destPos = this.pos.getAdjacentPosition ? this.pos.getAdjacentPosition(bestDir) : null;
    const destRoom = (destPos && destPos.roomName) || this.pos.roomName || (room && room.name);
    if (destPos) {
        destX = destPos.x;
        destY = destPos.y;
    } else if (RANGED_YIELD_DIRS[bestDir]) {
        destX += RANGED_YIELD_DIRS[bestDir][0];
        destY += RANGED_YIELD_DIRS[bestDir][1];
    }
    const result = this.move(bestDir);
    if (result === OK) {
        markMoveBlocked(this);
        if (this.name) {
            pruneRangedYieldMemo();
            RANGED_YIELD_MEMO[this.name] = {
                targetKey: rangedYieldTargetKey(target),
                roomName: destRoom,
                x: destX,
                y: destY,
                id: this.id,
                range,
                tick: Game.time,
            };
        }
        return true;
    }
    return false;
};

// Access tiles around bunker obstacles. Walls/controller/power banks are
// excluded: almost every bunker tile is next to a wall, and combat waits on banks.
function nearIdleBlockingStructure(creep) {
    let nearby;
    try {
        nearby = creep.pos.lookForNearby(LOOK_STRUCTURES, true, 1);
    } catch (e) {
        return false;
    }
    if (!nearby || !nearby.length) return false;
    for (let i = 0; i < nearby.length; i++) {
        const s = nearby[i].structure;
        if (!s) continue;
        const type = s.structureType;
        if (type === STRUCTURE_WALL || type === STRUCTURE_CONTROLLER ||
            type === STRUCTURE_POWER_BANK || type === STRUCTURE_INVADER_CORE) continue;
        if (OBSTACLE_OBJECT_TYPES.includes(type)) return true;
    }
    return false;
}

function creepIdleState(creep) {
    const heap = global.creepHeap ? global.creepHeap(creep.name) : {};
    if (creep.memory) {
        if (creep.memory.idle !== undefined) {
            heap.idle = creep.memory.idle;
            delete creep.memory.idle;
        }
        if (creep.memory.idleSet !== undefined) {
            heap.idleSet = creep.memory.idleSet;
            delete creep.memory.idleSet;
        }
    }
    return heap;
}

Object.defineProperty(Creep.prototype, "idle", {
    configurable: true,
    get: function () {
        const heap = creepIdleState(this);
        if (heap.idleReadTick === Game.time) return heap.idleReadValue;
        const value = readIdle(this, heap);
        heap.idleReadTick = Game.time;
        heap.idleReadValue = value || 0;
        return heap.idleReadValue;
    },
    set: function (val) {
        const heap = creepIdleState(this);
        heap.idleReadTick = undefined;
        heap.idleReadValue = undefined;
        if (!val) {
            clearIdle(this);
            delete heap.idle;
            return;
        }
        noteIdle(this);
        heap.idle = val;
    }
});

function roomSourceKeepersLive(room) {
    // A room object without a creep list (stub, or not yet visible) has no
    // keepers to see. roomSourceKeepers would throw on room.creeps.filter.
    if (!room || !room.creeps) return false;
    const sks = typeof roomSourceKeepers === 'function' ? roomSourceKeepers(room) : null;
    return !!(sks && sks.length);
}

let _idleSiegeSquad = null;

function readIdle(creep, heap) {
        if (heap.idle === undefined) return 0;
        // A squad body must reach its role. Idle used to move it back to the
        // boost pad and then skip the squad step entirely.
        if (creep.memory) {
            if (!_idleSiegeSquad) _idleSiegeSquad = require('siegeSquad');
            if (_idleSiegeSquad.squadOwnsBody(creep.memory) || _idleSiegeSquad.boostsPending(creep.memory)) {
                delete heap.idle;
                delete heap.idleSet;
                return 0;
            }
        }

        const now = Game.time;
        const hostiles = creep.room.hostileCreeps;
        // Damage since the idle began wakes the role this tick. Start hits are
        // kept in the heap (no Memory schema). A missing record never wakes.
        const hitsDropped = heap.idleHits !== undefined && creep.hits < heap.idleHits;
        // A live source keeper can be absent from hostileCreeps. Reuse the
        // per-tick keeper list the SK code already builds for this room.
        const keeperLive = creep.room.name !== undefined && !!roomSourceKeepersLive(creep.room);
        if (heap.idle <= now ||
            (creep.ticksToLive >= 1485 || creep.hasActiveBodyparts(CLAIM)) ||
            (hostiles && hostiles.length) ||
            hitsDropped || keeperLive ||
            (INTEL[creep.room.name] && INTEL[creep.room.name].threatLevel)) {
            // A timer that simply ran out can be refreshed by the role this
            // tick. Hostiles, a fresh spawn, or a claim part drop the listing.
            if (heap.idle <= now && creep.ticksToLive < 1485
                && !(hostiles && hostiles.length)
                && !(INTEL[creep.room.name] && INTEL[creep.room.name].threatLevel)) {
                expireIdle(creep);
            } else {
                clearIdle(creep);
            }
            delete heap.idle;
            delete heap.idleSet;
            return 0;
        }

        // Sitting on an exit skips borderCheck and bounces between rooms.
        if (creep.pos.isExit()) {
            delete heap.idleSet;
            return 0;
        }

        if (creep.memory.moveBlocked === Game.time) {
            return heap.idle;
        }

        // 0-MOVE off a work tile must keep running so they can request a tow.
        // idleFor used to park them on the spawn apron and block eggs.
        // Exception: 0-MOVE upgraders. Their role publishes towDestination
        // before calling idleFor(5) (requestTowIfImmobile), and the tow
        // itself is driven by haulers, not by re-running the role. Holding
        // idle here lets economyIdleSkip skip the getter on most ticks
        // instead of re-running the full upgrader role (stand picks,
        // pad scans) every tick for a creep that cannot move anyway.
        // className is unset on real creeps, so this is the live path;
        // test doubles with className set already held via the path below.
        if (!creep.className && !creep.hasActiveBodyparts(MOVE) && !isIdleParked(creep)) {
            const role = creep.memory && creep.memory.role;
            if (role === 'upgrader') {
                heap.idleSet = true;
                return heap.idle;
            }
            clearIdle(creep);
            delete heap.idle;
            delete heap.idleSet;
            return 0;
        }

        const onSpawnExit = creep.pos && !spawnParkExempt(creep)
            && onSpawnExitTile(creep.room, creep.pos.x, creep.pos.y);
        if (!heap.idleSet || onSpawnExit) {
            const militaryCreep = creep.hasActiveBodyparts(ATTACK) || creep.hasActiveBodyparts(RANGED_ATTACK);
            const noMove = !creep.hasActiveBodyparts(MOVE);
            const parked = isIdleParked(creep);
            const role = (creep.memory && creep.memory.role) || '';
            const harvestRole = role.includes('Harvester');
            const harvestParked = parked && harvestRole;
            const dest = creep.memory && creep.memory.destination;
            const ownedHome = creep.room.controller && creep.room.controller.my;
            const offAssignedRemote = (role === 'remoteHarvester' && dest && creep.room.name !== dest)
                || ((role === 'remoteBuilder' || role === 'roadBuilder' || role === 'reserver') && ownedHome);
            let nearSource = false;
            // room.sources is already cached; lookForNearby walked the room look table every idle read.
            try {
                const sources = creep.room && creep.room.sources;
                if (sources) {
                    for (let i = 0; i < sources.length; i++) {
                        if (creep.pos.getRangeTo(sources[i]) <= 2) {
                            nearSource = true;
                            break;
                        }
                    }
                }
            } catch (e) { /* look can throw on some servers */
            }
            // Harvesters idle on the pad through regen. Forcing them off
            // (nearSource / pad road) just walks them back next tick.
            // Fled remotes next to a colony source must not camp the bunker.
            const stayForHarvest = !offAssignedRemote && (harvestParked || (harvestRole && nearSource));
            // Only sit next to impassible buildings when in position with no MOVE
            // (harvesters, upgraders, hub). Military holding a rampart stays put.
            // Off-pad remote harvesters still step off bunker roads so haul
            // can reach storage.
            // Colony haulers idle near the hub. parkOffBunkerTraffic pushes
            // waiting remotes to the edge, which left haulers on exits.
            // Idle creeps on a spawn's 8 tiles jam the egg. Step off first,
            // even if idleSet was already true. Military / hub / fastfill seats
            // are spawnParkExempt.
            if (onSpawnExit && creep.parkOffBunkerTraffic(true)) {
                return heap.idle || 1;
            }
            if (onSpawnExit) {
                creep.say(_.sample([ICONS.wait23, ICONS.wait21, ICONS.wait19, ICONS.wait17, ICONS.wait13, ICONS.wait11, ICONS.wait7, ICONS.wait10, ICONS.wait3, ICONS.wait1]), true);
                return heap.idle;
            }
            if ((militaryCreep && creep.pos.checkForRampart()) || (noMove && parked)) {
                heap.idleSet = true;
            } else if (!(creep.memory && creep.memory.role === 'hauler') && creep.parkOffBunkerTraffic(false)) {
                return heap.idle || 1;
            } else if ((!parked && nearIdleBlockingStructure(creep)) ||
                (!stayForHarvest && (creep.pos.checkForRoad() || creep.pos.checkForContainer() || nearSource))) {
                // 0-MOVE and not on a work tile: keep the role running so they can be towed.
                if (noMove) {
                    clearIdle(creep);
                    delete heap.idle;
                    delete heap.idleSet;
                    return 0;
                }
                const dir = findYieldDirection(creep, null, {improve: true});
                if (dir) {
                    creep.move(dir);
                    markMoveBlocked(creep);
                    return heap.idle || 1;
                }
                heap.idleSet = true;
            } else {
                heap.idleSet = true;
            }
        }

        creep.say(_.sample([ICONS.wait23, ICONS.wait21, ICONS.wait19, ICONS.wait17, ICONS.wait13, ICONS.wait11, ICONS.wait7, ICONS.wait10, ICONS.wait3, ICONS.wait1]), true);
        return heap.idle;
}

Object.defineProperty(Creep.prototype, 'isFull', {
    get: function () {
        if (this._isFullTick !== Game.time) {
            const cap = this.store.getCapacity();
            this._isFull = cap > 0 && this.store.getUsedCapacity() >= cap * 0.98;
            this._isFullTick = Game.time;
        }
        return this._isFull;
    },
    enumerable: false,
    configurable: true
});

// Per-tick memo of idle exit decisions, keyed by creep name. Repeated idleFor
// calls in one tick reuse the result, so a step is issued at most once per tick.
const IDLE_EXIT = {tick: -1, seen: Object.create(null)};

function idleExitMemo() {
    if (IDLE_EXIT.tick !== Game.time) {
        IDLE_EXIT.tick = Game.time;
        IDLE_EXIT.seen = Object.create(null);
    }
    return IDLE_EXIT.seen;
}

// Exit-tile decision. Only reached for creeps on 0/49 (see idleOffExitFirst).
function idleOffExitDecide(creep, p) {
    if (!(p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49)) return false;
    const mem = creep.memory;
    if (mem && (mem.military || mem.holdPortal || mem.grouped)) return false;
    if (isSquadCreep(creep) || isQuadCreep(creep)) return false;
    if (!exitBounceActive(creep) && (pathLeavesForSameRoomTarget(creep) || pathIsSameRoomDetour(creep))) return false;
    const dest = creepTravelRoom(creep);
    if (dest && dest !== creep.room.name) {
        const exits = Game.map.describeExits(creep.room.name);
        if (exits && ((p.x === 49 && exits[RIGHT] === dest) || (p.x === 0 && exits[LEFT] === dest)
            || (p.y === 0 && exits[TOP] === dest) || (p.y === 49 && exits[BOTTOM] === dest))) return false;
    }
    return stepInlandOffExit(creep);
}

// A non-exempt civilian never ends an idle tick on 0/49 (borderCheck does not
// run while idle). Exempt: military, squads/quads, holdPortal, and a dest-facing
// or same-room detour exit that borderCheck already declines to yank.
// Cheap pre-filter: interior creeps (not on or next to the exit ring) return
// before any squad, path, map, or memory lookup.
function idleOffExitFirst(creep) {
    const p = creep.pos;
    if (!p) return false;
    if (!(p.x <= 1 || p.x >= 48 || p.y <= 1 || p.y >= 48)) return false;
    const memo = idleExitMemo();
    const key = creep.name;
    if (key !== undefined && memo[key] !== undefined) return memo[key];
    const acted = idleOffExitDecide(creep, p);
    if (key !== undefined) memo[key] = acted;
    return acted;
}

Creep.prototype.idleFor = function (ticks = 0) {
    if (this.hits < this.hitsMax && this.hasActiveBodyparts(HEAL)) return this.heal(this);
    if (ticks > 0) {
        // A 0-MOVE upgrader cannot step off an exit and is towed into place.
        // Skip that step and keep the idle hold. Other roles keep the step-off.
        // MOVE is only read for upgraders, so other roles never evaluate it.
        const holdUpgrader = !!(this.memory && this.memory.role === 'upgrader'
            && !this.className && !this.hasActiveBodyparts(MOVE));
        if (!holdUpgrader) idleOffExitFirst(this);
        const startHeap = creepIdleState(this);
        if (startHeap.idle === undefined) startHeap.idleHits = this.hits;
        this.idle = Game.time + ticks;
        clearShibMove(this);
        const heap = creepIdleState(this);
        // 0-MOVE upgraders have no idle step-off to run; marking idleSet now
        // lets economyIdleSkip skip the getter on the very next tick.
        if (holdUpgrader) {
            heap.idleSet = true;
        } else {
            delete heap.idleSet;
        }
    } else {
        const heap = creepIdleState(this);
        clearIdle(this);
        delete heap.idle;
        delete heap.idleSet;
    }
    return true;
};

Creep.prototype.getActiveBodyparts = function (type) {
    if (this.className || !this.body) return 0;
    let cache = this._activePartCounts;
    if (!cache || cache.t !== Game.time) {
        cache = this._activePartCounts = {t: Game.time};
    }
    const hit = cache[type];
    if (hit !== undefined) return hit;
    let count = 0;
    for (let i = this.body.length; i-- > 0;) {
        if (this.body[i].hits > 0) {
            if (this.body[i].type === type) count++;
        } else break;
    }
    cache[type] = count;
    return count;
};

Creep.prototype.hasActiveBodyparts = function (type) {
    if (this.className || !this.body) return false;
    let cache = this._activeParts;
    if (!cache || cache.t !== Game.time) {
        cache = this._activeParts = {t: Game.time};
    }
    const hit = cache[type];
    if (hit !== undefined) return hit;
    let found = false;
    for (let i = this.body.length; i-- > 0;) {
        if (this.body[i].hits > 0) {
            if (this.body[i].type === type) {
                found = true;
                break;
            }
        } else break;
    }
    cache[type] = found;
    return found;
};


Creep.prototype.findSource = function (ignoreOthers = false) {
    if (!this.memory.other) this.memory.other = {};
    const sources = this.room.sources;
    let source;
    if (ignoreOthers) {
        source = _.sample(sources);
    } else {
        const claimed = new Set();
        const role = this.memory.role;
        for (const creep of this.room.myCreeps) {
            if (creep.id === this.id || creep.memory.role !== role) continue;
            const sid = (creep.memory.other && creep.memory.other.source) || creep.memory.assignment;
            if (sid) claimed.add(sid);
        }
        source = sources.find(s => !claimed.has(s.id));
    }
    if (source) {
        this.memory.other.source = source.id;
        return source.id;
    }
    return false;
};

Creep.prototype.skSafety = function (opts) {
    opts = opts || {};
    if (this.room.controller) {
        if (this.room.controller.safeMode) return false;
        if (this.room.controller.owner && FRIENDLIES.includes(this.room.controller.owner.username) && this.room.towers[0]) return false;
    }

    const threat = skThreat.skRoomThreat(this.room);
    const armed = skThreat.nearestArmed(threat, this.pos);
    const armedPos = armed && (armed.pos || armed);
    if (this.hits < this.hitsMax * 0.5 && armedPos && this.pos.getRangeTo(armedPos) <= 4) {
        this.fleeHome(true);
        return true;
    }

    // A lair inside range 4 that spawns in under 13 ticks. Guard on that lair
    // => step aside and keep cargo; no guard => fleeHome. Drop only under fire.
    if (this.memory.role !== 'SKAttacker' && this.memory.role !== 'invaderKillerSk') {
        const spook = remoteMining.civilianSkSpook(this);
        if (spook) {
            if (spook.drop) this.drop(RESOURCE_ENERGY);
            if (spook.stepAside) {
                skStepOut(this);
                return true;
            }
            if (!this.fleeHome(true)) this.idleFor(3);
            return true;
        }
    }

    const intel = INTEL[this.room.name];
    const isSkRoom = !!(threat.isSk || intel?.sk ||
        (global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(this.room.name)));
    if (!isSkRoom && (this.room.controller || intel)) return false;

    // Shot range only. A kite at range 7 stepped one tile out, then the path
    // stepped back — a two-tile pingpong. The matrix keeps the path outside.
    if (this.memory.fledSK) delete this.memory.fledSK;
    const shotRange = Math.min(3, opts.range || 3);
    if (this.memory.role !== 'SKAttacker' && skInShot(this, shotRange)) {
        skStepOut(this);
        return true;
    }

    // Civilians used to suicide on a core. Walk home instead. Transit roles
    // pass noSuicide so a core on the ring does not turn them around.
    // A deploying (level-0) core is not a shut — same rule as every other gate.
    if (!opts.noSuicide && remoteMining.coreBlocksRoom(this.room.name).block) {
        this.fleeHome(true);
        return true;
    }
    return false;
};

function roomSourceKeepers(room) {
    if (room._skCreepsTick !== Game.time) {
        room._skCreeps = room.creeps.filter(c => c.owner && c.owner.username === 'Source Keeper');
        room._skCreepsTick = Game.time;
    }
    return room._skCreeps;
}

/** Live keeper in range, or the object if wantObject. */
Creep.prototype.skThreatNear = function (pos, range, wantObject) {
    const room = this.room;
    if (!room || !pos) return wantObject ? undefined : false;
    range = range || 7;
    const sks = roomSourceKeepers(room);
    for (let i = 0; i < sks.length; i++) {
        if (sks[i].pos.inRangeTo(pos, range)) return wantObject ? sks[i] : true;
    }
    if (wantObject) return undefined;
    return !!this.skImminentLair(pos, range);
};

Creep.prototype.skImminentLair = function (pos, range) {
    const room = this.room;
    if (!room || !pos) return undefined;
    range = range || 7;
    const lairs = room.keeperLairs;
    for (let i = 0; i < lairs.length; i++) {
        const s = lairs[i];
        if (s.ticksToSpawn && s.ticksToSpawn < 13 && s.pos.inRangeTo(pos, range)) return s;
    }
    return undefined;
};


let hungryFillTick = -1;
const hungryFillCache = {};

function hungryFillIndex(room) {
    if (!room) return null;
    if (hungryFillTick !== Game.time) {
        hungryFillTick = Game.time;
        for (const key in hungryFillCache) delete hungryFillCache[key];
    }
    if (hungryFillCache[room.name] !== undefined) return hungryFillCache[room.name];
    // energyAvailable already counts spawn+extension energy. A full room has
    // an empty 3x3 index — skip the 60-extension walk.
    if ((room.energyAvailable || 0) >= (room.energyCapacityAvailable || 0)) {
        hungryFillCache[room.name] = null;
        return null;
    }
    const map = {};
    let n = 0;
    const add = (s) => {
        if (!s || !s.my || !s.store || s.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return;
        map[`${s.pos.x},${s.pos.y}`] = s;
        n++;
    };
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) add(spawns[i]);
    const extensions = room.extensions || [];
    for (let i = 0; i < extensions.length; i++) add(extensions[i]);
    const index = n ? map : null;
    hungryFillCache[room.name] = index;
    return index;
}

Creep.prototype.opportunisticFill = function () {
    if (!this.store[RESOURCE_ENERGY] || !this.room.level) return false;
    const index = hungryFillIndex(this.room);
    if (!index) return false;
    const x = this.pos.x;
    const y = this.pos.y;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            const s = index[`${x + dx},${y + dy}`];
            if (s) return this.transfer(s, RESOURCE_ENERGY) === OK;
        }
    }
    return false;
};

function withdrawMoveOpts(creep, destination) {
    const pos = destination && destination.pos;
    if (pos && creep.pos && pos.roomName === creep.pos.roomName) {
        return {range: 1, maxRooms: 1, maxOps: 800};
    }
    return {range: 1};
}

Creep.prototype.withdrawResource = function (destination = undefined, resourceType = RESOURCE_ENERGY, amount = undefined) {
    if (!destination) destination = Game.getObjectById(this.memory.energyDestination);
    else this.memory.energyDestination = destination.id;

    if (!destination) {
        this.memory.energyDestination = undefined;
        return false;
    }
    // Withdraw is same-room only. A stale id in another room walks the
    // creep onto an exit and holds energyDestination forever.
    if (destination.pos && this.pos && destination.pos.roomName
        && destination.pos.roomName !== this.pos.roomName) {
        delete this.memory.energyDestination;
        return false;
    }

    if (destination.resourceType && destination.resourceType !== resourceType) resourceType = destination.resourceType;
    else if (destination.store && !destination.store[resourceType]) {
        delete this.memory.energyDestination;
        return false;
    }

    if (destination instanceof Creep) {
        const result = destination.transfer(this, resourceType, amount);
        if (result === OK) {
            this.memory.lastWithdraw = destination.id;
            delete this.memory.energyDestination;
            clearShibMove(this);
            return true;
        }
        if (result === ERR_NOT_IN_RANGE) return this.shibMove(destination, withdrawMoveOpts(this, destination));
        delete this.memory.energyDestination;
        return false;
    }

    if (destination.store && destination.store[resourceType]) {
        const result = this.withdraw(destination, resourceType, amount);
        if (result === OK) {
            this.memory.lastWithdraw = destination.id;
            delete this.memory.energyDestination;
            clearShibMove(this);
            return true;
        }
        if (result === ERR_NOT_IN_RANGE) {
            this.shibMove(destination, withdrawMoveOpts(this, destination));
            return true;
        }
        delete this.memory.energyDestination;
        return false;
    } else if (destination.amount) {
        const result = this.pickup(destination);
        if (result === OK) {
            this.memory.lastWithdraw = destination.id;
            delete this.memory.energyDestination;
            clearShibMove(this);
            return true;
        }
        if (result === ERR_NOT_IN_RANGE) {
            this.shibMove(destination, withdrawMoveOpts(this, destination));
            return true;
        }
        delete this.memory.energyDestination;
        return false;
    }

    delete this.memory.energyDestination;
    clearShibMove(this);
    return false;
};

function energyTargetCounts(room) {
    if (room._energyTargetCounts && room._energyTargetCountsTick === Game.time) {
        return room._energyTargetCounts;
    }
    const counts = Object.create(null);
    const myCreeps = room.myCreeps || [];
    for (let i = 0; i < myCreeps.length; i++) {
        const dest = myCreeps[i].memory && myCreeps[i].memory.energyDestination;
        if (dest) counts[dest] = (counts[dest] || 0) + 1;
    }
    room._energyTargetCounts = counts;
    room._energyTargetCountsTick = Game.time;
    return counts;
}

function closestByRange(pos, list) {
    let best = null;
    let bestR = Infinity;
    for (let i = 0; i < list.length; i++) {
        const obj = list[i];
        const p = obj.pos || obj;
        const r = Math.max(Math.abs(pos.x - p.x), Math.abs(pos.y - p.y));
        if (r < bestR) {
            bestR = r;
            best = obj;
        }
    }
    return best;
}

/** Dropped / piles / pads / links with energy, once per room per tick. */
function energyPickupIndex(room) {
    if (room._energyPickupTick === Game.time) return room._energyPickup;
    room._energyPickupTick = Game.time;

    const piles = roomEnergyPiles(room);
    const dropped = room.droppedEnergy || [];
    const sources = room.sources || [];
    const sourcePadIds = Object.create(null);
    const containers = [];
    const roomContainers = room.containers || [];
    for (let i = 0; i < roomContainers.length; i++) {
        const s = roomContainers[i];
        if (!s || !s.store || !(s.store[RESOURCE_ENERGY] > 0)) continue;
        containers.push(s);
        for (let j = 0; j < sources.length; j++) {
            if (s.pos.isNearTo(sources[j])) {
                sourcePadIds[s.id] = 1;
                break;
            }
        }
    }
    const links = [];
    const roomLinks = room.links || [];
    for (let i = 0; i < roomLinks.length; i++) {
        const s = roomLinks[i];
        if (s && s.store && s.store[RESOURCE_ENERGY] > 0) links.push(s);
    }
    const ctrlContainer = global.resolveControllerContainer && global.resolveControllerContainer(room);
    const protoStorage = room.memory && room.memory.protoStorage
        ? Game.getObjectById(room.memory.protoStorage) : undefined;

    room._energyPickup = {
        piles,
        dropped,
        containers,
        links,
        sourcePadIds,
        factory: factoryUnpackingEnergy(room) ? room.factory : null,
        protoStorage,
        storageEnergy: room.storage ? (room.storage.store[RESOURCE_ENERGY] || 0) : 0,
        terminalEnergy: room.terminal ? (room.terminal.store[RESOURCE_ENERGY] || 0) : 0,
        includeContainers: !room.storage || ((room.myCreeps && room.myCreeps.length) < 4) || (room.energyState || 0) < 2,
        includeLinks: (room.energyState || 0) < 2,
        ctrlContainerId: ctrlContainer && ctrlContainer.id,
        hubLink: room.memory && room.memory.hubLink ? Game.getObjectById(room.memory.hubLink) : null,
        controllerLink: room.memory && room.memory.controllerLink ? Game.getObjectById(room.memory.controllerLink) : null,
        hubManaged: hasLiveHubManager(room),
    };
    return room._energyPickup;
}

// Same rule as the includeLinks pick: never the controller link (upgrader feed), never a trickle.
function linkWorthPickup(creep, room, link) {
    const ctrlId = room && room.memory && room.memory.controllerLink;
    // Mobile upgraders may still draw from their own link.
    if (ctrlId && link.id === ctrlId && !(creep.memory && creep.memory.role === 'upgrader')) return false;
    const linkCap = (typeof LINK_CAPACITY === 'number' && LINK_CAPACITY) || 800;
    const free = creep.store.getFreeCapacity();
    return (link.store[RESOURCE_ENERGY] || 0) >= Math.min(free, linkCap) * 0.5;
}

// Leftover enemy stores we can withdraw from (engine processor/intents/creeps/withdraw):
// refused under a non-public rampart that is not ours, under the owner's safe
// mode, and always from nuker/powerBank. Unowned rooms keep the storage/terminal
// scope. A claimed room (memory.hostileLoot) drains every hostile store, destroys
// each one once empty, and turns the nuker into a ruin only after our own
// storage can bank it. Per-tick cached on the room.
function lootNoWithdraw(type) {
    return type === STRUCTURE_NUKER || type === STRUCTURE_POWER_BANK;
}

function lootBlockedByRampart(pos) {
    const r = pos.checkForRampart(true);
    return !!(r && !r.my);
}

function hostileLootTargets(room) {
    if (room._lootTick === Game.time) return room._loot;
    room._lootTick = Game.time;
    const out = room._loot = [];
    const ctrl = room.controller;
    if (ctrl && ctrl.safeMode && !ctrl.my) return out;
    const owned = !!(ctrl && ctrl.my);
    const pool = owned ? (room.structures || []) : (room.hostileStructures || []);
    let nuker = null;
    let loaded = 0;
    for (let i = 0; i < pool.length; i++) {
        const s = pool[i];
        if (!s.store) continue;
        // Owned room: only structures with an owner that is not us. Containers
        // (no owner) are ordinary pickup.
        if (owned && s.my !== false) continue;
        if (!owned && s.structureType !== STRUCTURE_STORAGE && s.structureType !== STRUCTURE_TERMINAL) continue;
        const used = s.store.getUsedCapacity() || 0;
        if (lootNoWithdraw(s.structureType)) {
            if (used > 0) nuker = s;
            continue;
        }
        if (!used) {
            if (owned) s.destroy();
            continue;
        }
        loaded++;
        if (!(s.store[RESOURCE_ENERGY] > 0) || lootBlockedByRampart(s.pos)) continue;
        out.push(s);
    }
    if (owned && !loaded) {
        if (nuker && room.storage && room.storage.my) nuker.destroy();
        else if (!nuker && room.memory) delete room.memory.hostileLoot;
    }
    return out;
}

// BEGIN pickupDestLive
function pickupDestLive(dest, roomName) {
    if (!dest) return false;
    if (roomName && dest.pos && dest.pos.roomName && dest.pos.roomName !== roomName) return false;
    if (dest.amount > 0) return true;
    return !!(dest.store && dest.store.getUsedCapacity(RESOURCE_ENERGY) > 0);
}
// END pickupDestLive

// Pile size one claim needs, for carriers bigger than 400 free.
const DROPPED_SHARE_CAP = 100;

/**
 * Dropped pile worth one more claim. A quarter of free capacity alone meant a
 * 1500 hauler ignored anything under 375, so tombstone leftovers beside the
 * spawn (E43S9: 228, 279, 202 energy) decayed to nothing. The capped share
 * keeps small carriers on the old rule; closest-by-range still prefers
 * storage over a far pile.
 */
function droppedPileWorthClaim(amount, claimedCount, penalty, freeCapacity) {
    const share = Math.min(freeCapacity * 0.25, DROPPED_SHARE_CAP);
    return amount >= ((claimedCount || 0) + (penalty || 1)) * share;
}

Creep.prototype.locateEnergy = function (room = this.room) {
    if (this.memory.energyDestination) {
        const dest = Game.getObjectById(this.memory.energyDestination);
        // Drop a dest that is gone, empty, or in another room. Withdraw is
        // same-room only; a stale id walks the creep onto an exit.
        if (!pickupDestLive(dest, room && room.name)) {
            delete this.memory.energyDestination;
            clearShibMove(this);
        } else if (dest.structureType === STRUCTURE_LINK
            // The hub link is claimed explicitly by the hauler path, so it is exempt here.
            && !(room.memory && dest.id === room.memory.hubLink)
            && !linkWorthPickup(this, room, dest)) {
            delete this.memory.energyDestination;
            clearShibMove(this);
        } else if (this.memory.role === 'hauler' && isRoomStockpile(room, dest) && !haulerNeedsStockpileEnergy(room)) {
            delete this.memory.energyDestination;
            clearShibMove(this);
        } else {
            return true;
        }
    }

    const freeCapacity = this.store.getFreeCapacity();
    const targetCounts = energyTargetCounts(room);
    const claimed = (id) => targetCounts[id] || 0;
    const claimEnergy = (id) => {
        this.memory.energyDestination = id;
        if (id) targetCounts[id] = (targetCounts[id] || 0) + 1;
        return true;
    };

    const isAlliedRoom = room.controller && room.controller.owner && !room.controller.my;
    if (isAlliedRoom) {
        if (room.controller.safeMode) return false;
        const potentialEnergy = [];
        const dropped = room.droppedEnergy || [];
        for (let i = 0; i < dropped.length; i++) {
            const r = dropped[i];
            if (r.amount >= (claimed(r.id) + 1) * (freeCapacity * 0.5)) potentialEnergy.push(r);
        }
        if (room.storage && !room.storage.pos.checkForRampart(true) && room.storage.store[RESOURCE_ENERGY] > 0) {
            potentialEnergy.push(room.storage);
        }
        if (room.terminal && !room.terminal.pos.checkForRampart(true) && room.terminal.store[RESOURCE_ENERGY] > TERMINAL_ENERGY_BUFFER) {
            potentialEnergy.push(room.terminal);
        }
        const closest = closestByRange(this.pos, potentialEnergy);
        if (closest) return claimEnergy(closest.id);
        return false;
    }

    // Hostile loot. Owned rooms only after a claim left stores standing
    // (memory.hostileLoot); skip the structures walk otherwise. One claimed
    // target per creep: the old loop shibMoved to every rampart-sealed store in
    // one tick and fell through, which sent pre-claim drones out the edge.
    if (!(room.controller && room.controller.my) || (room.memory && room.memory.hostileLoot)) {
        const loot = hostileLootTargets(room);
        let best = null;
        let bestRange = Infinity;
        for (let i = 0; i < loot.length; i++) {
            const s = loot[i];
            if (s.store[RESOURCE_ENERGY] < (claimed(s.id) + 1) * (freeCapacity * 0.5)) continue;
            const r = this.pos.getRangeTo(s);
            if (r < bestRange) {
                best = s;
                bestRange = r;
            }
        }
        if (best) return claimEnergy(best.id);
    }

    const idx = energyPickupIndex(room);
    const role = this.memory.role;
    const potentialEnergy = [];

    if (!room.storage && room.controller && room.controller.my && !NO_REMOTE_HAULER_PICKUP.has(role)) {
        const myCreeps = room.myCreeps;
        for (let i = 0; i < myCreeps.length; i++) {
            const c = myCreeps[i];
            if ((c.memory.role === 'remoteHauler' || c.memory.role === 'powerHauler') && c.store[RESOURCE_ENERGY] > 0 && !c.memory.storageDestination && c.pos.getRangeTo(room.controller) <= 10) {
                potentialEnergy.push(c);
            }
        }
    }

    if (role === 'hauler') {
        if (idx.factory) return claimEnergy(idx.factory.id);
        const hubLink = idx.hubLink;
        if (!idx.hubManaged && hubLink && hubLink.store[RESOURCE_ENERGY] > 0) {
            const upgrader = stationaryUpgrader(room);
            const controllerLink = idx.controllerLink;
            const controllerEnergy = controllerLink ? controllerLink.store[RESOURCE_ENERGY] : 0;
            const hubEnergy = hubLink.store[RESOURCE_ENERGY];
            let preferHub = !room.storage || room.energyState <= 2 || !upgrader || !controllerLink ||
                controllerEnergy > LINK_CAPACITY * 0.5;
            if (!preferHub && room.energyState >= 3) {
                const controllerNeedsFeed = controllerEnergy < LINK_CAPACITY * 0.25;
                const hubHasSurplus = hubEnergy >= LINK_CAPACITY * 0.85;
                preferHub = hubHasSurplus || !controllerNeedsFeed;
            }
            if (preferHub) return claimEnergy(hubLink.id);
        }
    }

    for (let i = 0; i < idx.piles.length; i++) potentialEnergy.push(idx.piles[i]);
    if (idx.factory) potentialEnergy.push(idx.factory);

    if (role !== 'shuttle') {
        const pullStockpile = role !== 'hauler' || haulerNeedsStockpileEnergy(room);
        // storageEnergy > 0 is required: `0 > terminalEnergy - BUFFER` is true whenever the terminal is below the buffer.
        if (pullStockpile && idx.storageEnergy > 0 && idx.storageEnergy > (room.terminal ? idx.terminalEnergy - TERMINAL_ENERGY_BUFFER : 0)) {
            potentialEnergy.push(room.storage);
        } else if (pullStockpile && idx.terminalEnergy > TERMINAL_ENERGY_BUFFER) {
            potentialEnergy.push(room.terminal);
        } else if (pullStockpile && idx.protoStorage && idx.protoStorage.store[RESOURCE_ENERGY] > 0) {
            potentialEnergy.push(idx.protoStorage);
        }
    }

    const filterPenalty = role === 'drone' ? 2 : 1;
    for (let i = 0; i < idx.dropped.length; i++) {
        const r = idx.dropped[i];
        if (droppedPileWorthClaim(r.amount, claimed(r.id), filterPenalty, freeCapacity)) potentialEnergy.push(r);
    }

    if (CONTAINER_ENERGY_ROLES.has(role) || idx.includeContainers) {
        const skipSourcePads = role === 'remoteBuilder' || role === 'roadBuilder';
        const containers = idx.containers;
        for (let i = 0; i < containers.length; i++) {
            const s = containers[i];
            if (s.id === idx.ctrlContainerId && room.level !== 8) continue;
            if (skipSourcePads && idx.sourcePadIds[s.id] && (s.store[RESOURCE_ENERGY] || 0) < 1600) continue;
            if (!claimed(s.id) || s.store[RESOURCE_ENERGY] > (claimed(s.id) + 1) * (freeCapacity * 0.5)) {
                potentialEnergy.push(s);
            }
        }
    }

    if (idx.includeLinks && role !== 'shuttle') {
        const skipHub = role === 'hauler' && idx.hubManaged;
        const hubId = room.memory && room.memory.hubLink;
        // The controller link feeds the upgrader; it is a sink, never a pickup.
        const ctrlLinkId = idx.controllerLink && idx.controllerLink.id;
        const linkCap = (typeof LINK_CAPACITY === 'number' && LINK_CAPACITY) || 800;
        for (let i = 0; i < idx.links.length; i++) {
            const s = idx.links[i];
            if (skipHub && s.id === hubId) continue;
            if (ctrlLinkId && s.id === ctrlLinkId && role !== 'upgrader') continue;
            // Skip trickle links that cannot fill a meaningful share of this creep;
            // a far link with a few dozen energy wastes the trip. Same claimed-share rule as containers.
            if ((s.store[RESOURCE_ENERGY] || 0) < (claimed(s.id) + 1) * Math.min(freeCapacity, linkCap) * 0.5) continue;
            potentialEnergy.push(s);
        }
    }

    const closest = closestByRange(this.pos, potentialEnergy);
    if (closest) return claimEnergy(closest.id);
    return false;
};

function haulerFillStore(creep) {
    if (typeof global.creepHeap === 'function') return global.creepHeap(creep.name);
    return creep.memory;
}

function extensionFillOrigin(creep) {
    const pos = creep.pos;
    if (pos && pos.x != null && pos.y != null) return pos;
    const hub = creep.room && creep.room.hub;
    if (hub && hub.x != null && hub.y != null) return hub;
    return null;
}

function noteStaleFill(creep, structure) {
    if (!creep || !structure) return;
    const type = structure.structureType;
    if (type !== STRUCTURE_SPAWN && type !== STRUCTURE_EXTENSION) return;
    creep._fillSkip = structure.id;
}

function clearExtensionFill(creep) {
    const store = haulerFillStore(creep);
    if (store && store.fillQ && store.fillQ.length) store.fillQ = [];
}

function extensionFillTarget(creep, targets) {
    const store = haulerFillStore(creep);
    const group = creep.memory && creep.memory.haulerGroup != null ? creep.memory.haulerGroup : -1;
    let queue = store.fillG === group && store.fillQ ? store.fillQ : [];
    let open = targets;
    if (creep._fillSkip) {
        const skip = creep._fillSkip;
        const trimmed = [];
        for (let i = 0; i < queue.length; i++) {
            if (queue[i] !== skip) trimmed.push(queue[i]);
        }
        queue = trimmed;
        open = [];
        for (let i = 0; i < targets.length; i++) {
            const s = targets[i];
            if (s && s.id !== skip) open.push(s);
        }
    }
    const stepped = stepExtensionFill(extensionFillOrigin(creep), open, queue);
    store.fillQ = stepped.queue;
    store.fillG = group;
    return stepped.target;
}

Creep.prototype.haulerDelivery = function () {
    // A tower under the fill line beats a destination we already started
    // walking toward. Otherwise a storage dump keeps the load while towers drain.
    const carriedEnergy = this.store[RESOURCE_ENERGY] || 0;
    const carriedOther = this.store.getUsedCapacity() > carriedEnergy;
    if (carriedOther) {
        const current = this.memory.storageDestination && Game.getObjectById(this.memory.storageDestination);
        if (current && current.structureType === STRUCTURE_TOWER) {
            delete this.memory.storageDestination;
            clearShibMove(this);
        }
    } else if (carriedEnergy > 0 && this.room.controller && this.room.controller.my && this.room.controller.level >= 3) {
        const floor = towerFillFloor(this.room);
        // Per-room, per-tick negative cache: if no tower was under the floor
        // for an earlier hauler this tick, skip the closest-tower search for
        // later haulers. A positive result is never cached as a tower object,
        // because the closest tower depends on creep position.
        let tower = null;
        const towerRoom = this.room;
        const towerCacheHit = towerRoom._towerUnderFloorTick === Game.time
            && towerRoom._towerUnderFloorFloor === floor;
        if (!towerCacheHit || towerRoom._towerUnderFloor) {
            tower = closestTowerUnder(this.pos, towerRoom, floor);
            towerRoom._towerUnderFloorTick = Game.time;
            towerRoom._towerUnderFloorFloor = floor;
            towerRoom._towerUnderFloor = !!tower;
        }
        if (tower && this.memory.storageDestination !== tower.id) {
            const current = this.memory.storageDestination && Game.getObjectById(this.memory.storageDestination);
            const stickTower = current && current.structureType === STRUCTURE_TOWER
                && (current.store[RESOURCE_ENERGY] || 0) < floor;
            if (!stickTower) {
                this.memory.storageDestination = tower.id;
                if (current) clearShibMove(this);
            }
        }
    }

    if (this.memory.storageDestination) {
        let storageItem = Game.getObjectById(this.memory.storageDestination);
        if (storageItem && storageItem.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            for (let resourceType in this.store) {
                const moved = Math.min(this.store[resourceType] || 0, storageItem.store.getFreeCapacity(resourceType) || 0);
                let result = this.transfer(storageItem, resourceType);
                if (result === OK) {
                    noteNukerEnergyDeposit(storageItem, resourceType, moved);
                    // A transfer without an amount moves min(carried, free), so
                    // afterwards the hauler is empty of this resource or the
                    // target is full. Clear the destination and path so fill
                    // priority is replanned on the next call.
                    delete this.memory.storageDestination;
                    clearShibMove(this);
                    return true;
                } else if (result === ERR_NOT_IN_RANGE) {
                    this.shibMove(storageItem, {range: 1, maxRooms: 1, maxOps: 800, honorMaxOps: true});
                    return true;
                } else if (result === ERR_FULL) {
                    delete this.memory.storageDestination;
                    clearShibMove(this);
                    noteStaleFill(this, storageItem);
                }
            }
        } else {
            noteStaleFill(this, storageItem);
            delete this.memory.storageDestination;
            clearShibMove(this);
        }
    }

    if (this.store.getUsedCapacity() > this.store[RESOURCE_ENERGY]) {
        let target = this.room.terminal || this.room.storage;
        if (target) {
            this.memory.storageDestination = target.id;
            return true;
        }
    }

    let targets = haulerFillTargets(this.room, hungrySpawnEnergy(this.room));
    const allLabs = this.room.labs || [];

    if (targets.length) {
        const haulers = roomHaulers(this.room);
        if (haulers.length >= 2) {
            if (this.memory.haulerGroup === undefined) {
                const otherGroups = new Set();
                for (let i = 0; i < haulers.length; i++) {
                    if (haulers[i].name !== this.name && haulers[i].memory.haulerGroup !== undefined) {
                        otherGroups.add(haulers[i].memory.haulerGroup);
                    }
                }
                if (otherGroups.size === 0) {
                    let firstName = haulers[0].name;
                    for (let i = 1; i < haulers.length; i++) {
                        if (haulers[i].name < firstName) firstName = haulers[i].name;
                    }
                    this.memory.haulerGroup = this.name === firstName ? 0 : 1;
                } else {
                    this.memory.haulerGroup = otherGroups.has(0) ? 1 : 0;
                }
            }
            const extHeap = global.roomHeap ? global.roomHeap(this.room.name) : this.room.memory;
            if (!extHeap.extensionGroups || extHeap.extensionGroupLevel !== this.room.level) {
                const hub = this.room.hub;
                if (hub) {
                    const left = [];
                    const right = [];
                    const extensions = this.room.extensions || [];
                    for (let i = 0; i < extensions.length; i++) {
                        const e = extensions[i];
                        if (e.pos.x < hub.x) left.push(e.id);
                        else right.push(e.id);
                    }
                    extHeap.extensionGroups = [left, right];
                    extHeap.extensionGroupLevel = this.room.level;
                }
            }
            if (extHeap.extensionGroups && this.memory.haulerGroup !== undefined) {
                if (!this.room._haulerGroupSets || this.room._haulerGroupSetsTick !== Game.time) {
                    this.room._haulerGroupSetsTick = Game.time;
                    this.room._haulerGroupSets = [
                        new Set(extHeap.extensionGroups[0] || []),
                        new Set(extHeap.extensionGroups[1] || []),
                    ];
                }
                const myExtensionIds = this.room._haulerGroupSets[this.memory.haulerGroup];
                if (myExtensionIds) {
                    const grouped = [];
                    for (let i = 0; i < targets.length; i++) {
                        const s = targets[i];
                        if (s.structureType === STRUCTURE_SPAWN || myExtensionIds.has(s.id)) grouped.push(s);
                    }
                    if (grouped.length) targets = grouped;
                }
            }
        } else {
            delete this.memory.haulerGroup;
        }
        // Nearest-next pocket, cached on the creep. A low tower already
        // claimed the load above. Labs and the controller pad stay below.
        const spawnTarget = extensionFillTarget(this, targets);
        if (spawnTarget) {
            this.memory.storageDestination = spawnTarget.id;
            return true;
        }
    } else {
        clearExtensionFill(this);
    }

    const hubLink = Game.getObjectById(this.room.memory.hubLink);
    const controllerLink = Game.getObjectById(this.room.memory.controllerLink);
    const rcl = (this.room.controller && this.room.controller.level) || this.room.level || 0;
    const hubManagerLive = hasLiveHubManager(this.room);
    const controllerEnergy = controllerLink ? (controllerLink.store[RESOURCE_ENERGY] || 0) : 0;
    const hubOpen = hubLink && controllerLink && hubLink.store.getFreeCapacity(RESOURCE_ENERGY) > 0;
    // Hub manager stages RCL8 maintenance. With no manager, a hauler has to put
    // storage energy on the hub link or the controller link never refills.
    if (hubOpen && (
        (rcl < 8 && usableEnergyState(this.room) >= 2 && roomHasPositiveFlow(this.room))
        || (rcl >= 8 && !hubManagerLive && controllerEnergy < RCL8_CONTROLLER_LINK_MIN
            && (this.room.rawEnergy || 0) > 10000)
    )) {
        targets.push(hubLink);
    }

    const haulerEnergyInfo = this.room.energyInfo;
    const haulerTrend = (haulerEnergyInfo && haulerEnergyInfo.trend) || 0;
    const haulerFlowOk = this.room.energyState >= 2 && haulerTrend >= 0;
    if (haulerFlowOk) {
        const labStructMem = this.room.memory._structureMemory;
        const producingBoost = this.room.memory.producingBoost;
        targets = targets.concat(allLabs.filter(s => {
            if (s.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return false;
            if (producingBoost) return true;
            const mem = labStructMem && labStructMem[s.id];
            return mem && (mem.itemNeeded || mem.neededBoost);
        }));
    }

    if (rcl < 8 || roomCanBurnSurplus(this.room)) {
        const warehouse = resolveColonyWarehouse(this.room);
        if (shouldPreferControllerPad(this.room, warehouse)) {
            const pad = colonyControllerPadDump(this.room);
            if (pad) {
                const free = pad.store.getFreeCapacity(RESOURCE_ENERGY) || 0;
                const minFree = (this.room.storage || this.room.terminal) ? 200 : 0;
                if (free > minFree) targets.push(pad);
            }
        }
    }

    // A full room still fills towers, spawns, labs, and the nuker above.
    // Extra energy stays on the creep instead of being packed into the store.
    const holdEnergy = lowPower.isOn(this.room);
    if (!holdEnergy && this.room.terminal && this.room.terminal.store.getFreeCapacity() > this.store[RESOURCE_ENERGY] && this.room.terminal.store.getUsedCapacity(RESOURCE_ENERGY) < terminalEnergyTarget()) targets.push(this.room.terminal);

    let target = closestByRange(this.pos, targets);
    if (target) {
        this.memory.storageDestination = target.id;
        return true;
    }

    // Fill nuker from the stockpile. Afford from raw + batteries; leave the
    // liquid operating buffer in the warehouse.
    if (haulerShouldFillNuker(this.room)) {
        this.memory.storageDestination = this.room.nuker.id;
        return true;
    }

    if (!holdEnergy && this.room.storage && this.room.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0 && this.memory.lastWithdraw !== this.room.storage.id) {
        this.memory.storageDestination = this.room.storage.id;
        return true;
    }

    // Drip the controller pad if parked upgraders would idle. Surplus fill
    // already went through shouldPreferControllerPad above.
    if ((rcl < 8 || roomCanBurnSurplus(this.room)) && controllerPadNeedsHaulerFill(this.room)) {
        const pad = colonyControllerPadDump(this.room);
        if (pad) {
            this.memory.storageDestination = pad.id;
            return true;
        }
    }

    // Leftover after a cancelled fill. locateEnergy will not pull this back
    // out of storage unless a real sink exists. A loaded hauler with nothing
    // to fill still dumps to storage or terminal — sitting with a tank is
    // worse than one deposit, including in a full (low-power) room.
    const dump = warehouseEnergyDump(this.room);
    if (dump) {
        this.memory.storageDestination = dump.id;
        return true;
    }
    return false;
};


// BEGIN warehouseEnergyDump
function warehouseEnergyDump(room) {
    if (!room) return null;
    const storage = room.storage;
    if (storage && storage.store && (storage.store.getFreeCapacity(RESOURCE_ENERGY) || 0) > 0) {
        return storage;
    }
    const terminal = room.terminal;
    if (terminal && terminal.store && (terminal.store.getFreeCapacity(RESOURCE_ENERGY) || 0) > 0) {
        return terminal;
    }
    return null;
}
// END warehouseEnergyDump

// Extensions set spawn body size. Until a rebuild finishes or the room reaches
// its RCL extension cap, spawn and extension sites go before the urgent list.
function extensionsStarved(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (room.memory && room.memory.rebuild && room.memory.rebuild.on) return true;
    const table = typeof CONTROLLER_STRUCTURES !== 'undefined' ? CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION] : null;
    const cap = table ? (table[room.controller.level] || 0) : 0;
    if (!cap) return false;
    if ((room.extensions || []).length >= cap) return false;
    return (room.constructionSites || []).some(s => s.structureType === STRUCTURE_EXTENSION);
}

Creep.prototype.constructionWork = function (scope) {
    const barriersOnly = scope === 'barriers';
    const roadsOnly = scope === 'roads';
    const room = this.room;
    const scan = getConstructionScan(room);
    const intel = scan.intel;
    const claimedIds = scan.claimedIds;
    const damage = scan.damage;
    const sites = scan.sites;
    const skipBag = global._pfSkipWork;
    const available = (list) => list.filter(s => !claimedIds.has(s.id)
        && !(skipBag && skipBag[s.id] > Game.time));

    const assign = (site, task, targetHits) => {
        this.memory.constructionSite = site.id;
        this.memory.task = task;
        this.memory.sitePos = {x: site.pos.x, y: site.pos.y, roomName: site.pos.roomName};
        if (targetHits !== undefined) this.memory.targetHits = targetHits;
        claimedIds.add(site.id);
        return true;
    };
    const build = (site) => assign(site, 'build');
    const repair = (site, targetHits) => assign(site, 'repair', targetHits);
    const buildClosest = (list) => {
        const open = available(list);
        return open.length && build(closestByRange(this.pos, open) || open[0]);
    };
    let site;

    const pickCombatBarriers = () => {
        fillScanDamage(scan, room, {barriers: true});
        let site = available(damage.walls).find(s => s.hits < 5000) || available(damage.ramparts).find(s => s.hits < 5000);
        if (site) return repair(site, 12500);
        if (intel && intel.threatLevel && (!this.room.controller || !this.room.controller.safeMode)) {
            if (!scan._combatNearDone) {
                const dangerous = [];
                const hostiles = room.hostileCreeps || [];
                for (let i = 0; i < hostiles.length; i++) {
                    const c = hostiles[i];
                    if (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK)
                        || c.hasActiveBodyparts(WORK)) dangerous.push(c);
                }
                scan._combatNear = dangerous.length
                    ? weakestBarrierNearHostiles(damage.allBarriers, dangerous)
                    : null;
                scan._combatNearDone = true;
            }
            const near = scan._combatNear;
            if (near && !claimedIds.has(near.id)) return repair(near, near.hits + 25000);
        }
        return false;
    };

    const pickUnsafeRampartWork = () => {
        const rampartSites = sites.byType[STRUCTURE_RAMPART];
        if (rampartSites && rampartSites.length) return buildClosest(rampartSites);
        fillScanDamage(scan, room, {barriers: true});
        const unsafeRamparts = available(damage.ramparts).filter(s => s.hits < SAFE_RAMPART_HITS);
        if (unsafeRamparts.length) {
            const target = _.min(unsafeRamparts, 'hits');
            return repair(target, SAFE_RAMPART_HITS);
        }
        return false;
    };

    const wallBarrierSites = () => sites.barriers.filter(s => s.structureType === STRUCTURE_WALL);
    const allowRoads = allowRoadMaintenance(room, roadsOnly);
    const roadKeep = scan.roadKeep;
    const onPlanRoad = (s) => !roadKeep || roadKeep.has(s.pos.x + 'x' + s.pos.y);
    const roadSites = allowRoads ? sites.roads.filter(onPlanRoad) : [];
    const plannedRoads = () => {
        fillScanDamage(scan, room, {roads: true});
        return damage.roads.filter(onPlanRoad);
    };

    if (roadsOnly) {
        fillScanDamage(scan, room, {containers: true, roads: true});
        const sources = room.sources || [];
        if (sources.length) {
            const padSites = available(sites.byType[STRUCTURE_CONTAINER] || []).filter((s) => {
                for (let i = 0; i < sources.length; i++) {
                    if (s.pos.isNearTo(sources[i])) return true;
                }
                return false;
            });
            if (padSites.length) return buildClosest(padSites);
        }
        if (roadSites.length) return buildClosest(roadSites);
        const damagedRoads = plannedRoads();
        site = weakestByHitsRatio(available(damagedRoads).filter(s => s.hits < s.hitsMax * 0.5));
        if (site) return repair(site, site.hitsMax * 0.8);
        site = weakestByHitsRatio(available(damagedRoads).filter(s => s.hits < s.hitsMax * 0.75));
        if (site) return repair(site, site.hitsMax * 0.75);
        clearConstructionMemory(this);
        return false;
    }

    if (barriersOnly) {
        fillScanDamage(scan, room, {barriers: true});
        const combat = pickCombatBarriers();
        if (combat) return combat;

        const unsafeRampart = pickUnsafeRampartWork();
        if (unsafeRampart) return unsafeRampart;

        const spawn = room.spawns[0];
        if (spawn && room.controller && (room.controller.safeMode || (room.controller.owner && room.controller.owner.username !== MY_USERNAME))) {
            const walls = wallBarrierSites();
            if (walls.length) return buildClosest(walls);
            const lowBarriers = available(damage.walls.concat(damage.ramparts.filter(s => s.hits >= SAFE_RAMPART_HITS))).filter(s => s.hits < 500000);
            if (lowBarriers.length) return repair(_.min(lowBarriers, 'hits'), 502500);
        } else if (!spawn) {
            const ramparts = sites.byType[STRUCTURE_RAMPART];
            if (ramparts) return buildClosest(ramparts);
        }

        const trend = (room.energyInfo && room.energyInfo.trend) || 0;
        const spareIncome = (room.energyInfo && room.energyInfo.spareIncome) || 0;
        if (spareIncome >= ENERGY_ACCRUAL_FLOOR && (
            room.energyState >= 3
            || (room.energyState >= 2 && trend >= 0)
            || (room.energyState === 1 && trend >= 0))) {
            const walls = wallBarrierSites();
            if (walls.length) return buildClosest(walls);
            const repairPool = available(damage.walls.concat(damage.ramparts.filter(s => s.hits >= SAFE_RAMPART_HITS)));
            site = repairPool.length ? _.min(repairPool, 'hits') : null;
            if (site) {
                const targetHits = site.structureType === STRUCTURE_WALL
                    ? Math.min(site.hits + 50000, wallRepairCap(room, site))
                    : site.hitsMax;
                return repair(site, targetHits);
            }
        }

        clearConstructionMemory(this);
        return false;
    }

    if (intel && intel.threatLevel) {
        const combat = pickCombatBarriers();
        if (combat) return combat;
        if (sites.barriers.length) return buildClosest(sites.barriers);
    }

    const towers = sites.byType[STRUCTURE_TOWER];
    if (towers) return build(towers[0]);

    const ctrl = room.controller;
    const hasUpgradePad = !!(ctrl && (
        Game.getObjectById(room.memory && room.memory.controllerLink)
        || (global.resolveControllerContainer && global.resolveControllerContainer(room))
    ));
    if (ctrl && ctrl.my && ctrl.level >= 2 && !hasUpgradePad) {
        const padLink = available(sites.byType[STRUCTURE_LINK] || []).filter(s => s.pos.getRangeTo(ctrl) <= 4);
        if (padLink.length) return build(closestByRange(this.pos, padLink) || padLink[0]);
        const padContainer = available(sites.byType[STRUCTURE_CONTAINER] || []).filter(s => s.pos.getRangeTo(ctrl) <= 3);
        if (padContainer.length) return build(closestByRange(this.pos, padContainer) || padContainer[0]);
    }

    const deferSourcePads = droneDefersSourcePadSites(room);
    if (extensionsStarved(room)) {
        const starvedFirst = available(sites.byType[STRUCTURE_SPAWN] || [])
            .concat(available(sites.byType[STRUCTURE_EXTENSION] || []));
        if (starvedFirst.length) return build(starvedFirst[0]);
    }
    for (const type of URGENT_BUILD_TYPES) {
        const list = sites.byType[type];
        if (!list || !list.length) continue;
        if (type === STRUCTURE_CONTAINER && deferSourcePads) {
            const filtered = available(list).filter(s => !isSourceAdjacentContainer(room, s));
            if (filtered.length) return build(filtered[0]);
            continue;
        }
        return build(list[0]);
    }

    fillScanDamage(scan, room, {containers: true, roads: allowRoads});
    const damagedRoads = allowRoads ? plannedRoads() : [];

    // Start container repair at 50%, stop at 75%. Topping economy pads to
    // hitsMax used to eat the RCL3 extension/tower dump.
    site = weakestByHitsRatio(available(damage.containers).filter(s => s.hits < s.hitsMax * INFRA_DECAY_RATIO));
    if (site) return repair(site, site.hitsMax * CONTAINER_REPAIR_RATIO);

    site = weakestByHitsRatio(available(damagedRoads).filter(s => s.hits < s.hitsMax * INFRA_DECAY_RATIO));
    if (site) return repair(site, site.hitsMax * 0.8);

    // Pave the planned net (incl. extractor/thorium) before the extension dump.
    // Cap is still MAX_ROAD_SITES_QUEUED so these do not block new spawns.
    if (roadSites.length) return buildClosest(roadSites);

    for (const type of PRIORITY_BUILD_TYPES) {
        if (URGENT_BUILD_TYPES.includes(type)) continue;
        const list = sites.byType[type];
        if (list && list.length) return build(list[0]);
    }

    site = weakestByHitsRatio(available(damagedRoads).filter(s => s.hits < s.hitsMax * 0.75));
    if (site) return repair(site, site.hitsMax * 0.75);

    const trend = (room.energyInfo && room.energyInfo.trend) || 0;
    const spareIncome = (room.energyInfo && room.energyInfo.spareIncome) || 0;
    if (spareIncome >= ENERGY_ACCRUAL_FLOOR && (
        room.energyState >= 3 || (room.energyState >= 1 && trend >= 0))) {
        const misc = deferSourcePads
            ? sites.misc.filter(s => !isSourceAdjacentContainer(room, s))
            : sites.misc;
        if (misc.length) return buildClosest(misc);
        fillScanDamage(scan, room, {other: true});
        site = available(damagedRoads)[0] || available(damage.other)[0];
        if (site) return repair(site, site.hitsMax);
    }

    clearConstructionMemory(this);
    return false;
};

Creep.prototype.builderFunction = function () {
    let construction = Game.getObjectById(this.memory.constructionSite);
    if (!construction) {
        let sitePos = this.memory.sitePos;
        if (typeof sitePos === 'string') {
            try {
                sitePos = JSON.parse(sitePos);
            } catch (e) {
                sitePos = undefined;
            }
        }
        if (sitePos && sitePos.roomName && sitePos.roomName !== this.room.name) {
            this.shibMove(new RoomPosition(sitePos.x, sitePos.y, sitePos.roomName), {range: 1});
            return true;
        }
        this.memory.constructionSite = undefined;
        this.memory.task = undefined;
        this.memory.siteRoom = undefined;
        this.memory.targetHits = undefined;
        return false;
    }

    if (construction.pos.roomName !== this.pos.roomName) {
        this.shibMove(construction, {range: 1});
        return true;
    }

    if (!this.memory.task) this.memory.task = 'build';

    if (construction.structureType === STRUCTURE_ROAD
        && this.room.controller && this.room.controller.my
        && !ownedRoomRepairsRoads(this.room)) {
        clearConstructionMemory(this);
        return false;
    }

    if (!this.memory.other) this.memory.other = {};

    if (this.memory.task === 'repair') {
        const isWall = construction.structureType === STRUCTURE_WALL;
        const repairTarget = this.memory.targetHits !== undefined
            ? this.memory.targetHits
            : (isWall ? wallRepairCap(this.room, construction) : construction.hitsMax);
        const done = isWall
            ? construction.hits >= repairTarget
            : (construction.hits === construction.hitsMax || construction.hits >= repairTarget);
        if (done) {
            clearConstructionMemory(this);
            return false;
        }

        this.say('Fix!', true);
        construction.say(construction.hits + '/' + construction.hitsMax);
        switch (this.repair(construction)) {
            case OK:
                if (isNearRoomSource(this)) this.moveRandom();
                else if (construction.structureType === STRUCTURE_RAMPART
                    || construction.structureType === STRUCTURE_WALL) {
                    if (!rangedYieldMemoFor(this, construction, 3)) this.holdRangedWork(construction, 3);
                } else {
                    clearShibMove(this);
                }
                return true;
            case ERR_NOT_IN_RANGE:
                this.memory.other.stationary = undefined;
                this.shibMove(construction, {range: 3});
                return true;
            case ERR_RCL_NOT_ENOUGH:
            case ERR_INVALID_TARGET:
                this.memory.constructionSite = undefined;
                this.memory.task = undefined;
                break;
            case ERR_NOT_ENOUGH_ENERGY:
                this.memory.other.stationary = undefined;
                this.memory.working = undefined;
                return true;
        }
    } else {
        this.say('Build!', true);
        construction.say(construction.progress + '/' + construction.progressTotal);
        switch (this.build(construction)) {
            case OK:
                if (isNearRoomSource(this)) this.moveRandom();
                else if (construction.structureType === STRUCTURE_RAMPART
                    || construction.structureType === STRUCTURE_WALL) {
                    if (!rangedYieldMemoFor(this, construction, 3)) this.holdRangedWork(construction, 3);
                } else {
                    clearShibMove(this);
                }
                return true;
            case ERR_NOT_IN_RANGE:
                this.memory.other.stationary = undefined;
                this.shibMove(construction, {range: 3});
                return true;
            case ERR_RCL_NOT_ENOUGH:
            case ERR_INVALID_TARGET:
                this.memory.constructionSite = undefined;
                this.memory.task = undefined;
                break;
            case ERR_NOT_ENOUGH_ENERGY:
                this.memory.other.stationary = undefined;
                this.memory.working = undefined;
                return true;
        }
    }
    return false;
};

Creep.prototype.goToHub = function (destination = this.memory.colony, idleTime = 10) {
    let hub = new RoomPosition(25, 25, destination);
    if (this.pos.getRangeTo(hub) <= 15) {
        this.idleFor(idleTime);
        return false;
    }
    this.shibMove(hub, {range: 10});
    return true;
};

Creep.prototype.towTruck = function () {
    return runTowTruck(this);
};

function squadDestExitSlide(creep) {
    if (!isSquadCreep(creep) || !creep.memory) return false;
    const waitFor = creep.memory.misc && creep.memory.misc.waitFor;
    if (waitFor > 1) return true;
    if ((creep.memory.squadMembers || []).length >= 2) return true;
    if (creep.memory.groupLeader) {
        const leader = Game.getObjectById(creep.memory.groupLeader);
        if (leader && leader.memory) {
            const lw = leader.memory.misc && leader.memory.misc.waitFor;
            if (lw > 1 || (leader.memory.squadMembers || []).length >= 2) return true;
        }
    }
    return false;
}

function forceOffExit(creep) {
    if (stepInlandOffExit(creep)) return;
    // stepInlandOffExit already tried every inland tile, shoved a friendly
    // occupant and issued nothing when none could be freed. A raw move here
    // would fail silently and the engine would carry the creep back across.
    if (creep.fatigue || creep._inlandStepBlocked === Game.time) return;
    const {x, y} = creep.pos;
    creep._moveIssuer = 'forceOffExit';
    if (x === 0 && y === 0) creep.move(BOTTOM_RIGHT);
    else if (x === 0 && y === 49) creep.move(TOP_RIGHT);
    else if (x === 49 && y === 0) creep.move(BOTTOM_LEFT);
    else if (x === 49 && y === 49) creep.move(TOP_LEFT);
    else if (x === 49) creep.move(LEFT);
    else if (x === 0) creep.move(RIGHT);
    else if (y === 0) creep.move(BOTTOM);
    else creep.move(TOP);
}

// Memory.borderCountDown survives idle ticks (borderCheck does not run)
// and a failed step-off. A leftover >= 5 yanks every tick and the role
// never gets to cross. Count only an unbroken stay on the exit.
const BORDER_HOLD = Object.create(null);

function liveBorderHold(creep) {
    const name = creep && creep.name;
    if (!name) return 1;
    // Rows for dead or departed creeps would otherwise live forever.
    if (Game.time % 100 === 0) {
        for (const key in BORDER_HOLD) {
            if (BORDER_HOLD[key].tick < Game.time - 1) delete BORDER_HOLD[key];
        }
    }
    const row = BORDER_HOLD[name];
    if (row && row.tick === Game.time - 1) {
        row.tick = Game.time;
        row.n += 1;
        return row.n;
    }
    BORDER_HOLD[name] = {tick: Game.time, n: 1};
    return 1;
}

// Next cached path step lands in the destination room (exit crossing).
function creepRouteEntersDest(creep, dest) {
    const state = getShibMove(creep);
    if (!state || !state.path || !state.path.length) return false;
    const dir = parseInt(state.path[0], 10);
    if (!dir) return false;
    const next = creep.pos.getAdjacentPosition ? creep.pos.getAdjacentPosition(dir) : null;
    return !!(next && next.roomName === dest);
}

function clearBorderHold(creep) {
    if (creep && creep.name) delete BORDER_HOLD[creep.name];
}

Creep.prototype.borderCheck = function () {
    if (this.memory.moveBlocked != null && this.memory.moveBlocked !== Game.time) {
        delete this.memory.moveBlocked;
    }
    const {x, y} = this.pos;
    if (x !== 0 && y !== 0 && x !== 49 && y !== 49) {
        this.memory.borderCountDown = undefined;
        clearBorderHold(this);
        return false;
    }
    this.attackInRange();
    this.healInRange(true);
    // Packed 2×2 shares one move in squadMove. A per-body yank leaves the back
    // row on the exit after the leader has already stepped off.
    if (isQuadCreep(this)) {
        this.memory.borderCountDown = undefined;
        return false;
    }

    const dest = creepTravelRoom(this);
    // Edge ping-pong: the creep keeps arriving on an exit from the room it just
    // left (dro8755/dro8826 crossed E42S9|E43S9 45/58 times). A same-room path
    // that steps out (sealed target, partial path) is exempt below, and the
    // neighbor routes straight back in. Once flagged, keep the creep in this
    // room unless the exit leads to its destination. Squads/quads, military and
    // portal holders keep their own crossing rules.
    const mem = this.memory || {};
    if (!mem.military && !mem.holdPortal && !isSquadCreep(this) && noteExitArrival(this)) {
        const exits = Game.map.describeExits(this.room.name);
        const towardDest = dest && dest !== this.room.name && exits && (
            (x === 49 && exits[RIGHT] === dest) || (x === 0 && exits[LEFT] === dest) ||
            (y === 0 && exits[TOP] === dest) || (y === 49 && exits[BOTTOM] === dest));
        if (!towardDest) {
            this.memory.borderCountDown = undefined;
            clearShibMove(this);
            this.memory.moveBlocked = Game.time;
            forceOffExit(this);
            return true;
        }
    }
    // Dest landing is a portal. Sitting here teleports back out.
    // Denial that cannot tank holds the portal on purpose (kite through it).
    // Packed waitFor waves slide via stepOffDestExit — yanking each body
    // inland here desyncs the 2×2 on landing.
    if (dest === this.room.name) {
        if (this.memory.holdPortal || squadDestExitSlide(this)) {
            this.memory.borderCountDown = undefined;
            return false;
        }
        // Same-room target via a neighbor: the path's next step is out this
        // exit. Yanking inland fights that detour and bounces the creep.
        if (pathLeavesForSameRoomTarget(this) || pathIsSameRoomDetour(this)) {
            this.memory.borderCountDown = undefined;
            return false;
        }
        this.memory.borderCountDown = undefined;
        clearShibMove(this);
        this.memory.moveBlocked = Game.time;
        forceOffExit(this);
        return true;
    }

    if (pathIsSameRoomDetour(this)) {
        this.memory.borderCountDown = undefined;
        return false;
    }

    // Route is stepping out through this exit toward the destination: let the
    // path cross instead of forcing the creep back inland.
    if (dest && dest !== this.room.name && this.memory.role === 'reserver'
        && this.pos && this.pos.getRangeTo && creepRouteEntersDest(this, dest)) {
        this.memory.borderCountDown = undefined;
        return false;
    }

    if (dest && dest !== this.room.name
        && !this.memory.runCooldown && !this.memory.ranFrom && !this.memory.recycling) {
        const exits = Game.map.describeExits(this.room.name);
        if (exits && (
            (x === 49 && exits[RIGHT] === dest) ||
            (x === 0 && exits[LEFT] === dest) ||
            (y === 0 && exits[TOP] === dest) ||
            (y === 49 && exits[BOTTOM] === dest)
        )) {
            this.memory.borderCountDown = undefined;
            return false;
        }
    }

    // Drop a saved countdown. The heap count above is the one that matters.
    this.memory.borderCountDown = undefined;
    const hold = liveBorderHold(this);
    if (hold < 5 && getShibMove(this)) return false;

    clearShibMove(this);
    clearBorderHold(this);
    this.memory.moveBlocked = Game.time;
    forceOffExit(this);
    return true;
};

const BOOST_AMOUNT_PER_PART = typeof LAB_BOOST_MINERAL !== 'undefined' ? LAB_BOOST_MINERAL : 30;
const BOOST_LIFE = typeof CREEP_LIFE_TIME !== 'undefined' ? CREEP_LIFE_TIME : 1500;
const BOOST_TTL_FLOOR = BOOST_LIFE * 0.6;
const BOOST_RENEW_INITIAL = BOOST_LIFE * 0.85;
const BOOST_RENEW_WAITING = BOOST_LIFE * 0.95;
const SOLO_BOOST_WAIT_TICKS = 300;

function warehouseStock(room, resource) {
    if (!room || !resource) return 0;
    try {
        return require('termKeep').warehouseAmount(room, resource) || 0;
    } catch (e) {
        return ((room.storage && room.storage.store[resource]) || 0)
            + ((room.terminal && room.terminal.store[resource]) || 0)
            + ((room.factory && room.factory.store[resource]) || 0);
    }
}

// Shared with module.creepSpawning.preReserveBoostLab.
global.WORK_BOOST_BY_ROLE = {
    drone: 'build',
    waller: 'build',
    upgrader: 'upgrade',
    cleaner: 'dismantle',
    siegeDuo: 'dismantle',
    // Dismantle longbows carry WORK. Without this, XZH2O is never a claim.
    longbowSquad: 'dismantle',
    commodityMiner: 'harvest',
    mineralHarvester: 'harvest'
};

global.resolveBoostType = function (role, bodyPart) {
    if (bodyPart === WORK) return WORK_BOOST_BY_ROLE[role] || null;
    return bodyPart;
};

global.findAvailableBoostTier = function (room, boostType, amountNeeded) {
    const tiers = BOOST_USE[boostType];
    if (!tiers) return null;
    for (const resource of tiers) {
        if (warehouseStock(room, resource) >= amountNeeded) return resource;
    }
    return null;
};

function isDemotedPart(creep, part) {
    const list = creep && creep.memory && creep.memory.misc && creep.memory.misc.demotedBoosts;
    return !!(part && list && list.indexOf(part) >= 0);
}

// The mineral is not in this room yet, but another room is shipping it.
// The claim still has to exist so lab tech fills the lab when it lands.
function tierOrShip(creep, bodyPart) {
    const type = resolveBoostType(creep.memory.role, bodyPart) || bodyPart;
    const tiers = BOOST_USE[type];
    if (!tiers || !tiers.length) return null;
    const ship = creep.memory.misc && creep.memory.misc.shipBoosts;
    if (ship && ship.indexOf(tiers[0]) >= 0) return tiers[0];
    return null;
}

function buildBoostPlan(creep, requestedBodyParts) {
    const plan = {};
    const preReservedParts = new Set();
    const nb = creep.memory.neededBoosts;

    if (nb && nb.boost) {
        const amount = creep.getActiveBodyparts(nb.boostPart) * BOOST_AMOUNT_PER_PART;
        if (amount && warehouseStock(creep.room, nb.boost) >= amount) {
            plan[nb.boost] = {boost: nb.boost, amount, type: nb.boostPart};
            preReservedParts.add(nb.boostPart);
        }
    }
    if (nb && nb.toughBoost) {
        const amount = creep.getActiveBodyparts(TOUGH) * BOOST_AMOUNT_PER_PART;
        if (amount && warehouseStock(creep.room, nb.toughBoost) >= amount) {
            plan[nb.toughBoost] = {boost: nb.toughBoost, amount, type: TOUGH};
            preReservedParts.add(TOUGH);
        }
    }
    if (nb && nb.moveBoost && !(creep.memory && creep.memory.optionalBoostReleased)) {
        const amount = creep.getActiveBodyparts(MOVE) * BOOST_AMOUNT_PER_PART;
        if (amount && warehouseStock(creep.room, nb.moveBoost) >= amount) {
            plan[nb.moveBoost] = {boost: nb.moveBoost, amount, type: MOVE};
            preReservedParts.add(MOVE);
        }
    }

    const bodyParts = (creep.memory.misc && creep.memory.misc.boosts)
        ? _.union(requestedBodyParts, creep.memory.misc.boosts)
        : requestedBodyParts;

    for (const bodyPart of bodyParts) {
        if (preReservedParts.has(bodyPart)) continue;
        if (isDemotedPart(creep, bodyPart)) continue;
        if (creep.memory && creep.memory.optionalBoostReleased && isOptionalSiegeBoost(bodyPart)) continue;
        const unboosted = creep.body.filter(p => p.type === bodyPart && !p.boost);
        if (!unboosted.length) continue;

        const boostType = resolveBoostType(creep.memory.role, bodyPart);
        if (!boostType) continue;

        const amount = unboosted.length * BOOST_AMOUNT_PER_PART;
        const resource = findAvailableBoostTier(creep.room, boostType, amount) || tierOrShip(creep, bodyPart);
        // type is the body part applyBoost matches, like every other plan row.
        // boostType is only the BOOST_USE key. WORK used to carry its boost type
        // here ('dismantle'), so applyBoost found no unboosted part, dropped the
        // row as landed, and the XZH2O never reached the body.
        if (resource) plan[resource] = {boost: resource, amount, type: bodyPart};
    }
    return addAvailableOptionalBoosts(creep, plan);
}

function planHasBoostPart(plan, part) {
    for (const key in plan) {
        if (plan[key] && plan[key].type === part) return true;
    }
    return false;
}

function optionalSiegePartsWanted(creep) {
    const wanted = [];
    const extra = creep.memory.misc && creep.memory.misc.boosts;
    if (extra) {
        for (let i = 0; i < extra.length; i++) {
            const part = extra[i];
            if (isOptionalSiegeBoost(part) && !wanted.includes(part)) wanted.push(part);
        }
    }
    const nb = creep.memory.neededBoosts;
    if (nb && nb.moveBoost && !wanted.includes(MOVE)) wanted.push(MOVE);
    return wanted;
}

// RA/MOVE are not required to start boosting, but if they are still unboosted
// and the mineral is in the room, keep them on the plan so the last body of a
// wave does not finish after HEAL/TOUGH and walk off the labs.
function addAvailableOptionalBoosts(creep, plan) {
    if (!isSiegeBoostOp(creep) || !plan) return plan;
    // Give-up is final. misc.boosts and neededBoosts.moveBoost must not
    // open a new optional claim on the next tick.
    if (creep.memory && creep.memory.optionalBoostReleased) return plan;
    const wanted = optionalSiegePartsWanted(creep);
    const nb = creep.memory.neededBoosts;
    for (let i = 0; i < wanted.length; i++) {
        const part = wanted[i];
        if (planHasBoostPart(plan, part)) continue;
        let unboosted = 0;
        for (let b = 0; b < creep.body.length; b++) {
            if (creep.body[b].type === part && !creep.body[b].boost) unboosted++;
        }
        if (!unboosted) continue;
        const amount = unboosted * BOOST_AMOUNT_PER_PART;
        let resource;
        if (part === MOVE && nb && nb.moveBoost && warehouseStock(creep.room, nb.moveBoost) >= amount) {
            resource = nb.moveBoost;
        } else {
            resource = findAvailableBoostTier(creep.room, part, amount);
        }
        if (resource) plan[resource] = {boost: resource, amount, type: part};
    }
    return plan;
}

function expectedBoostParts(creep) {
    const parts = [];
    const add = (part) => {
        if (part && !parts.includes(part)) parts.push(part);
    };
    const nb = creep.memory.neededBoosts;
    if (nb && nb.boost && nb.boostPart && !isOptionalSiegeBoost(nb.boostPart)) add(nb.boostPart);
    if (nb && nb.toughBoost) add(TOUGH);
    // MOVE is optional for sieges. Pinning it on neededBoosts used to make
    // planCoversExpectedBoosts fail while HEAL/TOUGH were already in labs,
    // so the wave never started boosting and recycled at home.
    const extra = creep.memory.misc && creep.memory.misc.boosts;
    if (extra) {
        for (let i = 0; i < extra.length; i++) {
            const part = extra[i];
            // RA/MOVE on the wishlist are opportunistic; neededBoosts pins the required set.
            // A part the spawn plan demoted is not required either.
            if (isOptionalSiegeBoost(part) || isDemotedPart(creep, part)) continue;
            add(part);
        }
    }
    return parts;
}

function planCoversExpectedBoosts(creep, plan) {
    const covered = new Set();
    for (const key in plan) {
        const t = plan[key] && plan[key].type;
        if (t) covered.add(t);
    }
    const expected = expectedBoostParts(creep);
    for (let i = 0; i < expected.length; i++) {
        const part = expected[i];
        let hasUnboosted = false;
        for (let b = 0; b < creep.body.length; b++) {
            if (creep.body[b].type === part && !creep.body[b].boost) {
                hasUnboosted = true;
                break;
            }
        }
        if (!hasUnboosted) continue;
        const boostType = resolveBoostType(creep.memory.role, part) || part;
        if (!covered.has(part) && !covered.has(boostType)) return false;
    }
    return true;
}

function isWaitForWave(creep) {
    return !!(creep.memory.misc && creep.memory.misc.waitFor > 1);
}

// Only a pinned boost (neededBoosts) or a wave member is worth holding on
// an empty plan. Opportunistic misc.boosts / requested parts (upgrader,
// waller, longbow...) leave at once, as bc88ff4a did: holding them re-ran
// buildBoostPlan every tick for SOLO_BOOST_WAIT_TICKS (cpu-scale steady p95
// +12%) and kept eco creeps idle with no mineral in the room.
function creepWantsBoosts(creep) {
    const mem = creep && creep.memory;
    if (!mem) return false;
    if (mem.neededBoosts) return true;
    return isWaitForWave(creep);
}

function isSiegeBoostOp(creep) {
    const op = creep && creep.memory && creep.memory.operation;
    return op === 'roomDenial' || op === 'stronghold';
}

function boostPartCovered(c, part, resource) {
    const boosted = c.memory.hasBoosted || [];
    if (resource && boosted.includes(resource)) return true;
    if (!part || !c.body) return !resource;
    for (let i = 0; i < c.body.length; i++) {
        if (c.body[i].type === part && c.body[i].boost) return true;
    }
    return false;
}

// Body gen shrinks MOVE when this is set. Leaving without it crawls.
function creepHasPinnedMoveBoost(c) {
    if (!c || !c.memory) return false;
    // Optional MOVE was released on purpose. The body already spawned at the
    // boosted size; waiting longer is what stranded the solo siege.
    if (c.memory.optionalBoostReleased) return true;
    const nb = c.memory.neededBoosts;
    if (!nb || !nb.moveBoost) return true;
    return boostPartCovered(c, MOVE, nb.moveBoost);
}

// Heal and tough (and any non-optional pin). MOVE and ranged are not required.
function requiredSiegeDone(creep) {
    if (!creep || !creep.memory) return false;
    const nb = creep.memory.neededBoosts;
    if (nb && nb.boost && !isOptionalSiegeBoost(nb.boostPart) && !boostPartCovered(creep, nb.boostPart, nb.boost)) return false;
    if (nb && nb.toughBoost && !boostPartCovered(creep, TOUGH, nb.toughBoost)) return false;
    const extra = creep.memory.misc && creep.memory.misc.boosts;
    if (extra) {
        for (let i = 0; i < extra.length; i++) {
            if (isOptionalSiegeBoost(extra[i]) || isDemotedPart(creep, extra[i])) continue;
            if (!boostPartCovered(creep, extra[i])) return false;
        }
    }
    return true;
}

let boostMemoMod = null;
let boostClaimMod = null;

// Memoized per creep per tick (module.boostMemo). The body is walked at most
// once per creep per tick, and a mid-tick boost write is recomputed.
function creepHasRequiredSiegeBoosts(c) {
    if (!c || !c.memory) return false;
    if (!boostMemoMod) boostMemoMod = require('module.boostMemo');
    if (!boostClaimMod) boostClaimMod = require('module.boostClaim');
    return boostMemoMod.boostComplete(c, boostClaimMod);
}

function waitForMayFinishBoosting(creep) {
    if (!creepHasPinnedMoveBoost(creep)) return false;
    if (isSiegeBoostOp(creep) && !creepHasRequiredSiegeBoosts(creep)) return false;
    return true;
}

Creep.prototype.hasRequiredSiegeBoosts = function hasRequiredSiegeBoosts() {
    return creepHasRequiredSiegeBoosts(this);
};

Creep.prototype.hasPinnedMoveBoost = function hasPinnedMoveBoost() {
    return creepHasPinnedMoveBoost(this);
};

function labMineralCap(lab, resource) {
    if (lab && lab.store && lab.store.getCapacity) {
        const cap = lab.store.getCapacity(resource);
        if (cap) return cap;
    }
    return typeof LAB_MINERAL_CAPACITY !== 'undefined' ? LAB_MINERAL_CAPACITY : 3000;
}

function waveBoostMates(creep) {
    const dest = creep.memory.destination;
    const op = creep.memory.operation;
    const formColony = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
    const loadout = (creep.memory.misc && creep.memory.misc.loadout) || '';
    const names = [];
    let boosted = 0;
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (!c.my || !c.memory) continue;
        if (c.memory.destination !== dest || c.memory.operation !== op) continue;
        const theirLoadout = (c.memory.misc && c.memory.misc.loadout) || '';
        if (theirLoadout !== loadout) continue;
        const theirColony = (c.memory.misc && c.memory.misc.formColony) || c.memory.colony;
        if (formColony && theirColony && formColony !== theirColony) continue;
        const role = c.memory.role || '';
        const old = c.memory.oldRole || '';
        if (role !== 'longbowSquad' && role !== 'longbow'
            && old !== 'longbowSquad' && old !== 'longbow') continue;
        if (c.memory.misc && c.memory.misc.sealed) continue;
        if (c.memory.recycling) continue;
        if (c.memory.boostAttempt) boosted++;
        else names.push(c.name);
    }
    return {names, boosted};
}

function waveRemainingForBoost(creep, resource) {
    if (!isWaitForWave(creep)) return 1;
    const {names} = waveBoostMates(creep);
    let n = 0;
    for (let i = 0; i < names.length; i++) {
        const c = Game.creeps[names[i]];
        if (c && mateStillNeedsBoost(c, resource)) n++;
    }
    return n;
}

const BOOST_PART = {
    XZH2O: 'work', ZH2O: 'work', ZH: 'work',
    XGHO2: 'tough', GHO2: 'tough', GO: 'tough',
    XLHO2: 'heal', LHO2: 'heal', LO: 'heal',
    XZHO2: 'move', ZHO2: 'move', ZO: 'move',
    XKHO2: 'ranged_attack', KHO2: 'ranged_attack', KO: 'ranged_attack',
    XUH2O: 'attack', UH2O: 'attack', UH: 'attack',
};

function mateStillNeedsBoost(creep, resource) {
    if (!creep || !creep.memory || !resource) return false;
    const part = BOOST_PART[resource];
    const counts = {};
    const boostedParts = {};
    const body = creep.body;
    if (body) {
        for (let i = 0; i < body.length; i++) {
            const p = body[i];
            if (!p) continue;
            const type = p.type || p;
            if (!type) continue;
            counts[type] = (counts[type] || 0) + 1;
            if (p.boost) boostedParts[type] = 1;
        }
    }
    return require('module.boostClaim').stillNeedsBoost({
        resource: resource,
        part: part,
        hasBoosted: creep.memory.hasBoosted,
        requested: creep.memory.boosts && creep.memory.boosts.requestedBoosts,
        optionalReleased: creep.memory.optionalBoostReleased,
        counts: counts,
        boostedParts: boostedParts,
        body: body,
        demoted: creep.memory.misc && creep.memory.misc.demotedBoosts,
    });
}

function waveStillNeedBoost(creep, resource) {
    if (!isWaitForWave(creep) || !resource) return 0;
    const mates = waveBoostMates(creep);
    let n = 0;
    const names = mates.names || [];
    for (let i = 0; i < names.length; i++) {
        const c = Game.creeps[names[i]];
        if (!c || c.id === creep.id) continue;
        if (mateStillNeedsBoost(c, resource)) n++;
    }
    return n;
}

function waveNextNames(creep, resource) {
    const next = [];
    if (!isWaitForWave(creep) || !resource) return next;
    const names = (waveBoostMates(creep).names) || [];
    for (let i = 0; i < names.length; i++) {
        const other = Game.creeps[names[i]];
        if (!other || other.id === creep.id) continue;
        if (mateStillNeedsBoost(other, resource)) next.push(other.name);
    }
    return next;
}

function settleWaveClaim(creep, lab, resource, dose) {
    if (!lab) return;
    const struct = lab.room && lab.room.memory && lab.room.memory._structureMemory;
    const kept = (struct && struct[lab.id]) || lab.memory;
    if (!kept) return;
    const remain = waveStillNeedBoost(creep, resource);
    const next = waveNextNames(creep, resource);
    const cap = labMineralCap(lab, resource);
    const budget = remain > 0 ? require('siegeSquad').claimBudget(dose, remain, cap) : {amount: 0};
    require('module.boostClaim').settleClaim(kept, {
        remain: remain,
        nextNames: next,
        resource: resource,
        amount: budget.amount,
        incoming: !!(creep.waveStillIncoming && creep.waveStillIncoming(true)),
    });
}

function wavePooledAmount(creep, perBody, resource) {
    if (!isWaitForWave(creep)) return perBody;
    return perBody * waveRemainingForBoost(creep, resource);
}

// One lab per boost resource. The planned hub pair stays on production even
// when itemNeeded is unset (idle gap / first cook). Shared with
// spawnBuild.preReserveBoostLab so spawn, wave staging, and live claims all
// land on the same lab for a given mineral.
function roomHasActiveLab(room) {
    const labs = room && room.labs;
    if (!labs || !labs.length) return false;
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (lab && (!lab.isActive || lab.isActive())) return true;
    }
    return false;
}

global.hubLabIdSet = function (room) {
    if (!room) return new Set();
    if (room._hubLabIdSetTick === Game.time) return room._hubLabIdSet;
    const ids = new Set();
    room._hubLabIdSetTick = Game.time;
    room._hubLabIdSet = ids;
    try {
        if (require('module.labRole').labRoleOf(room) === 'boost') return ids;
    } catch (e) { /* role optional */ }
    let hub = null;
    try {
        const res = require('planDoc').getLabHub(room);
        hub = res && res.hub;
    } catch (e) {
        hub = room.memory && room.memory.labHub;
    }
    if (!hub || hub.x === undefined) return ids;
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!lab) continue;
        if (lab.pos.x === hub.x && (lab.pos.y === hub.y || lab.pos.y === hub.y + 1)) ids.add(lab.id);
    }
    return ids;
};

global.pickBoostLab = function (room, boostNeeded, excludeIds, opts) {
    if (!room || !boostNeeded) return null;
    const structMem = room.memory._structureMemory;
    const labs = room.labs || [];
    const hubIds = hubLabIdSet(room);
    const protectUnboost = labs.length >= 10;
    const rows = [];
    const byId = Object.create(null);
    for (let i = 0; i < labs.length; i++) {
        const s = labs[i];
        if (!s || (s.isActive && !s.isActive())) continue;
        byId[s.id] = s;
        const mem = (structMem && structMem[s.id]) || s.memory || {};
        const snap = mem.neededBoost ? claimSnap(mem) : null;
        rows.push({
            id: s.id,
            hub: hubIds.has(s.id),
            exclude: !!(excludeIds && excludeIds.has(s.id)),
            unboost: !!(protectUnboost && mem.unboost),
            itemNeeded: mem.itemNeeded,
            neededBoost: mem.neededBoost,
            mineral: s.mineralType,
            qty: (s.store && s.store[boostNeeded]) || 0,
            combat: mem.combat,
            boostUntil: mem.boostUntil,
            requested: mem.requested,
            amount: mem.amount,
            liveWave: snap ? snap.liveWave : false,
            liveRequestor: snap ? snap.liveRequestor : false,
        });
    }
    const blocked = Object.create(null);
    const block = opts && opts.blockMinerals;
    if (block) {
        for (let b = 0; b < block.length; b++) if (block[b] && block[b] !== boostNeeded) blocked[block[b]] = 1;
    }
    const id = boostPlan().selectBoostLab(rows, {
        boost: boostNeeded,
        combat: !!(opts && opts.combat),
        amount: opts && opts.amount,
        blockMinerals: blocked,
    }, Game.time);
    return id ? byId[id] : null;
};

function boostPlan() {
    return require('module.reactionPlan');
}

function claimSnap(mem) {
    const snap = {
        neededBoost: mem && mem.neededBoost,
        amount: mem && mem.amount,
        combat: mem && mem.combat,
        boostUntil: mem && mem.boostUntil,
        requested: mem && mem.requested,
        preReservedFor: mem && mem.preReservedFor,
        requestors: mem && mem.requestors,
        liveWave: false,
        liveRequestor: false,
    };
    if (!mem) return snap;
    if (mem.requestors) {
        for (let i = 0; i < mem.requestors.length; i++) {
            if (mem.requestors[i] && Game.getObjectById(mem.requestors[i])) {
                snap.liveRequestor = true;
                break;
            }
        }
    }
    if (mem.preReservedFor) {
        for (let i = 0; i < mem.preReservedFor.length; i++) {
            const name = mem.preReservedFor[i];
            if (name && (Game.creeps[name] || (Memory.creeps && Memory.creeps[name]))) {
                snap.liveWave = true;
                break;
            }
        }
    }
    return snap;
}

function writeBoostClaim(mem, next, cap) {
    require('module.boostClaim').writeClaim(mem, next, cap);
}

function bindBoostLab(lab, boostNeeded, amountNeeded, names, combat) {
    if (!lab) return null;
    const mem = lab.memory;
    const next = boostPlan().applyBoostClaim(claimSnap(mem), {
        boost: boostNeeded,
        amount: amountNeeded,
        combat: combat !== false,
        wave: true,
        names: names,
    }, Game.time);
    if (!next) return null;
    writeBoostClaim(mem, next, labMineralCap(lab, boostNeeded));
    return lab;
}

// Satellites first. A combat claim may borrow a hub or reagent lab that
// already holds the boost; writeBoostClaim pauses that cook. `excludeIds`
// skips labs already claimed for other boosts in the same plan.
function noteDojoBoost(creep, kind, extra) {
    if (!creep || typeof Memory === 'undefined' || Memory.dojoDebug !== true) return;
    const entry = {
        kind: kind,
        name: creep.name,
        room: creep.room && creep.room.name,
    };
    if (extra) {
        for (const key in extra) entry[key] = extra[key];
    }
    require('dojoDebug').dbg('boost', entry);
}

function claimBoostLab(creep, boostNeeded, amountNeeded, excludeIds) {
    const combat = boostPlan().isCombatClaim(creep.memory && creep.memory.role, creep.memory && creep.memory.operation);
    const wave = isWaitForWave(creep);
    const need = wave ? wavePooledAmount(creep, amountNeeded, boostNeeded) : amountNeeded;
    const lab = pickBoostLab(creep.room, boostNeeded, excludeIds, {combat: combat, wave: wave, amount: need});
    if (!lab) return null;

    const mem = lab.memory;
    const already = !!(mem.preReservedFor && mem.preReservedFor.indexOf(creep.name) >= 0);
    // Pooled waitFor total — never add a per-creep share on top, and never
    // drop squadmates from preReservedFor. A timed-out civilian lab can be
    // taken; a live wave fill cannot.
    const next = boostPlan().applyBoostClaim(claimSnap(mem), {
        boost: boostNeeded,
        amount: need,
        combat: combat,
        wave: wave,
        names: [creep.name],
        creepId: creep.id,
        alreadyReserved: already,
    }, Game.time);
    if (!next) return null;
    writeBoostClaim(mem, next, labMineralCap(lab, boostNeeded));
    noteDojoBoost(creep, 'claim', {res: boostNeeded, amount: need, lab: lab.id});
    return lab;
}

function releaseBoostLab(creep, lab, amountNeeded, abandon) {
    if (!lab) return;
    const structMem = lab.room.memory._structureMemory;
    const mem = (structMem && structMem[lab.id]) || lab.memory;
    if (!mem) return;
    // abandon clears the lab even when mineral is still sitting in it.
    // A normal release keeps a wave's pooled amount for the next body.
    require('module.boostClaim').release(mem, creep.id, creep.name, amountNeeded, !!abandon);
}

function dropBoostReservations(creep) {
    const seen = new Set();
    const visit = (room) => {
        if (!room || seen.has(room.name)) return;
        seen.add(room.name);
        const labs = room.labs || [];
        for (let i = 0; i < labs.length; i++) {
            releaseBoostLab(creep, labs[i], 0);
        }
    };
    visit(creep.room);
    const home = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
    if (home && Game.rooms[home]) visit(Game.rooms[home]);
}

function boostEnergyNeeded(amountNeeded) {
    const parts = Math.max(1, Math.ceil((amountNeeded || 0) / LAB_BOOST_MINERAL));
    return parts * LAB_BOOST_ENERGY;
}

function otherLabHoldsBoost(room, boost, exceptId, excludeIds) {
    const labs = room && room.labs;
    if (!labs || !boost) return false;
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!lab || lab.id === exceptId) continue;
        if (excludeIds && excludeIds.has(lab.id)) continue;
        if (lab.mineralType === boost) return true;
    }
    return false;
}

// The reserved lab has a different mineral, and another lab already holds
// the boost. Drop this claim and take the holder (or an empty satellite).
// One room's labs, and only while the mineral does not match.
function reclaimWrongMineralLab(creep, entryKey, lab, boostNeeded, amountNeeded) {
    if (!lab || !lab.mineralType || lab.mineralType === boostNeeded) return lab;
    const labsMem = creep.memory.boosts && creep.memory.boosts.labs;
    const reserved = new Set(labsMem ? Object.values(labsMem) : []);
    reserved.delete(lab.id);
    if (!otherLabHoldsBoost(creep.room, boostNeeded, lab.id, reserved)) return lab;
    reserved.add(lab.id);
    const combat = boostPlan().isCombatClaim(creep.memory && creep.memory.role, creep.memory && creep.memory.operation);
    const preview = pickBoostLab(creep.room, boostNeeded, reserved, {combat: combat, amount: amountNeeded});
    if (!preview || preview.id === lab.id) return lab;
    if (preview.mineralType && preview.mineralType !== boostNeeded) return lab;
    releaseBoostLab(creep, lab, amountNeeded);
    if (labsMem) delete labsMem[entryKey];
    const next = claimBoostLab(creep, boostNeeded, amountNeeded, reserved);
    if (!next) return null;
    (creep.memory.boosts.labs = creep.memory.boosts.labs || {})[entryKey] = next.id;
    return next;
}

function boostOnHand(room, resource) {
    const local = warehouseStock(room, resource);
    if (local > 0) return local;
    try {
        return require('termKeep').warehouseEmpireAmount(resource) || 0;
    } catch (e) {
        return 0;
    }
}

// Short claim. Re-pick a lab that already holds the dose, or force the
// haul from storage. An optional boost past its give-up is dropped.
// A required boost is never dropped here.
function escalateStalledBoost(creep, entryKey, lab, boostNeeded, amountNeeded, boostType) {
    if (!lab || !(amountNeeded > 0)) return lab;
    const have = (lab.store && lab.store[boostNeeded]) || 0;
    if (have >= amountNeeded) return lab;
    const struct = lab.room && lab.room.memory && lab.room.memory._structureMemory;
    const mem = (struct && struct[lab.id]) || lab.memory;
    if (!mem || !(mem.requested > 0)) return lab;
    const labsMem = creep.memory.boosts && creep.memory.boosts.labs;
    const reserved = new Set(labsMem ? Object.values(labsMem) : []);
    reserved.add(lab.id);
    const boosts = creep.memory.boosts || {};
    const verdict = require('module.boostClaim').watchdog({
        now: Game.time,
        since: mem.requested,
        have: have,
        need: amountNeeded,
        stock: boostOnHand(creep.room, boostNeeded),
        escalated: mem.boostEscalated,
        optional: isOptionalSiegeBoost(boostType),
        requiredDone: requiredSiegeDone(creep),
        optionalUntil: boosts.optionalUntil,
        logged: mem.boostForceLog,
        holder: otherLabHoldsBoost(creep.room, boostNeeded, lab.id, reserved),
        ready: false,
    });
    if (verdict.action === 'wait') return lab;
    mem.boostEscalated = Game.time;
    const waited = Game.time - (mem.requested || Game.time);
    if (verdict.action === 'drop') {
        releaseBoostLab(creep, lab, amountNeeded, true);
        if (labsMem) delete labsMem[entryKey];
        if (creep.memory.boosts && creep.memory.boosts.requestedBoosts) {
            delete creep.memory.boosts.requestedBoosts[entryKey];
        }
        require('module.boostClaim').giveUpOptional(creep.memory, partCountsForBoost(creep));
        noteDojoBoost(creep, 'give-up', {res: boostNeeded, waited: waited});
        if (verdict.log && typeof log !== 'undefined' && log.a) {
            log.a(`${creep.room.name} ${creep.name} dropping optional boost ${boostNeeded} after ${waited} ticks`);
            mem.boostForceLog = 1;
        }
        return null;
    }
    if (verdict.action === 'force') {
        noteDojoBoost(creep, 'fill', {res: boostNeeded, amount: amountNeeded, lab: lab.id});
        mem.forceFill = Game.time;
        if (verdict.log && typeof log !== 'undefined' && log.a) {
            log.a(`${creep.room.name} ${creep.name} boost ${boostNeeded} still short after ${waited} ticks; hauling it into the lab`);
            mem.boostForceLog = 1;
        }
        return lab;
    }
    const combat = boostPlan().isCombatClaim(creep.memory && creep.memory.role, creep.memory && creep.memory.operation);
    const preview = pickBoostLab(creep.room, boostNeeded, reserved, {combat: combat, amount: amountNeeded});
    if (!preview || preview.id === lab.id || (preview.mineralType && preview.mineralType !== boostNeeded)) {
        mem.forceFill = Game.time;
        if (verdict.log && typeof log !== 'undefined' && log.a) {
            log.a(`${creep.room.name} ${creep.name} boost ${boostNeeded} still short after ${waited} ticks; hauling it into the lab`);
            mem.boostForceLog = 1;
        }
        return lab;
    }
    if (typeof log !== 'undefined' && log.a) {
        log.a(`${creep.room.name} ${creep.name} boost ${boostNeeded} stalled; reclaiming the lab that holds it`);
    }
    releaseBoostLab(creep, lab, amountNeeded);
    if (labsMem) delete labsMem[entryKey];
    const next = claimBoostLab(creep, boostNeeded, amountNeeded, reserved);
    if (!next) return null;
    (creep.memory.boosts.labs = creep.memory.boosts.labs || {})[entryKey] = next.id;
    return next;
}

function dropOptionalBoosts(creep) {
    if (!isSiegeBoostOp(creep) || !creep.memory.boosts) return;
    const requested = creep.memory.boosts.requestedBoosts || {};
    const entries = [];
    const keys = Object.keys(requested);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const entry = requested[key];
        if (!entry) continue;
        const lab = getEntryLab(creep, key, entry.boost);
        entries.push({
            key: key,
            optional: isOptionalSiegeBoost(entry.type),
            covered: boostPartCovered(creep, entry.type, entry.boost),
            ready: labReadyForBoost(lab, entry.boost, entry.amount),
        });
    }
    // neededBoosts.moveBoost is optional even when it never became a claim.
    const nb = creep.memory.neededBoosts;
    if (nb && nb.moveBoost && !boostPartCovered(creep, MOVE, nb.moveBoost)) {
        entries.push({
            key: '_neededMove',
            optional: true,
            covered: false,
            ready: false,
        });
    }
    const claim = require('module.boostClaim');
    const verdict = claim.optionalRelease({
        now: Game.time,
        ttl: creep.ticksToLive,
        requiredDone: requiredSiegeDone(creep),
        optionalUntil: creep.memory.boosts.optionalUntil,
        logged: creep.memory._optBoostLog,
        entries: entries,
    });
    if (verdict.optionalUntil) creep.memory.boosts.optionalUntil = verdict.optionalUntil;
    if (!verdict.drop.length) return;
    for (let i = 0; i < verdict.drop.length; i++) {
        const key = verdict.drop[i];
        const entry = requested[key];
        if (!entry) continue;
        const lab = getEntryLab(creep, key, entry.boost);
        if (lab) {
            releaseBoostLab(creep, lab, entry.amount, true);
            settleWaveClaim(creep, lab, entry.boost, entry.amount);
        }
        if (creep.memory.boosts.labs) delete creep.memory.boosts.labs[key];
        delete requested[key];
    }
    claim.giveUpOptional(creep.memory, partCountsForBoost(creep));
    if (verdict.log && typeof log !== 'undefined' && log.a) {
        log.a(`${creep.room.name} ${creep.name} leaving without optional boosts`);
        creep.memory._optBoostLog = 1;
    }
}

// Requested boosts this body cannot apply (no parts) or already landed.
// Drop the entry without subtracting mineral unless this lab boosted us.
function pruneUnusableBoosts(creep) {
    const requested = creep.memory && creep.memory.boosts && creep.memory.boosts.requestedBoosts;
    if (!requested) return;
    const keys = Object.keys(requested);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const entry = requested[key];
        if (!entry) continue;
        const boost = entry.boost || key;
        if (mateStillNeedsBoost(creep, boost)) continue;
        const lab = getEntryLab(creep, key, boost) || reservedLabFor(creep, boost);
        const usedHere = !!(creep.memory.boostedFromLab && lab && creep.memory.boostedFromLab[lab.id] === boost);
        if (lab) {
            releaseBoostLab(creep, lab, usedHere ? (entry.amount || 0) : 0);
            // Only rewrite/clear the wave claim after this body used the lab.
            // A healer dropping a WORK row used to settle remain 0 and empty
            // the mineral before the dismantlers spawned (dojo r12).
            if (usedHere) settleWaveClaim(creep, lab, boost, entry.amount || 0);
        }
        if (creep.memory.boosts.labs) delete creep.memory.boosts.labs[key];
        delete requested[key];
    }
}

function labHasMineral(lab, boostNeeded, amountNeeded) {
    if (!lab || !boostNeeded) return false;
    const have = (lab.store && lab.store[boostNeeded])
        || (lab.mineralType === boostNeeded ? lab.mineralAmount : 0)
        || 0;
    return have >= (amountNeeded || 0);
}

function labReadyForBoost(lab, boostNeeded, amountNeeded) {
    if (!labHasMineral(lab, boostNeeded, amountNeeded)) return false;
    if ((lab.store[RESOURCE_ENERGY] || 0) < boostEnergyNeeded(amountNeeded)) return false;
    return true;
}

// 0-MOVE on the lab pad blocks labTech. Park at Chebyshev 2 until the lab is
// ready — towing to a spawn and back is the fill/tow bounce.
function labTileBlocked(creep, x, y, roomTerrain) {
    if (!creep || !creep.room || x < 1 || y < 1 || x > 48 || y > 48) return true;
    // moveNearLab passes the room terrain once per scan instead of once per tile.
    let terrain = roomTerrain || null;
    if (!terrain) {
        try { terrain = creep.room.getTerrain && creep.room.getTerrain(); } catch (e) { terrain = null; }
    }
    const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
    if (terrain && (terrain.get(x, y) & wall)) return true;
    try {
        const lookC = typeof LOOK_CREEPS !== 'undefined' ? LOOK_CREEPS : 'creep';
        const pos = new RoomPosition(x, y, creep.pos.roomName);
        const bodies = pos.lookFor ? (pos.lookFor(lookC) || []) : [];
        const shape = require('siegeSquad');
        for (let i = 0; i < bodies.length; i++) {
            if (shape.creepBlocksStand(bodies[i], creep.id)) return true;
        }
    } catch (e3) { /* no creep list */ }
    let structs = [];
    try {
        const look = typeof LOOK_STRUCTURES !== 'undefined' ? LOOK_STRUCTURES : 'structure';
        const pos = new RoomPosition(x, y, creep.pos.roomName);
        structs = pos.lookFor ? (pos.lookFor(look) || []) : [];
    } catch (e2) { structs = []; }
    for (let i = 0; i < structs.length; i++) {
        const kind = structs[i] && structs[i].structureType;
        if (!kind || kind === 'road' || kind === 'container') continue;
        if (kind === 'rampart' && (structs[i].my || structs[i].isPublic)) continue;
        return true;
    }
    // Own obstacle construction sites block movement too (dojo SB-24: an
    // extension site on the nearest lab stand parked a quad body for 1300 ticks).
    try {
        const lookS = typeof LOOK_CONSTRUCTION_SITES !== 'undefined' ? LOOK_CONSTRUCTION_SITES : 'constructionSite';
        const pos = new RoomPosition(x, y, creep.pos.roomName);
        const sites = pos.lookFor ? (pos.lookFor(lookS) || []) : [];
        const shape = require('siegeSquad');
        for (let i = 0; i < sites.length; i++) {
            if (shape.siteBlocksStand(sites[i])) return true;
        }
    } catch (e4) { /* no site list */ }
    return false;
}

// Stand beside the lab. The lab tile is a structure, so it is not the goal.
function moveNearLab(creep, lab, range) {
    if (!creep || !lab || !lab.pos || !creep.pos) return false;
    let terrain = null;
    try { terrain = creep.room && creep.room.getTerrain ? creep.room.getTerrain() : null; } catch (e) { terrain = null; }
    const stand = require('siegeSquad').labStand(
        {x: lab.pos.x, y: lab.pos.y},
        {x: creep.pos.x, y: creep.pos.y},
        function (x, y) { return labTileBlocked(creep, x, y, terrain); },
        range
    );
    if (!stand) {
        markLabWait(creep);
        return false;
    }
    if (creep.pos.x === stand.x && creep.pos.y === stand.y && creep.pos.roomName === lab.pos.roomName) return true;
    creep.shibMove(new RoomPosition(stand.x, stand.y, lab.pos.roomName), {range: 0, forceSolo: true});
    return true;
}

function markLabWait(creep) {
    if (!creep) return;
    creep._labWait = true;
    creep._moveIssuer = 'lab-wait';
    creep._moveReason = 'lab-wait';
}

// Chebyshev-2 ring, not the range-1 stand. moveNearLab(range 2) still
// accepts a stand tile and is how waiting bodies used to camp the pad.
function moveToLabPad(creep, lab) {
    if (!creep || !lab || !lab.pos || !creep.pos) return false;
    let terrain = null;
    try { terrain = creep.room && creep.room.getTerrain ? creep.room.getTerrain() : null; } catch (e) { terrain = null; }
    const pad = require('siegeSquad').labPad(
        {x: lab.pos.x, y: lab.pos.y},
        {x: creep.pos.x, y: creep.pos.y},
        function (x, y) { return labTileBlocked(creep, x, y, terrain); }
    );
    if (!pad) return false;
    if (creep.pos.x === pad.x && creep.pos.y === pad.y && creep.pos.roomName === lab.pos.roomName) return true;
    creep.shibMove(new RoomPosition(pad.x, pad.y, lab.pos.roomName), {range: 0, forceSolo: true});
    return true;
}

// Wait off the stand until this lab is ready. A move onto an occupied
// stand is what fired move-stuck while the fill was still walking in.
function parkForLab(creep, lab) {
    markLabWait(creep);
    if (!creep || !lab || !creep.pos) return true;
    const range = creep.pos.getRangeTo(lab);
    if (!creep.hasActiveBodyparts(MOVE)) {
        if (range <= 1) return stepOffBoostLab(creep, lab, true);
        if (range <= 2) {
            if (creep.memory.towDestination) clearTrailerTowState(creep);
            return true;
        }
        creep.say(ICONS.boost);
        return moveToLabPad(creep, lab) || moveNearLab(creep, lab, 2);
    }
    if (range <= 1) return stepOffBoostLab(creep, lab, true);
    if (range === 2) return true;
    creep.say(ICONS.boost);
    return moveToLabPad(creep, lab) || true;
}

const LAB_YIELD_TICKS = 6;

function labTechWantsIn(creep, lab) {
    if (!creep || !lab || !lab.pos || !creep.pos || !creep.pos.findInRange) return false;
    let techs = [];
    try {
        techs = creep.pos.findInRange(FIND_MY_CREEPS, 2, {
            filter: c => c.id !== creep.id && c.memory && c.memory.role === 'labTech',
        }).map(c => ({x: c.pos.x, y: c.pos.y, loaded: !!(c.store && c.store.getUsedCapacity() > 0)}));
    } catch (e) { return false; }
    if (!techs.length) return false;
    return require('siegeSquad').labTechNeedsStand(
        {x: creep.pos.x, y: creep.pos.y}, {x: lab.pos.x, y: lab.pos.y}, techs);
}

function stepOffBoostLab(creep, lab, force) {
    if (!force && creep && creep.memory && require('siegeSquad').squadCommitted(creep.memory)) {
        // The squad already owns this body. Log the site and do not move.
        if (typeof Memory !== 'undefined' && Memory.dojoDebug === true) {
            let site = 'stepOffBoostLab';
            try {
                const lines = ((new Error()).stack || '').split('\n');
                for (let i = 0; i < lines.length; i++) {
                    const named = lines[i].match(/at\s+(?:[\w.$]+\.)?([A-Za-z_][A-Za-z0-9_]*)/);
                    if (!named || !named[1] || named[1] === 'stepOffBoostLab') continue;
                    site = named[1];
                    break;
                }
            } catch (e) { /* the log is optional */ }
            try {
                require('dojoDebug').dbg('move', {
                    name: creep.name,
                    path: 'boost-park',
                    issuer: site,
                    later: 1,
                    dir: 0,
                    result: 'dropped',
                    x: creep.pos && creep.pos.x,
                    y: creep.pos && creep.pos.y,
                    room: creep.pos && creep.pos.roomName,
                });
            } catch (e2) { /* logging must not move anyone */ }
        }
        return false;
    }
    const room = creep.room;
    const terrain = room.getTerrain();
    const raw = room.labs && room.labs.length ? room.labs : [lab];
    const labs = [];
    for (let i = 0; i < raw.length; i++) {
        const p = raw[i] && raw[i].pos;
        if (p) labs.push({x: p.x, y: p.y});
    }
    // Off the Chebyshev-2 wait ring, not only the adjacent stand. Finished
    // bodies that parked on 34,29 / 35,28 pinned later boosts for 300+
    // ticks (dojo SB-24 r15/r16).
    const tile = require('siegeSquad').labClearTile(
        {x: creep.pos.x, y: creep.pos.y},
        labs,
        function (x, y) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) return true;
            const pos = new RoomPosition(x, y, room.name);
            if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) return true;
            const occ = pos.checkForCreep && pos.checkForCreep();
            return !!(occ && occ.id !== creep.id);
        }
    );
    creep.say(ICONS.boost);
    if (tile) {
        return creep.shibMove(new RoomPosition(tile.x, tile.y, room.name), {range: 0, forceSolo: true});
    }
    markLabWait(creep);
    return true;
}

function labMem(lab) {
    if (!lab) return null;
    const bag = lab.room && lab.room.memory && lab.room.memory._structureMemory;
    return (bag && bag[lab.id]) || lab.memory || null;
}

function creepOwnsClaim(mem, creep) {
    if (!mem || !creep) return false;
    if (mem.requestors && mem.requestors.indexOf(creep.id) >= 0) return true;
    if (mem.preReservedFor && mem.preReservedFor.indexOf(creep.name) >= 0) return true;
    return false;
}

// The wave reserved this lab for the creep's name. Put the id on the
// claim and on this creep's map. Only the leader used to keep the entry.
function reservedLabFor(creep, boostNeeded) {
    const labs = (creep.room && creep.room.labs) || [];
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        const mem = labMem(lab);
        if (!mem || mem.neededBoost !== boostNeeded) continue;
        if (!creepOwnsClaim(mem, creep)) continue;
        require('module.boostClaim').adoptClaim(mem, creep.id, creep.name);
        return lab;
    }
    return null;
}

function attachReservedLabs(creep) {
    const boosts = creep.memory && creep.memory.boosts;
    const requested = boosts && boosts.requestedBoosts;
    if (!requested) return;
    const labs = boosts.labs || (boosts.labs = {});
    const keys = Object.keys(requested);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const row = requested[key];
        const boost = row && (row.boost || key);
        if (!boost) continue;
        const current = labs[key] && Game.getObjectById(labs[key]);
        if (current && creepOwnsClaim(labMem(current), creep) && labMem(current).neededBoost === boost) continue;
        const lab = reservedLabFor(creep, boost);
        if (lab) labs[key] = lab.id;
    }
}

function getEntryLab(creep, entryKey, boostNeeded) {
    const labs = creep.memory.boosts.labs;
    if (!labs) return null;
    const lab = Game.getObjectById(labs[entryKey]);
    // Name on preReservedFor is enough. Requiring the id dropped every
    // creep except the one that wrote requestors, and deleted their map entry.
    const mem = labMem(lab);
    if (!lab || !mem || mem.neededBoost !== boostNeeded || !creepOwnsClaim(mem, creep)) {
        delete labs[entryKey];
        return null;
    }
    require('module.boostClaim').adoptClaim(mem, creep.id, creep.name);
    return lab;
}

// Returns the entry key the creep should act on this tick. Preference:
//   1. an entry whose boost is already in hasBoosted — release ASAP so
//      labtech stops refilling the now-empty reservation,
//   2. nearest reserved lab that already holds this body's mineral
//      (untaken, then a mate already on it),
//   3. a claimed but empty lab (wait for labtech) only when nothing ready
//      is pending,
//   4. an unclaimed entry.
// Object-key order used to walk XGHO2 then XZHO2 then XZH2O even when the
// WORK lab already had mineral (dojo SB-24 r15 s8). Energy is not required
// to count as a visit stop — parking for energy happens at that lab.
let boostLabTick = -1;
let boostLabsTaken = new Set();

function pickActiveEntry(creep) {
    if (boostLabTick !== Game.time) {
        boostLabTick = Game.time;
        boostLabsTaken = new Set();
    }

    const requested = creep.memory.boosts.requestedBoosts;
    const boosted = creep.memory.hasBoosted;
    if (boosted && boosted.length) {
        for (const key of Object.keys(requested)) {
            if (boosted.includes(requested[key].boost)) return key;
        }
    }
    const rows = [];
    let firstUnclaimed = null;
    const keys = Object.keys(requested);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const row = requested[key];
        if (!row) continue;
        const boost = row.boost;
        const lab = getEntryLab(creep, key, boost);
        if (!lab) {
            if (!firstUnclaimed) firstUnclaimed = key;
            rows.push({key: key, boost: boost, ready: false});
            continue;
        }
        rows.push({
            key: key,
            boost: boost,
            labId: lab.id,
            ready: labHasMineral(lab, boost, row.amount),
            taken: boostLabsTaken.has(lab.id),
            x: lab.pos && lab.pos.x,
            y: lab.pos && lab.pos.y,
        });
    }
    if (!boostClaimMod) boostClaimMod = require('module.boostClaim');
    const pickRow = boostClaimMod.pickBoostVisit({
        requested: rows,
        has: boosted || [],
        from: creep.pos,
    });
    const pick = (pickRow && pickRow.key) || firstUnclaimed || keys[0];
    const labs = creep.memory.boosts && creep.memory.boosts.labs;
    const pickedLab = pick && labs && Game.getObjectById(labs[pick]);
    if (pickedLab) boostLabsTaken.add(pickedLab.id);
    return pick;
}

function boostQueueMates(creep, lab) {
    const out = [];
    if (!creep || !lab || !creep.room) return out;
    const dest = creep.memory.destination || '';
    const op = creep.memory.operation || '';
    const waitFor = (creep.memory.misc && creep.memory.misc.waitFor) || 0;
    const labBoost = labMem(lab) && labMem(lab).neededBoost;
    const list = creep.room.myCreeps || [];
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c || c.id === creep.id || !c.memory || !c.pos) continue;
        if ((c.memory.destination || '') !== dest) continue;
        if ((c.memory.operation || '') !== op) continue;
        if (((c.memory.misc && c.memory.misc.waitFor) || 0) !== waitFor) continue;
        const labs = c.memory.boosts && c.memory.boosts.labs;
        const req = c.memory.boosts && c.memory.boosts.requestedBoosts;
        const has = c.memory.hasBoosted || [];
        let needs = false;
        if (labs && req) {
            for (const key in labs) {
                if (labs[key] !== lab.id || !req[key]) continue;
                const boost = (req[key] && req[key].boost) || key || labBoost;
                if (boost && has.indexOf(boost) >= 0) continue;
                if (boost && !mateStillNeedsBoost(c, boost)) continue;
                needs = true;
            }
        }
        out.push({
            needsLab: needs,
            done: !!c.memory.boostAttempt || !needs,
            adjacent: c.pos.getRangeTo(lab) <= 1,
        });
    }
    return out;
}

function waitForMateOnLab(creep, lab) {
    if (!isWaitForWave(creep) || !lab || !creep.pos) return false;
    return require('module.boostClaim').boostQueueWait({
        range: creep.pos.getRangeTo(lab),
        mates: boostQueueMates(creep, lab),
    });
}

function applyBoost(creep, entryKey) {
    const {boost: boostNeeded, amount: amountNeeded, type: boostType} =
        creep.memory.boosts.requestedBoosts[entryKey];

    if (warehouseStock(creep.room, boostNeeded) < amountNeeded) {
        const held = getEntryLab(creep, entryKey, boostNeeded) || reservedLabFor(creep, boostNeeded);
        // The dose is reserved and still in storage, or on its way into the
        // lab. Returning here left the creep on the muster path.
        if (!(isWaitForWave(creep) && held)) {
            if (isWaitForWave(creep)) return false;
            const orphan = getEntryLab(creep, entryKey, boostNeeded);
            if (orphan) releaseBoostLab(creep, orphan, amountNeeded);
            if (creep.memory.boosts.labs) delete creep.memory.boosts.labs[entryKey];
            delete creep.memory.boosts.requestedBoosts[entryKey];
            return true;
        }
    }

    let lab = getEntryLab(creep, entryKey, boostNeeded);
    if (!lab) {
        const reserved = new Set(creep.memory.boosts.labs ? Object.values(creep.memory.boosts.labs) : []);
        lab = claimBoostLab(creep, boostNeeded, amountNeeded, reserved);
        if (!lab) {
            if (isWaitForWave(creep)) return false;
            if (!creep.memory.boostWaitTick) creep.memory.boostWaitTick = Game.time;
            if (Game.time - creep.memory.boostWaitTick >= SOLO_BOOST_WAIT_TICKS) {
                // Timed out with no reachable lab: release the whole plan and
                // let the creep go work unboosted instead of waiting forever.
                delete creep.memory.boosts.requestedBoosts[entryKey];
                if (creep.memory.boosts.labs) delete creep.memory.boosts.labs[entryKey];
                noteDojoBoost(creep, 'give-up', {reason: 'no lab claim', res: boostNeeded});
                finishBoosting(creep);
                return false;
            }
            return true;
        }
        (creep.memory.boosts.labs = creep.memory.boosts.labs || {})[entryKey] = lab.id;
    }

    lab = reclaimWrongMineralLab(creep, entryKey, lab, boostNeeded, amountNeeded);
    if (!lab) return true;
    lab = escalateStalledBoost(creep, entryKey, lab, boostNeeded, amountNeeded, boostType);
    if (!lab) return true;

    const unboostedPart = creep.body.find(p => p.type === boostType && !p.boost);
    const usedHere = !!(creep.memory.boostedFromLab && creep.memory.boostedFromLab[lab.id] === boostNeeded);

    if (!unboostedPart) {
        // Drop this body from the claim. Only subtract mineral if this lab
        // is the one that boosted us — otherwise the last WORK body of a
        // waitFor wave is starved of XZH2O (dojo r11).
        releaseBoostLab(creep, lab, usedHere ? amountNeeded : 0);
        // A healer dropping a WORK row used to settle remain 0 and empty
        // the mineral before the dismantlers spawned (dojo r12).
        if (usedHere) settleWaveClaim(creep, lab, boostNeeded, amountNeeded);
        delete creep.memory.boosts.requestedBoosts[entryKey];
        if (creep.memory.boosts.labs) delete creep.memory.boosts.labs[entryKey];
        creep.say(ICONS.greenCheck);
        if (clearBoostPinsIfDone(creep)) finishBoosting(creep);
        return true;
    }

    lab.say(boostNeeded);
    // Per-creep readiness — boost as soon as OUR share of mineral AND energy
    // is in the lab, not the pooled total.
    const labReady = labReadyForBoost(lab, boostNeeded, amountNeeded);

    if (!labReady) {
        // Another reserved lab already holds its mineral. Do not camp this
        // empty one (dojo SB-24 r15 s8).
        if (!labHasMineral(lab, boostNeeded, amountNeeded)) {
            const other = pickActiveEntry(creep);
            const otherRow = other && creep.memory.boosts && creep.memory.boosts.requestedBoosts
                && creep.memory.boosts.requestedBoosts[other];
            const otherLab = otherRow && getEntryLab(creep, other, otherRow.boost);
            if (other && other !== entryKey && otherLab
                && labHasMineral(otherLab, otherRow.boost, otherRow.amount)) {
                return applyBoost(creep, other);
            }
        }
        const waitFor = creep.memory.misc && creep.memory.misc.waitFor;
        if (!(waitFor > 1) && !creep.memory.hasBoosted && creep.hasActiveBodyparts(MOVE) &&
            creep.handleRenewing(BOOST_RENEW_WAITING)) return true;
        // Dojo SB-24 (dirty labs): yield the stand to a loaded labTech that
        // cannot reach the lab, and stay off it for a few ticks so the fill
        // lands instead of the body stepping straight back.
        if (labTechWantsIn(creep, lab)) creep.memory.labYield = Game.time + LAB_YIELD_TICKS;
        if (creep.memory.labYield && Game.time >= creep.memory.labYield) delete creep.memory.labYield;
        creep.memory.boostNotReady = (creep.memory.boostNotReady || 0) + 1;
        if (creep.memory.boostNotReady === 1 || creep.memory.boostNotReady % 25 === 0) {
            const have = (lab.store && lab.store[boostNeeded]) || 0;
            if (typeof log !== 'undefined' && log.a) {
                log.a(`${creep.name} waiting at lab for ${boostNeeded} (${have}/${amountNeeded}), tick ${creep.memory.boostNotReady}`, 'BOOST:');
            }
        }
        // 0-MOVE and MOVE both wait off the stand. Sitting on it blocked
        // labTech and issued a move that never left the tile (dojo r10).
        return parkForLab(creep, lab);
    }

    creep.memory.boostNotReady = undefined;
    const energyBefore = lab.store[RESOURCE_ENERGY] || 0;
    switch (lab.boostCreep(creep)) {
        case OK: {
            const cost = energyBefore - (lab.store[RESOURCE_ENERGY] || 0);
            if (cost > 0 && global.bumpEnergyExpense) {
                global.bumpEnergyExpense('boost', (lab.room && lab.room.name) || creep.room.name, cost);
            }
            (creep.memory.hasBoosted = creep.memory.hasBoosted || []).push(boostNeeded);
            noteDojoBoost(creep, 'applied', {res: boostNeeded, lab: lab.id, boosts: creep.memory.hasBoosted});
            (creep.memory.boostedFromLab = creep.memory.boostedFromLab || {})[lab.id] = boostNeeded;
            // Drop our share now so the next body in the wave can take the
            // same lab. If nobody else still needs this mineral, the claim
            // clears even when healer names or pooled amount remain.
            releaseBoostLab(creep, lab, amountNeeded);
            settleWaveClaim(creep, lab, boostNeeded, amountNeeded);
            delete creep.memory.boosts.requestedBoosts[entryKey];
            if (creep.memory.boosts.labs) delete creep.memory.boosts.labs[entryKey];
            // Last entry done and the required set is in: this is the terminal exit.
            if (!_.size(creep.memory.boosts.requestedBoosts) && requiredSiegeDone(creep)) finishBoosting(creep);
            creep.say(ICONS.testFinished);
            if (clearBoostPinsIfDone(creep)) finishBoosting(creep);
            return true;
        }
        case ERR_NOT_IN_RANGE:
        case ERR_NOT_ENOUGH_RESOURCES:
            creep.say(ICONS.boost);
            if (waitForMateOnLab(creep, lab)) {
                markLabWait(creep);
                if (creep.pos.getRangeTo(lab) <= 2) return true;
                return creep.shibMove(lab, {range: 2, forceSolo: true});
            }
            // Lab is ready: step to range 1. No free stand is a hold, not a
            // doomed move onto an occupied pad (dojo r12 / m5 move-stuck).
            if (!moveNearLab(creep, lab, 1)) {
                markLabWait(creep);
                if (creep.pos.getRangeTo(lab) <= 2) return true;
                return moveToLabPad(creep, lab) || true;
            }
            return true;
        default:
            creep.say('Error');
            return true;
    }
}

// Walks every still-pending entry, releases each claimed lab, then marks the
// creep as done attempting. Use for any terminal exit (TTL too low, all
// boosts applied, plan failed) — never silently abandon a reservation since
// labtech will keep hauling mineral until the lab times out.
// Every terminal exit goes through module.boostLifecycle.close(). Pins, the
// boosts map, and lab reservations clear together there.
function releaseAllBoostLabs(creep) {
    const prior = creep.memory.boostAttempt;
    require('module.boostLifecycle').close(creep, 'recycled', {force: true});
    creep.memory.boostAttempt = prior;
}

function boostedPartsOnBody(creep) {
    const boosted = {};
    const unboosted = {};
    const body = creep && creep.body;
    if (!body) return {boosted: boosted, unboosted: unboosted, done: false};
    for (let i = 0; i < body.length; i++) {
        const p = body[i];
        if (!p) continue;
        const type = p.type || p;
        if (!type || typeof type !== 'string') continue;
        if (p.boost) boosted[type] = 1;
        else unboosted[type] = 1;
    }
    const parts = ['heal', 'tough', 'move', 'work', 'ranged_attack', 'attack', 'carry'];
    let open = 0;
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!unboosted[part]) continue;
        if (isDemotedPart(creep, part)) continue;
        if (creep.memory && creep.memory.optionalBoostReleased && isOptionalSiegeBoost(part)) continue;
        open++;
    }
    return {boosted: boosted, unboosted: unboosted, done: open === 0};
}

// Drop leftover neededBoosts as soon as every boostable part is boosted,
// or the remaining unboosted parts are optionals that were given up.
function clearBoostPinsIfDone(creep) {
    if (!creep || !creep.memory) return false;
    const claim = require('module.boostClaim');
    const counts = partCountsForBoost(creep);
    const parts = boostedPartsOnBody(creep);
    if (parts.done) {
        claim.giveUpOptional(creep.memory, counts, parts.boosted);
        creep.memory.neededBoosts = undefined;
        return true;
    }
    claim.reconcileBoosts(creep.memory, counts, parts.boosted);
    return false;
}

// One closer for leftover boosts.labs after the body is done. Vacate, form-up,
// and commit used to skip tryToBoost and leave the claim set (dojo SB-24 r17:
// neededBoosts=null, claim=true 21 ticks later).
function closeFinishedBoostClaim(creep) {
    if (!creep || !creep.memory || creep.memory.boostAttempt) return false;
    // No lab map and no pins: reconcile and staleBoostClaim are no-ops, so
    // only a body that is already done can close here. Same result, no
    // count/claim work on every eco creep every tick.
    if (!creep.memory.boosts && !creep.memory.neededBoosts) {
        if (!boostedPartsOnBody(creep).done) return false;
    }
    if (clearBoostPinsIfDone(creep)) {
        finishBoosting(creep);
        return true;
    }
    const counts = partCountsForBoost(creep);
    const boosted = boostedPartsOnBody(creep).boosted;
    if (require('module.boostClaim').staleBoostClaim(creep.memory, counts, boosted)) {
        finishBoosting(creep);
        return true;
    }
    return false;
}

function finishBoosting(creep) {
    noteDojoBoost(creep, 'finish', {boosts: creep.memory && creep.memory.hasBoosted});
    require('module.boostLifecycle').close(creep, 'fully-boosted', {force: true});
    creep.memory.boostAttempt = true;
    const counts = partCountsForBoost(creep);
    const boosted = boostedPartsOnBody(creep).boosted;
    if (!clearBoostPinsIfDone(creep) && requiredSiegeDone(creep)) {
        require('module.boostClaim').giveUpOptional(creep.memory, counts, boosted);
    }
    // Exit paths drop pins and the lab map together. r12 left boosts.labs
    // set after neededBoosts was cleared, then recycled the wave ~400 ticks later.
    creep.memory.neededBoosts = undefined;
    creep.memory.boosts = undefined;
}

function bodyPartCount(creep, part) {
    let n = 0;
    for (let i = 0; i < creep.body.length; i++) {
        if (creep.body[i].type === part) n++;
    }
    return n;
}

// Part types do not change inside a tick (a boost lands on the type, not
// the count), so tryToBoost, closeFinishedBoostClaim and finishBoosting share
// one scan per creep per tick. Callers only read the map.
function partCountsForBoost(creep) {
    const body = creep && creep.body;
    if (!body) return {};
    const tick = (typeof Game !== 'undefined' && Game) ? Game.time : undefined;
    if (tick !== undefined && creep._boostCountsTick === tick
        && creep._boostCountsBody === body && creep._boostCountsLen === body.length) {
        return creep._boostCounts;
    }
    const counts = {};
    for (let i = 0; i < body.length; i++) {
        const part = body[i] && body[i].type;
        if (part) counts[part] = (counts[part] || 0) + 1;
    }
    if (tick !== undefined) {
        creep._boostCounts = counts;
        creep._boostCountsTick = tick;
        creep._boostCountsBody = body;
        creep._boostCountsLen = body.length;
    }
    return counts;
}

function resourceForBoostPart(creep, bodyPart, preferred) {
    if (preferred) return preferred;
    const boostType = resolveBoostType(creep.memory.role, bodyPart) || bodyPart;
    const tiers = BOOST_USE[boostType];
    const boosted = creep.memory.hasBoosted;
    if (boosted && tiers) {
        for (let i = 0; i < boosted.length; i++) {
            if (tiers.includes(boosted[i])) return boosted[i];
        }
    }
    const amount = bodyPartCount(creep, bodyPart) * BOOST_AMOUNT_PER_PART;
    return findAvailableBoostTier(creep.room, boostType, amount);
}

// Still-unboosted parts only. A mate that already landed XZH2O must not
// keep staging that lab; the last WORK body that still needs it does.
function addCreepWaveBoosts(plan, creep) {
    if (!creep) return;
    const reservedParts = new Set();
    const nb = creep.memory.neededBoosts;
    const has = creep.memory && creep.memory.hasBoosted;
    const add = (resource, part) => {
        if (!resource || !part || isDemotedPart(creep, part)) return;
        if (has && has.indexOf(resource) >= 0) return;
        if (creep.body) {
            let unboosted = 0;
            for (let i = 0; i < creep.body.length; i++) {
                if (creep.body[i] && creep.body[i].type === part && !creep.body[i].boost) unboosted++;
            }
            if (!unboosted) return;
        }
        const amount = bodyPartCount(creep, part) * BOOST_AMOUNT_PER_PART;
        if (!amount) return;
        const prev = plan[resource];
        if (!prev || prev.amount < amount) plan[resource] = {boost: resource, amount, type: part};
        reservedParts.add(part);
    };
    if (nb && nb.boost && nb.boostPart) add(nb.boost, nb.boostPart);
    if (nb && nb.toughBoost) add(nb.toughBoost, TOUGH);
    if (nb && nb.moveBoost) add(nb.moveBoost, MOVE);
    const extra = creep.memory.misc && creep.memory.misc.boosts;
    if (extra) {
        for (let i = 0; i < extra.length; i++) {
            const part = extra[i];
            if (reservedParts.has(part)) continue;
            add(resourceForBoostPart(creep, part) || tierOrShip(creep, part), part);
        }
    }
}

// Every live mate, not only the caller. A healer's body has no WORK, so
// planning from the first creep never claimed XZH2O for the dismantle pair.
function buildWaveBoostPlan(creep) {
    const plan = {};
    addCreepWaveBoosts(plan, creep);
    const mates = waveBoostMates(creep);
    const names = mates.names || [];
    for (let i = 0; i < names.length; i++) {
        const mate = Game.creeps[names[i]];
        if (mate && mate !== creep) addCreepWaveBoosts(plan, mate);
    }
    return plan;
}

function ensureWaveBoostLab(creep, boostNeeded, amountNeeded, names, excludeIds) {
    const lab = pickBoostLab(creep.room, boostNeeded, excludeIds, {combat: true, wave: true, amount: amountNeeded});
    if (!lab) return null;
    return bindBoostLab(lab, boostNeeded, amountNeeded, names, true);
}

// True when another same-wave body is spawning, walking to formColony, or
// queued and spawnable. liveOnly skips the queue (TTL abort must not wait on
// a body-gen / boost-stock failure that never emits an egg).
Creep.prototype.waveStillIncoming = function (liveOnly) {
    const waitFor = this.memory.misc && this.memory.misc.waitFor;
    if (!(waitFor > 1)) return false;
    const dest = this.memory.destination || '';
    const op = this.memory.operation || '';
    const home = (this.memory.misc && this.memory.misc.formColony) || this.memory.colony;

    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (!c.my || !c.memory || c.id === this.id) continue;
        if ((c.memory.destination || '') !== dest) continue;
        if ((c.memory.operation || '') !== op) continue;
        if (c.memory.recycling) continue;
        if (c.memory.initialFormUp || (c.memory.misc && c.memory.misc.sealed)) continue;
        if (((c.memory.misc && c.memory.misc.waitFor) || 0) !== waitFor) continue;
        const role = c.memory.role || '';
        const old = c.memory.oldRole || '';
        if (role !== 'longbowSquad' && role !== 'longbow'
            && old !== 'longbowSquad' && old !== 'longbow') continue;
        if (c.spawning) return true;
        const theirHome = (c.memory.misc && c.memory.misc.formColony) || c.memory.colony;
        // A member flagged for recycle has stopped making progress toward the form room.
        if (c.memory.recycleAsk) continue;
        if (home && theirHome === home && c.room.name !== home) {
            // Only count an out-of-room member while its travel progress is
            // fresh. walkTowardForming stamps formWalkTick when route/room
            // distance to formColony improves, and spawnIdleMilitary stamps
            // it at claim time. A just-spawned or boosting body may have no
            // stamp yet, so its window starts when it is first seen here.
            // After the window it must not hold the wave forever;
            // formingGiveUp/recycleAsk can proceed.
            // spawnIdleMilitary clears formSeenTick when it reuses a body.
            if (!c.memory.misc) c.memory.misc = {};
            // Boosting or boost-pending members are staged, not stray walkers.
            // The progress window below applies only to strays.
            const boosting = !!(c.memory.boostAttempt || c.memory.boosts || c.memory.neededBoosts
                || (c.memory.hasBoosted && c.memory.hasBoosted.length));
            if (boosting) return true;
            let progressTick = c.memory.misc.formWalkTick;
            if (progressTick === undefined || progressTick === null) {
                if (!c.memory.misc.formSeenTick) c.memory.misc.formSeenTick = Game.time;
                progressTick = c.memory.misc.formSeenTick;
            }
            if (Game.time - progressTick > 200) continue;
            return true;
        }
    }

    if (liveOnly) return false;
    if (typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES) return false;
    for (const roomKey in CREEP_QUEUES) {
        const cache = CREEP_QUEUES[roomKey];
        if (!cache) continue;
        for (const k in cache) {
            const e = cache[k];
            if (!e || e.spawnBlocked) continue;
            if ((e.destination || '') !== dest) continue;
            if ((e.operation || '') !== op) continue;
            if (!e.misc || e.misc.waitFor !== waitFor) continue;
            const r = e.role || '';
            if (r !== 'longbowSquad' && r !== 'longbow') continue;
            return true;
        }
    }
    return false;
};

// Claim labs for the full waitFor wave as soon as the first body is alive so
// labTech can haul during the remaining spawn/renew, not after the last pop.
// Keep running after this body has boosted — a boosted leader still stages
// one lab per boost at the remaining-wave amount for mates still spawning.
Creep.prototype.reserveWaveBoosts = function () {
    const waitFor = this.memory.misc && this.memory.misc.waitFor;
    if (!(waitFor > 1)) return;
    if (this.memory.misc && this.memory.misc.sealed) return;
    const home = (this.memory.misc && this.memory.misc.formColony) || this.memory.colony;
    if (home && this.room.name !== home) return;
    if (!this.room.labs || !this.room.labs.length) return;

    const {names} = waveBoostMates(this);
    if (!names.length) return;

    const plan = buildWaveBoostPlan(this);
    if (!_.size(plan)) return;

    const keys = Object.keys(plan);
    const needs = [];
    const namesByBoost = {};
    for (let i = 0; i < keys.length; i++) {
        const resource = keys[i];
        const remain = waveRemainingForBoost(this, resource);
        if (!remain) continue;
        const needNames = [];
        for (let n = 0; n < names.length; n++) {
            const mate = Game.creeps[names[n]];
            if (mate && mateStillNeedsBoost(mate, resource)) needNames.push(names[n]);
        }
        if (!needNames.length) continue;
        namesByBoost[resource] = needNames;
        needs.push({
            boost: resource,
            amount: plan[resource].amount * remain,
            combat: true,
        });
    }
    if (!needs.length) return;
    const rows = [];
    const byId = Object.create(null);
    const structMem = this.room.memory._structureMemory;
    const hubIds = hubLabIdSet(this.room);
    const roomLabs = this.room.labs;
    for (let i = 0; i < roomLabs.length; i++) {
        const s = roomLabs[i];
        if (!s || (s.isActive && !s.isActive())) continue;
        byId[s.id] = s;
        const mem = (structMem && structMem[s.id]) || s.memory || {};
        rows.push({
            id: s.id,
            hub: hubIds.has(s.id),
            itemNeeded: mem.itemNeeded,
            neededBoost: mem.neededBoost,
            mineral: s.mineralType,
            qty: (s.store && s.mineralType && s.store[s.mineralType]) || 0,
        });
    }
    const assigned = boostPlan().assignWaveLabs(rows, needs);
    for (let i = 0; i < needs.length; i++) {
        const need = needs[i];
        const lab = byId[assigned[need.boost]];
        if (lab) bindBoostLab(lab, need.boost, need.amount, namesByBoost[need.boost] || names, true);
    }
};

Creep.prototype.tryToBoost = function (bodyPart = []) {
    if (this.memory.boostAttempt) return false;
    if (closeFinishedBoostClaim(this)) return false;

    if (this.ticksToLive < BOOST_TTL_FLOOR && !isWaitForWave(this)) {
        finishBoosting(this);
        this.memory.needsRenewal = undefined;
        return false;
    }

    // Opportunistic misc.boosts still plans from store with no labs in room.
    if (!roomHasActiveLab(this.room)) {
        if (isWaitForWave(this)) return false;
        if (this.memory.neededBoosts && !this.memory.hasBoosted && isSiegeBoostOp(this)) {
            noteDojoBoost(this, 'give-up', {reason: 'no lab'});
            this.recycleCreep();
            return true;
        }
        finishBoosting(this);
        return false;
    }

    if (!this.memory.boosts) {
        const plan = buildBoostPlan(this, bodyPart);
        if (!_.size(plan)) {
            const counts = partCountsForBoost(this);
            const boosted = boostedPartsOnBody(this).boosted;
            // Pins gone is not an exit. r12 finished here after reconcile
            // dropped a heal pin the dismantler never carried, then left
            // with 0 boosted parts.
            if (require('module.boostClaim').shouldFinishBoosting(this.memory, counts, boosted)) {
                finishBoosting(this);
                return false;
            }
            if (this.memory.neededBoosts && !this.memory.hasBoosted) {
                if (isWaitForWave(this)) return false;
                if (!this.memory.boostWaitTick) this.memory.boostWaitTick = Game.time;
                if (Game.time - this.memory.boostWaitTick < SOLO_BOOST_WAIT_TICKS) return true;
                if (isSiegeBoostOp(this)) {
                    noteDojoBoost(this, 'give-up', {reason: 'plan empty'});
                    this.recycleCreep();
                    return true;
                }
            }
            // No pin and no wave (fresh eco creep, opportunistic misc.boosts
            // or requested parts): leave now, as bc88ff4a did. The solo wait
            // is only for a creep whose boost is required.
            if (!creepWantsBoosts(this)) {
                finishBoosting(this);
                return false;
            }
            if (isWaitForWave(this)) return false;
            if (!this.memory.boostWaitTick) this.memory.boostWaitTick = Game.time;
            if (Game.time - this.memory.boostWaitTick < SOLO_BOOST_WAIT_TICKS) return true;
            finishBoosting(this);
            return false;
        }
        if (isWaitForWave(this) && !planCoversExpectedBoosts(this, plan)) {
            // Remaining minerals are not in room.store. Leave with what landed
            // if required siege HEAL/TOUGH (and pinned MOVE) are on the body.
            // Otherwise keep the labs this plan did claim. Dropping the whole
            // plan here left a dismantle body with a pre-reserved lab and no
            // walk, because one part (WORK) was not in the room yet.
            if (this.memory.hasBoosted && this.memory.hasBoosted.length
                && waitForMayFinishBoosting(this)) {
                finishBoosting(this);
                return false;
            }
        }
        // Claim a lab for every plan entry upfront so labtech sees the full
        // workload in one tick and can fill all reserved labs in parallel.
        // Entries that can't claim now (no free labs) fall back to per-tick
        // claim attempts inside applyBoost.
        const labs = {};
        const reserved = new Set();
        for (const resource of Object.keys(plan)) {
            const lab = claimBoostLab(this, resource, plan[resource].amount, reserved);
            if (lab) {
                labs[resource] = lab.id;
                reserved.add(lab.id);
            }
        }
        require('module.boostLifecycle').open(this, {});
        this.memory.boosts = {requestedBoosts: plan, labs};
        noteDojoBoost(this, 'attempt', {plan: Object.keys(plan), labs: Object.keys(labs)});
        if (isWaitForWave(this) && !Object.keys(labs).length) return false;
        return true;
    }

    dropOptionalBoosts(this);
    pruneUnusableBoosts(this);

    const requestedNow = (this.memory.boosts && this.memory.boosts.requestedBoosts) || {};
    const planRows = [];
    const planKeys = Object.keys(requestedNow);
    for (let i = 0; i < planKeys.length; i++) {
        const entry = requestedNow[planKeys[i]];
        planRows.push({key: planKeys[i], optional: !entry || isOptionalSiegeBoost(entry.type)});
    }
    const planStep = require('module.boostClaim').nextPlanAction({
        released: !!this.memory.optionalBoostReleased,
        requested: planRows,
    });
    if (planStep.action === 'finish') {
        const counts = partCountsForBoost(this);
        const boosted = boostedPartsOnBody(this).boosted;
        const claim = require('module.boostClaim');
        if (claim.shouldFinishBoosting(this.memory, counts, boosted)
            || claim.staleBoostClaim(this.memory, counts, boosted)) {
            finishBoosting(this);
            return false;
        }
    }

    if (!_.size(this.memory.boosts.requestedBoosts)) {
        const counts = partCountsForBoost(this);
        const boosted = boostedPartsOnBody(this).boosted;
        const claim = require('module.boostClaim');
        if (claim.shouldFinishBoosting(this.memory, counts, boosted)
            || claim.staleBoostClaim(this.memory, counts, boosted)) {
            finishBoosting(this);
            return false;
        }
            const leftover = addAvailableOptionalBoosts(this, {});
            if (_.size(leftover)) {
                const labs = this.memory.boosts.labs || {};
                const reserved = new Set(Object.values(labs));
                for (const resource of Object.keys(leftover)) {
                    const lab = claimBoostLab(this, resource, leftover[resource].amount, reserved);
                    if (lab) {
                        labs[resource] = lab.id;
                        reserved.add(lab.id);
                    }
                }
                this.memory.boosts.requestedBoosts = leftover;
                this.memory.boosts.labs = labs;
            } else {
                // Rebuild onto the labs we still hold. Dropping boosts here
                // released the claim before boostCreep (dojo r12, 0 boosted parts).
                const plan = buildBoostPlan(this, bodyPart);
                if (_.size(plan)) {
                    this.memory.boosts.requestedBoosts = plan;
                    attachReservedLabs(this);
                    return applyBoost(this, pickActiveEntry(this));
                }
                // Required HEAL/TOUGH are on; leftover optional pins
                // (neededBoosts.moveBoost with no claim) must not loop
                // or recycle the forming wave (dojo SB-24 seeds 7-9).
                if (requiredSiegeDone(this)) {
                    claim.giveUpOptional(this.memory, counts, boosted);
                    finishBoosting(this);
                    return false;
                }
                if (isWaitForWave(this)) return false;
                if (!this.memory.boostWaitTick) this.memory.boostWaitTick = Game.time;
                if (Game.time - this.memory.boostWaitTick < SOLO_BOOST_WAIT_TICKS) return true;
                finishBoosting(this);
                return false;
            }
    }

    const waitFor = this.memory.misc && this.memory.misc.waitFor;
    if (!(waitFor > 1) && !this.memory.hasBoosted && this.hasActiveBodyparts(MOVE) &&
        this.handleRenewing(BOOST_RENEW_INITIAL)) return true;

    attachReservedLabs(this);
    return applyBoost(this, pickActiveEntry(this));
};

Creep.prototype.releaseBoostLabs = function () {
    releaseAllBoostLabs(this);
};

// Done boosting, still standing on a pad the next body needs.
Creep.prototype.moveNearLab = function (lab, range) {
    return moveNearLab(this, lab, range);
};

Creep.prototype.leaveBoostPad = function (lab) {
    const pad = require('siegeSquad').boostParkRange(false);
    if (!lab || !this.pos || this.pos.getRangeTo(lab) > pad) return false;
    return stepOffBoostLab(this, lab);
};

Creep.prototype.clearBoostLabs = function (reason) {
    if (reason === 'recycled') {
        // Terminal exit for a body that is being given up. Same single owner.
        require('module.boostLifecycle').close(this, 'recycled', {force: true});
        return;
    }
    finishBoosting(this);
};

Creep.prototype.closeFinishedBoostClaim = function () {
    return closeFinishedBoostClaim(this);
};

// 3-char name prefixes. Keep every value unique so inferRoleFromName is unambiguous.
const ROLE_NAME_PREFIX = {
    drone: 'dro',
    hauler: 'hau',
    shuttle: 'shu',
    stationaryHarvester: 'sta',
    upgrader: 'upg',
    explorer: 'exp',
    scout: 'sco',
    waller: 'wal',
    defender: 'def',
    hubManager: 'hub',
    fastFiller: 'ffl',
    labTech: 'lab',
    mineralHarvester: 'min',
    cleaner: 'cle',
    attacker: 'att',
    reserver: 'res',
    siegeDuo: 'sie',
    claimer: 'clm',
    claimAttacker: 'cAt',
    commodityMiner: 'cmd',
    longbow: 'lbw',
    longbowSquad: 'lsq',
    powerAttacker: 'pAt',
    powerHauler: 'pHa',
    preHauler: 'ptH',
    powerHealer: 'pHe',
    powerManager: 'pMg',
    reactorClaimer: 'rCl',
    remoteBuilder: 'rBu',
    remoteHarvester: 'rHa',
    remoteHauler: 'rHu',
    SKAttacker: 'ska',
    thoriumHauler: 'tHa',
    test: 'tst',
    testSquad: 'tsq',
};

const ROLE_FROM_NAME_PREFIX = {};
for (const role in ROLE_NAME_PREFIX) {
    ROLE_FROM_NAME_PREFIX[ROLE_NAME_PREFIX[role]] = role;
}

function roleNamePrefix(role) {
    if (ROLE_NAME_PREFIX[role]) return ROLE_NAME_PREFIX[role];
    if (role && typeof role === 'string' && role.length >= 3) return role.slice(0, 3);
    return 'crp';
}

function inferRoleFromName(name) {
    if (!name || typeof name !== 'string') return undefined;
    return ROLE_FROM_NAME_PREFIX[name.slice(0, 3)];
}

module.exports.roleNamePrefix = roleNamePrefix;

function resolveCreepMemory(creep) {
    let mem = creep.memory;
    if (!mem) {
        if (!Memory.creeps) Memory.creeps = {};
        if (!Memory.creeps[creep.name]) Memory.creeps[creep.name] = {};
        mem = Memory.creeps[creep.name];
    }
    if (!mem.other || typeof mem.other !== 'object' || Array.isArray(mem.other)) {
        mem.other = {};
    }
    return mem;
}

// Temporary states such as '_flee' are not role modules. Recover them here so
// loadRole never caches a false result for a creep's temporary role.
const ROLE_TEMP_PREFIX = '_';
const ROLE_RECOVER_LOG_TICKS = 100;
const roleRecoverLogTick = Object.create(null);

/** True when loadRole can run this role. Temporary '_' roles never have a module. */
function roleHasModule(role) {
    if (!role || typeof role !== 'string') return false;
    if (role.charAt(0) === ROLE_TEMP_PREFIX) return false;
    const cached = global.ROLE_CACHE && global.ROLE_CACHE[role];
    if (typeof cached === 'function') return true;
    if (cached === false) return false;
    if (typeof global.loadRole !== 'function') return true;
    return !!global.loadRole(role);
}

/** Restore a creep whose role has no module: oldRole, then name prefix, else one throttled log. */
function recoverCreepRole(creep, mem) {
    const bad = mem.role;
    if (mem.oldRole && mem.oldRole !== bad && roleHasModule(mem.oldRole)) {
        mem.role = mem.oldRole;
        return mem.role;
    }
    const inferred = inferRoleFromName(creep.name);
    if (inferred && inferred !== bad && roleHasModule(inferred)) {
        mem.role = inferred;
        return mem.role;
    }
    // Military is never throttled.
    const military = !!mem.military;
    const last = roleRecoverLogTick[creep.name];
    if (military || last === undefined || Game.time - last >= ROLE_RECOVER_LOG_TICKS) {
        roleRecoverLogTick[creep.name] = Game.time;
        log.e(`${creep.name} has role '${bad}' with no module, no oldRole and no name match; left as-is`, 'MEMORY:');
    }
    return bad;
}

Creep.prototype.ensureCreepRole = function () {
    const mem = resolveCreepMemory(this);
    if (mem.role) {
        if (!mem.colony && this.room) mem.colony = this.room.name;
        if (roleHasModule(mem.role)) return mem.role;
        return recoverCreepRole(this, mem);
    }
    const stored = Memory.creeps && Memory.creeps[this.name];
    if (stored && stored !== mem && stored.role) {
        mem.role = stored.role;
        if (!mem.colony) mem.colony = stored.colony || (this.room && this.room.name);
        if (stored.other && typeof stored.other === 'object' && !Array.isArray(stored.other)
            && !Object.keys(mem.other).length) {
            mem.other = stored.other;
        }
        return mem.role;
    }
    const role = inferRoleFromName(this.name);
    if (!role) return undefined;
    mem.role = role;
    if (!mem.colony && this.room) mem.colony = this.room.name;
    const since = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 'n/a';
    log.e(`${this.name} lost memory.role; restored '${role}' from name (ticksSinceLastGlobalReset=${since})`, 'MEMORY:');
    return role;
};

function creepIsBoosted(creep) {
    const body = creep && creep.body;
    if (!body) return false;
    for (let i = 0; i < body.length; i++) {
        if (body[i] && body[i].boost) return true;
    }
    return false;
}

function boostFillDelayed(room) {
    const labs = room && room.labs;
    if (!labs) return false;
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        const mem = lab && lab.memory;
        if (!mem || !mem.neededBoost) continue;
        const snap = claimSnap(mem);
        if (!snap.liveWave && !snap.liveRequestor) continue;
        const have = (lab.store && lab.store[mem.neededBoost]) || 0;
        if (have < (mem.amount || 0)) return true;
    }
    return false;
}

// Walk a retiring combat creep to a free output lab and unboost before the
// spawn recycle. Minerals drop on that tile; lab tech hauls them home.
function tryUnboost(creep) {
    if (!creep || !creep.memory || creep.memory._noUnboost) return false;
    if (!creepIsBoosted(creep)) return false;
    const mem = creep.memory;
    if (!boostPlan().isCombatClaim(mem.role, mem.operation)) return false;
    const home = (mem.misc && mem.misc.formColony) || mem.colony;
    if (!home || !creep.room || creep.room.name !== home) return false;
    const room = creep.room;
    const underAttack = !!(room.memory && room.memory.dangerousAttack);
    const labs = room.labs || [];
    const hub = (typeof hubLabIdSet === 'function') ? hubLabIdSet(room) : new Set();
    const rows = [];
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!lab) continue;
        const labMem = lab.memory || {};
        const snap = labMem.neededBoost ? claimSnap(labMem) : null;
        const busy = !!(labMem.neededBoost && (
            (snap && (snap.liveWave || snap.liveRequestor)) || (labMem.boostUntil > Game.time)
        ));
        rows.push({
            id: lab.id,
            hub: hub.has(lab.id),
            unboost: !!labMem.unboost,
            boostBusy: busy,
            reagent: !!labMem.itemNeeded,
            cooldown: lab.cooldown || 0,
            range: creep.pos && creep.pos.getRangeTo ? creep.pos.getRangeTo(lab) : 99,
        });
    }
    const plan = boostPlan();
    const labId = plan.pickUnboostLab(rows, {labCount: labs.length, ttl: creep.ticksToLive});
    let row = null;
    for (let i = 0; i < rows.length; i++) {
        if (rows[i].id === labId) row = rows[i];
    }
    const ok = plan.shouldUnboost({
        combat: true,
        boosted: true,
        atHome: true,
        underAttack: underAttack,
        boostFillDelayed: boostFillDelayed(room),
        dedicated: labs.length >= 10,
        labId: labId,
        range: row ? row.range : 0,
        labCooldown: row ? row.cooldown : 0,
        ttl: creep.ticksToLive,
    });
    if (!ok) {
        if (underAttack || creep.ticksToLive < 15) creep.memory._noUnboost = 1;
        return false;
    }
    let lab = null;
    for (let i = 0; i < labs.length; i++) {
        if (labs[i] && labs[i].id === labId) lab = labs[i];
    }
    if (!lab || typeof lab.unboostCreep !== 'function') return false;
    const near = creep.pos && creep.pos.isNearTo && creep.pos.isNearTo(lab);
    if (!near && !creep.hasActiveBodyparts(MOVE)) {
        creep.memory._noUnboost = 1;
        return false;
    }
    if (!near) {
        creep.say('refund');
        creep.shibMove(lab, {range: 1, forceSolo: true});
        return true;
    }
    const res = lab.unboostCreep(creep);
    if (res === OK) return false;
    const tired = typeof ERR_TIRED !== 'undefined' ? ERR_TIRED : -11;
    const far = typeof ERR_NOT_IN_RANGE !== 'undefined' ? ERR_NOT_IN_RANGE : -9;
    if (res === far) {
        creep.shibMove(lab, {range: 1, forceSolo: true});
        return true;
    }
    if (res === tired) {
        if (creep.ticksToLive <= (lab.cooldown || 0) + 2) {
            creep.memory._noUnboost = 1;
            return false;
        }
        return true;
    }
    creep.memory._noUnboost = 1;
    return false;
}

// Own spawns per room, built once per room per tick (keyed on Game.time).
let ownSpawnTick = -1;
// One age rule for voluntary recycles. A healthy body (more than this many
// ticks to live) is kept unless a recycle is already in progress.
const RECYCLE_MIN_LIFE = 1350;

let ownSpawnByRoom = {};
function ownSpawnsInRoom(room) {
    if (ownSpawnTick !== Game.time) {
        ownSpawnTick = Game.time;
        ownSpawnByRoom = {};
    }
    const cached = ownSpawnByRoom[room.name];
    if (cached) return cached;
    const all = room.spawns || [];
    const mine = [];
    for (let i = 0; i < all.length; i++) {
        try {
            if (all[i].my) mine.push(all[i]);
        } catch (e) { /* ignore */
        }
    }
    ownSpawnByRoom[room.name] = mine;
    return mine;
}

 // One gate for every voluntary recycle. A spawning creep has no ticksToLive
// yet, so the age check alone let newborns be recycled on the spawn apron.
// Module-level so recycleCreep works on any creep-like object, including ones
// that do not inherit Creep.prototype (test harnesses call it with .call()).
function canVoluntaryRecycle(creep) {
    const mem = creep.memory;
    if (!mem) return false;
    const ttl = creep.ticksToLive;
    // Fail closed: a preset recycling flag, a spawning body, or an unknown
    // TTL must never bypass the age gate. Legitimate recycles only lose TTL.
    if (creep.spawning || typeof ttl !== 'number' || !isFinite(ttl) || ttl > RECYCLE_MIN_LIFE) {
        delete mem.recycling;
        return false;
    }
    return true;
}

Creep.prototype.canVoluntaryRecycle = function () {
    return canVoluntaryRecycle(this);
};

Creep.prototype.recycleCreep = function () {
    const role = (this.memory && this.memory.role) || inferRoleFromName(this.name);
    // Ordinary drone recycles are declined. An idle drone explicitly opts in
    // with idleRecycle so it uses this same gate and cleanup path.
    if (role === 'drone' && !(this.memory && this.memory.idleRecycle)) {
        if (this.memory) {
            this.memory.role = 'drone';
            this.memory.recycling = undefined;
            if (!this.memory.colony && this.room) this.memory.colony = this.room.name;
            // Not recycling: demand is back, so any surplus/quiet hold resets.
            if (this.memory.surplusSince) delete this.memory.surplusSince;
            if (this.memory.quietSince) delete this.memory.quietSince;
        }
        return false;
    }
    // Age gate runs before any recycle state is written, so the creep stays
    // in spawn counts and no replacement is ordered. A spawning creep has no
    // ticksToLive yet, so it must be rejected explicitly. On rejection clear
    // any stale recycling flag so it cannot bypass the gate on a later tick
    // or be acted on by other systems.
    if (!canVoluntaryRecycle(this)) {
        if (this.memory) delete this.memory.recycling;
        return false;
    }
    // Release labs on the first recycle tick, or when a claim record came
    // back. Repeating it every tick walked every lab (twice with a home
    // room) for every recycling creep; the death sweep still clears names.
    if (!this.memory.recycling || this.memory.boosts || !this.memory.boostAttempt) {
        this.clearBoostLabs('recycled');
    }
    if (!this.memory.recycling) {
        const caller = ((new Error()).stack || '').split('\n')[2] || '';
        log.d(`recycle start ${this.name} role=${role} room=${this.room.name} ttl=${this.ticksToLive} caller=${caller.trim()}`, 'RECYCLING:');
    }
    if (!this.hasActiveBodyparts(MOVE) && !MY_ROOMS.includes(this.room.name)) return this.suicide();
    this.memory.recycling = true;
    // Recycle is terminal for this body's boost plan. A leftover MOVE pin
    // kept mates waiting (dojo SB-24 seeds 5, 7-9).
    if (this.memory.neededBoosts) {
        require('module.boostClaim').giveUpOptional(this.memory, partCountsForBoost(this));
        this.memory.neededBoosts = undefined;
    }
    noteRecycling(this);
    this.memory.onContainer = undefined;
    if (this.memory.other) this.memory.other.stationary = undefined;
    // Clear claim-TTL abort so pathing home is not blocked by applyClaimRouting.
    delete this.memory._claimAbort;
    // A surplus hold timer must not outlive the decision to recycle.
    delete this.memory.surplusSince;
    delete this.memory.quietSince;
    if (tryUnboost(this)) return true;
    const spawns = ownSpawnsInRoom(this.room);
    let spawn = spawns.length ? this.pos.findClosestByRange(spawns) : null;
    if (!spawn) {
        if (this.memory.colony && this.room.name !== this.memory.colony) {
            this.shibMove(new RoomPosition(25, 25, this.memory.colony), {range: 22});
            return true;
        } else return this.suicide();
    }
    if (this.store.getUsedCapacity()) {
        let deliver = this.room.terminal || this.room.storage;
        if (deliver) {
            // Only one transfer can land per tick: stop at the first OK, and move at most once.
            // Returns true so callers keep treating the creep as busy recycling.
            for (let resourceType in this.store) {
                const res = this.transfer(deliver, resourceType);
                if (res === OK) return true;
                if (res === ERR_NOT_IN_RANGE) {
                    this.shibMove(deliver);
                    return true;
                }
            }
            return true;
        }
    }
    switch (spawn.recycleCreep(this)) {
        case OK:
            log.d('Creep - ' + this.name + ' successfully recycled in ' + this.room.name, 'RECYCLING:');
            break;
        case ERR_NOT_IN_RANGE:
        case ERR_BUSY:
            this.shibMove(spawn);
    }
    return true;
};

// One rule for demand-driven recycles: the surplus must hold continuously for
// N ticks before the body goes back. Reset the timer whenever demand returns.
const SURPLUS_RECYCLE_HOLD = 300;

Creep.prototype.surplusHoldElapsed = function (holdTicks) {
    const hold = (typeof holdTicks === 'number' && holdTicks >= 0) ? holdTicks : SURPLUS_RECYCLE_HOLD;
    const mem = this.memory;
    if (!mem) return false;
    if (mem.surplusSince === undefined) mem.surplusSince = Game.time;
    if (Game.time - mem.surplusSince < hold) return false;
    delete mem.surplusSince;
    return true;
};

Creep.prototype.clearSurplusHold = function () {
    if (!this.memory) return;
    if (this.memory.surplusSince) delete this.memory.surplusSince;
    // Defender quiet timer is the same demand-driven hold under another name;
    // clearing the hold on returned demand must clear it too, so a stale
    // timestamp cannot recycle the creep the tick demand clears again.
    if (this.memory.quietSince) delete this.memory.quietSince;
};

Creep.prototype.handleRenewing = function (targetTicks) {
    if (this.ticksToLive > targetTicks || this.memory.hasBoosted || this.memory.renewalLimit < Game.time) {
        this.memory.needsRenewal = undefined;
        return false;
    }
    if (!this.memory.renewalLimit) this.memory.renewalLimit = Game.time + 2000;
    this.memory.needsRenewal = true;
    const mine = ownSpawnsInRoom(this.room);
    if (!mine.length) {
        if (this.memory.colony && this.room.name !== this.memory.colony) {
            this.shibMove(new RoomPosition(25, 25, this.memory.colony), {range: 22});
        }
        return true;
    }
    const idle = mine.filter(s => !s.spawning);
    const spawn = (idle.length ? this.pos.findClosestByRange(idle) : this.pos.findClosestByRange(mine)) || mine[0];
    if (spawn.spawning) {
        if (!this.pos.isNearTo(spawn)) this.shibMove(spawn, {range: 1, forceSolo: true});
        return true;
    }
    switch (spawn.renewCreep(this)) {
        case OK:
            this.memory.boostAttempt = undefined;
            break;
        case ERR_NOT_IN_RANGE:
        case ERR_BUSY:
            this.shibMove(spawn, {range: 1, forceSolo: true});
            break;
        case ERR_NOT_ENOUGH_ENERGY:
            this.memory.needsRenewal = undefined;
            return false;
        default:
            this.memory.needsRenewal = undefined;
            return false;
    }
    return true;
};

Creep.prototype.fleeNukeRoom = function () {
    this.say('NUKE!', true);
    if (this.memory.fleeNukeTime <= Game.time) {
        this.memory.fleeNukeTime = undefined;
        this.memory.fleeNukeRoom = undefined;
        return false;
    }
    if (this.memory.fleeTo && this.room.name !== this.memory.fleeTo) this.shibMove(new RoomPosition(25, 25, this.memory.fleeTo), {range: 23});
    else if (this.room.name !== this.memory.fleeTo) this.idleFor(this.memory.fleeNukeTime - Game.time);
    if (!this.memory.fleeTo) {
        const safe = MY_ROOMS.filter(r => {
            const room = Game.rooms[r];
            return room && !room.nukes.length;
        });
        if (safe.length) this.memory.fleeTo = _.sample(safe);
    }
};

Creep.prototype.moveRandom = function () {
    const directions = [TOP, TOP_RIGHT, RIGHT, BOTTOM_RIGHT, BOTTOM, BOTTOM_LEFT, LEFT, TOP_LEFT];
    const startIndex = Math.floor(Math.random() * 8);
    for (let i = 0; i < 8; i++) {
        let direction = directions[(startIndex + i) % 8];
        let pos = this.pos.getAdjacentPosition(direction);
        if (!pos || !isTileWalkable(pos, this.id)) continue;
        this.move(direction);
        return true;
    }
    return false;
};
