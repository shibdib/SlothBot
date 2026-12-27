/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Shared helpers for layout, roads, ramparts, and towers.

 */

function isAttackRecoveryMode(room) {
    const intel = INTEL[room.name];
    const inSafeMode = (room.controller.safeMode > 0) || !!(intel && intel.safemode);
    const recentAttack = intel && intel.lastMajorAttack && intel.lastMajorAttack + (CREEP_LIFE_TIME * 2) > Game.time;
    return inSafeMode || recentAttack;
}

/**
 * True when this is one of our owned rooms (vision preferred; Memory.rooms fallback).
 * @param {Room|null} room
 * @param {string} [name]
 * @returns {boolean}
 */
function isMyOwnedRoomName(room, name) {
    if (room && room.controller && room.controller.my) return true;
    if (typeof MY_ROOMS !== 'undefined' && MY_ROOMS && name && MY_ROOMS.includes(name)) return true;
    return false;
}

// One owned-room list per tick. MY_ROOMS is the source of truth; Game.rooms is
// only a bootstrap fallback when the list is empty (new claim / first tick).
let ownedRoomsTick = -1;
let ownedRoomsCache = [];

function listVisibleOwnedRooms() {
    if (typeof Game !== 'undefined' && ownedRoomsTick === Game.time) return ownedRoomsCache;
    const rooms = [];
    const seen = new Set();
    if (typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.length) {
        for (let i = 0; i < MY_ROOMS.length; i++) {
            const name = MY_ROOMS[i];
            if (seen.has(name)) continue;
            seen.add(name);
            const room = typeof Game !== 'undefined' ? Game.rooms[name] : null;
            if (room) rooms.push(room);
        }
    } else if (typeof Game !== 'undefined') {
        for (const name in Game.rooms) {
            const room = Game.rooms[name];
            if (room && room.controller && room.controller.my) rooms.push(room);
        }
    }
    ownedRoomsTick = typeof Game !== 'undefined' ? Game.time : -1;
    ownedRoomsCache = rooms;
    return rooms;
}

/**
 * @param {string} name
 * @returns {object|null} plan doc or null
 */
function getPlanDocForRoomName(name) {
    if (!name) return null;
    try {
        if (typeof Game !== 'undefined' && Game.rooms[name] && Game.rooms[name].memory) {
            return Game.rooms[name].memory.plan || null;
        }
        if (typeof Memory !== 'undefined' && Memory.rooms && Memory.rooms[name]) {
            return Memory.rooms[name].plan || null;
        }
    } catch (e) { /* ignore */
    }
    return null;
}

/**
 * Road network complete flag (C2).
 *
 * Owned rooms: plan.layers.roads.extra.complete only (no INTEL write).
 * Remotes / non-owned: INTEL.roadsBuilt only (unchanged).
 *
 * @param {Room} room
 * @param {true|undefined} value true = complete; undefined = not complete / clear
 */
function setRoadsBuiltFlag(room, value) {
    if (!room || !room.name) return;
    const name = room.name;
    const owned = isMyOwnedRoomName(room, name);

    if (owned) {
        // Plan is sole authority. ensurePlan when missing so roads.extra can stick.
        try {
            if (!room.memory) return;
            let plan = room.memory.plan;
            if (!plan || !plan.layers || !plan.layers.roads) {
                try {
                    plan = require('planDoc').ensurePlan(room, {resync: false}) || plan;
                } catch (e) { /* ignore */
                }
            }
            if (!plan) return;
            if (!plan.layers) plan.layers = {};
            if (!plan.layers.roads) {
                plan.layers.roads = {packed: null, rev: 0, access: null, extra: {}};
            }
            if (!plan.layers.roads.extra) plan.layers.roads.extra = {};
            if (value === true) {
                plan.layers.roads.extra.complete = true;
            } else {
                delete plan.layers.roads.extra.complete;
            }
        } catch (e) { /* ignore */
        }

        // Drop stale INTEL mirror so owned complete is not double-sourced.
        if (typeof INTEL !== 'undefined' && INTEL[name] && INTEL[name].roadsBuilt != null) {
            delete INTEL[name].roadsBuilt;
        }
        return;
    }

    // Remote / foreign vision: INTEL only.
    if (typeof INTEL === 'undefined') return;
    const intel = INTEL[name];
    if (!intel) return;
    if (value === true) intel.roadsBuilt = true;
    else delete intel.roadsBuilt;
}

/**
 * Whether the road net is marked complete.
 * Owned: plan.layers.roads.extra.complete (Memory.rooms if no vision).
 * Remote / missing plan: INTEL.roadsBuilt.
 * @param {Room|string} roomOrName
 * @returns {boolean}
 */
function getRoadsBuiltFlag(roomOrName) {
    const room = typeof roomOrName === 'string'
        ? (typeof Game !== 'undefined' ? Game.rooms[roomOrName] : null)
        : roomOrName;
    const name = typeof roomOrName === 'string'
        ? roomOrName
        : (room && room.name);

    const owned = isMyOwnedRoomName(room, name);
    if (owned) {
        try {
            const plan = (room && room.memory && room.memory.plan) || getPlanDocForRoomName(name);
            const extra = plan && plan.layers && plan.layers.roads && plan.layers.roads.extra;
            if (extra && typeof extra.complete === 'boolean') {
                return extra.complete;
            }
        } catch (e) { /* ignore */
        }
        // One-release grace: if plan never stamped complete, allow legacy INTEL.
        if (typeof INTEL !== 'undefined' && name && INTEL[name] && INTEL[name].roadsBuilt) {
            return true;
        }
        return false;
    }

    if (typeof INTEL !== 'undefined' && name && INTEL[name] && INTEL[name].roadsBuilt) {
        return true;
    }
    return false;
}

function globalConstructionSiteLimit() {
    return global.GLOBAL_CONSTRUCTION_SITE_LIMIT || 100;
}

function maxConstructionSitesPerRoom() {
    return MAX_CONSTRUCTION_SITES_PER_ROOM || 10;
}

let pendingSiteTick = -1;
let pendingGlobalSites = 0;
const pendingRoomSites = Object.create(null);
const pendingRoomSitesByType = Object.create(null);

// One full Game.constructionSites scan per tick — siteBudget used to re-walk
// the empire map on every getRawBudget / request / tryPlace / snapshot.
let siteCountCacheTick = -1;
let siteCountGlobal = 0;
const siteCountByRoom = Object.create(null);
const siteCountByRoomType = Object.create(null);

function resetPendingSitePlacementsIfNeeded() {
    if (pendingSiteTick === Game.time) return;
    pendingSiteTick = Game.time;
    pendingGlobalSites = 0;
    for (const key in pendingRoomSites) delete pendingRoomSites[key];
    for (const key in pendingRoomSitesByType) delete pendingRoomSitesByType[key];
}

function rebuildSiteCountCacheIfNeeded() {
    if (siteCountCacheTick === Game.time) return;
    siteCountCacheTick = Game.time;
    siteCountGlobal = 0;
    for (const key in siteCountByRoom) delete siteCountByRoom[key];
    for (const key in siteCountByRoomType) delete siteCountByRoomType[key];

    for (const id in Game.constructionSites) {
        const site = Game.constructionSites[id];
        if (!site || !site.pos) continue;
        const roomName = site.pos.roomName;
        const type = site.structureType;
        siteCountGlobal++;
        siteCountByRoom[roomName] = (siteCountByRoom[roomName] || 0) + 1;
        if (!siteCountByRoomType[roomName]) siteCountByRoomType[roomName] = Object.create(null);
        siteCountByRoomType[roomName][type] = (siteCountByRoomType[roomName][type] || 0) + 1;
    }
}

/** Force next count* call to re-scan Game.constructionSites (same tick after bulk ops). */
function invalidateSiteCountCache() {
    siteCountCacheTick = -1;
}

function recordPendingSitePlacement(roomName, structureType) {
    resetPendingSitePlacementsIfNeeded();
    pendingGlobalSites++;
    pendingRoomSites[roomName] = (pendingRoomSites[roomName] || 0) + 1;
    if (!pendingRoomSitesByType[roomName]) pendingRoomSitesByType[roomName] = Object.create(null);
    pendingRoomSitesByType[roomName][structureType] =
        (pendingRoomSitesByType[roomName][structureType] || 0) + 1;
}

function countGlobalConstructionSites() {
    resetPendingSitePlacementsIfNeeded();
    rebuildSiteCountCacheIfNeeded();
    return siteCountGlobal + pendingGlobalSites;
}

function countRoomConstructionSites(roomName) {
    resetPendingSitePlacementsIfNeeded();
    rebuildSiteCountCacheIfNeeded();
    return (siteCountByRoom[roomName] || 0) + (pendingRoomSites[roomName] || 0);
}

function countRoomConstructionSitesOfType(roomName, structureType) {
    resetPendingSitePlacementsIfNeeded();
    rebuildSiteCountCacheIfNeeded();
    const base = (siteCountByRoomType[roomName] && siteCountByRoomType[roomName][structureType]) || 0;
    const pending = (pendingRoomSitesByType[roomName] && pendingRoomSitesByType[roomName][structureType]) || 0;
    return base + pending;
}

/** World sites only — excludes same-tick pending (memhack OK that never materializes). */
function countLiveRoomConstructionSitesOfType(roomName, structureType) {
    resetPendingSitePlacementsIfNeeded();
    rebuildSiteCountCacheIfNeeded();
    return (siteCountByRoomType[roomName] && siteCountByRoomType[roomName][structureType]) || 0;
}

function globalConstructionSiteBudget() {
    return Math.max(0, globalConstructionSiteLimit() - countGlobalConstructionSites());
}

function roomConstructionSiteBudget(room) {
    if (!room) return 0;
    const roomCap = maxConstructionSitesPerRoom();
    const roomCount = countRoomConstructionSites(room.name);
    const globalRemaining = globalConstructionSiteBudget();
    return Math.max(0, Math.min(roomCap - roomCount, globalRemaining));
}

function canPlaceConstructionSite(room) {
    return roomConstructionSiteBudget(room) > 0;
}

function invalidateRoomConstructionSiteCache(room) {
    if (!room) return;
    room._constructionSites = undefined;
    room._constructionSites_ts = undefined;
    room._extDeficitTick = undefined;
    room._towerDeficitTick = undefined;
    room._needsSpawnSiteTick = undefined;
    room._needsCriticalCoreTick = undefined;
    invalidateSiteCountCache();
    if (global.forceRefreshRoomConstructionSiteCache) {
        global.forceRefreshRoomConstructionSiteCache(room);
    }
}

/**
 * After ConstructionSite.remove(), Game.constructionSites may still list the
 * site until end of tick (memhack / private servers). A rescan then leaves
 * the budget at cap, the follow-up create returns ERR_FULL, and planned
 * roads/ramparts re-queue — reclaim-loop. Credit any removals the rescan
 * did not observe.
 * @param {Room} room
 * @param {number} removed
 */
function creditRemovedConstructionSites(room, removed) {
    if (!room || removed <= 0) return;
    const name = room.name;
    rebuildSiteCountCacheIfNeeded();
    const before = siteCountByRoom[name] || 0;
    invalidateRoomConstructionSiteCache(room);
    rebuildSiteCountCacheIfNeeded();
    const after = siteCountByRoom[name] || 0;
    const shortfall = removed - Math.max(0, before - after);
    if (shortfall <= 0) return;
    const drop = Math.min(shortfall, after);
    if (drop <= 0) return;
    siteCountByRoom[name] = after - drop;
    siteCountGlobal = Math.max(0, siteCountGlobal - drop);
}

const SITE_PLACEMENT_LOG_COOLDOWN = 100;
const sitePlacementLogThrottle = Object.create(null);

function structureTypeLimit(room, structureType) {
    const table = typeof CONTROLLER_STRUCTURES !== 'undefined' ? CONTROLLER_STRUCTURES[structureType] : null;
    if (!table) return Infinity;
    const rcl = (room.controller && room.controller.my) ? room.controller.level : 0;
    const cap = table[rcl];
    return cap == null ? 0 : cap;
}

function countBuiltStructuresOfType(room, structureType) {
    if (room._structuresOfType) {
        return room._structuresOfType(structureType).length;
    }
    if (room._ensureStructuresByType) {
        const list = room._ensureStructuresByType()[structureType];
        return list ? list.length : 0;
    }
    const structs = room.structures || [];
    let n = 0;
    for (let i = 0; i < structs.length; i++) {
        if (structs[i].structureType === structureType) n++;
    }
    return n;
}

function countBuiltAndSitesOfType(room, structureType) {
    return countBuiltStructuresOfType(room, structureType)
        + countRoomConstructionSitesOfType(room.name, structureType);
}

function canPlaceStructureType(room, structureType) {
    const limit = structureTypeLimit(room, structureType);
    if (limit === Infinity) return true;
    return countBuiltAndSitesOfType(room, structureType) < limit;
}

function isEconomyContainerPos(pos, room) {
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        if (pos.isNearTo(sources[i])) return true;
    }
    if (room.mineral && pos.isNearTo(room.mineral)) return true;
    if (room.extractor && pos.isNearTo(room.extractor)) return true;
    return false;
}

/**
 * Free a container slot in a remote/SK room: collapse duplicate source pads,
 * then drop a stray (not next to a source or mineral). Unowned rooms cap at 5.
 * @param {Room} room
 * @returns {boolean} true if a slot is available
 */
function freeRemoteContainerSlot(room) {
    if (!room) return false;
    if (canPlaceStructureType(room, STRUCTURE_CONTAINER)) return true;

    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        resolveSourceContainer(sources[i], room, true);
    }
    if (canPlaceStructureType(room, STRUCTURE_CONTAINER)) return true;

    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (site.structureType !== STRUCTURE_CONTAINER) continue;
        if (isEconomyContainerPos(site.pos, room)) continue;
        try {
            if (site.remove() === OK) {
                invalidateRoomConstructionSiteCache(room);
                return true;
            }
        } catch (e) { /* ignore */
        }
    }

    const containers = room.containers || [];
    let fallback = null;
    for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        if (isEconomyContainerPos(c.pos, room)) continue;
        const energy = c.store && c.store[RESOURCE_ENERGY] || 0;
        if (!energy) {
            try {
                if (require('planRoads').mayRemoveBuilt(room, c, 'container') && c.destroy() === OK) {
                    if (room._invalidateStructureCaches) room._invalidateStructureCaches();
                    return true;
                }
            } catch (e) { /* ignore */
            }
        } else if (!fallback) {
            fallback = c;
        }
    }
    if (fallback) {
        try {
            if (require('planRoads').mayRemoveBuilt(room, fallback, 'container') && fallback.destroy() === OK) {
                if (room._invalidateStructureCaches) room._invalidateStructureCaches();
                return true;
            }
        } catch (e) { /* ignore */
        }
    }
    return canPlaceStructureType(room, STRUCTURE_CONTAINER);
}

function recordSitePlacementFailure(roomName, structureType, pos, result) {
    const room = Game.rooms[roomName];
    if (!room) return;
    const limit = structureTypeLimit(room, structureType);
    const built = limit === Infinity ? undefined : countBuiltAndSitesOfType(room, structureType);
    room.memory.plannerLastSiteError = {
        tick: Game.time,
        x: pos.x,
        y: pos.y,
        type: structureType,
        result,
        built,
        limit: limit === Infinity ? undefined : limit,
        globalSites: countGlobalConstructionSites(),
        roomSites: countRoomConstructionSites(roomName),
        globalBudget: globalConstructionSiteBudget(),
        roomBudget: roomConstructionSiteBudget(room),
    };
    // -14 is a room-level structure cap, not a tile problem — one log per type.
    const key = result === ERR_RCL_NOT_ENOUGH
        ? `${roomName}:${structureType}:${result}`
        : `${roomName}:${structureType}:${result}:${pos.x},${pos.y}`;
    const last = sitePlacementLogThrottle[key] || 0;
    if (Game.time - last < SITE_PLACEMENT_LOG_COOLDOWN) return;
    sitePlacementLogThrottle[key] = Game.time;
    if (result === ERR_RCL_NOT_ENOUGH && built != null) {
        log.a(`${roomName} site ${structureType} failed: ${result} (${built}/${limit} in room)`, 'PLANNER');
    } else {
        log.a(`${roomName} site ${structureType} at (${pos.x},${pos.y}) failed: ${result}`, 'PLANNER');
    }
}

function tryCreateConstructionSite(pos, structureType) {
    const room = Game.rooms[pos.roomName];
    if (!room) {
        recordSitePlacementFailure(pos.roomName, structureType, pos, ERR_INVALID_TARGET);
        return ERR_INVALID_TARGET;
    }
    if (globalConstructionSiteBudget() <= 0) {
        recordSitePlacementFailure(pos.roomName, structureType, pos, ERR_FULL);
        return ERR_FULL;
    }
    if (countRoomConstructionSites(room.name) >= maxConstructionSitesPerRoom()) {
        recordSitePlacementFailure(pos.roomName, structureType, pos, ERR_FULL);
        return ERR_FULL;
    }
    if (structureType === STRUCTURE_ROAD && !canPlaceRoadInRoom(room)) {
        return ERR_NOT_OWNER;
    }
    if (structureType === STRUCTURE_WALL && !canPlaceConstructedWall(pos)) {
        return ERR_INVALID_TARGET;
    }
    if (!canPlaceStructureType(room, structureType)) {
        recordSitePlacementFailure(room.name, structureType, pos, ERR_RCL_NOT_ENOUGH);
        return ERR_RCL_NOT_ENOUGH;
    }
    const result = pos.createConstructionSite(structureType);
    if (result !== OK) {
        if (result === ERR_INVALID_TARGET) {
            const hasRuin = typeof LOOK_RUINS !== 'undefined' && pos.lookFor(LOOK_RUINS).length;
            const hasSite = pos.lookFor(LOOK_CONSTRUCTION_SITES).length;
            // Same-tick site still occupies the tile after remove(); do not denylist.
            // Ruins last ~500 ticks — a 5000 denylist would skip a valid tile.
            if (!hasRuin && !hasSite) {
                if (structureType === STRUCTURE_WALL) {
                    if (!room.memory.plannerWallDenylist) room.memory.plannerWallDenylist = {};
                    room.memory.plannerWallDenylist[pos.x + ',' + pos.y] = Game.time;
                } else if (structureType === STRUCTURE_RAMPART) {
                    rememberSiteDenylist(room, pos);
                }
            }
            if (structureType === STRUCTURE_WALL) return result;
        }
        recordSitePlacementFailure(room.name, structureType, pos, result);
    } else {
        recordPendingSitePlacement(room.name, structureType);
        invalidateRoomConstructionSiteCache(room);
    }
    return result;
}

function safeStructureOwner(structure) {
    if (!structure || !(structure instanceof OwnedStructure)) return undefined;
    try {
        return structure.owner && structure.owner.username;
    } catch (e) {
        return undefined;
    }
}

function safeStructureMy(structure) {
    if (!structure || !(structure instanceof OwnedStructure)) return false;
    try {
        return !!structure.my;
    } catch (e) {
        return false;
    }
}

// Layout / site caps use controller RCL. room.level is energy tier for
// spawn bodies and economy — not a gate for which template structures to place.
function shouldSkipStructure() {
    return false;
}

function isExtraClaimRoom() {
    return typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.length > 1;
}

function isFriendlyUser(name) {
    if (!name || name === MY_USERNAME) return true;
    if (name === 'Invader' || name === 'Source Keeper') return true;
    return !!(typeof FRIENDLIES !== 'undefined' && FRIENDLIES && FRIENDLIES.includes(name));
}

function roomHasHostileNeighbor(room) {
    if (!room) return false;
    const self = typeof INTEL !== 'undefined' ? INTEL[room.name] : null;
    if (self && (self.threatLevel || 0) >= 3) return true;
    const exits = (typeof global.roomExits === 'function' ? global.roomExits(room.name) : Game.map.describeExits(room.name));
    if (!exits) return false;
    for (const dir in exits) {
        const intel = typeof INTEL !== 'undefined' ? INTEL[exits[dir]] : null;
        if (!intel) continue;
        if (intel.owner && !isFriendlyUser(intel.owner)) return true;
        if (intel.reservation && !isFriendlyUser(intel.reservation)) return true;
    }
    return false;
}

function getUndefendedExits(roomName) {
    // roomExits (global) is the cached map-exit lookup, same as roomHasHostileNeighbor.
    // Raw describeExits only when the cache is not loaded.
    const neighbouring = (typeof global.roomExits === 'function' ? global.roomExits(roomName) : Game.map.describeExits(roomName));
    const dirToFind = {'1': FIND_EXIT_TOP, '3': FIND_EXIT_RIGHT, '5': FIND_EXIT_BOTTOM, '7': FIND_EXIT_LEFT};
    const undefended = [];
    for (const dir in dirToFind) {
        const neighbour = neighbouring[dir];
        if (!neighbour) continue;
        const intel = INTEL[neighbour];
        if (intel && intel.owner && !FRIENDLIES.includes(intel.owner)) continue;
        const neighbourExits = (typeof global.roomExits === 'function' ? global.roomExits(neighbour) : Game.map.describeExits(neighbour));
        if (Object.keys(neighbourExits || {}).length <= 1) {
            undefended.push(dirToFind[dir]);
        }
    }
    return undefended;
}

// Helper function to check if the position is valid for a rampart
function isValidRampartPosition(position) {
    return !position.checkForWall() &&
        !position.checkForConstructionSites() &&
        !position.checkForRampart();
}

/**
 * Source / mineral (incl. thorium) / controller / reactor — walkable but
 * createConstructionSite always returns ERR_INVALID_TARGET.
 */
function isNaturalUnbuildableXY(room, x, y) {
    if (!room) return false;
    const ctrl = room.controller;
    if (ctrl && ctrl.pos && ctrl.pos.x === x && ctrl.pos.y === y) return true;
    const mineral = room.mineral;
    if (mineral && mineral.pos && mineral.pos.x === x && mineral.pos.y === y) return true;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        if (s && s.pos && s.pos.x === x && s.pos.y === y) return true;
    }
    return false;
}

function isNaturalUnbuildableTile(pos, room) {
    if (!pos) return false;
    const rm = room || Game.rooms[pos.roomName];
    if (isNaturalUnbuildableXY(rm, pos.x, pos.y)) return true;
    if (!rm) return false;
    if (typeof LOOK_REACTORS !== 'undefined' && typeof IS_SEASON !== 'undefined' && IS_SEASON) {
        try {
            if (pos.lookFor(LOOK_REACTORS).length) return true;
        } catch (e) { /* ignore */
        }
    }
    return false;
}

const SITE_DENYLIST_TTL = 5000;

function rememberSiteDenylist(room, pos) {
    if (!room || !room.memory || !pos) return;
    if (!room.memory.plannerSiteDenylist) room.memory.plannerSiteDenylist = {};
    room.memory.plannerSiteDenylist[pos.x + ',' + pos.y] = Game.time;
}

function isSiteDenylisted(room, x, y) {
    const tick = room && room.memory && room.memory.plannerSiteDenylist
        && room.memory.plannerSiteDenylist[x + ',' + y];
    if (!tick) return false;
    if (Game.time - tick > SITE_DENYLIST_TTL) {
        delete room.memory.plannerSiteDenylist[x + ',' + y];
        return false;
    }
    return true;
}

// Per-room cache of the packed owned-road plan as a Set. Keyed on room name and
// plan rev so it is rebuilt once per plan version instead of scanned per tile.
const ownedRoadPlanSetCache = Object.create(null);

/**
 * O(1) lookup set of packed owned-road plan tiles (x + y * 50).
 * @param {Room} room
 * @returns {Set<number>|null} null when there is no packed road plan
 */
function getOwnedRoadPlanSet(room) {
    if (!room || !room.name || !room.memory || !room.memory.plan || !room.memory.plan.layers) return null;
    const roads = room.memory.plan.layers.roads;
    const packed = roads && roads.packed;
    if (!packed || !packed.length) return null;
    const key = (roads.rev || 0) + ':' + packed.length;
    const cached = ownedRoadPlanSetCache[room.name];
    if (cached && cached.key === key) return cached.set;
    const set = new Set(packed);
    ownedRoadPlanSetCache[room.name] = {key, set};
    return set;
}

/**
 * True when this tile is in the persisted owned-road plan.
 * No packed plan → true (fail closed) so we do not delete roads that will
 * re-queue next tick. Packed miss → stray.
 */
function isOnOwnedRoadPlan(room, x, y) {
    if (!room) return true;
    try {
        const set = getOwnedRoadPlanSet(room);
        if (set) return set.has(x + y * 50);
    } catch (e) { /* keep */
    }
    return true;
}

/**
 * Off-plan road that a low-frequency sweep may dismantle. Conservative:
 * requires a non-empty packed plan, no staged rebuild, a non-exit tile, and no
 * container or rampart on it.
 * @param {Room} room
 * @param {RoomPosition} pos
 * @returns {boolean}
 */
function isOffPlanRoadSweepable(room, pos) {
    if (!room || !pos) return false;
    if (room.memory && room.memory.rebuild && room.memory.rebuild.on) return false;
    if (!getOwnedRoadPlanSet(room)) return false;
    if (isOnOwnedRoadPlan(room, pos.x, pos.y)) return false;
    if (pos.x <= 0 || pos.x >= 49 || pos.y <= 0 || pos.y >= 49) return false;
    const structs = pos.lookFor(LOOK_STRUCTURES);
    for (let i = 0; i < structs.length; i++) {
        const st = structs[i].structureType;
        if (st === STRUCTURE_CONTAINER || st === STRUCTURE_RAMPART) return false;
    }
    return true;
}

const KEEP_SITE_TYPES = {
    [STRUCTURE_SPAWN]: 1,
    [STRUCTURE_TOWER]: 1,
    [STRUCTURE_TERMINAL]: 1,
    [STRUCTURE_STORAGE]: 1,
    [STRUCTURE_LINK]: 1,
    [STRUCTURE_CONTAINER]: 1,
    [STRUCTURE_LAB]: 1,
    // Literal engine value: this table is built at module load, before any
    // ambient STRUCTURE_* globals can be assumed (plain-Node harnesses).
    extractor: 1,
    [STRUCTURE_FACTORY]: 1,
    [STRUCTURE_NUKER]: 1,
    [STRUCTURE_OBSERVER]: 1,
    [STRUCTURE_POWER_SPAWN]: 1,
    [STRUCTURE_EXTENSION]: 1,
};

/**
 * Construction sites that belong to the frozen room plan. Free-slot helpers
 * must not cancel these — they re-queue and fight other layers for the cap.
 */
function isPlannedConstructionSite(room, site) {
    if (!site || !site.pos) return true;
    const t = site.structureType;
    // Staged rebuild: a site for something the new plan does not hold is not
    // part of the plan, whatever its type.
    if (room && room.memory && room.memory.rebuild && room.memory.rebuild.on) {
        try {
            if (require('planDoc').rebuildOffPlanSite(room, site)) return false;
        } catch (e) { /* keep */
        }
    }
    if (KEEP_SITE_TYPES[t]) return true;
    if (t === STRUCTURE_ROAD) return isOnOwnedRoadPlan(room, site.pos.x, site.pos.y);
    if (t === STRUCTURE_WALL || t === STRUCTURE_RAMPART) {
        try {
            const geom = require('planGeomRamparts');
            if (!geom.hasPerimeterSpots(room.name)) return true;
            if (geom.isOnPerimeterPlanTile(room, site.pos.x, site.pos.y)) return true;
        } catch (e) {
            return true;
        }
        const structs = site.pos.lookFor(LOOK_STRUCTURES);
        for (let i = 0; i < structs.length; i++) {
            const st = structs[i].structureType;
            if (st !== STRUCTURE_ROAD && st !== STRUCTURE_RAMPART && st !== STRUCTURE_WALL) return true;
        }
        return false;
    }
    return true;
}

let freeSlotTick = -1;
const freeSlotRooms = Object.create(null);

function resetFreeSlotTick() {
    if (typeof Game === 'undefined' || freeSlotTick === Game.time) return;
    freeSlotTick = Game.time;
    for (const k in freeSlotRooms) delete freeSlotRooms[k];
}

/** One reclaim pass per room per tick — economy + extensions + perimeter used to each delete a site. */
function alreadyFreedSiteSlots(room) {
    resetFreeSlotTick();
    return !!(room && freeSlotRooms[room.name]);
}

function markFreedSiteSlots(room) {
    resetFreeSlotTick();
    if (room) freeSlotRooms[room.name] = 1;
}

/**
 * Official barrier rule (terrain only): x/y 1..48, not a terrain wall, and no
 * exit tile within range 1. Shared by the seal solver, the leak plug and the
 * plan filter so all three agree on where a rampart can go. The old filter
 * used checkIfOutOfBounds (x/y <= 1 out, 48 in) and the solver used a 2-tile
 * margin, so cuts on the 1/48 line were dropped and left holes beside exits.
 * @param {RoomTerrain} terrain
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
function isBarrierLegalXY(terrain, x, y) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
    if (x > 1 && x < 48 && y > 1 && y < 48) return true;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            if (nx !== 0 && nx !== 49 && ny !== 0 && ny !== 49) continue;
            if (terrain.get(nx, ny) !== TERRAIN_MASK_WALL) return false;
        }
    }
    return true;
}

/**
 * Terrain-only: can this tile be part of the perimeter *plan*?
 * Structure-occupied tiles stay in the plan — placement uses a rampart on top
 * (old filter dropped them and left permanent seal gaps through extensions).
 * Natural objects (source/mineral/controller) cannot take any site.
 */
function isPerimeterPlanTile(pos) {
    if (!pos) return false;
    if (!isBarrierLegalXY(Game.map.getRoomTerrain(pos.roomName), pos.x, pos.y)) return false;
    if (isNaturalUnbuildableTile(pos)) return false;
    return true;
}

/**
 * Clear enough for a constructed wall (no obstacle structure).
 * Ramparts may still go on structure tiles via choosePerimeterBarrierType fallback.
 */
function isPerimeterBarrierTile(pos) {
    if (!isPerimeterPlanTile(pos)) return false;
    // ignoreWall=true, ignoreCreep=true — only real obstacle structures block walls.
    if (pos.checkForImpassible(true, true)) return false;
    return true;
}

function filterPerimeterBarrierSpots(room, spots) {
    if (!spots || !spots.length) return [];
    const terrain = Game.map.getRoomTerrain(room.name);
    const filtered = [];
    const seen = new Set();
    for (const p of spots) {
        let x = p.x;
        let y = p.y;
        if (y >= 50) y -= 50;
        if (x < 0 || x > 49 || y < 0 || y > 49) continue;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        const key = x + ',' + y;
        if (seen.has(key)) continue;
        const pos = new RoomPosition(x, y, room.name);
        // Keep structure tiles in plan (rampart-on-structure); only drop terrain/exits.
        if (!isPerimeterPlanTile(pos)) continue;
        seen.add(key);
        filtered.push({x, y});
    }
    return filtered;
}

function canAddPerimeterBridgeTile(room, terrain, spotSet, x, y) {
    if (x < 2 || x > 47 || y < 2 || y > 47) return false;
    const key = x + ',' + y;
    if (spotSet.has(key)) return false;
    if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
    const pos = new RoomPosition(x, y, room.name);
    return isPerimeterPlanTile(pos);
}

/**
 * Flood-fill all walkable tiles that can reach a room exit without stepping on spotSet.
 * One BFS from the border instead of a full-room BFS per candidate tile.
 */
function exteriorTilesOutsideSpots(terrain, spotSet) {
    const exterior = new Set();
    const q = [];
    const seed = (x, y) => {
        const key = x + ',' + y;
        if (spotSet.has(key) || exterior.has(key)) return;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) return;
        exterior.add(key);
        q.push(x, y);
    };
    for (let i = 0; i < 50; i++) {
        seed(i, 0);
        seed(i, 49);
        seed(0, i);
        seed(49, i);
    }
    // Index-based queue (avoid Array.shift O(n)).
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        if (x > 0) {
            const nx = x - 1, ny = y, key = nx + ',' + ny;
            if (!exterior.has(key) && !spotSet.has(key) && terrain.get(nx, ny) !== TERRAIN_MASK_WALL) {
                exterior.add(key);
                q.push(nx, ny);
            }
        }
        if (x < 49) {
            const nx = x + 1, ny = y, key = nx + ',' + ny;
            if (!exterior.has(key) && !spotSet.has(key) && terrain.get(nx, ny) !== TERRAIN_MASK_WALL) {
                exterior.add(key);
                q.push(nx, ny);
            }
        }
        if (y > 0) {
            const nx = x, ny = y - 1, key = nx + ',' + ny;
            if (!exterior.has(key) && !spotSet.has(key) && terrain.get(nx, ny) !== TERRAIN_MASK_WALL) {
                exterior.add(key);
                q.push(nx, ny);
            }
        }
        if (y < 49) {
            const nx = x, ny = y + 1, key = nx + ',' + ny;
            if (!exterior.has(key) && !spotSet.has(key) && terrain.get(nx, ny) !== TERRAIN_MASK_WALL) {
                exterior.add(key);
                q.push(nx, ny);
            }
        }
    }
    return exterior;
}

/**
 * Close small holes on a min-cut perimeter without filling the bunker interior.
 * - Diagonal seams: 4-connect the cut
 * - Exterior notches only: neighbors>=2 and tile can still reach an exit
 * CPU: exterior flood is O(room) once per growth batch, not O(room) per candidate.
 */
function bridgePerimeterGaps(room, spots) {
    if (!spots || !spots.length) return [];
    const terrain = Game.map.getRoomTerrain(room.name);
    const spotSet = new Set(spots.map((p) => p.x + ',' + p.y));
    const cardinals = [[0, -1], [0, 1], [-1, 0], [1, 0]];
    const diagonals = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
    let exterior = exteriorTilesOutsideSpots(terrain, spotSet);

    const tryAddExterior = (x, y) => {
        if (!canAddPerimeterBridgeTile(room, terrain, spotSet, x, y)) return false;
        // Must be outside the seal (reachable from exits without crossing the cut).
        if (!exterior.has(x + ',' + y)) return false;
        spotSet.add(x + ',' + y);
        spots.push({x, y});
        exterior.delete(x + ',' + y);
        return true;
    };

    // Pass 1: diagonal seams → orthogonal bridges (exterior only).
    let pass1Grew = false;
    for (const p of spots.slice()) {
        for (const [dx, dy] of diagonals) {
            const bx = p.x + dx;
            const by = p.y + dy;
            if (!spotSet.has(bx + ',' + by)) continue;
            if (tryAddExterior(p.x + dx, p.y)) pass1Grew = true;
            if (tryAddExterior(p.x, p.y + dy)) pass1Grew = true;
        }
    }
    // Spots added may have sealed channels — refresh exterior once after pass 1.
    if (pass1Grew) exterior = exteriorTilesOutsideSpots(terrain, spotSet);

    // Pass 2: single-tile exterior notches (2+ cut neighbors, still outside).
    // Cap iterations — pathological growth must not burn a whole tick.
    let grew = true;
    let rounds = 0;
    while (grew && rounds < 8) {
        grew = false;
        rounds++;
        const snapshot = spots.slice();
        for (const p of snapshot) {
            for (const [dx, dy] of cardinals) {
                const x = p.x + dx;
                const y = p.y + dy;
                if (spotSet.has(x + ',' + y)) continue;
                let neighbors = 0;
                for (const [ddx, ddy] of cardinals) {
                    if (spotSet.has((x + ddx) + ',' + (y + ddy))) neighbors++;
                }
                if (neighbors >= 2 && tryAddExterior(x, y)) grew = true;
            }
        }
        if (grew) exterior = exteriorTilesOutsideSpots(terrain, spotSet);
    }

    return spots;
}

const WALL_DENYLIST_TTL = 5000;

function isWallDenylisted(room, x, y) {
    const tick = room?.memory?.plannerWallDenylist?.[x + ',' + y];
    if (!tick) return false;
    if (Game.time - tick > WALL_DENYLIST_TTL) {
        delete room.memory.plannerWallDenylist[x + ',' + y];
        return false;
    }
    return true;
}

function canPlaceConstructedWall(pos) {
    if (!isPerimeterBarrierTile(pos)) return false;
    const room = Game.rooms[pos.roomName];
    if (isWallDenylisted(room, pos.x, pos.y)) return false;
    if (pos.checkForConstructionSites()) return false;
    if (pos.checkForBarrierStructure && pos.checkForBarrierStructure()) return false;
    return true;
}

function getPosKey(pos) {
    return pos.x + 'x' + pos.y;
}

function isRoadSatisfied(pos) {
    if (pos.checkForRoad()) return true;
    if (pos.checkForContainer()) return true;
    const site = pos.checkForConstructionSites();
    return !!(site && (site.structureType === STRUCTURE_ROAD || site.structureType === STRUCTURE_CONTAINER));
}

function canPlaceRoadInRoom(room) {
    if (!room) return false;
    const controller = room.controller;
    if (!controller) return true;
    if (controller.my) return true;
    if (controller.owner) return controller.owner.username === MY_USERNAME;
    const reservation = controller.reservation;
    if (!reservation) return true;
    return reservation.username === MY_USERNAME;
}

function isRemoteRoadRoomEligible(roomName) {
    const intel = INTEL[roomName];
    if (!intel || intel.owner) return false;
    if (intel.reservation && intel.reservation !== MY_USERNAME) return false;
    const live = Game.rooms[roomName];
    if (live && !canPlaceRoadInRoom(live)) return false;
    return true;
}

function isRoadPlaceable(pos) {
    if (pos.isExit()) return false;
    const room = Game.rooms[pos.roomName];
    if (room && !canPlaceRoadInRoom(room)) return false;
    if (pos.checkForRoad()) return false;
    if (pos.checkForConstructionSites()) return false;
    if (pos.checkForWall() || pos.checkForImpassible(true)) return false;
    for (const s of pos.lookFor(LOOK_STRUCTURES)) {
        if (s.structureType === STRUCTURE_ROAD || s.structureType === STRUCTURE_RAMPART) continue;
        // Containers are walkable and count as road-satisfied; still do not stack a road on them.
        return false;
    }
    return true;
}

const CONTROLLER_LINK_MAX_RANGE = 3;
const SOURCE_CONTROLLER_SHARE_RANGE = 2;

function isControllerNeighborSource(source, room, maxRange = SOURCE_CONTROLLER_SHARE_RANGE) {
    return !!(source && room && room.controller && source.pos.getRangeTo(room.controller) <= maxRange);
}

function getControllerNeighborSource(room, maxRange = SOURCE_CONTROLLER_SHARE_RANGE) {
    if (!room || !room.controller || !room.sources) return null;
    let best = null;
    let bestRange = Infinity;
    for (let i = 0; i < room.sources.length; i++) {
        const source = room.sources[i];
        const range = source.pos.getRangeTo(room.controller);
        if (range <= maxRange && range < bestRange) {
            bestRange = range;
            best = source;
        }
    }
    return best;
}

/**
 * Open neighbors of a source pad that can hold the shared controller/source link.
 * @param {RoomPosition} containerPos
 * @param {Source} source
 * @param {Room} room
 * @returns {number}
 */
function countSharedControllerLinkSlots(containerPos, source, room) {
    if (!room || !room.controller || !containerPos) return 0;
    const terrain = Game.map.getRoomTerrain(containerPos.roomName);
    const ctrl = room.controller.pos;
    let n = 0;
    for (let xOff = -1; xOff <= 1; xOff++) {
        for (let yOff = -1; yOff <= 1; yOff++) {
            if (!xOff && !yOff) continue;
            const x = containerPos.x + xOff;
            const y = containerPos.y + yOff;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (x === source.pos.x && y === source.pos.y) continue;
            if (x === ctrl.x && y === ctrl.y) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            const range = Math.max(Math.abs(x - ctrl.x), Math.abs(y - ctrl.y));
            if (range > CONTROLLER_LINK_MAX_RANGE) continue;
            n++;
        }
    }
    return n;
}

function findBestContainerPos(source) {
    const room = Game.rooms[source.pos.roomName];
    const lairs = room && room.keeperLairs && room.keeperLairs.length ? room.keeperLairs : null;
    const nearestLair = lairs ? source.pos.findClosestByRange(lairs) : null;
    const nearOwnController = !!(room && room.controller && room.controller.my
        && isControllerNeighborSource(source, room));

    let bestPos, bestScore;
    for (let xOff = -1; xOff <= 1; xOff++) {
        for (let yOff = -1; yOff <= 1; yOff++) {
            if (!xOff && !yOff) continue;
            const pos = new RoomPosition(source.pos.x + xOff, source.pos.y + yOff, source.pos.roomName);
            if (pos.checkForWall()) continue;
            let score = pos.countOpenTerrainAround(true, true);
            // Keepers walk lair → source and camp the near side. Prefer the far tile.
            if (nearestLair) score += pos.getRangeTo(nearestLair) * 3;
            if (nearOwnController) {
                const slots = countSharedControllerLinkSlots(pos, source, room);
                if (slots > 0) score += 15 + slots * 2;
                else score -= 12;
            }
            if (bestScore === undefined || score > bestScore) {
                bestScore = score;
                bestPos = pos;
            }
        }
    }
    return bestPos;
}

function parkedSourceHarvester(source) {
    if (!source || !source.pos) return null;
    const room = Game.rooms[source.pos.roomName];
    const creeps = room && room.myCreeps;
    if (!creeps || !creeps.length) return null;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory) continue;
        if (c.memory.role !== 'stationaryHarvester') continue;
        const assigned = (c.memory.other && c.memory.other.source) || c.memory.source;
        if (assigned !== source.id) continue;
        if (c.pos && c.pos.isNearTo(source)) return c;
    }
    return null;
}

/**
 * Prefer a parked harvester's tile so a 0-MOVE miner does not need a retow
 * onto the pad. Fall back to the scored best tile.
 * @param {Source} source
 * @returns {RoomPosition|undefined}
 */
function preferredSourceContainerPos(source) {
    const best = findBestContainerPos(source);
    const parked = parkedSourceHarvester(source);
    if (!parked || !parked.pos) return best;
    const pos = parked.pos;
    if (!pos.isNearTo(source) || (pos.checkForWall && pos.checkForWall())) return best;
    if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) return best;
    const site = pos.checkForConstructionSites && pos.checkForConstructionSites();
    if (site && site.structureType !== STRUCTURE_CONTAINER && site.structureType !== STRUCTURE_ROAD) {
        return best;
    }
    return pos;
}

function isHubLinkId(room, id) {
    return !!(id && room && room.memory && room.memory.hubLink && id === room.memory.hubLink);
}

function posOf(obj) {
    if (!obj) return null;
    if (obj.x != null && obj.y != null) return obj;
    return obj.pos || null;
}

function harvestStandWalkable(pos) {
    if (!pos || pos.x < 1 || pos.x > 48 || pos.y < 1 || pos.y > 48) return false;
    if (pos.checkForWall && pos.checkForWall()) return false;
    if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) return false;
    return true;
}

/**
 * Walkable tile adjacent to both the source and the dump link so a 0-MOVE
 * harvester can harvest and transfer without stepping off the pad.
 */
function harvestStandPos(source, link) {
    const src = posOf(source);
    const lp = posOf(link);
    if (!src || !lp) return null;
    const roomName = src.roomName || (lp && lp.roomName);
    let best = null;
    const container = source && source.memory
        ? Game.getObjectById(source.memory.container || source.memory.containerID)
        : null;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const x = src.x + dx;
            const y = src.y + dy;
            if (x === lp.x && y === lp.y) continue;
            if (Math.max(Math.abs(x - lp.x), Math.abs(y - lp.y)) > 1) continue;
            const pos = roomName ? new RoomPosition(x, y, roomName) : {x, y};
            if (!harvestStandWalkable(pos)) continue;
            if (container && container.pos && container.pos.x === x && container.pos.y === y) return pos;
            if (!best) best = pos;
        }
    }
    return best;
}

function sourceDumpLink(source, room) {
    if (!source || !source.pos) return null;
    room = room || Game.rooms[source.pos.roomName];
    const consider = (link) => {
        if (!link || (link.structureType && link.structureType !== STRUCTURE_LINK)) return null;
        if (isHubLinkId(room, link.id)) return null;
        if (link.isActive && !link.isActive()) return null;
        if (room && room.memory && room.memory.controllerLink && link.id === room.memory.controllerLink) {
            const ctrl = room.controller;
            if (!(ctrl && source.pos.getRangeTo(ctrl) <= 2)) return null;
        }
        if (!harvestStandPos(source, link)) return null;
        return link;
    };
    const remembered = source.memory && source.memory.link && Game.getObjectById(source.memory.link);
    const hit = consider(remembered);
    if (hit) return hit;
    if (remembered && isHubLinkId(room, remembered.id) && source.memory) {
        source.memory.link = undefined;
    }
    const links = (room && room.links) || [];
    for (let i = 0; i < links.length; i++) {
        const link = links[i];
        if (!link || !link.pos || link.pos.getRangeTo(source) > 2) continue;
        const ok = consider(link);
        if (ok) {
            if (source.memory) source.memory.link = ok.id;
            return ok;
        }
    }
    return null;
}

function sourceDumpLinkSite(source, room) {
    if (!source || !source.pos) return null;
    room = room || Game.rooms[source.pos.roomName];
    const sites = (room && room.constructionSites) || [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (!site || site.structureType !== STRUCTURE_LINK || !site.pos) continue;
        if (site.pos.getRangeTo(source) > 2) continue;
        if (harvestStandPos(source, site)) return site;
    }
    return null;
}

function dumpLinkEnergized(link, room, source) {
    if (!link || !(link.hits > 0)) return false;
    if (link.isActive && !link.isActive()) return false;
    const store = link.store;
    const energy = store
        ? ((store[RESOURCE_ENERGY] != null ? store[RESOURCE_ENERGY] : store.energy) || 0)
        : 0;
    if (energy > 0) return true;
    const creeps = room && room.myCreeps;
    if (!creeps || !creeps.length) return true;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory) continue;
        if (c.memory.role !== 'stationaryHarvester') continue;
        const assigned = (c.memory.other && c.memory.other.source) || c.memory.assignment;
        if (assigned === source.id) return false;
    }
    return true;
}

function sourceNeedsHarvestPad(source, room) {
    return !sourceDumpLink(source, room) && !sourceDumpLinkSite(source, room);
}

function determineTowerDamage(range) {
    if (range <= TOWER_OPTIMAL_RANGE) return TOWER_POWER_ATTACK;
    const falloff = typeof TOWER_FALLOFF === 'number' ? TOWER_FALLOFF : 0.75;
    if (range < TOWER_FALLOFF_RANGE) {
        return Math.round(TOWER_POWER_ATTACK * (1 - falloff * (range - TOWER_OPTIMAL_RANGE)
            / (TOWER_FALLOFF_RANGE - TOWER_OPTIMAL_RANGE)));
    }
    return Math.round(TOWER_POWER_ATTACK * (1 - falloff));
}

function roomMinerals(room) {
    if (!room) return [];
    if (room._mineralsTick === Game.time && room._minerals) return room._minerals;
    let list;
    try {
        list = room.find(FIND_MINERALS) || [];
    } catch (e) {
        list = [];
        if (room.mineral) list.push(room.mineral);
        if (room.thorium && (!room.mineral || room.thorium.id !== room.mineral.id)) list.push(room.thorium);
    }
    room._minerals = list;
    room._mineralsTick = Game.time;
    return list;
}

function isNearAnyMineral(pos, room, range = 1) {
    if (!pos || !room) return false;
    const minerals = roomMinerals(room);
    for (let i = 0; i < minerals.length; i++) {
        if (pos.getRangeTo(minerals[i]) <= range) return true;
    }
    return false;
}

function isNearAnySource(pos, room, range = 1) {
    const sources = (room && room.sources) || [];
    for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        if (!src) continue;
        if (pos.getRangeTo(src.pos || src) <= range) return true;
    }
    return false;
}

function isAssignedSourceContainer(structure, room) {
    if (!structure || !room) return false;
    for (const source of room.sources) {
        const containerId = source.memory.container || source.memory.containerID;
        if (containerId && containerId === structure.id) return true;
    }
    return false;
}

function isSourceOrMineralPad(pos, room) {
    if (isNearAnyMineral(pos, room, 1)) return true;
    return isNearAnySource(pos, room, 1);
}

function isControllerContainerPos(pos, room) {
    if (!room.controller || pos.getRangeTo(room.controller) > 2) return false;
    return !isSourceOrMineralPad(pos, room);
}

function isNearController(pos, room, maxRange = 2) {
    return !!(room.controller && pos.getRangeTo(room.controller) <= maxRange);
}

function isSourceOrMineralContainer(structure, room) {
    if (!structure || !room) return false;
    if (isAssignedSourceContainer(structure, room)) return true;
    if (room.mineral && structure.pos.isNearTo(room.mineral)) return true;
    return isNearAnySource(structure.pos, room, 1);
}

function isControllerAreaContainer(structure, room) {
    return structure
        && structure.structureType === STRUCTURE_CONTAINER
        && isNearController(structure.pos, room, 2)
        && !isSourceOrMineralContainer(structure, room);
}

function isControllerLinkPos(pos, room) {
    if (!room.controller || pos.getRangeTo(room.controller) > CONTROLLER_LINK_MAX_RANGE) return false;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const source = sources[i];
        if (pos.getRangeTo(source.pos) > 2) continue;
        // Only the controller-adjacent source may share this tile; keep far
        // source-link pads exclusive.
        if (!isControllerNeighborSource(source, room)) return false;
    }
    return true;
}

function isControllerAreaLink(structure, room) {
    if (!structure || structure.structureType !== STRUCTURE_LINK) return false;
    if (structure.isActive && !structure.isActive()) return false;
    if (room && room.memory && room.memory.hubLink && structure.id === room.memory.hubLink) return false;
    return isControllerLinkPos(structure.pos, room);
}

/**
 * True when the controller-adjacent source already has (or is bound to) the
 * controller link — one structure serves harvest dump + upgrade withdraw.
 * @param {Room} room
 * @returns {boolean}
 */
function hasSharedSourceControllerLink(room) {
    const source = getControllerNeighborSource(room);
    if (!source || !room.controller) return false;
    const link = Game.getObjectById(room.memory.controllerLink);
    if (!link || !isControllerLinkPos(link.pos, room)) return false;
    const container = resolveSourceContainer(source, room, false);
    if (container && link.pos.isNearTo(container)) return true;
    return link.pos.getRangeTo(source) <= 2;
}

/**
 * Tile next to the neighbor source's harvest pad that should stay free for the
 * shared controller/source link.
 * @param {RoomPosition} pos
 * @param {Room} room
 * @returns {boolean}
 */
function isSharedLinkReserveTile(pos, room) {
    const source = getControllerNeighborSource(room);
    if (!source || !room.controller || !pos) return false;
    const existing = resolveSourceContainer(source, room, false);
    const pad = existing ? existing.pos : findBestContainerPos(source);
    if (!pad || !pos.isNearTo(pad)) return false;
    if (pos.getRangeTo(room.controller) > CONTROLLER_LINK_MAX_RANGE) return false;
    if (pos.checkForWall && pos.checkForWall()) return false;
    return isControllerLinkPos(pos, room);
}

function shouldSkipControllerContainer(room) {
    if (!room || !room.controller) return false;
    if (room.controller.level >= 8) return !!Game.getObjectById(room.memory.controllerLink);
    if (room.controller.level < 5) return false;
    return hasSharedSourceControllerLink(room);
}

const LINK_STAND_HARD_AVOID = -500;

/**
 * Penalty for parking an upgrader on a shared controller/source link.
 * Harvest pad and source tile are last resort; reserved hub access is next.
 */
function linkUpgradeStandPenalty(room, pos) {
    const source = getControllerNeighborSource(room);
    if (!source || !pos) return 0;
    if (pos.x === source.pos.x && pos.y === source.pos.y) return LINK_STAND_HARD_AVOID;
    const container = resolveSourceContainer(source, room, false);
    if (container && pos.x === container.pos.x && pos.y === container.pos.y) return LINK_STAND_HARD_AVOID;
    const reserved = source.memory && source.memory.accessReserved;
    if (reserved && pos.x === reserved.x && pos.y === reserved.y) return -200;
    if (pos.isNearTo(source)) return -40;
    if (container && pos.isNearTo(container)) return -10;
    return 0;
}

/**
 * Walkable tile next to a controller link for a stationary upgrader.
 * Prefers the controller side so a shared harvest link keeps source access open.
 * @param {Room} room
 * @param {StructureLink} link
 * @param {Object<string, boolean>} [taken] map of `x_y` already claimed
 * @returns {RoomPosition|null}
 */
function pickLinkUpgradeStand(room, link, taken) {
    if (!room || !room.controller || !link || !link.pos) return null;
    const ctrl = room.controller.pos;
    const claimed = taken || {};
    let best = null;
    let bestScore = -Infinity;
    let bestSoft = null;
    let bestSoftScore = -Infinity;
    for (let xOff = -1; xOff <= 1; xOff++) {
        for (let yOff = -1; yOff <= 1; yOff++) {
            if (!xOff && !yOff) continue;
            const x = link.pos.x + xOff;
            const y = link.pos.y + yOff;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (claimed[`${x}_${y}`]) continue;
            const pos = new RoomPosition(x, y, link.pos.roomName);
            if (pos.checkForWall() || pos.checkForObstacleStructure()) continue;
            if (pos.getRangeTo(ctrl) > CONTROLLER_LINK_MAX_RANGE) continue;
            const penalty = linkUpgradeStandPenalty(room, pos);
            const score = (CONTROLLER_LINK_MAX_RANGE - pos.getRangeTo(ctrl)) + penalty;
            if (score > bestScore) {
                bestScore = score;
                best = pos;
            }
            if (penalty > LINK_STAND_HARD_AVOID && score > bestSoftScore) {
                bestSoftScore = score;
                bestSoft = pos;
            }
        }
    }
    return bestSoft || best;
}

/**
 * Tile on or next to the controller container for a stationary upgrader.
 * Must stay in upgrade range (3) and adjacent to the pad so extras can withdraw.
 * Prefers the pad itself; adjacent tiles that cannot reach the controller are skipped.
 * @param {Room} room
 * @param {StructureContainer} container
 * @param {Object<string, boolean>} [taken] map of `x_y` already claimed
 * @returns {RoomPosition|null}
 */
function pickContainerUpgradeStand(room, container, taken) {
    if (!room || !room.controller || !container || !container.pos) return null;
    const ctrl = room.controller.pos;
    const claimed = taken || {};
    const origin = container.pos;
    let best = null;
    let bestScore = -Infinity;

    const consider = (x, y, onPad) => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        if (claimed[`${x}_${y}`]) return;
        const pos = new RoomPosition(x, y, origin.roomName);
        if (pos.getRangeTo(ctrl) > 3) return;
        if (!onPad) {
            if (pos.checkForWall() || pos.checkForObstacleStructure()) return;
        }
        let score = 3 - pos.getRangeTo(ctrl);
        if (onPad) score += 10;
        if (score > bestScore) {
            bestScore = score;
            best = pos;
        }
    };

    consider(origin.x, origin.y, true);
    for (let xOff = -1; xOff <= 1; xOff++) {
        for (let yOff = -1; yOff <= 1; yOff++) {
            if (!xOff && !yOff) continue;
            consider(origin.x + xOff, origin.y + yOff, false);
        }
    }
    return best;
}

function controllerContainersNear(room) {
    if (!room.controller) return [];
    if (global.posStructuresInRange) {
        return global.posStructuresInRange(room.controller.pos, 3, {
            filter: (s) => s.structureType === STRUCTURE_CONTAINER,
        });
    }
    return room.controller.pos.findInRange(FIND_STRUCTURES, 3, {
        filter: (s) => s.structureType === STRUCTURE_CONTAINER,
    });
}

function controllerContainerSitesNear(room) {
    if (!room.controller) return [];
    if (global.posConstructionSitesInRange) {
        return global.posConstructionSitesInRange(room.controller.pos, 3, {
            filter: {structureType: STRUCTURE_CONTAINER},
        });
    }
    return room.controller.pos.findInRange(FIND_CONSTRUCTION_SITES, 3, {
        filter: (s) => s.structureType === STRUCTURE_CONTAINER,
    });
}

function controllerContainersAdjacent(room) {
    const seen = new Set();
    const out = [];
    const add = (s) => {
        if (!isControllerAreaContainer(s, room) || seen.has(s.id)) return;
        seen.add(s.id);
        out.push(s);
    };
    for (const s of controllerContainersNear(room)) add(s);
    if (room.containers) {
        for (const s of room.containers) add(s);
    }
    if (!out.length && room.controller && Game.rooms[room.name]) {
        for (const s of room.controller.pos.findInRange(FIND_STRUCTURES, 2, {
            filter: (st) => st.structureType === STRUCTURE_CONTAINER,
        })) add(s);
    }
    return out;
}

function controllerContainerSitesAdjacent(room) {
    const seen = new Set();
    const out = [];
    const add = (s) => {
        if (!s || s.structureType !== STRUCTURE_CONTAINER || !isNearController(s.pos, room, 2)
            || isSourceOrMineralContainer(s, room) || seen.has(s.id)) return;
        seen.add(s.id);
        out.push(s);
    };
    for (const s of controllerContainerSitesNear(room)) add(s);
    if (room.constructionSites) {
        for (const s of room.constructionSites) add(s);
    }
    if (!out.length && room.controller && Game.rooms[room.name]) {
        for (const s of room.controller.pos.findInRange(FIND_CONSTRUCTION_SITES, 2, {
            filter: (st) => st.structureType === STRUCTURE_CONTAINER,
        })) add(s);
    }
    return out;
}

function pickCanonicalControllerContainer(room, structures) {
    if (!structures.length) return null;
    const hub = room.hub;
    const candidates = structures.filter((s) =>
        s.store && isControllerContainerPos(s.pos, room) && !isAssignedSourceContainer(s, room)
    );
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
        if (!hub) return 0;
        return a.pos.findPathTo(hub).length - b.pos.findPathTo(hub).length;
    });
    return candidates[0];
}

function resolveControllerContainer(room, syncMemory = false) {
    if (!room || !room.controller) return null;
    const remembered = Game.getObjectById(room.memory.controllerContainer);
    if (remembered && remembered.store && isControllerAreaContainer(remembered, room)) {
        return remembered;
    }
    if (room.memory.controllerContainer) {
        room.memory.controllerContainer = undefined;
    }

    const adjacent = controllerContainersAdjacent(room).filter((s) => s.store);
    const keeper = pickCanonicalControllerContainer(room, adjacent);
    if (keeper && adjacent.length > 1) {
        for (const s of adjacent) {
            if (s.id !== keeper.id && require('planRoads').mayRemoveBuilt(room, s, 'container-dup')) s.destroy();
        }
    }
    if (keeper) {
        if (syncMemory) room.memory.controllerContainer = keeper.id;
        return keeper;
    }
    return null;
}

let sourceAdjTick = -1;
const sourceAdjContainers = Object.create(null);
const sourceAdjSites = Object.create(null);

function resetSourceAdjCaches() {
    if (typeof Game === 'undefined' || sourceAdjTick === Game.time) return;
    sourceAdjTick = Game.time;
    for (const k in sourceAdjContainers) delete sourceAdjContainers[k];
    for (const k in sourceAdjSites) delete sourceAdjSites[k];
}

function sourceContainersAdjacent(source) {
    if (!source) return [];
    resetSourceAdjCaches();
    const cached = sourceAdjContainers[source.id];
    if (cached) return cached;
    const out = [];
    const room = Game.rooms[source.pos.roomName];
    const list = room && room.containers;
    if (list && list.length) {
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (s && s.structureType === STRUCTURE_CONTAINER && s.pos.isNearTo(source)) out.push(s);
        }
    } else if (global.posStructuresInRange) {
        const nearby = global.posStructuresInRange(source.pos, 1, {filter: {structureType: STRUCTURE_CONTAINER}});
        for (let i = 0; i < nearby.length; i++) {
            const s = nearby[i];
            if (s && s.structureType === STRUCTURE_CONTAINER && s.pos.isNearTo(source)) out.push(s);
        }
    }
    sourceAdjContainers[source.id] = out;
    return out;
}

function sourceContainerSitesAdjacent(source) {
    if (!source) return [];
    resetSourceAdjCaches();
    const cached = sourceAdjSites[source.id];
    if (cached) return cached;
    const out = [];
    const room = Game.rooms[source.pos.roomName];
    const list = room && room.constructionSites;
    if (list && list.length) {
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (s && s.structureType === STRUCTURE_CONTAINER && s.pos.isNearTo(source)) out.push(s);
        }
    } else if (global.posConstructionSitesInRange) {
        const nearby = global.posConstructionSitesInRange(source.pos, 1, {filter: {structureType: STRUCTURE_CONTAINER}});
        for (let i = 0; i < nearby.length; i++) {
            const s = nearby[i];
            if (s && s.structureType === STRUCTURE_CONTAINER && s.pos.isNearTo(source)) out.push(s);
        }
    }
    sourceAdjSites[source.id] = out;
    return out;
}

function pickCanonicalSourceContainer(source, structures) {
    if (!structures.length) return null;
    const withStore = structures.filter((s) => s.store);
    if (!withStore.length) return null;
    const bestPos = findBestContainerPos(source);
    if (bestPos) {
        const atBest = withStore.find((s) => s.pos.isEqualTo(bestPos));
        if (atBest) return atBest;
    }
    return source.pos.findClosestByRange(withStore);
}

function resolveSourceContainer(source, room, syncMemory = false) {
    if (!source) return null;
    room = room || Game.rooms[source.pos.roomName];

    const containerId = source.memory.container || source.memory.containerID;
    const remembered = Game.getObjectById(containerId);
    if (remembered && remembered.structureType === STRUCTURE_CONTAINER && remembered.pos.isNearTo(source) && remembered.store) {
        if (syncMemory) {
            source.memory.container = remembered.id;
            delete source.memory.containerID;
        }
        return remembered;
    }
    if (containerId && (!remembered || remembered.structureType !== STRUCTURE_CONTAINER || !remembered.pos.isNearTo(source))) {
        source.memory.container = undefined;
        delete source.memory.containerID;
    }

    const adjacent = sourceContainersAdjacent(source).filter((s) => s.store);
    const keeper = pickCanonicalSourceContainer(source, adjacent);
    if (keeper && adjacent.length > 1) {
        for (const s of adjacent) {
            if (s.id !== keeper.id && require('planRoads').mayRemoveBuilt(room, s, 'container-dup')) s.destroy();
        }
    }
    if (keeper) {
        if (syncMemory) {
            source.memory.container = keeper.id;
            delete source.memory.containerID;
        }
        return keeper;
    }
    return null;
}

function resolveSourceContainerSite(source) {
    const sites = sourceContainerSitesAdjacent(source);
    if (!sites.length) return null;
    const bestPos = findBestContainerPos(source);
    if (bestPos) {
        const atBest = sites.find((s) => s.pos.isEqualTo(bestPos));
        if (atBest) return atBest;
    }
    return source.pos.findClosestByRange(sites);
}

function hasSourceContainerSite(source) {
    return sourceContainerSitesAdjacent(source).length > 0;
}

function sourceHasBuiltContainer(source, room) {
    return !!resolveSourceContainer(source, room);
}

function roomHasUnbuiltSourcePad(room) {
    if (!room || !room.sources) return false;
    for (let i = 0; i < room.sources.length; i++) {
        const source = room.sources[i];
        if (!sourceNeedsHarvestPad(source, room)) continue;
        if (!sourceHasBuiltContainer(source, room) && !hasSourceContainerSite(source)) return true;
    }
    return false;
}

function containerCandidatePositions(source) {
    const best = findBestContainerPos(source);
    const spots = [];
    const seen = new Set();
    const add = (pos) => {
        if (!pos) return;
        const key = pos.x + 'x' + pos.y;
        if (seen.has(key)) return;
        seen.add(key);
        spots.push(pos);
    };
    add(best);
    if (!source || !source.pos) return spots;
    for (let xOff = -1; xOff <= 1; xOff++) {
        for (let yOff = -1; yOff <= 1; yOff++) {
            if (!xOff && !yOff) continue;
            add(new RoomPosition(source.pos.x + xOff, source.pos.y + yOff, source.pos.roomName));
        }
    }
    return spots;
}

let remoteBudgetModule;

/**
 * True while remoteBudget has the room floor-parked. The module reference is
 * cached on first use; floorParked itself is memoized per tick in remoteBudget.
 * @param {string} roomName
 * @returns {boolean}
 */
function isRemoteFloorParked(roomName) {
    if (!roomName) return false;
    if (remoteBudgetModule === undefined) {
        try {
            remoteBudgetModule = require('remoteBudget');
        } catch (e) {
            remoteBudgetModule = null;
        }
    }
    if (!remoteBudgetModule || typeof remoteBudgetModule.floorParked !== 'function') return false;
    try {
        return !!remoteBudgetModule.floorParked(roomName);
    } catch (e) {
        return false;
    }
}

/** Place a source-container site if none exists. Harvester still harvests; builders build. */
function ensureSourceContainerSite(source, room) {
    if (!source) return null;
    if (source._ensuredSiteTick === Game.time && source._ensuredSite !== undefined) {
        return source._ensuredSite;
    }
    room = room || Game.rooms[source.pos.roomName];
    if (!sourceNeedsHarvestPad(source, room)) {
        source._ensuredSiteTick = Game.time;
        source._ensuredSite = null;
        return null;
    }
    if (room && !isExtraClaimOwnedName(room.name)) {
        if (isRemoteFloorParked(room.name)) {
            source._ensuredSiteTick = Game.time;
            source._ensuredSite = null;
            return null;
        }
    }
    const built = resolveSourceContainer(source, room);
    if (built) {
        source._ensuredSiteTick = Game.time;
        source._ensuredSite = built;
        return built;
    }
    const existing = resolveSourceContainerSite(source);
    if (existing) {
        source._ensuredSiteTick = Game.time;
        source._ensuredSite = existing;
        return existing;
    }
    if (!room || !canPlaceConstructionSite(room)) {
        source._ensuredSiteTick = Game.time;
        source._ensuredSite = null;
        return null;
    }
    if (!canPlaceStructureType(room, STRUCTURE_CONTAINER) && !freeRemoteContainerSlot(room)) {
        source._ensuredSiteTick = Game.time;
        source._ensuredSite = null;
        return null;
    }

    const spots = containerCandidatePositions(source);
    for (let i = 0; i < spots.length; i++) {
        const buildPos = spots[i];
        if (buildPos.checkForWall() || buildPos.checkForObstacleStructure()) continue;
        const existingSite = buildPos.checkForConstructionSites();
        if (existingSite) {
            if (existingSite.structureType === STRUCTURE_CONTAINER) {
                source._ensuredSiteTick = Game.time;
                source._ensuredSite = existingSite;
                return existingSite;
            }
            if (existingSite.structureType === STRUCTURE_ROAD && i === 0) {
                existingSite.remove();
            }
            continue;
        }
        if (tryCreateConstructionSite(buildPos, STRUCTURE_CONTAINER) === OK) {
            const placed = resolveSourceContainerSite(source);
            source._ensuredSiteTick = Game.time;
            source._ensuredSite = placed;
            return placed;
        }
    }
    source._ensuredSiteTick = Game.time;
    source._ensuredSite = null;
    return null;
}

/** True when the room name is one of our owned rooms (MY_ROOMS). */
function isExtraClaimOwnedName(roomName) {
    return typeof MY_ROOMS !== 'undefined' && !!MY_ROOMS && MY_ROOMS.indexOf(roomName) !== -1;
}

function hasControllerContainerSite(room) {
    return controllerContainerSitesAdjacent(room).length > 0;
}

module.exports = {

    isAttackRecoveryMode,

    listVisibleOwnedRooms,

    setRoadsBuiltFlag,
    getRoadsBuiltFlag,

    maxConstructionSitesPerRoom,

    globalConstructionSiteLimit,

    countGlobalConstructionSites,

    countRoomConstructionSites,

    countRoomConstructionSitesOfType,

    countLiveRoomConstructionSitesOfType,

    globalConstructionSiteBudget,

    roomConstructionSiteBudget,

    canPlaceConstructionSite,

    invalidateRoomConstructionSiteCache,

    creditRemovedConstructionSites,

    invalidateSiteCountCache,

    tryCreateConstructionSite,

    structureTypeLimit,
    countBuiltAndSitesOfType,
    canPlaceStructureType,
    freeRemoteContainerSlot,

    shouldSkipStructure,

    isExtraClaimRoom,
    isFriendlyUser,
    roomHasHostileNeighbor,

    getUndefendedExits,

    isValidRampartPosition,
    isPerimeterPlanTile,
    isBarrierLegalXY,
    isPerimeterBarrierTile,
    filterPerimeterBarrierSpots,
    bridgePerimeterGaps,
    canPlaceConstructedWall,
    isNaturalUnbuildableTile,
    isNaturalUnbuildableXY,
    isSiteDenylisted,
    isOnOwnedRoadPlan,
    getOwnedRoadPlanSet,
    isOffPlanRoadSweepable,
    isPlannedConstructionSite,
    alreadyFreedSiteSlots,
    markFreedSiteSlots,

    getPosKey,

    isRemoteFloorParked,

    isRoadSatisfied,

    canPlaceRoadInRoom,

    isRemoteRoadRoomEligible,

    isRoadPlaceable,

    findBestContainerPos,
    preferredSourceContainerPos,

    determineTowerDamage,

    roomMinerals,
    isNearAnyMineral,

    safeStructureOwner,

    safeStructureMy,

    isControllerContainerPos,

    isControllerLinkPos,

    isControllerAreaLink,

    isControllerNeighborSource,

    getControllerNeighborSource,

    hasSharedSourceControllerLink,

    isSharedLinkReserveTile,

    shouldSkipControllerContainer,

    pickLinkUpgradeStand,

    pickContainerUpgradeStand,

    linkUpgradeStandPenalty,

    CONTROLLER_LINK_MAX_RANGE,

    SOURCE_CONTROLLER_SHARE_RANGE,

    resolveControllerContainer,

    hasControllerContainerSite,

    controllerContainersAdjacent,

    resolveSourceContainer,

    resolveSourceContainerSite,

    hasSourceContainerSite,
    sourceHasBuiltContainer,
    roomHasUnbuiltSourcePad,
    ensureSourceContainerSite,

    sourceContainersAdjacent,

    harvestStandPos,
    sourceDumpLink,
    sourceDumpLinkSite,
    dumpLinkEnergized,
    sourceNeedsHarvestPad,

};
