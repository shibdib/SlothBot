/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Planner anchors (Phase 3A): core hub, tower hubs, lab hub + tower placement.
 *
 * Geometry absorbed from former planHub (shim deleted — A1). Tower construction
 * sites always go through planSiteBudget.
 *
 * C4–C5: plan.anchors is sole write target for hub/towers/lab.
 * Reads: getHub / getTowerHubs / getLabHub (legacy fallback for old Memory).
 * Dual-write of anchor coords to bunkerHub/towerHubs/labHub removed (C5).
 */

const {
    coreTemplate,
    bunkerTemplate,
    fastfillTemplate,
    labTemplate,
    labRoadTemplate,
    hubLinkOffset,
    reservedHubTileKeys,
    fastfillStampFits,
    FASTFILL_SEAT_OFFSETS,
    FASTFILL_BUFFER_OFFSETS,
    stampForRoom,
} = require('planTemplates');
const planAccess = require('planAccess');

const {
    determineTowerDamage,
    isNearAnyMineral,
    roomMinerals,
    isAttackRecoveryMode,
    safeStructureOwner,
    countRoomConstructionSitesOfType,
    countLiveRoomConstructionSitesOfType,
    countRoomConstructionSites,
    canPlaceConstructionSite,
    roomConstructionSiteBudget,
    globalConstructionSiteBudget,
    invalidateRoomConstructionSiteCache,
    markFreedSiteSlots,
} = require('planUtils');

const {
    assessHubExtensionCapacity,
    clearDynamicLayoutMemory,
    countPlaceableBunkerExtensionsAt,
    getDynamicSpecialAssignments,
} = require('planGeomExtensions');

const {
    ensurePlan,
    getPlan,
    pushFailure,
    FailureCodes,
    getHub,
    getTowerHubs,
    getLabHub,
    getPlanMode,
    isValidHub,
    syncToLegacy,
    roomEligibleForFastfill,
    selectFreshPlanMode,
} = require('planDoc');
const siteBudget = require('planSiteBudget');
const {isPlannerShadow} = require('planFlag');
const {plannerShouldStop, canAffordMinCut} = require('planState');

const LAB_HUB_SEARCH_COOLDOWN = 500;
const LAB_HUB_SEARCH_CPU_RESERVE = 10;
const LAB_OCTALS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
const HUB_EXTENSION_VALIDATE_COOLDOWN = 500;
const HUB_COLLAR_SNAP_COOLDOWN = 50;
const HUB_SEARCH_MIN = 7;
const HUB_SEARCH_MAX = 42;
const HUB_SEARCH_FAIL_COOLDOWN = 500;
const HUB_SEAL_WEIGHT = 4;
const HUB_SECTOR_WEIGHT = 10;
// Core stamp is cheby 1. Reaching cheby 3 means a creep left the spawn cluster.
const SPAWN_EGRESS_CHEBY = 3;
const SPAWN_EGRESS_BFS_CHEBY = 4;
// 4x4 footprint: core + spawn apron (north) + one column east of storage.
// All 16 tiles must be open — an extra column on the other side does not count.
const HUB_BLOCK_DX0 = -1;
const HUB_BLOCK_DX1 = 2;
const HUB_BLOCK_DY0 = -2;
const HUB_BLOCK_DY1 = 1;
// Fallback ring around the hub when no seal exists yet (RCL < bunker).
const TOWER_HUB_MIN_DIST = 2;
const TOWER_HUB_FALLBACK_MIN_DIST = 4;
const TOWER_HUB_MAX_DIST = 5;
// Sit just inside the seal so each wall tile is in high tower damage.
const TOWER_SEAL_BAND_MIN = 1;
const TOWER_SEAL_BAND_MAX = 5;
const TOWER_SEAL_BAND_WIDEN = 10;
// v7: a short ring (swamp, map edge, exit clearance) is topped up from any
// buildable tile, so a room is not frozen at 4 towers.
const TOWER_LAYOUT_VERSION = 7;
const TOWER_RESEAT_COOLDOWN = 300;
// A move must leave at least this many built towers standing.
const TOWER_MOVE_MIN_ACTIVE = 4;
const TOWER_SEAL_DRIFT_COUNT = 8;
const TOWER_SEAL_DRIFT_CENTROID = 3;
const MAX_TOWER_HUBS = 6;
const TOWER_HUB_SEPARATION = 2;
const TOWER_EXIT_CLEARANCE = 5;
const TOWER_ANCHOR_CLEARANCE = 3;
// Hub manager stands on spawn-adjacent tiles; a tower there blocks spawning and the 0-MOVE.
const TOWER_SPAWN_CLEARANCE = 2;
const LAB_HUB_INPUT_INDICES = [0, 1];

// ---------------------------------------------------------------------------
// Plan doc dual-write
// ---------------------------------------------------------------------------

function isValidXY(p) {
    return isValidHub(p);
}

/**
 * Mirror legacy keys into plan (or plan→legacy when V2). Prefer ensurePlan resync.
 * Safe to call after direct legacy writes.
 */
function syncAnchorsToPlan(room) {
    if (!room || !room.memory) return null;
    return ensurePlan(room, {resync: true});
}

/**
 * Commit hub to plan (C5: no bunkerHub dual-write).
 * Legacy bunkerHub only if plan doc cannot be created (should be rare).
 */
function clearLabHubAnchor(room) {
    const plan = getPlan(room);
    if (plan && plan.anchors) {
        plan.anchors.lab = null;
        plan.anchors.labPartial = false;
    }
    if (room.memory) {
        delete room.memory.labHub;
        delete room.memory.labHubPartial;
        delete room.memory.labHubSearchFailed;
    }
}

function removeLabSitesOnHub(room, hub) {
    if (!room || !hub || !labTemplate || isPlannerShadow(room)) return 0;
    const keys = new Set();
    const planned = labPlacementTiles(room, hub);
    for (let i = 0; i < planned.length; i++) {
        keys.add(planned[i].x + ',' + planned[i].y);
    }
    let n = 0;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || s.structureType !== STRUCTURE_LAB || !s.pos) continue;
        if (!keys.has(s.pos.x + ',' + s.pos.y)) continue;
        try {
            if (s.remove() === OK) n++;
        } catch (e) { /* ignore */
        }
    }
    if (n) invalidateRoomConstructionSiteCache(room);
    return n;
}

function resetSealAndTowersForHubMove(room) {
    if (!room || !room.memory) return;
    delete room.memory.towerSealLocked;
    delete room.memory.towerSealKey;
    delete room.memory.towerSealRev;
    delete room.memory.towerReseatTick;
    delete room.memory.towerRampartSettled;
    delete room.memory._perimeterDirty;
    try {
        require('planGeomRamparts').invalidateRampartSpots(room);
    } catch (e) { /* optional */
    }
    commitTowerHubs(room, []);
    // Lab stamp is chosen from the core hub. Drop the planned hub so the next
    // ensureLabHub recovers from live labs or re-searches at the new origin.
    clearLabHubAnchor(room);
}

function commitCoreHub(room, hub, options) {
    if (!isValidXY(hub)) return false;
    const prev = resolveHub(room);
    let fastfill = !!(options && options.fastfill);
    // A bunker/dynamic room, or any room that already has economy buildings,
    // cannot be flipped into fastfill from this writer.
    if (fastfill && getPlanMode(room) !== 'fastfill' && !roomEligibleForFastfill(room)) {
        fastfill = false;
    }
    const dynamic = !!(options && options.dynamicLayout) && !fastfill;
    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (fastfill && !plan) fastfill = false;
    if (plan) {
        plan.anchors.hub = {x: hub.x, y: hub.y};
        plan.mode = fastfill ? 'fastfill' : (dynamic ? 'dynamic' : 'bunker');
        if (fastfill) {
            plan.anchors.seats = FASTFILL_SEAT_OFFSETS.map(o => ({x: hub.x + o.x, y: hub.y + o.y}));
            plan.anchors.buffers = FASTFILL_BUFFER_OFFSETS.map(o => ({
                x: hub.x + o.x, y: hub.y + o.y, structureType: o.structureType,
            }));
        } else {
            delete plan.anchors.seats;
            delete plan.anchors.buffers;
        }
        plan.meta.authority = 'plan';
        // Packs only — anchors stay plan-only (C5).
        syncToLegacy(room, plan);
    } else {
        room.memory.bunkerHub = {x: hub.x, y: hub.y};
    }
    if (dynamic) room.memory.dynamicLayout = true;
    else delete room.memory.dynamicLayout;
    room._hub = undefined;
    if (prev && (prev.x !== hub.x || prev.y !== hub.y)) {
        resetSealAndTowersForHubMove(room);
    }
    return true;
}

function commitTowerHubs(room, hubs) {
    const list = (hubs || []).filter(isValidXY).map(t => ({x: t.x, y: t.y})).slice(0, MAX_TOWER_HUBS);
    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (plan) {
        plan.anchors.towers = list.map(t => ({x: t.x, y: t.y}));
        plan.meta.layoutVersions = plan.meta.layoutVersions || {};
        plan.meta.layoutVersions.towers = TOWER_LAYOUT_VERSION;
        plan.meta.authority = 'plan';
        applyTowerLayoutVersion(room);
        syncToLegacy(room, plan);
    } else {
        room.memory.towerHubs = list;
        applyTowerLayoutVersion(room);
    }
    room._towerDeficitTick = undefined;
    // Do not clear ROOM_RAMPART_SPOTS: currentSealKey would fall back to the
    // stamp ring and the next tick would destroy the towers just committed.
    return list;
}

function commitLabHub(room, lab, partial) {
    if (!isValidXY(lab)) return false;
    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (plan) {
        plan.anchors.lab = {x: lab.x, y: lab.y};
        plan.anchors.labPartial = !!partial;
        plan.meta.authority = 'plan';
        syncToLegacy(room, plan);
    } else {
        room.memory.labHub = {x: lab.x, y: lab.y};
        if (partial) room.memory.labHubPartial = true;
        else delete room.memory.labHubPartial;
    }
    delete room.memory.labHubSearchFailed;
    return true;
}

/** Effective bunker hub (plan first). */
function resolveHub(room) {
    return getHub(room);
}

/** Effective tower hubs (plan first). */
function resolveTowerHubs(room) {
    return getTowerHubs(room);
}

/** Effective lab hub (plan first). */
function resolveLabHub(room) {
    return getLabHub(room);
}

// ---------------------------------------------------------------------------
// Core hub search
// ---------------------------------------------------------------------------

function validateHubExtensionCapacity(room) {
    if (getPlanMode(room) === 'fastfill') return true;
    if (room.memory.dynamicLayout) return true;
    if (!room.controller || room.controller.level < 2) return true;
    // Cooldown first so thrash cannot re-run full assess every tick even if assess throws.
    if (room.memory.hubExtensionValidateTick && room.memory.hubExtensionValidateTick > Game.time) {
        return true;
    }
    room.memory.hubExtensionValidateTick = Game.time + HUB_EXTENSION_VALIDATE_COOLDOWN;

    let capacity;
    try {
        capacity = assessHubExtensionCapacity(room);
    } catch (e) {
        if (typeof log !== 'undefined' && log.e) {
            log.e(room.name + ' hub extension assess failed: ' + ((e && e.message) || e), 'PLANNER');
        }
        return true; // keep hub; retry after cooldown
    }
    if (!capacity || capacity.sufficient) return true;

    const hub = resolveHub(room);
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' hub supports ' + capacity.placeable + ' bunker + ' + capacity.fallback
            + ' fallback slots but needs ' + capacity.deficit
            + ' extensions - switching to dynamic layout'
            + (hub ? ' at (' + hub.x + ',' + hub.y + ')' : '') + '.');
    }
    clearDynamicLayoutMemory(room);
    // Keep the live collar. findCoreHub used to treat spawn/storage as impassible
    // and teleport the hub off the built base.
    if (hub && coreHubFitsAt(room, hub)) {
        return commitCoreHub(room, hub, {dynamicLayout: true});
    }
    return findCoreHub(room, {preferHub: hub});
}

function hubLinkTileBuildable(room, hub) {
    if (!room || !hub) return false;
    const x = hub.x + hubLinkOffset.x;
    const y = hub.y + hubLinkOffset.y;
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    return Game.map.getRoomTerrain(room.name).get(x, y) !== TERRAIN_MASK_WALL;
}

function isOpenHubTile(room, x, y) {
    if (x < 2 || x > 47 || y < 2 || y > 47) return false;
    return Game.map.getRoomTerrain(room.name).get(x, y) !== TERRAIN_MASK_WALL;
}

function hubTileClearOfObstacles(room, x, y) {
    if (!isOpenHubTile(room, x, y)) return false;
    if (!room || !room.name) return true;
    const pos = new RoomPosition(x, y, room.name);
    const structs = pos.lookFor(LOOK_STRUCTURES) || [];
    for (let i = 0; i < structs.length; i++) {
        const type = structs[i].structureType;
        if (type === STRUCTURE_RAMPART || type === STRUCTURE_ROAD) continue;
        if (OBSTACLE_OBJECT_TYPES.includes(type)) return false;
    }
    return true;
}

function xyCheby(x, y, obj) {
    if (!obj) return Infinity;
    const p = obj.pos || obj;
    return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
}

function hubSearchAnchors(room, sources) {
    return {
        sources: sources || room.sources || [],
        minerals: roomMinerals(room) || [],
        ctrl: room.controller && room.controller.pos,
        terrain: Game.map.getRoomTerrain(room.name),
    };
}

function coreTileTerrainOk(anchors, x, y) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    const tile = anchors.terrain.get(x, y) | 0;
    const wallBit = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    if ((tile & wallBit) !== 0) return false;
    if (anchors.ctrl && xyCheby(x, y, anchors.ctrl) <= 1) return false;
    const minerals = anchors.minerals;
    for (let i = 0; i < minerals.length; i++) {
        if (xyCheby(x, y, minerals[i]) <= 1) return false;
    }
    const sources = anchors.sources;
    for (let i = 0; i < sources.length; i++) {
        if (xyCheby(x, y, sources[i]) <= 1) return false;
    }
    return true;
}

function coreStampsTerrainValid(room, x, y, options, anchors) {
    const requireLink = !(options && options.requireLink === false);
    const ctx = anchors || hubSearchAnchors(room);
    for (let e = 0; e < coreTemplate.length; e++) {
        const entry = coreTemplate[e];
        if (entry.structureType === STRUCTURE_LINK && !requireLink) continue;
        const pos = entry.pos || [];
        for (let p = 0; p < pos.length; p++) {
            if (!coreTileTerrainOk(ctx, x + pos[p].x, y + pos[p].y)) return false;
        }
    }
    return true;
}

function coreObstacleKeys(hub) {
    const keys = new Set();
    if (!hub) return keys;
    for (let e = 0; e < coreTemplate.length; e++) {
        const entry = coreTemplate[e];
        if (!entry || !OBSTACLE_OBJECT_TYPES.includes(entry.structureType)) continue;
        const pos = entry.pos || [];
        for (let p = 0; p < pos.length; p++) {
            keys.add((hub.x + pos[p].x) + ',' + (hub.y + pos[p].y));
        }
    }
    return keys;
}

function spawnOffsets() {
    for (let e = 0; e < coreTemplate.length; e++) {
        if (coreTemplate[e].structureType === STRUCTURE_SPAWN) return coreTemplate[e].pos || [];
    }
    return [];
}

/**
 * Dynamic hub is a 4x4 block of open terrain (hub at (1,2) in that block):
 *   x = hub-1 .. hub+2
 *   y = hub-2 .. hub+1
 * That is the 3x3 core, the spawn apron, and the column east of storage.
 */
function coreBlockOpen(hub, anchors) {
    if (!hub || !anchors || !anchors.terrain) return false;
    const terrain = anchors.terrain;
    for (let dx = HUB_BLOCK_DX0; dx <= HUB_BLOCK_DX1; dx++) {
        const x = hub.x + dx;
        if (x < 2 || x > 47) return false;
        for (let dy = HUB_BLOCK_DY0; dy <= HUB_BLOCK_DY1; dy++) {
            const y = hub.y + dy;
            if (y < 2 || y > 47) return false;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
        }
    }
    return true;
}

/**
 * After the core stamp lands, each spawn is boxed by the other stamps. Creeps
 * must walk off a spawn onto open ground and out of the cluster. A pocket
 * with open stamp tiles but walls on the apron traps every spawn.
 */
function coreHasSpawnEgress(hub, anchors) {
    if (!hub || !anchors || !anchors.terrain) return false;
    const terrain = anchors.terrain;
    const blocked = coreObstacleKeys(hub);
    const offs = spawnOffsets();
    const seen = new Set();
    const q = [];
    for (let i = 0; i < offs.length; i++) {
        const sx = hub.x + offs[i].x;
        const sy = hub.y + offs[i].y;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = sx + dx;
                const y = sy + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
                const key = x + ',' + y;
                if (blocked.has(key) || seen.has(key)) continue;
                seen.add(key);
                q.push(x, y);
            }
        }
    }
    if (!q.length) return false;
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        if (Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)) >= SPAWN_EGRESS_CHEBY) return true;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (Math.max(Math.abs(nx - hub.x), Math.abs(ny - hub.y)) > SPAWN_EGRESS_BFS_CHEBY) continue;
                if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
                if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
                const key = nx + ',' + ny;
                if (blocked.has(key) || seen.has(key)) continue;
                seen.add(key);
                q.push(nx, ny);
            }
        }
    }
    return false;
}

function coreHubFitsAt(room, hub) {
    if (!hub || !isOpenHubTile(room, hub.x, hub.y)) return false;
    const anchors = hubSearchAnchors(room);
    if (!coreStampsTerrainValid(room, hub.x, hub.y, {requireLink: false}, anchors)) return false;
    return coreBlockOpen(hub, anchors);
}

function coreCandidateDistanceOk(room, x, y, sources) {
    let nearest = Infinity;
    const list = sources || [];
    for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        const d = xyCheby(x, y, list[i]);
        if (d < nearest) nearest = d;
    }
    const sourceDist = (nearest === Infinity ? 0 : nearest) * 2;
    if (sourceDist < 6) return false;
    const controllerDist = room.controller ? xyCheby(x, y, room.controller.pos) * 1.5 : 0;
    return controllerDist >= 4;
}

function coreLayoutCanFit(room) {
    const sources = room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES);
    const anchors = hubSearchAnchors(room, sources);
    const terrain = anchors.terrain;
    for (let x = 3; x <= 46; x++) {
        for (let y = 3; y <= 46; y++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (!hubLinkTileBuildable(room, {x, y})) continue;
            if (!coreStampsTerrainValid(room, x, y, {requireLink: true}, anchors)) continue;
            if (!coreCandidateDistanceOk(room, x, y, sources)) continue;
            if (!coreBlockOpen({x, y}, anchors)) continue;
            return true;
        }
    }
    return false;
}

// Core/bunker spawns sit north of the hub. Hub is south, SE, or SW of the spawn.
// Stamp vs dynamic is the full bunker template (same as the grid search), not
// just whether the hub-link tile is open.
function pickHubNearSpawn(room, spawn) {
    if (!room || !spawn) return null;
    const sx = spawn.pos.x;
    const sy = spawn.pos.y;
    const preferred = [
        {x: sx + 1, y: sy + 1},
        {x: sx, y: sy + 1},
        {x: sx - 1, y: sy + 1},
    ];
    const sources = room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES);
    const anchors = hubSearchAnchors(room, sources);
    let fallback = null;
    for (let i = 0; i < preferred.length; i++) {
        const p = preferred[i];
        if (!hubTileClearOfObstacles(room, p.x, p.y)) continue;
        if (isValidHubPosition(p, room, sources, anchors)) return {hub: p, dynamic: false};
        if (!coreBlockOpen(p, anchors)) continue;
        if (!fallback) fallback = {hub: p, dynamic: true};
    }
    return fallback;
}

function spawnOnCoreStamp(hub, spawn) {
    const dx = spawn.pos.x - hub.x;
    const dy = spawn.pos.y - hub.y;
    return dy === -1 && dx >= -1 && dx <= 1;
}

function collarMostlyMatches(room, hub) {
    if (!hub || !hubTileClearOfObstacles(room, hub.x, hub.y)) return false;
    if (room.storage && (room.storage.pos.x !== hub.x + 1 || room.storage.pos.y !== hub.y)) return false;
    if (room.terminal && (room.terminal.pos.x !== hub.x - 1 || room.terminal.pos.y !== hub.y)) return false;
    const spawns = room.spawns || [];
    if (!spawns.length) return true;
    for (let i = 0; i < spawns.length; i++) {
        if (spawnOnCoreStamp(hub, spawns[i])) return true;
    }
    return !!(room.storage || room.terminal);
}

function hubMatchesLiveCollar(room, hub) {
    return collarMostlyMatches(room, hub);
}

function inferHubFromLiveCollar(room) {
    if (!room) return null;
    const fromStorage = room.storage
        ? {x: room.storage.pos.x - 1, y: room.storage.pos.y}
        : null;
    const fromTerminal = room.terminal
        ? {x: room.terminal.pos.x + 1, y: room.terminal.pos.y}
        : null;
    const asResult = (hub, from) => ({
        hub,
        dynamic: !isValidHubPosition(hub, room),
        from,
    });

    if (fromStorage && fromTerminal
        && fromStorage.x === fromTerminal.x && fromStorage.y === fromTerminal.y
        && collarMostlyMatches(room, fromStorage)) {
        return asResult(fromStorage, 'storage+terminal');
    }
    if (fromStorage && collarMostlyMatches(room, fromStorage)) {
        return asResult(fromStorage, 'storage');
    }
    if (fromTerminal && collarMostlyMatches(room, fromTerminal)) {
        return asResult(fromTerminal, 'terminal');
    }
    const spawn = room.spawns && (room.spawns.find(s => s.name !== 'auto') || room.spawns[0]);
    const near = pickHubNearSpawn(room, spawn);
    if (near && collarMostlyMatches(room, near.hub)) {
        return {hub: near.hub, dynamic: near.dynamic, from: 'spawn'};
    }
    return null;
}

function maybeSnapHubToLiveCollar(room) {
    if (getPlanMode(room) === 'fastfill') return false;
    const current = resolveHub(room);
    if (hubMatchesLiveCollar(room, current)) {
        return maybePromoteUnfitStampToDynamic(room);
    }
    const inferred = inferHubFromLiveCollar(room);
    if (!inferred || !inferred.hub) return false;
    if (current && current.x === inferred.hub.x && current.y === inferred.hub.y) {
        return maybePromoteUnfitStampToDynamic(room);
    }
    if (room.memory.hubCollarSnapTick && room.memory.hubCollarSnapTick > Game.time) return false;
    room.memory.hubCollarSnapTick = Game.time + HUB_COLLAR_SNAP_COOLDOWN;

    const keepDynamic = !!(room.memory.dynamicLayout || inferred.dynamic);
    if (keepDynamic && inferred.from === 'spawn'
        && !coreBlockOpen(inferred.hub, hubSearchAnchors(room))) {
        return false;
    }
    if (keepDynamic) clearDynamicLayoutMemory(room);
    commitCoreHub(room, inferred.hub, keepDynamic ? {dynamicLayout: true} : undefined);
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' hub snapped to live collar at (' + inferred.hub.x + ',' + inferred.hub.y
            + ') from ' + inferred.from + (keepDynamic ? ' (dynamic)' : ''), 'PLANNER');
    }
    return true;
}

function isValidHubPosition(pos, room, sources, anchors) {
    if (!pos || !isOpenHubTile(room, pos.x, pos.y)) return false;
    if (!hubLinkTileBuildable(room, pos)) return false;
    const ctx = anchors || hubSearchAnchors(room, sources);
    const layoutTemplate = bunkerTemplate;
    for (let t = 0; t < layoutTemplate.length; t++) {
        const type = layoutTemplate[t];
        for (let i = 0; i < type.pos.length; i++) {
            const s = type.pos[i];
            const x = pos.x + s.x;
            const y = pos.y + s.y;
            if (x < 2 || x > 47 || y < 2 || y > 47) return false;
            if (!coreTileTerrainOk(ctx, x, y)) return false;
        }
    }
    return true;
}

/**
 * Spawn-collar recovery used to mark stamp whenever the hub-link tile was open.
 * Keep the hub; switch to dynamic when the bunker template cannot fit there.
 */
function maybePromoteUnfitStampToDynamic(room) {
    if (!room || !room.memory) return false;
    if (getPlanMode(room) === 'dynamic' || getPlanMode(room) === 'fastfill') return false;
    const hub = resolveHub(room);
    if (!hub || isValidHubPosition(hub, room)) return false;
    if (!coreBlockOpen(hub, hubSearchAnchors(room))) return false;
    clearDynamicLayoutMemory(room);
    const ok = commitCoreHub(room, hub, {dynamicLayout: true});
    if (ok && typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' bunker stamp cannot fit at (' + hub.x + ',' + hub.y
            + ') — switching to dynamic layout.', 'PLANNER');
    }
    return ok;
}

/** Console: re-run stamp-vs-dynamic at the current hub (does not move the hub). */
function reclassifyHub(room) {
    if (!room) return {error: 'no room'};
    const before = getPlanMode(room);
    const hubBefore = resolveHub(room);
    const stampFitsBefore = !!(hubBefore && isValidHubPosition(hubBefore, room));
    let switched = false;
    if (!hubBefore) {
        const result = ensureCoreHub(room);
        const hub = resolveHub(room);
        return {
            room: room.name,
            hub,
            modeBefore: before,
            mode: getPlanMode(room),
            stampFits: !!(hub && isValidHubPosition(hub, room)),
            dynamicLayout: !!(room.memory && room.memory.dynamicLayout),
            source: result && result.source,
            switched: !!(result && result.ok && getPlanMode(room) !== before),
        };
    }
    switched = maybePromoteUnfitStampToDynamic(room);
    const hub = resolveHub(room);
    return {
        room: room.name,
        hub,
        modeBefore: before,
        mode: getPlanMode(room),
        stampFits: stampFitsBefore,
        dynamicLayout: !!(room.memory && room.memory.dynamicLayout),
        switched,
    };
}

function hubAnchorPoints(room, sources) {
    const pts = [];
    const list = sources || [];
    for (let i = 0; i < list.length; i++) {
        const src = list[i];
        if (!src) continue;
        const pos = src.pos || src;
        if (pos && pos.x != null) pts.push(pos);
    }
    if (room.controller && room.controller.pos) pts.push(room.controller.pos);
    return pts;
}

function hubEconomyParts(room, p, sources) {
    const pts = hubAnchorPoints(room, sources);
    let nearestSource = Infinity;
    const list = sources || [];
    for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        const d = xyCheby(p.x, p.y, list[i]);
        if (d < nearestSource) nearestSource = d;
    }
    const sourceDist = (nearestSource === Infinity ? 25 : nearestSource);
    const controllerDist = room.controller ? xyCheby(p.x, p.y, room.controller.pos) : 0;

    let sx = 0, sy = 0;
    for (let i = 0; i < pts.length; i++) {
        sx += pts[i].x;
        sy += pts[i].y;
    }
    const n = pts.length || 1;
    const cx = sx / n;
    const cy = sy / n;
    const centroidDist = Math.max(Math.abs(p.x - cx), Math.abs(p.y - cy));
    // Sit between sources and controller. Centroid dominates; mean range is a tiebreak.
    const meanRange = pts.length
        ? pts.reduce((s, t) => s + xyCheby(p.x, p.y, t), 0) / pts.length
        : 25;
    return {
        sourceDist,
        controllerDist,
        centroid: {x: Math.round(cx * 10) / 10, y: Math.round(cy * 10) / 10},
        centroidDist: Math.round(centroidDist * 10) / 10,
        economy: centroidDist * 4 + meanRange,
    };
}

function hubDefenseBand(sectors) {
    if (sectors <= 3) return 0;
    if (sectors <= 5) return 1;
    return 2;
}

/**
 * Rank hub candidates: choke band first (1–3 exit sectors tie, so a far
 * 1-sector corner cannot beat a 2–3 sector pocket between sources and
 * controller), then centroid economy, then tighter stamp ring.
 */
function rankDefensibleHubs(room, candidates, template, sources) {
    if (!candidates || !candidates.length) return [];
    const geom = require('planGeomRamparts');
    const terrain = Game.map.getRoomTerrain(room.name);
    const radius = geom.templateStampRadius(template);
    for (let i = 0; i < candidates.length; i++) {
        const p = candidates[i];
        const eco = hubEconomyParts(room, p, sources);
        p._ring = geom.countOpenStampRing(terrain, p.x, p.y, radius);
        p._sectors = geom.countOpenExitSectors(terrain, p.x, p.y);
        p._band = hubDefenseBand(p._sectors);
        p._economy = eco.economy;
        p._centroidDist = eco.centroidDist;
        p._pre = p._band * 100 + p._economy + p._ring * HUB_SEAL_WEIGHT * 0.05;
    }
    candidates.sort((a, b) => a._band - b._band
        || a._economy - b._economy
        || a._ring - b._ring
        || a._sectors - b._sectors
        || a.x - b.x
        || a.y - b.y);
    return candidates;
}

function pickDefensibleHub(room, candidates, template, sources) {
    const ranked = rankDefensibleHubs(room, candidates, template, sources);
    return ranked.length ? ranked[0] : null;
}

function findCoreHub(room, options) {
    const prefer = options && options.preferHub;
    const sources = room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES);
    const anchors = hubSearchAnchors(room, sources);
    const terrain = anchors.terrain;
    // An already-placed hub stays on its tile. Re-ranking after a nuke picks
    // a different coordinate and orphans the collar.
    if (prefer) {
        commitCoreHub(room, prefer, {dynamicLayout: true});
        if (typeof log !== 'undefined' && log.a) {
            log.a(room.name + ' cannot fit full bunker — keeping hub at (' + prefer.x + ', ' + prefer.y
                + ') for dynamic layout.');
        }
        return true;
    }
    const possiblePos = [];
    for (let x = 3; x <= 46; x++) {
        for (let y = 3; y <= 46; y++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (!hubLinkTileBuildable(room, {x, y})) continue;
            if (!coreStampsTerrainValid(room, x, y, {requireLink: true}, anchors)) continue;
            if (!coreCandidateDistanceOk(room, x, y, sources)) continue;
            if (!coreBlockOpen({x, y}, anchors)) continue;
            possiblePos.push({x, y});
        }
    }
    const ranked = rankDefensibleHubs(room, possiblePos, coreTemplate, sources);
    const bestPos = ranked.length ? ranked[0] : null;
    if (!bestPos) return false;
    commitCoreHub(room, bestPos, {dynamicLayout: true});
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' cannot fit full bunker — using dynamic layout at (' + bestPos.x + ', ' + bestPos.y
            + ') band=' + (bestPos._band != null ? bestPos._band : '?')
            + ' sectors=' + (bestPos._sectors != null ? bestPos._sectors : '?')
            + ' ring=' + (bestPos._ring != null ? bestPos._ring : '?')
            + ' centroid=' + (bestPos._centroidDist != null ? bestPos._centroidDist : '?')
            + ' economy=' + (bestPos._economy != null ? Math.round(bestPos._economy) : '?'));
    }
    return true;
}

function hubSearchCoolingDown(room) {
    return !!(room && room.memory && room.memory.hubSearchFailTick > Game.time);
}

function stampHubSearchFail(room) {
    if (room && room.memory) room.memory.hubSearchFailTick = Game.time + HUB_SEARCH_FAIL_COOLDOWN;
}

function clearHubSearchFail(room) {
    if (room && room.memory && room.memory.hubSearchFailTick) delete room.memory.hubSearchFailTick;
}

function fastfillAnchorScore(room, x, y, sources) {
    let score = 0;
    const list = sources || [];
    for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        score += xyCheby(x, y, list[i]);
    }
    if (room.controller && room.controller.pos) score += xyCheby(x, y, room.controller.pos);
    score += Math.abs(x - 25) + Math.abs(y - 25);
    return score;
}

/**
 * First hub for a fresh claim. Returns null when the room is not eligible
 * or no open patch holds the fastfill footprint. Caller falls back to bunker,
 * then dynamic. selectFreshPlanMode is the same policy the harness checks.
 */
function findFastfillAnchor(room) {
    if (!roomEligibleForFastfill(room)) return null;
    const sources = room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES);
    const anchors = hubSearchAnchors(room, sources);
    const terrain = anchors.terrain;
    if (!terrain) return null;
    const tileOk = (x, y) => coreTileTerrainOk(anchors, x, y);
    const ranked = [];
    for (let y = HUB_SEARCH_MIN; y <= HUB_SEARCH_MAX; y++) {
        for (let x = HUB_SEARCH_MIN; x <= HUB_SEARCH_MAX; x++) {
            if (!fastfillStampFits(terrain, x, y, tileOk)) continue;
            if (!coreCandidateDistanceOk(room, x, y, sources)) continue;
            ranked.push({x, y, score: fastfillAnchorScore(room, x, y, sources)});
        }
    }
    ranked.sort((a, b) => a.score - b.score || a.x - b.x || a.y - b.y);
    // Do not flood here. Access is reserved once, after the hub is committed.
    if (!ranked.length) return null;
    return {x: ranked[0].x, y: ranked[0].y};
}

function finishHubSearch(room, t0, ok, stampFail) {
    const spent = Game.cpu.getUsed() - t0;
    if (typeof noteHot === 'function') noteHot('hub', room && room.name, spent);
    if (ok) clearHubSearchFail(room);
    else if (stampFail) stampHubSearchFail(room);
    return ok;
}

function findHub(room, isHubCheck) {
    // Plan-first hub (C5: no legacy hydrate).
    const resolved = resolveHub(room);
    if (resolved && room.controller && room.controller.owner
        && room.controller.owner.username === MY_USERNAME) {
        if (!isHubCheck) {
            maybeSnapHubToLiveCollar(room);
            maybePromoteUnfitStampToDynamic(room);
            validateHubExtensionCapacity(room);
        }
        clearHubSearchFail(room);
        return true;
    }

    // Bootstrap runs the planner every tick while no hub is stored. A room
    // that cannot fit one used to pay the 7..42 grid on all of those ticks.
    if (!isHubCheck && hubSearchCoolingDown(room)) return false;

    const t0 = Game.cpu.getUsed();

    if (!isHubCheck) {
        // Shadow canary: never mass-destroy foreign structures; hub recovery memory is OK.
        if (!isPlannerShadow(room)) {
            const structures = room.structures || [];
            for (let i = 0; i < structures.length; i++) {
                const s = structures[i];
                if (s instanceof OwnedStructure && safeStructureOwner(s) === MY_USERNAME) continue;
                try {
                    if (!require('planRoads').mayRemoveBuilt(room, s, 'hub-clear')) continue;
                    s.destroy();
                } catch (e) { /* ignore */
                }
            }
        }

        const inferred = inferHubFromLiveCollar(room);
        if (inferred && inferred.hub && hubTileClearOfObstacles(room, inferred.hub.x, inferred.hub.y)) {
            const dynamic = !!(room.memory.dynamicLayout || inferred.dynamic);
            const boxedSpawn = dynamic && inferred.from === 'spawn'
                && !coreBlockOpen(inferred.hub, hubSearchAnchors(room));
            if (!boxedSpawn) {
                if (dynamic) clearDynamicLayoutMemory(room);
                commitCoreHub(room, inferred.hub, dynamic ? {dynamicLayout: true} : undefined);
                if (typeof log !== 'undefined' && log.a) {
                    log.a(room.name + ' hub recovered from ' + inferred.from
                        + (dynamic ? ' (dynamic)' : '') + '.');
                }
                validateHubExtensionCapacity(room);
                return finishHubSearch(room, t0, true, false);
            }
        }
    }

    if (!isHubCheck && roomEligibleForFastfill(room)) {
        const spot = findFastfillAnchor(room);
        const decision = selectFreshPlanMode(room, {fastfillFits: !!spot, bunkerFits: false});
        if (decision.mode === 'fastfill' && spot) {
            commitCoreHub(room, spot, {fastfill: true});
            if (typeof log !== 'undefined' && log.a) {
                log.a(room.name + ' fastfill hub at (' + spot.x + ', ' + spot.y + ')');
            }
            return finishHubSearch(room, t0, true, false);
        }
    }

    const sources = room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES);
    const anchors = hubSearchAnchors(room, sources);
    const terrain = anchors.terrain;
    const possiblePos = [];

    for (let y = HUB_SEARCH_MIN; y <= HUB_SEARCH_MAX; y++) {
        for (let x = HUB_SEARCH_MIN; x <= HUB_SEARCH_MAX; x++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (!isValidHubPosition({x, y}, room, sources, anchors)) continue;
            if (isHubCheck) return finishHubSearch(room, t0, true, false);
            possiblePos.push({x, y});
        }
    }

    if (possiblePos.length) {
        for (let i = 0; i < possiblePos.length; i++) {
            const p = possiblePos[i];
            p.placeable = countPlaceableBunkerExtensionsAt(room, p.x, p.y).placeable;
        }
        const maxPlaceable = _.max(possiblePos, 'placeable').placeable;
        const tier = possiblePos.filter(p => p.placeable === maxPlaceable);
        const extEntry = bunkerTemplate.find(s => s.structureType === STRUCTURE_EXTENSION);
        const extensionTotal = extEntry && extEntry.pos ? extEntry.pos.length : 0;
        if (typeof log !== 'undefined' && log.a) {
            log.a(room.name + ' hub search: ' + possiblePos.length + ' candidates, best extension fit '
                + maxPlaceable + '/' + extensionTotal);
        }
        const ranked = rankDefensibleHubs(room, tier, bunkerTemplate, sources);
        // Same tile the ranker would have committed before the access gate.
        // Rejecting it and falling through to a full dynamic scan both moved
        // the hub and paid for a second room-wide search.
        const choice = ranked.length ? ranked[0] : null;
        if (!choice) {
            if (typeof log !== 'undefined' && log.a) {
                log.a(room.name + ' bunker search had no ranked hub — trying dynamic.');
            }
        } else {
            commitCoreHub(room, {x: choice.x, y: choice.y});
            if (typeof log !== 'undefined' && log.a) {
                log.a('Hub at (' + choice.x + ', ' + choice.y + ') in ' + room.name
                    + ' — ' + choice.placeable + ' bunker extension slots'
                    + ' sectors=' + (choice._sectors != null ? choice._sectors : '?')
                    + ' ring=' + (choice._ring != null ? choice._ring : '?')
                    + ' economy=' + (choice._economy != null ? Math.round(choice._economy) : '?'));
            }
            return finishHubSearch(room, t0, true, false);
        }
    }

    if (isHubCheck) return finishHubSearch(room, t0, coreLayoutCanFit(room), false);
    if (findCoreHub(room)) return finishHubSearch(room, t0, true, false);
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' has been abandoned due to being unable to find a suitable layout.');
    }
    return finishHubSearch(room, t0, false, true);
}

function hubCheck(room) {
    return findHub(room, true);
}

function ensureCoreHub(room, options) {
    const opts = options || {};
    if (opts.hubCheck) {
        const ok = hubCheck(room);
        const hub = resolveHub(room);
        return {
            ok: !!ok,
            hub,
            existed: !!hub,
            source: 'hubCheck',
        };
    }

    const before = resolveHub(room);
    const existed = !!before;
    const beforeMode = getPlanMode(room);

    if (existed) {
        // Existing hub: do not findHub. That scan is 50–150 CPU and was the
        // planner hub:72 spike on rooms that already had a bunker.
        let after = resolveHub(room);
        if (getPlanMode(room) === 'fastfill') {
            // A fastfill claim stays fastfill. Do not reseat it onto dynamic.
        } else if (after && !isOpenHubTile(room, after.x, after.y)) {
            if (typeof log !== 'undefined' && log.a) {
                log.a(room.name + ' hub (' + after.x + ',' + after.y
                    + ') is unusable (terrain wall); snapping to collar or re-searching.');
            }
            const inferred = inferHubFromLiveCollar(room);
            const inferredOk = inferred && inferred.hub && isOpenHubTile(room, inferred.hub.x, inferred.hub.y);
            const inferredDynamic = inferredOk && !!(room.memory.dynamicLayout || inferred.dynamic);
            const inferredBoxed = inferredDynamic && inferred.from === 'spawn'
                && !coreBlockOpen(inferred.hub, hubSearchAnchors(room));
            if (inferredOk && !inferredBoxed) {
                if (inferredDynamic) clearDynamicLayoutMemory(room);
                commitCoreHub(room, inferred.hub, inferredDynamic ? {dynamicLayout: true} : undefined);
            } else if (!findCoreHub(room, {preferHub: after})) {
                const spawn = room.spawns && (room.spawns.find(s => s.name !== 'auto') || room.spawns[0]);
                const near = pickHubNearSpawn(room, spawn);
                if (near) commitCoreHub(room, near.hub, {dynamicLayout: true});
            }
            after = resolveHub(room);
        }
        maybePromoteUnfitStampToDynamic(room);
        maybeReseatBoxedDynamicHub(room);
        after = resolveHub(room);
        syncAnchorsToPlan(room);
        const moved = after && before
            && (after.x !== before.x || after.y !== before.y);
        const modeSwitched = beforeMode !== getPlanMode(room);
        return {
            ok: !!after,
            hub: after,
            existed: true,
            source: moved ? 'collar-snap' : (modeSwitched ? 'stamp-unfit-dynamic' : 'existing'),
            switched: moved || modeSwitched || undefined,
            validateCooldownUntil: room.memory.hubExtensionValidateTick || null,
        };
    }

    const ok = findHub(room);
    syncAnchorsToPlan(room);
    const hub = resolveHub(room);
    if (!ok || !hub) {
        const plan = getPlan(room);
        if (plan) {
            pushFailure(plan, {
                code: FailureCodes.NO_HUB,
                layer: 'spawn',
                detail: {reason: 'findHub failed'},
                tick: Game.time,
                source: 'planAnchors.ensureCoreHub',
            });
        }
        return {ok: false, hub: null, existed: false, source: 'search'};
    }
    return {
        ok: true,
        hub,
        existed: false,
        source: 'search',
    };
}

// ---------------------------------------------------------------------------
// Lab hub search
// ---------------------------------------------------------------------------

function labStampLiveCount(room, hub) {
    if (!room || !hub || !labTemplate) return 0;
    const keys = new Set();
    for (let i = 0; i < labTemplate.length; i++) {
        keys.add((hub.x + labTemplate[i].x) + ',' + (hub.y + labTemplate[i].y));
    }
    let n = 0;
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) {
        const p = labs[i] && labs[i].pos;
        if (p && keys.has(p.x + ',' + p.y)) n++;
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && s.structureType === STRUCTURE_LAB && keys.has(s.pos.x + ',' + s.pos.y)) n++;
    }
    return n;
}

function isLabStampTileFreeOrReclaimable(room, x, y) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    const terrain = Game.map.getRoomTerrain(room.name);
    if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
    const pos = new RoomPosition(x, y, room.name);
    const site = pos.checkForConstructionSites && pos.checkForConstructionSites();
    if (site) {
        const t = site.structureType;
        return t === STRUCTURE_LAB || t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART
            || t === STRUCTURE_WALL || t === STRUCTURE_EXTENSION;
    }
    const structs = pos.lookFor(LOOK_STRUCTURES);
    for (let i = 0; i < structs.length; i++) {
        const t = structs[i].structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART) continue;
        if (t === STRUCTURE_WALL || t === STRUCTURE_EXTENSION) continue;
        return false;
    }
    return true;
}

// Ops per search tick. A millisecond cap slices the scan at a different pair
// when the host is loaded, and E12S5 then keeps 59 extensions instead of 60.
const LAB_SEARCH_OPS = 64;
let labOpsLeft = 0;

function labSearchBegin() {
    labOpsLeft = LAB_SEARCH_OPS;
}

function labSearchOver() {
    if (labOpsLeft <= 0) return true;
    labOpsLeft--;
    return false;
}
const LAB_M_PLACE = 1;
const LAB_M_WALL = 2;
const LAB_M_ROAD = 4;
const LAB_M_SPOT = 8;
const LAB_M_IN = 16;
const LAB_M_SOLID = 32;

function labPlanKey(room) {
    const hub = resolveHub(room);
    if (!hub) return '';
    const plan = room.memory && room.memory.plan;
    const ver = plan && plan.meta && plan.meta.layoutVersions;
    const ext = ver && ver.extensions != null ? ver.extensions : 0;
    const towersVer = ver && ver.towers != null ? ver.towers : 0;
    let spotH = 0;
    let spotN = 0;
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name) || [];
        spotN = spots.length;
        for (let i = 0; i < spots.length; i += 5) {
            spotH = (spotH + spots[i].x + spots[i].y * 50) | 0;
        }
    } catch (e) { /* no seal yet */
    }
    const towers = resolveTowerHubs(room) || [];
    let th = towers.length;
    for (let i = 0; i < towers.length; i++) {
        const t = towers[i];
        if (t) th = (th * 13 + t.x + t.y * 50) | 0;
    }
    // Packed roads only. Live road sites land on different ticks per boot, and
    // folding them into the key made the free set change between runs.
    let roadN = 0;
    let roadH = 0;
    const roads = plan && plan.layers && plan.layers.roads && plan.layers.roads.packed;
    if (roads && roads.length) {
        roadN = roads.length;
        for (let i = 0; i < roads.length; i += 8) roadH = (roadH + roads[i]) | 0;
    }
    return hub.x + ',' + hub.y + '|' + ext + '|' + towersVer + '|' + spotN + '|' + spotH + '|' + th
        + '|' + roadN + '|' + roadH;
}

function labMaskAt(mask, x, y) {
    if (x < 0 || x > 49 || y < 0 || y > 49) return LAB_M_WALL;
    return mask[y * 50 + x];
}

function labMaskBlockMove(mask, x, y) {
    const b = labMaskAt(mask, x, y);
    return (b & (LAB_M_WALL | LAB_M_SOLID | LAB_M_SPOT)) !== 0;
}

/**
 * One pass over the room. Bytes are a free-tile mask: the 10-lab shape is a
 * count of placeable offsets, not a flood per candidate.
 */
function buildLabPlaceMask(room, hub) {
    const mask = new Uint8Array(2500);
    const labHere = new Uint8Array(2500);
    const terrain = Game.map.getRoomTerrain(room.name);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (terrain.get(x, y) & TERRAIN_MASK_WALL) mask[y * 50 + x] = LAB_M_WALL;
        }
    }
    const mark = (x, y, bit) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const i = y * 50 + x;
        if (mask[i] & LAB_M_WALL) return;
        mask[i] |= bit;
    };
    // A road on a wall tile is walkable. The traffic check treats it that way.
    const markRoad = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const i = y * 50 + x;
        mask[i] |= LAB_M_ROAD;
        if (mask[i] & LAB_M_WALL) return;
        mask[i] |= LAB_M_PLACE;
    };
    const stamp = stampForRoom(room) || [];
    for (let e = 0; e < stamp.length; e++) {
        const entry = stamp[e];
        if (!entry || !entry.pos) continue;
        const road = entry.structureType === STRUCTURE_ROAD;
        for (let p = 0; p < entry.pos.length; p++) {
            const x = hub.x + entry.pos[p].x;
            const y = hub.y + entry.pos[p].y;
            if (road) markRoad(x, y);
            else mark(x, y, LAB_M_SOLID | LAB_M_PLACE);
        }
    }
    const roadPacked = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads && room.memory.plan.layers.roads.packed;
    if (roadPacked) {
        for (let i = 0; i < roadPacked.length; i++) {
            const n = roadPacked[i] | 0;
            markRoad(n % 50, Math.floor(n / 50));
        }
    }
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) mark(hub.x + dx, hub.y + dy, LAB_M_PLACE);
    }
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos) continue;
            if (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_ROAD) continue;
            if (s.structureType === STRUCTURE_EXTENSION || s.structureType === STRUCTURE_CONTAINER) continue;
            if (s.structureType === STRUCTURE_LAB) {
                labHere[s.pos.y * 50 + s.pos.x] = 1;
                continue;
            }
            mark(s.pos.x, s.pos.y, LAB_M_SOLID | LAB_M_PLACE);
        }
    }
    const towers = resolveTowerHubs(room) || [];
    const builtTowers = room.towers || [];
    for (let i = 0; i < builtTowers.length; i++) {
        const t = builtTowers[i];
        if (t && t.pos) towers.push({x: t.pos.x, y: t.pos.y});
    }
    for (let i = 0; i < towers.length; i++) {
        const t = towers[i];
        if (!t) continue;
        mark(t.x, t.y, LAB_M_SOLID | LAB_M_PLACE);
        // The open neighbor is how a creep reaches the tower. A lab there
        // seals the tower in.
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                if (labMaskAt(mask, t.x + dx, t.y + dy) & LAB_M_WALL) continue;
                mark(t.x + dx, t.y + dy, LAB_M_PLACE);
            }
        }
    }
    if (room.controller && room.controller.pos) {
        const c = room.controller.pos;
        for (let dx = -3; dx <= 3; dx++) {
            for (let dy = -3; dy <= 3; dy++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) > 3) continue;
                mark(c.x + dx, c.y + dy, LAB_M_PLACE);
            }
        }
    }
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && sources[i].pos;
        if (!s) continue;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) mark(s.x + dx, s.y + dy, LAB_M_PLACE);
        }
    }
    if (room.mineral && room.mineral.pos) {
        const m = room.mineral.pos;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) mark(m.x + dx, m.y + dy, LAB_M_PLACE);
        }
    }
    let spotN = 0;
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name) || [];
        spotN = spots.length;
        for (let i = 0; i < spots.length; i++) mark(spots[i].x, spots[i].y, LAB_M_SPOT);
    } catch (e) { /* optional */
    }
    // A tile beside a road with only one way through is a choke. A lab there
    // cuts the road.
    for (let y = 1; y <= 48; y++) {
        for (let x = 1; x <= 48; x++) {
            const b = mask[y * 50 + x];
            if (b & (LAB_M_WALL | LAB_M_SOLID)) continue;
            let roads = 0;
            let open = 0;
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    if (!dx && !dy) continue;
                    const nb = labMaskAt(mask, x + dx, y + dy);
                    if (nb & LAB_M_ROAD) roads++;
                    if (!(nb & (LAB_M_WALL | LAB_M_SOLID))) open++;
                }
            }
            if (roads && open <= 2) mask[y * 50 + x] |= LAB_M_PLACE;
        }
    }
    if (spotN) {
        // Same closure as the construction checker: flood in from the exits,
        // and stop on the rampart plan. Tiles the flood never reaches are
        // inside. No diagonal exception, so a generated room cannot leak.
        const outside = new Uint8Array(2500);
        const q = [];
        const pushOut = (x, y) => {
            if (x < 0 || x > 49 || y < 0 || y > 49) return;
            const i = y * 50 + x;
            if (outside[i]) return;
            const b = mask[i];
            if (b & (LAB_M_WALL | LAB_M_SPOT)) return;
            outside[i] = 1;
            q.push(x, y);
        };
        for (let i = 0; i < 50; i++) {
            pushOut(i, 0);
            pushOut(i, 49);
            pushOut(0, i);
            pushOut(49, i);
        }
        let qi = 0;
        while (qi < q.length) {
            const x = q[qi++];
            const y = q[qi++];
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    if (!dx && !dy) continue;
                    pushOut(x + dx, y + dy);
                }
            }
        }
        for (let i = 0; i < 2500; i++) {
            if (outside[i]) continue;
            if (mask[i] & (LAB_M_WALL | LAB_M_SPOT)) continue;
            mask[i] |= LAB_M_IN;
        }
    }
    const ctrl = room.controller && room.controller.pos;
    return {
        mask: mask, hasSeal: spotN > 0, labHere: labHere,
        controller: ctrl ? {x: ctrl.x, y: ctrl.y} : null,
        reserve: room._coreReserve || null,
    };
}

function labTilePlaceable(built, x, y) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    const i = y * 50 + x;
    const b = built.mask[i];
    if (b & (LAB_M_WALL | LAB_M_PLACE | LAB_M_SOLID | LAB_M_SPOT)) return false;
    if (!built.hasSeal) return false;
    return (b & LAB_M_IN) !== 0;
}

function clusterCreatesChoke(built, room, hub, cx, cy, started) {
    const labs = new Uint8Array(2500);
    for (let i = 0; i < labTemplate.length; i++) {
        const x = cx + labTemplate[i].x;
        const y = cy + labTemplate[i].y;
        if (x < 0 || x > 49 || y < 0 || y > 49) return true;
        labs[y * 50 + x] = 1;
    }
    const mask = built.mask;
    const walk = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        const i = y * 50 + x;
        if (labs[i]) return false;
        return (mask[i] & (LAB_M_WALL | LAB_M_SOLID)) === 0;
    };
    const nearLab = (x, y) => {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                if (labs[ny * 50 + nx]) return true;
            }
        }
        return false;
    };
    const goals = [];
    const sources = room.sources || [];
    for (let s = 0; s < sources.length; s++) {
        const p = sources[s] && sources[s].pos;
        if (p) goals.push(p);
    }
    if (room.controller && room.controller.pos) goals.push(room.controller.pos);
    for (let g = 0; g < goals.length; g++) {
        if (labSearchOver(started)) return true;
        const goal = goals[g];
        const parent = new Int32Array(2500);
        parent.fill(-1);
        const q = [];
        const start = hub.y * 50 + hub.x;
        const seedAt = (x, y) => {
            if (x < 0 || x > 49 || y < 0 || y > 49) return;
            if (!(x === hub.x && y === hub.y) && !walk(x, y)) return;
            const i = y * 50 + x;
            if (parent[i] !== -1) return;
            parent[i] = start;
            q.push(x, y);
        };
        seedAt(hub.x, hub.y);
        parent[start] = start;
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) seedAt(hub.x + dx, hub.y + dy);
        }
        let found = -1;
        let qi = 0;
        while (qi < q.length && found < 0) {
            const x = q[qi++];
            const y = q[qi++];
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const nx = x + dx;
                    const ny = y + dy;
                    if (!walk(nx, ny)) continue;
                    const ni = ny * 50 + nx;
                    if (parent[ni] !== -1) continue;
                    parent[ni] = y * 50 + x;
                    if (Math.max(Math.abs(nx - goal.x), Math.abs(ny - goal.y)) <= 1) {
                        found = ni;
                    }
                    q.push(nx, ny);
                }
            }
        }
        if (found < 0) return true;
        let cur = found;
        let guard = 0;
        while (cur !== start && guard++ < 2500) {
            const x = cur % 50;
            const y = (cur / 50) | 0;
            if (nearLab(x, y)) {
                // A corridor tile (two ways out) next to a lab is the
                // single-tile choke the traffic check reports. No second flood.
                let open = 0;
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (!dx && !dy) continue;
                        if (walk(x + dx, y + dy)) open++;
                    }
                }
                if (open <= 2) return true;
            }
            cur = parent[cur];
            if (cur < 0) break;
        }
    }
    return false;
}

function clusterKeepsAccess(built, room, hub, cx, cy) {
    const labs = new Uint8Array(2500);
    for (let i = 0; i < labTemplate.length; i++) {
        const x = cx + labTemplate[i].x;
        const y = cy + labTemplate[i].y;
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        labs[y * 50 + x] = 1;
    }
    const mask = built.mask;
    const seen = new Uint8Array(2500);
    const q = [];
    const walk = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        const i = y * 50 + x;
        if (labs[i]) return false;
        const b = mask[i];
        if (b & (LAB_M_WALL | LAB_M_SOLID)) return false;
        return true;
    };
    const push = (x, y) => {
        if (!walk(x, y)) return;
        const i = y * 50 + x;
        if (seen[i]) return;
        seen[i] = 1;
        q.push(x, y);
    };
    push(hub.x, hub.y);
    for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) push(hub.x + dx, hub.y + dy);
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                push(x + dx, y + dy);
            }
        }
    }
    const reached = (x, y) => x >= 0 && x <= 49 && y >= 0 && y <= 49 && seen[y * 50 + x];
    const sources = room.sources || [];
    for (let s = 0; s < sources.length; s++) {
        const p = sources[s] && sources[s].pos;
        if (!p) continue;
        let harvest = false;
        for (let dy = -1; dy <= 1 && !harvest; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (reached(p.x + dx, p.y + dy) && walk(p.x + dx, p.y + dy)) {
                    harvest = true;
                    break;
                }
            }
        }
        if (!harvest) return false;
    }
    let exit = false;
    for (let i = 0; i < 50 && !exit; i++) {
        if (reached(i, 0) || reached(i, 49) || reached(0, i) || reached(49, i)) exit = true;
    }
    if (!exit) return false;
    // Every lab needs a reached neighbor, or the checker calls it boxed in.
    for (let i = 0; i < labTemplate.length; i++) {
        const lx = cx + labTemplate[i].x;
        const ly = cy + labTemplate[i].y;
        let stand = reached(lx, ly);
        for (let dy = -1; dy <= 1 && !stand; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (reached(lx + dx, ly + dy) && walk(lx + dx, ly + dy)) {
                    stand = true;
                    break;
                }
            }
        }
        if (!stand) return false;
    }
    return true;
}

// Identity, then the other three rotations, then the four mirrors. Chebyshev
// range is preserved, so each one is still one range-2 lab cluster.
const LAB_ROT = [
    [1, 0, 0, 1],
    [0, -1, 1, 0],
    [-1, 0, 0, -1],
    [0, 1, -1, 0],
    [-1, 0, 0, 1],
    [0, 1, 1, 0],
    [1, 0, 0, -1],
    [0, -1, -1, 0],
];
// Tiles inside range 2 of both inputs that the stamp does not use. One of
// these replaces a stamp tile that a road already owns.
const LAB_ALT = [
    [-2, -1], [-2, 0], [-2, 1], [-2, 2],
    [-1, -1], [1, 2],
    [2, -1], [2, 0], [2, 1], [2, 2],
];
const LAB_FLOOD_STEPS = 400;

function rotLabOff(rot, x, y) {
    const m = LAB_ROT[rot] || LAB_ROT[0];
    return [m[0] * x + m[1] * y, m[2] * x + m[3] * y];
}

function labShapeTiles(built, cx, cy, rot, allowSubstitute) {
    const tiles = [];
    let missing = -1;
    for (let i = 0; i < labTemplate.length; i++) {
        const off = rotLabOff(rot, labTemplate[i].x, labTemplate[i].y);
        const x = cx + off[0];
        const y = cy + off[1];
        if (!labTilePlaceable(built, x, y)) {
            if (!allowSubstitute || missing >= 0) return null;
            missing = tiles.length;
            tiles.push(null);
        } else {
            tiles.push({x: x, y: y});
        }
    }
    if (missing < 0) return tiles;
    for (let a = 0; a < LAB_ALT.length; a++) {
        const off = rotLabOff(rot, LAB_ALT[a][0], LAB_ALT[a][1]);
        const x = cx + off[0];
        const y = cy + off[1];
        if (!labTilePlaceable(built, x, y)) continue;
        let dup = false;
        for (let t = 0; t < tiles.length; t++) {
            if (tiles[t] && tiles[t].x === x && tiles[t].y === y) dup = true;
        }
        if (dup) continue;
        const copy = tiles.slice();
        copy[missing] = {x: x, y: y};
        return copy;
    }
    return null;
}

/**
 * Full rotated and mirrored stamps first, then a stamp with one road tile
 * replaced by another tile in range 2 of both inputs. Order is fixed.
 */
function fitLabAnchor(built, cx, cy) {
    let near = 0;
    for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
            if (labTilePlaceable(built, cx + dx, cy + dy)) near++;
        }
    }
    if (near < labTemplate.length) return null;
    for (let rot = 0; rot < LAB_ROT.length; rot++) {
        const tiles = labShapeTiles(built, cx, cy, rot, false);
        if (tiles) return {tiles: tiles, rot: rot};
    }
    for (let rot = 0; rot < LAB_ROT.length; rot++) {
        const tiles = labShapeTiles(built, cx, cy, rot, true);
        if (tiles) return {tiles: tiles, rot: rot};
    }
    return null;
}

function labDiagClosed(built, labAt, x, y, dx, dy) {
    if (!dx || !dy) return false;
    const blocked = (nx, ny) => {
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) return true;
        const i = ny * 50 + nx;
        if (labAt && labAt[i]) return true;
        if (built.labHere && built.labHere[i]) return true;
        return (built.mask[i] & (LAB_M_WALL | LAB_M_SOLID)) !== 0;
    };
    return blocked(x + dx, y) && blocked(x, y + dy);
}

function labJobWalk(built, labAt, x, y) {
    if (x < 0 || x > 49 || y < 0 || y > 49) return false;
    const i = y * 50 + x;
    if (labAt && labAt[i]) return false;
    if (built.labHere && built.labHere[i]) return false;
    const b = built.mask[i];
    if (b & LAB_M_SOLID) return false;
    if ((b & LAB_M_WALL) && !(b & LAB_M_ROAD)) return false;
    return true;
}

function seedLabJobFlood(job, hub, walk, withParent) {
    job.q = [];
    job.qi = 0;
    job.seen = new Uint8Array(2500);
    job.parent = withParent ? new Int32Array(2500) : null;
    if (job.parent) job.parent.fill(-1);
    job.found = -1;
    const start = hub.y * 50 + hub.x;
    const seedAt = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        if (!(x === hub.x && y === hub.y) && !walk(x, y)) return;
        // Chebyshev-2 seeds are the road ring. A lab-adjacent one is the
        // bunker door; seeding it hides that tile from the path the traffic
        // check scores.
        if (withParent && Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)) >= 2
            && labNear(job.labAt, x, y)) return;
        const i = y * 50 + x;
        if (job.seen[i]) return;
        job.seen[i] = 1;
        if (job.parent) job.parent[i] = start;
        job.q.push(x, y);
    };
    if (!withParent) {
        seedAt(hub.x, hub.y);
        if (job.parent) job.parent[start] = start;
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) seedAt(hub.x + dx, hub.y + dy);
        }
        return;
    }
    // Same start the traffic check uses: the first walkable neighbor of the
    // hub, in dx/dy order. One start, so the path is the checker's path.
    let sx = hub.x;
    let sy = hub.y;
    let foundStart = false;
    for (let dy = -1; dy <= 1 && !foundStart; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (!walk(hub.x + dx, hub.y + dy)) continue;
            sx = hub.x + dx;
            sy = hub.y + dy;
            foundStart = true;
            break;
        }
    }
    if (!foundStart && !walk(hub.x, hub.y)) {
        for (let dy = -2; dy <= 2 && !foundStart; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== 2) continue;
                if (labNear(job.labAt, hub.x + dx, hub.y + dy)) continue;
                if (!walk(hub.x + dx, hub.y + dy)) continue;
                sx = hub.x + dx;
                sy = hub.y + dy;
                foundStart = true;
                break;
            }
        }
    }
    const si = sy * 50 + sx;
    job.seen[si] = 1;
    if (job.parent) job.parent[si] = si;
    job.q.push(sx, sy);
}

function startLabJob(cursor, cx, cy, rot, score, tiles, built, hub) {
    const labAt = new Uint8Array(2500);
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (t.x >= 0 && t.x <= 49 && t.y >= 0 && t.y <= 49) labAt[t.y * 50 + t.x] = 1;
    }
    const job = {
        cursor: cursor, cx: cx, cy: cy, rot: rot, score: score,
        tiles: tiles, labAt: labAt, phase: 'access', goal: 0,
    };
    seedLabJobFlood(job, hub, function (x, y) { return labJobWalk(built, labAt, x, y); }, false);
    return job;
}

function labAccessOk(job, built, room, hub) {
    const seen = job.seen;
    const walk = (x, y) => labJobWalk(built, job.labAt, x, y);
    const reached = (x, y) => x >= 0 && x <= 49 && y >= 0 && y <= 49 && seen[y * 50 + x];
    const sources = room.sources || [];
    for (let s = 0; s < sources.length; s++) {
        const p = sources[s] && sources[s].pos;
        if (!p) continue;
        let harvest = false;
        for (let dy = -1; dy <= 1 && !harvest; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (reached(p.x + dx, p.y + dy) && walk(p.x + dx, p.y + dy)) harvest = true;
            }
        }
        if (!harvest) return false;
    }
    let exit = false;
    for (let i = 0; i < 50 && !exit; i++) {
        if (reached(i, 0) || reached(i, 49) || reached(0, i) || reached(49, i)) exit = true;
    }
    if (!exit) return false;
    const tiles = job.tiles;
    for (let i = 0; i < tiles.length; i++) {
        const lx = tiles[i].x;
        const ly = tiles[i].y;
        let stand = reached(lx, ly);
        for (let dy = -1; dy <= 1 && !stand; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (reached(lx + dx, ly + dy) && walk(lx + dx, ly + dy)) stand = true;
            }
        }
        if (!stand) return false;
    }
    return true;
}

function labChokeGoals(room) {
    const goals = [];
    const sources = room.sources || [];
    for (let s = 0; s < sources.length; s++) {
        const p = sources[s] && sources[s].pos;
        if (p) goals.push(p);
    }
    if (room.controller && room.controller.pos) goals.push(room.controller.pos);
    return goals;
}

function labNear(labAt, x, y) {
    if (!labAt) return false;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            if (labAt[ny * 50 + nx]) return true;
        }
    }
    return false;
}

function labLocalDetour(walk, from, around, to) {
    // The traffic check drops the tile and looks for any other path. A short
    // flood is enough to notice a lab pinching the road, and it stays inside
    // the per-tick budget.
    const seen = new Uint8Array(2500);
    const q = [from.x, from.y];
    seen[from.y * 50 + from.x] = 1;
    let qi = 0;
    let steps = 0;
    while (qi < q.length && steps < 80) {
        const x = q[qi++];
        const y = q[qi++];
        steps++;
        if (x === to.x && y === to.y) return true;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx === around.x && ny === around.y) continue;
                if (dx && dy && !walk(x + dx, y) && !walk(x, y + dy)) continue;
                if (!walk(nx, ny)) continue;
                const ni = ny * 50 + nx;
                if (seen[ni]) continue;
                seen[ni] = 1;
                q.push(nx, ny);
            }
        }
    }
    return false;
}

function labCollectPath(job, hub) {
    const parent = job.parent;
    const path = [];
    let cur = job.found;
    let guard = 0;
    while (cur >= 0 && guard++ < 2500) {
        path.push({x: cur % 50, y: (cur / 50) | 0});
        const prev = parent ? parent[cur] : -1;
        if (prev < 0 || prev === cur) break;
        cur = prev;
    }
    path.reverse();
    return path;
}

function labSeedCut(job, hub, built, blocked, bare) {
    const walk = (x, y) => {
        if (x === blocked.x && y === blocked.y) return false;
        return labJobWalk(built, bare ? null : job.labAt, x, y);
    };
    job.cutQ = [];
    job.cutQi = 0;
    job.cutSeen = new Uint8Array(2500);
    job.cutFound = -1;
    const push = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        if (!(x === hub.x && y === hub.y) && !walk(x, y)) return;
        const i = y * 50 + x;
        if (job.cutSeen[i]) return;
        job.cutSeen[i] = 1;
        job.cutQ.push(x, y);
    };
    let sx = hub.x;
    let sy = hub.y;
    let foundStart = false;
    for (let dy = -1; dy <= 1 && !foundStart; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (hub.x + dx === blocked.x && hub.y + dy === blocked.y) continue;
            if (!walk(hub.x + dx, hub.y + dy)) continue;
            sx = hub.x + dx;
            sy = hub.y + dy;
            foundStart = true;
            break;
        }
    }
    if (!foundStart) {
        sx = hub.x;
        sy = hub.y;
    }
    const si = sy * 50 + sx;
    if (!job.cutSeen[si] && (sx !== blocked.x || sy !== blocked.y)) {
        job.cutSeen[si] = 1;
        job.cutQ.push(sx, sy);
    }
    job.cutWalk = walk;
}

/**
 * Same cut-vertex test as the construction checker: shortest path, then a
 * second search with that tile removed. Only tiles next to a lab can be a
 * new choke. Returns true (reject), false (ok), or 'more' (resume next tick).
 */
function labPathIsChoke(job, built, hub, started) {
    // No path from this start means access already failed, or this start is
    // boxed. It is not a new choke.
    if (job.found < 0) return false;
    if (!job.cuts) {
        const path = labCollectPath(job, hub);
        const cuts = [];
        const walk = (x, y) => labJobWalk(built, job.labAt, x, y);
        // A lab only pinches a narrow tile it touches. Wide tiles keep an
        // alternate the traffic check can use.
        for (let i = 1; i < path.length - 1; i++) {
            const tile = path[i];
            if (!labNear(job.labAt, tile.x, tile.y)) continue;
            let open = 0;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    if (walk(tile.x + dx, tile.y + dy)) open++;
                }
            }
            if (open <= 5) cuts.push(tile);
        }
        job.cuts = cuts;
        job.cuti = 0;
        job.cutQ = null;
    }
    const goal = job.goals && job.goals[job.goal];
    while (job.cuti < job.cuts.length) {
        if (!job.cutQ) labSeedCut(job, hub, built, job.cuts[job.cuti], !!job.cutBare);
        let steps = 0;
        while (job.cutQi < job.cutQ.length && job.cutFound < 0 && steps < LAB_FLOOD_STEPS) {
            if ((steps & 31) === 0 && steps > 0 && labSearchOver(started)) return 'more';
            const x = job.cutQ[job.cutQi++];
            const y = job.cutQ[job.cutQi++];
            steps++;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const nx = x + dx;
                    const ny = y + dy;
                    if (!job.cutWalk(nx, ny)) continue;
                    const ni = ny * 50 + nx;
                    if (job.cutSeen[ni]) continue;
                    job.cutSeen[ni] = 1;
                    if (goal && Math.max(Math.abs(nx - goal.x), Math.abs(ny - goal.y)) <= 1) job.cutFound = ni;
                    job.cutQ.push(nx, ny);
                }
            }
        }
        if (job.cutFound < 0 && job.cutQi < job.cutQ.length) return 'more';
        if (job.cutFound < 0) {
            if (!job.cutBare) {
                // No way around with the labs down. If the tile was already a
                // cut before the labs, it is not one this cluster created.
                job.cutBare = true;
                labSeedCut(job, hub, built, job.cuts[job.cuti], true);
                continue;
            }
            job.cutBare = false;
            job.cutQ = null;
            job.cuti++;
            continue;
        }
        if (job.cutBare) return true;
        job.cutBare = false;
        job.cutQ = null;
        job.cuti++;
    }
    return false;
}

function pumpLabJob(room, hub, started) {
    const job = room._labJob;
    const built = room._labBuilt;
    const walk = (x, y) => labJobWalk(built, job.labAt, x, y);
    let steps = 0;
    while (steps < LAB_FLOOD_STEPS) {
        if ((steps & 31) === 0 && steps > 0 && labSearchOver(started)) return 'more';
        if (job.qi >= job.q.length) {
            if (job.phase === 'access') {
                if (!labAccessOk(job, built, room, hub)) return 'no';
                job.phase = 'choke';
                job.goal = 0;
                job.goals = labChokeGoals(room);
                if (job.goal >= job.goals.length) return 'yes';
                seedLabJobFlood(job, hub, walk, true);
                continue;
            }
            const choke = labPathIsChoke(job, built, hub, started);
            if (choke === 'more') return 'more';
            if (choke) return 'no';
            job.cuts = null;
            job.cutQ = null;
            job.goal++;
            if (!job.goals || job.goal >= job.goals.length) return 'yes';
            seedLabJobFlood(job, hub, walk, true);
            continue;
        }
        const x = job.q[job.qi++];
        const y = job.q[job.qi++];
        steps++;
        const goal = job.phase === 'choke' && job.goals ? job.goals[job.goal] : null;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (!walk(nx, ny)) continue;
                const ni = ny * 50 + nx;
                if (job.seen[ni]) continue;
                job.seen[ni] = 1;
                if (job.parent) job.parent[ni] = y * 50 + x;
                if (goal && Math.max(Math.abs(nx - goal.x), Math.abs(ny - goal.y)) <= 1) job.found = ni;
                job.q.push(nx, ny);
            }
        }
        if (job.phase === 'choke' && job.found >= 0) job.qi = job.q.length;
        if (job.phase === 'access' && (steps & 31) === 0 && labAccessOk(job, built, room, hub)) {
            job.qi = job.q.length;
        }
    }
    return 'more';
}

/**
 * One slice of the lab search. The cursor is the next anchor/rotation to
 * try. A slice stops after a few hundred flood steps so one buildRoom cannot
 * spend the tick inside the proof. none is written only by findLabHub once
 * this returns no chosen and more is not set.
 */
function labFreeCount(built) {
    if (built.freeCount != null) return built.freeCount;
    let n = 0;
    for (let y = 1; y <= 48; y++) {
        for (let x = 1; x <= 48; x++) {
            if (labTilePlaceable(built, x, y)) n++;
        }
    }
    built.freeCount = n;
    return n;
}

function labDbgAdd(room, key) {
    if (!room.memory) room.memory = {};
    const m = room.memory.labDbg || (room.memory.labDbg = {
        free: 0, pairs: 0, short: 0, noStand: 0, choke: 0, ok: 0,
    });
    m[key] = (m[key] || 0) + 1;
    room._labDbg = m;
    return m;
}

function labDbgFlush(room) {
    const d = room._labDbg;
    if (!d || d.logged) return;
    d.logged = 1;
    if (room.memory) {
        room.memory.labDbg = {
            free: d.free, pairs: d.pairs, short: d.short,
            noStand: d.noStand, choke: d.choke, ok: d.ok,
        };
    }
    console.log('[lab] ' + room.name
        + ' free=' + d.free + ' pairs=' + d.pairs
        + ' short=' + d.short + ' noStand=' + d.noStand
        + ' choke=' + d.choke + ' ok=' + d.ok);
}

function labDirectTile(built, x, y, hub, corridor, base) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    const i = y * 50 + x;
    const b = built.mask[i];
    if (b & (LAB_M_WALL | LAB_M_SOLID | LAB_M_SPOT)) return false;
    if (Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)) <= 1) return false;
    if (built.reserve && built.reserve[i]) return false;
    if (built.controller && Math.max(Math.abs(x - built.controller.x), Math.abs(y - built.controller.y)) <= 3) return false;
    if (corridor && corridor[i]) return false;
    if (base) {
        if (x < 2 || x > 47 || y < 2 || y > 47) return false;
        if (Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)) > 16) return false;
        if (b & (LAB_M_PLACE | LAB_M_ROAD)) return false;
        return true;
    }
    if (b & LAB_M_ROAD) return false;
    return labTilePlaceable(built, x, y);
}

function labFreeList(room, built, hub) {
    if (room._labFree && room._labFreeKey === room._labMaskKey) return room._labFree;
    const corridor = labCorridor(built, hub, room);
    let interior = 0;
    for (let y = 1; y <= 48; y++) {
        for (let x = 1; x <= 48; x++) {
            if (labTilePlaceable(built, x, y)) interior++;
        }
    }
    const base = interior < 10;
    const bit = new Uint8Array(2500);
    const free = [];
    const dist = [];
    for (let y = 1; y <= 48; y++) {
        for (let x = 1; x <= 48; x++) {
            if (!labDirectTile(built, x, y, hub, corridor, base)) continue;
            bit[y * 50 + x] = 1;
            free.push(y * 50 + x);
            dist.push(Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)));
        }
    }
    const prefix = new Uint16Array(51 * 51);
    for (let y = 0; y < 50; y++) {
        let row = 0;
        for (let x = 0; x < 50; x++) {
            row += bit[y * 50 + x];
            prefix[(y + 1) * 51 + (x + 1)] = row + prefix[y * 51 + (x + 1)];
        }
    }
    const rect = (x0, y0, x1, y1) => {
        if (x0 < 0) x0 = 0;
        if (y0 < 0) y0 = 0;
        if (x1 > 49) x1 = 49;
        if (y1 > 49) y1 = 49;
        if (x1 < x0 || y1 < y0) return 0;
        return prefix[(y1 + 1) * 51 + (x1 + 1)]
            - prefix[y0 * 51 + (x1 + 1)]
            - prefix[(y1 + 1) * 51 + x0]
            + prefix[y0 * 51 + x0];
    };
    const count = new Uint8Array(2500);
    for (let i = 0; i < free.length; i++) {
        const p = free[i];
        const x = p % 50;
        const y = (p / 50) | 0;
        const n = rect(x - 2, y - 2, x + 2, y + 2) - 1;
        count[p] = n > 255 ? 255 : n;
    }
    built.freeRect = rect;
    const order = free.map(function (_, i) { return i; });
    order.sort(function (i, j) {
        if (dist[i] !== dist[j]) return dist[i] - dist[j];
        if (free[i] !== free[j]) return free[i] - free[j];
        return i - j;
    });
    const packed = new Uint16Array(order.length);
    const packedDist = new Uint8Array(order.length);
    for (let i = 0; i < order.length; i++) {
        packed[i] = free[order[i]];
        packedDist[i] = dist[order[i]];
    }
    built.freeBit = bit;
    room._labFree = {idx: packed, dist: packedDist, count: count, base: base, rect: rect};
    room._labFreeKey = room._labMaskKey;
    return room._labFree;
}

function labPairList(room, built, hub) {
    if (room._labPairs && room._labPairsKey === room._labMaskKey) return room._labPairs;
    const free = labFreeList(room, built, hub);
    const nearRoad = (idx) => {
        const x = idx % 50;
        const y = (idx / 50) | 0;
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                if (built.mask[ny * 50 + nx] & LAB_M_ROAD) return true;
            }
        }
        return false;
    };
    const inputs = [];
    for (let pass = 0; pass < 2 && inputs.length < 12; pass++) {
        for (let i = 0; i < free.idx.length && inputs.length < 48; i++) {
            if (free.count[free.idx[i]] < 8) continue;
            if (pass === 0 && !nearRoad(free.idx[i])) continue;
            inputs.push(i);
        }
    }
    const pairs = [];
    for (let a = 0; a < inputs.length; a++) {
        const ia = inputs[a];
        const pa = free.idx[ia];
        const ax = pa % 50;
        const ay = (pa / 50) | 0;
        for (let b = 0; b < a; b++) {
            const ib = inputs[b];
            const pb = free.idx[ib];
            const bx = pb % 50;
            const by = (pb / 50) | 0;
            const sep = Math.max(Math.abs(ax - bx), Math.abs(ay - by));
            if (sep < 1 || sep > 2) continue;
            const shared = free.rect(
                Math.max(ax - 2, bx - 2), Math.max(ay - 2, by - 2),
                Math.min(ax + 2, bx + 2), Math.min(ay + 2, by + 2)
            ) - 2;
            if (shared < 8) continue;
            const d = Math.max(free.dist[ia], free.dist[ib]);
            pairs.push({ax: ax, ay: ay, bx: bx, by: by, d: d});
        }
    }
    pairs.sort(function (p, q) {
        if (p.d !== q.d) return p.d - q.d;
        if (p.ay !== q.ay) return p.ay - q.ay;
        if (p.ax !== q.ax) return p.ax - q.ax;
        if (p.by !== q.by) return p.by - q.by;
        return p.bx - q.bx;
    });
    if (pairs.length > 64) pairs.length = 64;
    if (free.base) {
        for (let i = 0; i < pairs.length; i++) {
            pairs[i].cost = labAddedCost(built, pairs[i].ax, pairs[i].ay, pairs[i].bx, pairs[i].by, hub);
        }
        pairs.sort(function (p, q) {
            if (p.cost !== q.cost) return p.cost - q.cost;
            if (p.d !== q.d) return p.d - q.d;
            if (p.ay !== q.ay) return p.ay - q.ay;
            return p.ax - q.ax;
        });
    }
    room._labPairs = pairs;
    room._labPairsKey = room._labMaskKey;
    if (typeof console !== 'undefined' && console.log) {
        console.log('[lab] ' + room.name + ' pairList=' + pairs.length + ' free=' + free.idx.length);
    }
    return pairs;
}

function labAddedCost(built, ax, ay, bx, by, hub) {
    const extra = [];
    const minX = Math.max(1, ax - 2, bx - 2);
    const maxX = Math.min(48, ax + 2, bx + 2);
    const minY = Math.max(1, ay - 2, by - 2);
    const maxY = Math.min(48, ay + 2, by + 2);
    for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
            if ((x === ax && y === ay) || (x === bx && y === by)) continue;
            if (!built.freeBit || !built.freeBit[y * 50 + x]) continue;
            extra.push({x: x, y: y, d: Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y))});
        }
    }
    extra.sort(function (p, q) {
        if (p.d !== q.d) return p.d - q.d;
        if (p.y !== q.y) return p.y - q.y;
        return p.x - q.x;
    });
    const tiles = [{x: bx, y: by}, {x: ax, y: ay}];
    for (let i = 0; i < extra.length && tiles.length < 10; i++) tiles.push(extra[i]);
    let cost = 0;
    for (let i = 0; i < tiles.length; i++) {
        const b = built.mask[tiles[i].y * 50 + tiles[i].x];
        if (!(b & LAB_M_IN)) cost += 1;
        if (b & LAB_M_ROAD) continue;
        let beside = false;
        for (let dy = -1; dy <= 1 && !beside; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = tiles[i].x + dx;
                const ny = tiles[i].y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                if (built.mask[ny * 50 + nx] & LAB_M_ROAD) beside = true;
            }
        }
        if (!beside) cost += 1;
    }
    return cost;
}

function labPickExtras(built, ax, ay, bx, by, hub) {
    const minX = Math.max(1, ax - 2, bx - 2);
    const maxX = Math.min(48, ax + 2, bx + 2);
    const minY = Math.max(1, ay - 2, by - 2);
    const maxY = Math.min(48, ay + 2, by + 2);
    const extra = [];
    for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
            if ((x === ax && y === ay) || (x === bx && y === by)) continue;
            if (!built.freeBit || !built.freeBit[y * 50 + x]) continue;
            extra.push({
                x: x, y: y,
                d: Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)),
            });
        }
    }
    if (extra.length < 8) return null;
    extra.sort(function (p, q) {
        if (p.d !== q.d) return p.d - q.d;
        if (p.y !== q.y) return p.y - q.y;
        return p.x - q.x;
    });
    const tiles = [{x: bx, y: by}, {x: ax, y: ay}];
    const labAt = new Uint8Array(2500);
    labAt[ay * 50 + ax] = 1;
    labAt[by * 50 + bx] = 1;
    const openCount = (x, y, skipX, skipY) => {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx === skipX && ny === skipY) continue;
                if (labJobWalk(built, labAt, nx, ny)) n++;
            }
        }
        return n;
    };
    const sealsChosen = (x, y) => {
        for (let i = 0; i < tiles.length; i++) {
            const tx = tiles[i].x;
            const ty = tiles[i].y;
            if (Math.max(Math.abs(tx - x), Math.abs(ty - y)) > 1) continue;
            if (openCount(tx, ty, x, y) === 0) return true;
        }
        return false;
    };
    for (let i = 0; i < extra.length && tiles.length < 10; i++) {
        if (openCount(extra[i].x, extra[i].y) === 0) continue;
        if (sealsChosen(extra[i].x, extra[i].y)) continue;
        tiles.push({x: extra[i].x, y: extra[i].y});
        labAt[extra[i].y * 50 + extra[i].x] = 1;
    }
    if (tiles.length < 10) return null;
    if (openCount(ax, ay) === 0 || openCount(bx, by) === 0) return null;
    return tiles;
}

function labClusterFillable(built, tiles) {
    const labAt = new Uint8Array(2500);
    for (let i = 0; i < tiles.length; i++) labAt[tiles[i].y * 50 + tiles[i].x] = 1;
    const walks = (x, y) => {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (labJobWalk(built, labAt, x + dx, y + dy)) n++;
            }
        }
        return n;
    };
    if (!walks(tiles[0].x, tiles[0].y) || !walks(tiles[1].x, tiles[1].y)) return false;
    let outs = 0;
    for (let i = 2; i < tiles.length; i++) if (walks(tiles[i].x, tiles[i].y)) outs++;
    if (outs < 6) return false;
    const a = tiles[0];
    const b = tiles[1];
    let shared = 0;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = a.x + dx;
            const ny = a.y + dy;
            if (Math.max(Math.abs(nx - b.x), Math.abs(ny - b.y)) > 1) continue;
            if (labJobWalk(built, labAt, nx, ny)) shared++;
        }
    }
    return shared >= 1;
}

function labTilesHaveStands(built, tiles) {
    const labAt = new Uint8Array(2500);
    for (let i = 0; i < tiles.length; i++) labAt[tiles[i].y * 50 + tiles[i].x] = 1;
    let stands = 0;
    for (let i = 0; i < tiles.length; i++) {
        const x = tiles[i].x;
        const y = tiles[i].y;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (labJobWalk(built, labAt, x + dx, y + dy)) stands++;
            }
        }
    }
    return stands > 0;
}

function labFinalChoke(room, tiles, hub, built) {
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = new Uint8Array(2500);
    const road = new Uint8Array(2500);
    const lists = [room.structures, room.constructionSites];
    const obstacle = {
        spawn: 1, extension: 1, tower: 1, lab: 1, link: 1, storage: 1, terminal: 1,
        factory: 1, observer: 1, powerSpawn: 1, nuker: 1, constructedWall: 1,
    };
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos) continue;
            const ixy = s.pos.y * 50 + s.pos.x;
            if (s.structureType === STRUCTURE_ROAD) road[ixy] = 1;
            else if (obstacle[s.structureType]) blocked[ixy] = 1;
        }
    }
    for (let i = 0; i < tiles.length; i++) {
        blocked[tiles[i].y * 50 + tiles[i].x] = 1;
        road[tiles[i].y * 50 + tiles[i].x] = 0;
    }
    if (built && built.mask) {
        for (let i = 0; i < 2500; i++) {
            const b = built.mask[i];
            if (b & LAB_M_SOLID) blocked[i] = 1;
            else if ((b & LAB_M_PLACE) && !(b & LAB_M_ROAD)) blocked[i] = 1;
        }
        for (let i = 0; i < tiles.length; i++) blocked[tiles[i].y * 50 + tiles[i].x] = 1;
    }
    const walk = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        const i = y * 50 + x;
        if (blocked[i]) return false;
        if ((terrain.get(x, y) & TERRAIN_MASK_WALL) && !road[i]) return false;
        return true;
    };
    let sx = hub.x;
    let sy = hub.y;
    let foundStart = false;
    for (let dy = -1; dy <= 1 && !foundStart; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (!walk(hub.x + dx, hub.y + dy)) continue;
            sx = hub.x + dx;
            sy = hub.y + dy;
            foundStart = true;
            break;
        }
    }
    const parent = new Int32Array(2500);
    parent.fill(-1);
    const si = sy * 50 + sx;
    parent[si] = si;
    const q = [sx, sy];
    let qi = 0;
    const goals = [];
    const sources = room.sources || [];
    for (let s = 0; s < sources.length; s++) {
        const p = sources[s] && sources[s].pos;
        if (p) goals.push(p);
    }
    if (room.controller && room.controller.pos) goals.push(room.controller.pos);
    const hit = [];
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let g = 0; g < goals.length; g++) {
            if (hit[g] != null) continue;
            if (Math.max(Math.abs(x - goals[g].x), Math.abs(y - goals[g].y)) <= 1) hit[g] = y * 50 + x;
        }
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (!walk(nx, ny)) continue;
                const ni = ny * 50 + nx;
                if (parent[ni] !== -1) continue;
                parent[ni] = y * 50 + x;
                q.push(nx, ny);
            }
        }
    }
    for (let g = 0; g < hit.length; g++) {
        if (hit[g] == null) continue;
        const path = [];
        let cur = hit[g];
        let guard = 0;
        while (cur >= 0 && guard++ < 2500) {
            path.push(cur);
            const prev = parent[cur];
            if (prev === cur || prev < 0) break;
            cur = prev;
        }
        path.reverse();
        for (let i = 1; i < path.length - 1; i++) {
            const cut = path[i];
            const seen = new Uint8Array(2500);
            const qq = [sx, sy];
            seen[si] = 1;
            let qqi = 0;
            let ok = false;
            while (qqi < qq.length && !ok) {
                const x = qq[qqi++];
                const y = qq[qqi++];
                if (Math.max(Math.abs(x - goals[g].x), Math.abs(y - goals[g].y)) <= 1) { ok = true; break; }
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (!dx && !dy) continue;
                        const nx = x + dx;
                        const ny = y + dy;
                        if (ny * 50 + nx === cut) continue;
                        if (!walk(nx, ny)) continue;
                        const ni = ny * 50 + nx;
                        if (seen[ni]) continue;
                        seen[ni] = 1;
                        qq.push(nx, ny);
                    }
                }
            }
            if (!ok) return true;
        }
    }
    return false;
}

function labCheapChoke(built, tiles) {
    const corridor = built.corridor;
    const paths = built.paths;
    if (!corridor || !paths) return false;
    const labAt = new Uint8Array(2500);
    for (let i = 0; i < tiles.length; i++) labAt[tiles[i].y * 50 + tiles[i].x] = 1;
    const walk = (x, y) => labJobWalk(built, labAt, x, y);
    for (let p = 0; p < paths.length; p++) {
        const path = paths[p];
        for (let i = 1; i < path.length - 1; i++) {
            const cur = path[i];
            const x = cur % 50;
            const y = (cur / 50) | 0;
            let close = labAt[cur] || labNear(labAt, x, y);
            if (!close) {
                for (let dy = -2; dy <= 2 && !close; dy++) {
                    for (let dx = -2; dx <= 2; dx++) {
                        const nx = x + dx;
                        const ny = y + dy;
                        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                        if (labAt[ny * 50 + nx]) close = true;
                    }
                }
            }
            if (!close) continue;
            const pred = path[i - 1];
            const succ = path[i + 1];
            const seen = new Uint8Array(2500);
            const q = [pred % 50, (pred / 50) | 0];
            seen[pred] = 1;
            let qi = 0;
            let steps = 0;
            let hit = false;
            while (qi < q.length && steps < 120 && !hit) {
                const ax = q[qi++];
                const ay = q[qi++];
                steps++;
                if (ay * 50 + ax === succ) { hit = true; break; }
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (!dx && !dy) continue;
                        const nx = ax + dx;
                        const ny = ay + dy;
                        if (ny * 50 + nx === cur) continue;
                        if (!walk(nx, ny) && ny * 50 + nx !== succ) continue;
                        const ni = ny * 50 + nx;
                        if (seen[ni]) continue;
                        seen[ni] = 1;
                        q.push(nx, ny);
                    }
                }
            }
            if (!hit) return true;
        }
    }
    return false;
}

function labTrafficStart(built, hub) {
    const walk = (x, y) => labJobWalk(built, null, x, y);
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (walk(hub.x + dx, hub.y + dy)) return {x: hub.x + dx, y: hub.y + dy};
        }
    }
    if (walk(hub.x, hub.y)) return {x: hub.x, y: hub.y};
    return {x: hub.x, y: hub.y};
}

/** One flood per mask: tiles on a shortest path to a source or the controller. */
function labCorridor(built, hub, room) {
    if (built.corridor) return built.corridor;
    const corridor = new Uint8Array(2500);
    const reached = new Uint8Array(2500);
    const paths = [];
    const walk = (x, y) => labJobWalk(built, null, x, y);
    const parent = new Int32Array(2500);
    parent.fill(-1);
    const start = labTrafficStart(built, hub);
    const si = start.y * 50 + start.x;
    parent[si] = si;
    reached[si] = 1;
    const q = [start.x, start.y];
    let qi = 0;
    const goals = [];
    const sources = room.sources || [];
    for (let s = 0; s < sources.length; s++) {
        const p = sources[s] && sources[s].pos;
        if (p) goals.push(p);
    }
    if (room.controller && room.controller.pos) goals.push(room.controller.pos);
    const found = [];
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let g = 0; g < goals.length; g++) {
            if (found[g] != null) continue;
            if (Math.max(Math.abs(x - goals[g].x), Math.abs(y - goals[g].y)) <= 1) found[g] = y * 50 + x;
        }
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (!walk(nx, ny)) continue;
                const ni = ny * 50 + nx;
                if (parent[ni] !== -1) continue;
                parent[ni] = y * 50 + x;
                reached[ni] = 1;
                q.push(nx, ny);
            }
        }
    }
    for (let g = 0; g < found.length; g++) {
        const path = [];
        let cur = found[g];
        let guard = 0;
        while (cur != null && cur >= 0 && guard++ < 2500) {
            corridor[cur] = 1;
            path.push(cur);
            const prev = parent[cur];
            if (prev === cur || prev < 0) break;
            cur = prev;
        }
        path.reverse();
        if (path.length) paths.push(path);
    }
    built.corridor = corridor;
    built.reached = reached;
    built.paths = paths;
    return corridor;
}

function labStandReached(built, tiles) {
    const reached = built.reached;
    if (!reached) return false;
    const labAt = new Uint8Array(2500);
    for (let i = 0; i < tiles.length; i++) labAt[tiles[i].y * 50 + tiles[i].x] = 1;
    for (let i = 0; i < tiles.length; i++) {
        const x = tiles[i].x;
        const y = tiles[i].y;
        let stand = false;
        for (let dy = -1; dy <= 1 && !stand; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                if (!reached[ny * 50 + nx]) continue;
                if (labJobWalk(built, labAt, nx, ny)) stand = true;
            }
        }
        if (!stand) return false;
    }
    return true;
}

function labTouchesCorridor(corridor, tiles) {
    for (let i = 0; i < tiles.length; i++) {
        const x = tiles[i].x;
        const y = tiles[i].y;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                if (corridor[ny * 50 + nx]) return true;
            }
        }
    }
    return false;
}

/**
 * Inputs are a free pair at Chebyshev 1 or 2. The other eight labs are the
 * free tiles inside range 2 of both, nearest the hub. The cursor is that
 * pair, so a tick only decides how far the list gets.
 */
function labBlacklisted(room, x, y) {
    const list = room.memory && room.memory.labBlacklist;
    if (!list || !list.length) return false;
    const key = x + ',' + y;
    for (let i = 0; i < list.length; i++) if (list[i] === key) return true;
    return false;
}

function labBlacklistAdd(room, x, y) {
    if (!room.memory) room.memory = {};
    const list = room.memory.labBlacklist || (room.memory.labBlacklist = []);
    const key = x + ',' + y;
    for (let i = 0; i < list.length; i++) if (list[i] === key) return;
    if (list.length >= 24) list.shift();
    list.push(key);
}

function labOnCorridor(built, tiles) {
    if (!tiles) return false;
    for (let i = 0; i < tiles.length; i++) {
        const x = tiles[i].x;
        const y = tiles[i].y;
        const idx = y * 50 + x;
        if (built.reserve && built.reserve[idx]) return true;
        if (built.corridor && built.corridor[idx]) return true;
    }
    return false;
}

function labCheckTraffic() {
    if (labCheckTraffic.fn) return labCheckTraffic.fn;
    // Same choke test as test/construction-direct checkTraffic: owner-walkable
    // tiles, shortest path from the first hub neighbor, cut-vertex on that path.
    const DIRS = [];
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) if (dx || dy) DIRS.push([dx, dy]);
    }
    const OBSTACLE = {
        spawn: 1, extension: 1, link: 1, storage: 1, observer: 1, tower: 1,
        powerSpawn: 1, powerBank: 1, lab: 1, terminal: 1, factory: 1, nuker: 1,
        constructedWall: 1, invaderCore: 1,
    };
    const NATURAL = {source: 1, mineral: 1, deposit: 1, controller: 1};
    const wall = (terrain, x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49 || !terrain) return true;
        return (terrain[y * 50 + x] & 1) !== 0;
    };
    const walk = (terrain, objs, x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49) return false;
        const list = objs.get((y << 8) | x) || [];
        if (wall(terrain, x, y)) {
            for (let i = 0; i < list.length; i++) if (list[i].type === 'road') return true;
            return false;
        }
        for (let i = 0; i < list.length; i++) {
            const o = list[i];
            if (NATURAL[o.type] || OBSTACLE[o.type]) return false;
            if (o.type === 'constructionSite' && OBSTACLE[o.structureType]) return false;
        }
        return true;
    };
    const shortest = (terrain, objs, start, goals, cut) => {
        const seen = new Uint8Array(2500);
        const prev = new Int32Array(2500);
        prev.fill(-1);
        const sk = start.y * 50 + start.x;
        seen[sk] = 1;
        prev[sk] = sk;
        const q = [start.x, start.y];
        let qi = 0;
        let hit = -1;
        while (qi < q.length && hit < 0) {
            const x = q[qi++];
            const y = q[qi++];
            const k = y * 50 + x;
            if (goals[k]) { hit = k; break; }
            for (let d = 0; d < DIRS.length; d++) {
                const nx = x + DIRS[d][0];
                const ny = y + DIRS[d][1];
                if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
                if (cut && nx === cut.x && ny === cut.y) continue;
                const nk = ny * 50 + nx;
                if (seen[nk]) continue;
                if (!walk(terrain, objs, nx, ny) && !goals[nk]) continue;
                seen[nk] = 1;
                prev[nk] = k;
                q.push(nx, ny);
            }
        }
        if (hit < 0) return null;
        const path = [];
        let cur = hit;
        let guard = 0;
        while (cur >= 0 && guard++ < 400) {
            path.push({x: cur % 50, y: (cur / 50) | 0});
            const p = prev[cur];
            if (p === cur || p < 0) break;
            cur = p;
        }
        path.reverse();
        return path;
    };
    labCheckTraffic.fn = function (layout, objects, plan) {
        const terrain = layout.terrain;
        const objs = new Map();
        for (let i = 0; i < objects.length; i++) {
            const o = objects[i];
            const k = (o.y << 8) | o.x;
            if (!objs.has(k)) objs.set(k, []);
            objs.get(k).push(o);
        }
        const hub = plan.anchors.hub;
        const seeds = [hub];
        const seedTypes = {storage: 1, terminal: 1, spawn: 1, link: 1, factory: 1, powerSpawn: 1, nuker: 1};
        for (let i = 0; i < objects.length; i++) {
            if (seedTypes[objects[i].type]) seeds.push(objects[i]);
        }
        let start = {x: hub.x, y: hub.y};
        let started = false;
        for (let s = 0; s < seeds.length && !started; s++) {
            for (let d = 0; d < DIRS.length; d++) {
                const x = seeds[s].x + DIRS[d][0];
                const y = seeds[s].y + DIRS[d][1];
                if (!walk(terrain, objs, x, y)) continue;
                start = {x: x, y: y};
                started = true;
                break;
            }
        }
        const failures = [];
        const goals = [];
        const sources = layout.sources || [];
        for (let i = 0; i < sources.length; i++) goals.push(sources[i]);
        if (layout.controller) goals.push(layout.controller);
        for (let g = 0; g < goals.length; g++) {
            const adj = new Uint8Array(2500);
            let any = false;
            for (let d = 0; d < DIRS.length; d++) {
                const x = goals[g].x + DIRS[d][0];
                const y = goals[g].y + DIRS[d][1];
                if (!walk(terrain, objs, x, y)) continue;
                adj[y * 50 + x] = 1;
                any = true;
            }
            if (!any) continue;
            const path = shortest(terrain, objs, start, adj, null);
            if (!path || path.length < 3) continue;
            for (let i = 1; i < path.length - 1; i++) {
                const alt = shortest(terrain, objs, start, adj, path[i]);
                if (!alt) failures.push({reason: 'single-tile choke', x: path[i].x, y: path[i].y});
            }
        }
        return {failures: failures};
    };
    return labCheckTraffic.fn;
}

function labChokeSet(result) {
    const set = new Set();
    const failures = result && result.failures || [];
    for (let i = 0; i < failures.length; i++) {
        const f = failures[i];
        if (!f || f.x == null || !f.reason || f.reason.indexOf('single-tile choke') !== 0) continue;
        set.add(f.x + ',' + f.y);
    }
    return set;
}

function labPlanGraph(room, hub) {
    if (room._labGraph && room._labGraphKey === room._labMaskKey) return room._labGraph;
    const terrainSrc = Game.map.getRoomTerrain(room.name);
    const terrain = new Array(2500);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) terrain[y * 50 + x] = terrainSrc.get(x, y) & 3;
    }
    const objects = [];
    const add = (type, x, y) => {
        if (x == null || y == null) return;
        objects.push({type: type, x: x, y: y});
    };
    const packed = (layer) => {
        const plan = room.memory && room.memory.plan;
        const p = plan && plan.layers && plan.layers[layer] && plan.layers[layer].packed;
        if (!p) return;
        for (let i = 0; i < p.length; i++) {
            const n = p[i] | 0;
            add(layer === 'roads' ? 'road' : 'extension', n % 50, (n / 50) | 0);
        }
    };
    packed('roads');
    packed('extensions');
    const live = [room.structures, room.constructionSites];
    for (let L = 0; L < live.length; L++) {
        const list = live[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos || s.structureType === STRUCTURE_LAB) continue;
            add(s.structureType, s.pos.x, s.pos.y);
        }
    }
    const stamp = stampForRoom(room) || [];
    for (let e = 0; e < stamp.length; e++) {
        const entry = stamp[e];
        if (!entry || !entry.pos || entry.structureType === STRUCTURE_ROAD) continue;
        for (let p = 0; p < entry.pos.length; p++) {
            add(entry.structureType, hub.x + entry.pos[p].x, hub.y + entry.pos[p].y);
        }
    }
    const towers = resolveTowerHubs(room) || [];
    for (let i = 0; i < towers.length; i++) {
        if (towers[i]) add('tower', towers[i].x, towers[i].y);
    }
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name) || [];
        for (let i = 0; i < spots.length; i++) add('constructedWall', spots[i].x, spots[i].y);
    } catch (e) { /* seal not stored yet */
    }
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const p = sources[i] && sources[i].pos;
        if (p) add('source', p.x, p.y);
    }
    if (room.controller && room.controller.pos) add('controller', room.controller.pos.x, room.controller.pos.y);
    if (room.mineral && room.mineral.pos) add('mineral', room.mineral.pos.x, room.mineral.pos.y);
    const layout = {
        terrain: terrain,
        sources: sources.map(function (s) { return {x: s.pos.x, y: s.pos.y}; }),
        controller: room.controller && room.controller.pos
            ? {x: room.controller.pos.x, y: room.controller.pos.y} : null,
        mineral: room.mineral && room.mineral.pos
            ? {x: room.mineral.pos.x, y: room.mineral.pos.y} : null,
    };
    const plan = {anchors: {hub: {x: hub.x, y: hub.y}}};
    const check = labCheckTraffic();
    let base = new Set();
    if (check) base = labChokeSet(check(layout, objects, plan));
    room._labGraph = {layout: layout, objects: objects, plan: plan, base: base};
    room._labGraphKey = room._labMaskKey;
    return room._labGraph;
}

function labOnCoreRoad(room, hub, tiles) {
    const roads = new Set();
    const plan = room.memory && room.memory.plan;
    const packed = plan && plan.layers && plan.layers.roads && plan.layers.roads.packed;
    if (packed) {
        for (let i = 0; i < packed.length; i++) roads.add(packed[i] | 0);
    }
    const stamp = stampForRoom(room) || [];
    for (let e = 0; e < stamp.length; e++) {
        const entry = stamp[e];
        if (!entry || entry.structureType !== STRUCTURE_ROAD) continue;
        for (let p = 0; p < entry.pos.length; p++) {
            roads.add((hub.y + entry.pos[p].y) * 50 + (hub.x + entry.pos[p].x));
        }
    }
    const core = new Set();
    for (let e = 0; e < stamp.length; e++) {
        const entry = stamp[e];
        if (!entry || !entry.pos) continue;
        if (entry.structureType !== STRUCTURE_SPAWN && entry.structureType !== STRUCTURE_STORAGE
            && entry.structureType !== STRUCTURE_TERMINAL) continue;
        for (let p = 0; p < entry.pos.length; p++) {
            core.add((hub.y + entry.pos[p].y) * 50 + (hub.x + entry.pos[p].x));
        }
    }
    const neck = new Set();
    roads.forEach(function (idx) {
        const x = idx % 50;
        const y = (idx / 50) | 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (dx && dy) continue;
                if (!dx && !dy) continue;
                if (core.has((y + dy) * 50 + (x + dx))) neck.add(idx);
            }
        }
    });
    for (let i = 0; i < tiles.length; i++) {
        const x = tiles[i].x;
        const y = tiles[i].y;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (dx && dy) continue;
                if (!dx && !dy) continue;
                if (neck.has((y + dy) * 50 + (x + dx))) return true;
            }
        }
    }
    return false;
}

function labSnapshotAddsChoke(room, built, tiles, hub) {
    if (labOnCoreRoad(room, hub, tiles)) return true;
    const check = labCheckTraffic();
    if (!check) return false;
    const graph = labPlanGraph(room, hub);
    const objects = graph.objects.slice();
    for (let i = 0; i < tiles.length; i++) {
        objects.push({type: 'lab', x: tiles[i].x, y: tiles[i].y});
    }
    let result = null;
    try {
        result = check(graph.layout, objects, graph.plan);
    } catch (e) {
        return false;
    }
    const now = labChokeSet(result);
    let added = false;
    const fresh = [];
    now.forEach(function (k) {
        if (!graph.base.has(k)) {
            added = true;
            fresh.push(k);
        }
    });
    return added;
}

function stepLabStamp(room, hub, started, cursor) {
    const built = room._labBuilt;
    if (!built || !built.hasSeal) return {waiting: true};
    if (labFreeCount(built) < labTemplate.length) return {chosen: null};
    const job = room._labJob;
    if (job && job.stamp && job.cursor >= cursor) {
        const status = pumpLabJob(room, hub, started);
        if (status === 'more') return {more: true, cursor: job.cursor};
        if (status === 'yes') {
            if (labOnCorridor(built, job.tiles) || labBlacklisted(room, job.cx, job.cy)) {
                labBlacklistAdd(room, job.cx, job.cy);
                room._labJob = null;
            } else {
                return {
                    chosen: {x: job.cx, y: job.cy, rot: job.rot, score: job.score, tiles: job.tiles, partial: false},
                    cursor: job.cursor + 1,
                };
            }
        }
        room._labJob = null;
        cursor = job.cursor + 1;
        if (labSearchOver(started)) return {more: true, cursor: cursor};
    }
    const maxR = Math.min(32, Math.max(hub.x, hub.y, 49 - hub.x, 49 - hub.y));
    let index = 0;
    let stop = null;
    for (let r = 0; r <= maxR && !stop; r++) {
        forEachChebyshevRing(hub.x, hub.y, r, 1, 48, 1, 48, function (cx, cy) {
            if (stop) return;
            const my = index++;
            if (my < cursor) return;
            if ((my & 15) === 0 && labSearchOver(started)) {
                stop = {more: true, cursor: my};
                return;
            }
            const fit = fitLabAnchor(built, cx, cy);
            if (!fit) return;
            if (labSearchOver(started)) {
                stop = {more: true, cursor: my};
                return;
            }
            room._labJob = startLabJob(my, cx, cy, fit.rot, r, fit.tiles, built, hub);
            room._labJob.stamp = 1;
            const status = pumpLabJob(room, hub, started);
            if (status === 'more') {
                stop = {more: true, cursor: my};
                return;
            }
            if (status === 'yes') {
                if (labOnCorridor(built, fit.tiles) || labBlacklisted(room, cx, cy)) {
                    labBlacklistAdd(room, cx, cy);
                    room._labJob = null;
                    return;
                }
                stop = {
                    chosen: {x: cx, y: cy, rot: fit.rot, score: r, tiles: fit.tiles, partial: false},
                    cursor: my + 1,
                };
                return;
            }
            room._labJob = null;
            if (labSearchOver(started)) {
                stop = {more: true, cursor: my + 1};
                return;
            }
        });
    }
    if (stop) return stop;
    return {chosen: null};
}

function stepLabScan(room, hub, started, cursor) {
    const built = room._labBuilt;
    if (!built || !built.hasSeal) return {waiting: true};
    const free = labFreeList(room, built, hub);
    const pairs = labPairList(room, built, hub);
    const dbg = room._labDbg || (room._labDbg = {free: free.idx.length, pairs: 0, short: 0, noStand: 0, choke: 0, ok: 0});
    dbg.free = free.idx.length;
    dbg.pairList = pairs.length;
    if (free.idx.length < 10 || !pairs.length) return {chosen: null};
    let at = cursor && cursor.at != null ? cursor.at : 0;
    if (at < 0) at = 0;
    for (; at < pairs.length; at++) {
        if ((at & 15) === 0 && labSearchOver(started)) {
            return {more: true, cursor: {at: at}};
        }
        const pair = pairs[at];
        if (labBlacklisted(room, pair.bx, pair.by)) continue;
        labDbgAdd(room, 'pairs');
        const tiles = labPickExtras(built, pair.ax, pair.ay, pair.bx, pair.by, hub);
        if (!tiles) {
            labDbgAdd(room, 'short');
            continue;
        }
        if (labOnCorridor(built, tiles)) {
            labBlacklistAdd(room, pair.bx, pair.by);
            labDbgAdd(room, 'choke');
            continue;
        }
        if (!labClusterFillable(built, tiles)) {
            labDbgAdd(room, 'noStand');
            continue;
        }
        if (labSearchOver(started)) return {more: true, cursor: {at: at}};
        labDbgAdd(room, 'ok');
        return {
            chosen: {
                x: pair.bx, y: pair.by, rot: 0, score: pair.d, tiles: tiles,
                partial: false, base: free.base ? 1 : 0, nextAt: at + 1,
            },
            cursor: {at: at + 1},
        };
    }
    return {chosen: null};
}

/** Keep a committed hub while the plan revision it was chosen under still matches. */
function labStampStillUsable(room, hub) {
    if (!room || !hub || !room.memory) return false;
    const cache = room.memory.labClusterCache;
    if (!cache || cache.none || cache.key !== labPlanKey(room)) return false;
    return cache.x === hub.x && cache.y === hub.y;
}

function recoverLabHubFromLabs(room) {
    const active = (room.labs || []).filter(l => !l.isActive || l.isActive());
    for (let i = 0; i < active.length; i++) {
        const lab = active[i];
        const partner = active.find(l => l.id !== lab.id && l.pos.x === lab.pos.x && l.pos.y === lab.pos.y + 1);
        if (partner) {
            commitLabHub(room, {x: lab.pos.x, y: lab.pos.y}, true);
            if (typeof log !== 'undefined' && log.a) {
                log.a('Lab hub recovered from built pair at (' + lab.pos.x + ',' + lab.pos.y + ') in ' + room.name);
            }
            return true;
        }
    }
    if (active.length === 1) {
        commitLabHub(room, {x: active[0].pos.x, y: active[0].pos.y}, true);
        return true;
    }
    return false;
}

function labSearchCpuExceeded() {
    // The ring search yields after a fixed number of rings. A getUsed() cutoff
    // made the same room pick a different hub when the shard was busy.
    return labSearchOver();
}

function isLabBlockingStructureType(structureType, allowWalls) {
    if (structureType === STRUCTURE_ROAD || structureType === STRUCTURE_RAMPART) return false;
    if (allowWalls && structureType === STRUCTURE_WALL) return false;
    return true;
}

function addWorldBlockedTiles(room, blocked, allowWalls) {
    // Match placeLabs / checkForAllStructure: anything except road + rampart blocks.
    // Walls are destroyable at place time, so the fallback pass may ignore them.
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        if (!isLabBlockingStructureType(s.structureType, allowWalls)) continue;
        blocked.add(s.pos.x + ',' + s.pos.y);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos) continue;
        if (!isLabBlockingStructureType(s.structureType, allowWalls)) continue;
        blocked.add(s.pos.x + ',' + s.pos.y);
    }
}

function buildLabSearchContext(room, allowWalls) {
    const hubXY = resolveHub(room);
    if (!hubXY) return null;
    const bunkerHub = new RoomPosition(hubXY.x, hubXY.y, room.name);
    const terrain = Game.map.getRoomTerrain(room.name);
    const sources = room.sources || [];
    const controller = room.controller;
    // Live stamp. Fastfill used to block the bunker footprint instead, so open
    // fastfill tiles looked taken and the real core looked free.
    const bunkerTmpl = stampForRoom(room);
    const blocked = new Set();
    for (let e = 0; e < bunkerTmpl.length; e++) {
        const entry = bunkerTmpl[e];
        // Roads are the way out of the core. The bunker's eight neighbors are
        // all structures; blocking the road ring seals the hub tile and the
        // lab walk never enters the room.
        if (!entry || entry.structureType === STRUCTURE_ROAD) continue;
        for (let p = 0; p < entry.pos.length; p++) {
            const dx = entry.pos[p].x;
            const dy = entry.pos[p].y;
            blocked.add((bunkerHub.x + dx) + ',' + (bunkerHub.y + dy));
        }
    }
    // Roads and the hub apron stay walkable for the flood (the filler has to
    // leave) but a lab must not sit on them. That was boxing the spawns and
    // putting a lab on the 0-MOVE stand.
    const walkBlocked = new Set(blocked);
    for (let e = 0; e < bunkerTmpl.length; e++) {
        const entry = bunkerTmpl[e];
        if (!entry || entry.structureType !== STRUCTURE_ROAD) continue;
        for (let p = 0; p < entry.pos.length; p++) {
            blocked.add((bunkerHub.x + entry.pos[p].x) + ',' + (bunkerHub.y + entry.pos[p].y));
        }
    }
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            blocked.add((bunkerHub.x + dx) + ',' + (bunkerHub.y + dy));
        }
    }
    addWorldBlockedTiles(room, blocked, !!allowWalls);
    // Placed roads are not walk-blocked (the flood uses them) but a lab
    // cannot sit on one. Same for road sites.
    const roadLists = [room.structures, room.constructionSites];
    for (let r = 0; r < roadLists.length; r++) {
        const list = roadLists[r] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos || s.structureType !== STRUCTURE_ROAD) continue;
            blocked.add(s.pos.x + ',' + s.pos.y);
        }
    }
    if (room.memory && room.memory.dynamicLayout) {
        try {
            const extTiles = require('planGeomRamparts').getDynamicExtensionProtectTiles(room) || [];
            for (let i = 0; i < extTiles.length; i++) {
                if (extTiles[i]) blocked.add(extTiles[i].x + ',' + extTiles[i].y);
            }
        } catch (e) { /* optional */
        }
    }
    const towerHubs = resolveTowerHubs(room);
    for (let i = 0; i < towerHubs.length; i++) {
        const key = towerHubs[i].x + ',' + towerHubs[i].y;
        blocked.add(key);
        walkBlocked.add(key);
    }
    if (controller) blocked.add(controller.pos.x + ',' + controller.pos.y);
    if (room.mineral) blocked.add(room.mineral.pos.x + ',' + room.mineral.pos.y);
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        if (s && s.pos) blocked.add(s.pos.x + ',' + s.pos.y);
    }

    let minDx = 0, maxDx = 0, minDy = 0, maxDy = 0;
    const tplSet = new Set();
    for (let i = 0; i < labTemplate.length; i++) {
        const dx = labTemplate[i].x;
        const dy = labTemplate[i].y;
        tplSet.add(dx + ',' + dy);
        if (dx < minDx) minDx = dx;
        if (dx > maxDx) maxDx = dx;
        if (dy < minDy) minDy = dy;
        if (dy > maxDy) maxDy = dy;
    }
    const labPerimeter = labTemplate.map(function (tile) {
        const dx = tile.x;
        const dy = tile.y;
        const out = [];
        for (let ox = -1; ox <= 1; ox++) {
            for (let oy = -1; oy <= 1; oy++) {
                if (!ox && !oy) continue;
                const px = dx + ox;
                const py = dy + oy;
                if (!tplSet.has(px + ',' + py)) out.push({x: px, y: py});
            }
        }
        return out;
    });

    const sourceXY = [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        if (s && s.pos) sourceXY.push({x: s.pos.x, y: s.pos.y});
    }
    const mineralXY = room.mineral && room.mineral.pos
        ? {x: room.mineral.pos.x, y: room.mineral.pos.y}
        : null;

    const ctx = {
        bunkerHub,
        terrain,
        sourceXY,
        mineralXY,
        controllerXY: controller ? {x: controller.pos.x, y: controller.pos.y} : null,
        blocked,
        walkBlocked,
        rampartSpots: (function () {
            const spots = labRampartSpotSet(room);
            if (spots) spots.forEach(function (key) { blocked.add(key); });
            return spots;
        })(),
        labPerimeter,
        allowWalls: !!allowWalls,
        xMin: Math.max(2, 1 - minDx),
        xMax: Math.min(47, 48 - maxDx),
        yMin: Math.max(2, 1 - minDy),
        yMax: Math.min(47, 48 - maxDy),
        roomName: room.name,
    };
    ctx.accessGroups = collectLabAccessGroups(room, ctx);
    ctx.baselineReached = floodLabWalk(ctx, new Set());
    return ctx;
}

function isLabTileValid(ctx, cx, cy, index) {
    const terrain = ctx.terrain;
    const blocked = ctx.blocked;
    const labPerimeter = ctx.labPerimeter;
    const dx = labTemplate[index].x;
    const dy = labTemplate[index].y;
    const tx = cx + dx;
    const ty = cy + dy;
    if (tx < 1 || tx > 48 || ty < 1 || ty > 48) return false;
    if (terrain.get(tx, ty) === TERRAIN_MASK_WALL) return false;
    if (blocked.has(tx + ',' + ty)) return false;
    const controllerXY = ctx.controllerXY;
    // Upgrade range is 3. A lab there takes the upgrader's stand.
    if (controllerXY && Math.max(Math.abs(tx - controllerXY.x), Math.abs(ty - controllerXY.y)) <= 3) {
        return false;
    }
    const sources = ctx.sourceXY;
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        if (Math.abs(tx - s.x) <= 1 && Math.abs(ty - s.y) <= 1) return false;
    }
    const mineralXY = ctx.mineralXY;
    if (mineralXY && Math.abs(tx - mineralXY.x) <= 1 && Math.abs(ty - mineralXY.y) <= 1) {
        return false;
    }
    const perim = labPerimeter[index];
    for (let i = 0; i < perim.length; i++) {
        const ax = cx + perim[i].x;
        const ay = cy + perim[i].y;
        if (ax < 1 || ax > 48 || ay < 1 || ay > 48) continue;
        if (terrain.get(ax, ay) === TERRAIN_MASK_WALL) continue;
        // Towers / bunker stamps / world structures — a stand tile that is
        // only walkable terrain but occupied still traps the lab.
        if (blocked.has(ax + ',' + ay)) continue;
        return true;
    }
    return false;
}

function labStampFullValid(ctx, cx, cy) {
    for (let i = 0; i < labTemplate.length; i++) {
        if (!isLabTileValid(ctx, cx, cy, i)) return false;
    }
    return true;
}

function labStampMinValid(ctx, cx, cy) {
    if (!isLabTileValid(ctx, cx, cy, LAB_HUB_INPUT_INDICES[0])) return -1;
    if (!isLabTileValid(ctx, cx, cy, LAB_HUB_INPUT_INDICES[1])) return -1;
    let extraCount = 0;
    for (let i = LAB_HUB_INPUT_INDICES[1] + 1; i < labTemplate.length; i++) {
        if (isLabTileValid(ctx, cx, cy, i)) extraCount++;
    }
    return extraCount;
}

function forEachChebyshevRing(hubX, hubY, range, xMin, xMax, yMin, yMax, fn) {
    if (range <= 0) {
        if (hubX >= xMin && hubX <= xMax && hubY >= yMin && hubY <= yMax) fn(hubX, hubY);
        return;
    }
    const yTop = hubY - range;
    const yBot = hubY + range;
    for (let x = hubX - range; x <= hubX + range; x++) {
        if (x < xMin || x > xMax) continue;
        if (yTop >= yMin && yTop <= yMax) fn(x, yTop);
        if (yBot !== yTop && yBot >= yMin && yBot <= yMax) fn(x, yBot);
    }
    for (let y = hubY - range + 1; y <= hubY + range - 1; y++) {
        if (y < yMin || y > yMax) continue;
        const xLeft = hubX - range;
        const xRight = hubX + range;
        if (xLeft >= xMin && xLeft <= xMax) fn(xLeft, y);
        if (xRight !== xLeft && xRight >= xMin && xRight <= xMax) fn(xRight, y);
    }
}

function pushLabWalkableAdj(tiles, ctx, x, y) {
    for (let i = 0; i < LAB_OCTALS.length; i++) {
        const nx = x + LAB_OCTALS[i][0];
        const ny = y + LAB_OCTALS[i][1];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        const key = nx + ',' + ny;
        if (ctx.blocked.has(key)) continue;
        if (ctx.terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
        tiles.push({x: nx, y: ny, key});
    }
}

function collectLabAccessGroups(room, ctx) {
    const groups = [];
    if (ctx.controllerXY) {
        const tiles = [];
        pushLabWalkableAdj(tiles, ctx, ctx.controllerXY.x, ctx.controllerXY.y);
        if (tiles.length) groups.push({id: 'controller', tiles});
    }
    for (let i = 0; i < ctx.sourceXY.length; i++) {
        const s = ctx.sourceXY[i];
        const tiles = [];
        pushLabWalkableAdj(tiles, ctx, s.x, s.y);
        if (tiles.length) groups.push({id: 'source:' + i, tiles});
    }
    if (ctx.mineralXY) {
        const tiles = [];
        pushLabWalkableAdj(tiles, ctx, ctx.mineralXY.x, ctx.mineralXY.y);
        if (tiles.length) groups.push({id: 'mineral', tiles});
    }
    const exits = Game.map.describeExits(room.name) || {};
    const edge = {[TOP]: [], [RIGHT]: [], [BOTTOM]: [], [LEFT]: []};
    for (let i = 0; i < 50; i++) {
        if (ctx.terrain.get(i, 0) !== TERRAIN_MASK_WALL) edge[TOP].push({x: i, y: 0, key: i + ',0'});
        if (ctx.terrain.get(i, 49) !== TERRAIN_MASK_WALL) edge[BOTTOM].push({x: i, y: 49, key: i + ',49'});
        if (ctx.terrain.get(0, i) !== TERRAIN_MASK_WALL) edge[LEFT].push({x: 0, y: i, key: '0,' + i});
        if (ctx.terrain.get(49, i) !== TERRAIN_MASK_WALL) edge[RIGHT].push({x: 49, y: i, key: '49,' + i});
    }
    for (const dir of [TOP, RIGHT, BOTTOM, LEFT]) {
        if (!exits[dir]) continue;
        const tiles = edge[dir].filter(t => !ctx.blocked.has(t.key));
        if (tiles.length) groups.push({id: 'exit:' + dir, tiles});
    }
    return groups;
}

function labStampPreservesAccess(ctx, extraBlocked, reached) {
    const groups = ctx.accessGroups;
    if (!groups || !groups.length) return true;
    let baseline = ctx.baselineReached;
    let stampInBlocked = false;
    extraBlocked.forEach(function (key) {
        if (ctx.blocked.has(key)) stampInBlocked = true;
    });
    if (stampInBlocked || !baseline) {
        baseline = floodLabWalk(ctx, new Set(), extraBlocked);
    }
    for (let g = 0; g < groups.length; g++) {
        const tiles = groups[g].tiles;
        let was = false;
        let still = false;
        for (let t = 0; t < tiles.length; t++) {
            if (baseline.has(tiles[t].key)) was = true;
            if (reached.has(tiles[t].key)) still = true;
        }
        if (was && !still) return false;
    }
    return true;
}

function labRampartSpotSet(room) {
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name);
        if (!spots || !spots.length) return null;
        const set = new Set();
        for (let i = 0; i < spots.length; i++) set.add(spots[i].x + ',' + spots[i].y);
        return set;
    } catch (e) {
        return null;
    }
}

function floodLabWalk(ctx, extraBlocked, ignoreBlocked) {
    const terrain = ctx.terrain;
    // walkBlocked omits roads so the flood can leave the hub. blocked still
    // keeps labs off those roads and off the filler stand. Rampart spots are
    // closed so a cluster outside the seal is not "reachable".
    const blocked = new Set(ctx.walkBlocked || ctx.blocked);
    if (ctx.rampartSpots) {
        ctx.rampartSpots.forEach(function (key) { blocked.add(key); });
    }
    const extra = extraBlocked || new Set();
    const ignore = ignoreBlocked || new Set();
    const reached = new Set();
    const q = [];
    const trySeed = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        const key = x + ',' + y;
        if (reached.has(key) || extra.has(key)) return false;
        if (!ignore.has(key) && blocked.has(key)) return false;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
        reached.add(key);
        q.push(x, y);
        return true;
    };
    const diagonalClosed = (x, y, dx, dy) => {
        const ax = x + dx;
        const ay = y;
        const bx = x;
        const by = y + dy;
        const aBlocked = blocked.has(ax + ',' + ay) || terrain.get(ax, ay) === TERRAIN_MASK_WALL;
        const bBlocked = blocked.has(bx + ',' + by) || terrain.get(bx, by) === TERRAIN_MASK_WALL;
        return aBlocked && bBlocked;
    };
    const hub = ctx.bunkerHub;
    // The hub tile's neighbors are structures, so seeding only the hub never
    // steps onto the road ring. Seed that ring. One tile further only when
    // the ring itself is wall, so a rampart on the ring cannot seed the
    // outside of the seal.
    let seeded = 0;
    for (let dx = -2; dx <= 2; dx++) {
        for (let dy = -2; dy <= 2; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) > 2) continue;
            if (trySeed(hub.x + dx, hub.y + dy)) seeded++;
        }
    }
    if (!seeded) {
        for (let dx = -3; dx <= 3; dx++) {
            for (let dy = -3; dy <= 3; dy++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== 3) continue;
                trySeed(hub.x + dx, hub.y + dy);
            }
        }
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let i = 0; i < LAB_OCTALS.length; i++) {
            const dx = LAB_OCTALS[i][0];
            const dy = LAB_OCTALS[i][1];
            if (dx && dy && diagonalClosed(x, y, dx, dy)) continue;
            trySeed(x + dx, y + dy);
        }
    }
    return reached;
}

/**
 * Each placeable lab tile needs a hub-reachable stand. Default PathFinder
 * ignores structures, so a stamp behind the extension blob looked connected.
 */
function labStampReachableFromHub(ctx, cx, cy) {
    const extraBlocked = new Set();
    for (let i = 0; i < labTemplate.length; i++) {
        extraBlocked.add((cx + labTemplate[i].x) + ',' + (cy + labTemplate[i].y));
    }
    const reached = floodLabWalk(ctx, extraBlocked);
    const perims = ctx.labPerimeter;
    let sawValid = false;
    for (let i = 0; i < labTemplate.length; i++) {
        if (!isLabTileValid(ctx, cx, cy, i)) continue;
        sawValid = true;
        const perim = perims[i];
        let ok = false;
        for (let p = 0; p < perim.length; p++) {
            if (reached.has((cx + perim[p].x) + ',' + (cy + perim[p].y))) {
                ok = true;
                break;
            }
        }
        if (!ok) return false;
    }
    if (!sawValid) return false;
    return labStampPreservesAccess(ctx, extraBlocked, reached);
}

function pathToLabHubOk(ctx, candidate) {
    return labStampReachableFromHub(ctx, candidate.x, candidate.y);
}

function pickLabHubCandidate(ctx, candidates, preferExtraLabs) {
    if (!candidates.length) return {chosen: null, walkable: false};
    if (preferExtraLabs) {
        candidates.sort((a, b) => (b.extraCount - a.extraCount) || (a.score - b.score));
    } else {
        candidates.sort((a, b) => a.score - b.score);
    }
    const probe = Math.min(candidates.length, 8);
    for (let i = 0; i < probe; i++) {
        const c = candidates[i];
        if (pathToLabHubOk(ctx, c)) return {chosen: c, walkable: true};
    }
    return {chosen: null, walkable: false};
}

/**
 * Walk Chebyshev rings from the bunker hub so a valid stamp far from the core
 * is still found. Prefers a walkable hub over a closer disconnected pocket.
 * Cheap occupancy (no per-tile checkForImpassible) so the full room finishes.
 */
function searchLabHubByRing(ctx, minProduction) {
    const hubX = ctx.bunkerHub.x;
    const hubY = ctx.bunkerHub.y;
    const maxRange = Math.max(
        Math.max(hubX - ctx.xMin, ctx.xMax - hubX),
        Math.max(hubY - ctx.yMin, ctx.yMax - hubY)
    );
    for (let r = 0; r <= maxRange; r++) {
        if (labSearchCpuExceeded()) {
            return {chosen: null, incomplete: true};
        }
        const ring = [];
        forEachChebyshevRing(hubX, hubY, r, ctx.xMin, ctx.xMax, ctx.yMin, ctx.yMax, function (cx, cy) {
            if (minProduction) {
                const extraCount = labStampMinValid(ctx, cx, cy);
                if (extraCount < 0) return;
                ring.push({x: cx, y: cy, score: r, extraCount});
            } else if (labStampFullValid(ctx, cx, cy)) {
                ring.push({x: cx, y: cy, score: r});
            }
        });
        if (!ring.length) continue;
        const pick = pickLabHubCandidate(ctx, ring, !!minProduction);
        if (pick.walkable && pick.chosen) {
            return {chosen: pick.chosen, incomplete: false};
        }
    }
    return {chosen: null, incomplete: false};
}

function isLabTemplateTileOpen(room, x, y) {
    const resolved = resolveLabHub(room);
    const hub = resolved && resolved.hub;
    if (!hub) return false;
    const planned = labPlacementTiles(room, hub);
    let onTemplate = false;
    for (let i = 0; i < planned.length; i++) {
        if (planned[i].x === x && planned[i].y === y) {
            onTemplate = true;
            break;
        }
    }
    if (!onTemplate) return false;
    const terrain = Game.map.getRoomTerrain(room.name);
    if (terrain.get(x, y) & TERRAIN_MASK_WALL) return false;
    if (room.controller && room.controller.pos) {
        const c = room.controller.pos;
        if (Math.max(Math.abs(x - c.x), Math.abs(y - c.y)) <= 3) return false;
    }
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos || s.pos.x !== x || s.pos.y !== y) continue;
            if (s.structureType === STRUCTURE_RAMPART) continue;
            if (s.structureType === STRUCTURE_LAB) continue;
            if (s.structureType === STRUCTURE_ROAD) continue;
            return false;
        }
    }
    return true;
}

function commitFoundLabHub(room, chosen, partial) {
    commitLabHub(room, chosen, partial);
    if (typeof log !== 'undefined' && log.a) {
        if (partial) {
            const extra = chosen.extraCount ? ', ' + chosen.extraCount + ' extra slot(s)' : '';
            log.a('Lab hub (partial) placed at (' + chosen.x + ',' + chosen.y + ') for ' + room.name
                + ', range ' + chosen.score + ' from bunker hub' + extra);
        } else {
            log.a('Lab hub (full) placed at (' + chosen.x + ',' + chosen.y + ') for ' + room.name
                + ', range ' + chosen.score + ' from bunker hub');
        }
    }
    return true;
}

function labTilesOf(cache, hub) {
    if (cache && cache.tiles && cache.tiles.length && hub
        && cache.x === hub.x && cache.y === hub.y) {
        const out = [];
        for (let i = 0; i < cache.tiles.length; i++) {
            const n = cache.tiles[i] | 0;
            out.push({x: n % 50, y: (n / 50) | 0});
        }
        return out;
    }
    if (!hub) return [];
    const out = [];
    for (let i = 0; i < labTemplate.length; i++) {
        out.push({x: hub.x + labTemplate[i].x, y: hub.y + labTemplate[i].y});
    }
    return out;
}

function labPlacementTiles(room, hub) {
    const cache = room && room.memory && room.memory.labClusterCache;
    return labTilesOf(cache, hub);
}

function repairLabTiles(room, hub) {
    const tiles = labPlacementTiles(room, hub);
    if (tiles.length < 2) return null;
    const core = resolveHub(room);
    if (!core) return null;
    const built = buildLabPlaceMask(room, core);
    const ax = tiles[0].x;
    const ay = tiles[0].y;
    const bx = tiles[1].x;
    const by = tiles[1].y;
    if (!labTilePlaceable(built, ax, ay) || !labTilePlaceable(built, bx, by)) return null;
    const kept = [{x: ax, y: ay}, {x: bx, y: by}];
    for (let i = 2; i < tiles.length; i++) {
        if (labTilePlaceable(built, tiles[i].x, tiles[i].y)) kept.push(tiles[i]);
    }
    if (kept.length === tiles.length) return kept;
    const more = labPickExtras(built, ax, ay, bx, by, core);
    return more;
}

function labClusterStillOpen(room, hub) {
    const tiles = labPlacementTiles(room, hub);
    if (tiles.length < labTemplate.length) return false;
    const roads = new Set();
    const packed = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads && room.memory.plan.layers.roads.packed;
    if (packed) {
        for (let i = 0; i < packed.length; i++) roads.add(packed[i] | 0);
    }
    const terrain = Game.map.getRoomTerrain(room.name);
    const lists = [room.structures, room.constructionSites];
    for (let t = 0; t < tiles.length; t++) {
        const x = tiles[t].x;
        const y = tiles[t].y;
        if (x < 1 || x > 48 || y < 1 || y > 48) return false;
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) return false;
        // A road on a chosen lab tile is the one placeLabs clears.
        for (let L = 0; L < lists.length; L++) {
            const list = lists[L] || [];
            for (let i = 0; i < list.length; i++) {
                const s = list[i];
                if (!s || !s.pos || s.pos.x !== x || s.pos.y !== y) continue;
                const kind = s.structureType;
                if (kind === STRUCTURE_LAB || kind === STRUCTURE_RAMPART || kind === STRUCTURE_ROAD) continue;
                if (kind === STRUCTURE_EXTENSION || kind === STRUCTURE_WALL) continue;
                return false;
            }
        }
    }
    return true;
}

function eachLabObject(room, fn) {
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos || s.structureType !== STRUCTURE_LAB) continue;
            fn(s, L === 1);
        }
    }
}

function destroyLabsNotIn(room, tiles) {
    if (!room || isPlannerShadow(room)) return 0;
    const keep = new Set();
    for (let i = 0; i < tiles.length; i++) keep.add(tiles[i].x + ',' + tiles[i].y);
    let n = 0;
    eachLabObject(room, function (s) {
        if (keep.has(s.pos.x + ',' + s.pos.y)) return;
        try {
            if (!require('planRoads').mayRemoveBuilt(room, s, 'lab-not-in-plan')) return;
            if (typeof s.destroy === 'function' && s.destroy() === OK) n++;
            else if (typeof s.remove === 'function' && s.remove() === OK) n++;
        } catch (e) { /* ignore */
        }
    });
    if (n) invalidateRoomConstructionSiteCache(room);
    return n;
}

function abandonLabCluster(room) {
    if (!room || !room.memory) return;
    const cache = room.memory.labClusterCache || {};
    const hub = resolveLabHub(room).hub;
    const tiles = labTilesOf(cache, hub);
    if (hub) removeLabSitesOnHub(room, hub);
    destroyLabsNotIn(room, []);
    clearLabHubAnchor(room);
    const skip = Array.isArray(cache.skip) ? cache.skip.slice() : [];
    // Retry this anchor. The stamp tile that just became a road can be
    // replaced by another range-2 tile on the next pass.
    const cursor = cache.cursor ? Math.max(0, cache.cursor - 1) : 0;
    room.memory.labClusterCache = {
        key: cache.key || labPlanKey(room),
        cursor: cursor,
        skip: skip.slice(-24),
    };
    room._labJob = null;
    room._labMaskKey = null;
}

function reserveCoreCorridor(room) {
    if (!room || !room.memory) return null;
    const hub = resolveHub(room);
    if (!hub) return null;
    if (room._coreReserve) return room._coreReserve;
    if (room.memory.coreCorridor && room.memory.coreCorridor.length) {
        const restore = new Uint8Array(2500);
        const packed = room.memory.coreCorridor;
        for (let i = 0; i < packed.length; i++) restore[packed[i] | 0] = 1;
        room._coreReserve = restore;
        return restore;
    }
    const key = labPlanKey(room);
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = new Uint8Array(2500);
    const road = new Uint8Array(2500);
    const obstacle = {
        spawn: 1, extension: 1, tower: 1, lab: 1, link: 1, storage: 1, terminal: 1,
        factory: 1, observer: 1, powerSpawn: 1, nuker: 1, constructedWall: 1,
    };
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos) continue;
            const ixy = s.pos.y * 50 + s.pos.x;
            if (s.structureType === STRUCTURE_ROAD) road[ixy] = 1;
            else if (obstacle[s.structureType]) blocked[ixy] = 1;
        }
    }
    const walk = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        const i = y * 50 + x;
        if (blocked[i]) return false;
        if ((terrain.get(x, y) & TERRAIN_MASK_WALL) && !road[i]) return false;
        return true;
    };
    let sx = hub.x;
    let sy = hub.y;
    let found = false;
    for (let dy = -1; dy <= 1 && !found; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (!walk(hub.x + dx, hub.y + dy)) continue;
            sx = hub.x + dx;
            sy = hub.y + dy;
            found = true;
            break;
        }
    }
    const parent = new Int32Array(2500);
    parent.fill(-1);
    parent[sy * 50 + sx] = sy * 50 + sx;
    const q = [sx, sy];
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (!walk(nx, ny)) continue;
                const ni = ny * 50 + nx;
                if (parent[ni] !== -1) continue;
                parent[ni] = y * 50 + x;
                q.push(nx, ny);
            }
        }
    }
    const goals = [];
    const sources = room.sources || [];
    for (let s = 0; s < sources.length; s++) {
        const p = sources[s] && sources[s].pos;
        if (p) goals.push(p);
    }
    if (room.controller && room.controller.pos) goals.push(room.controller.pos);
    const seenEdge = new Uint8Array(2500);
    const edge = [];
    const pushEdge = (x, y) => {
        if (!walk(x, y) || seenEdge[y * 50 + x]) return;
        edge.push(y * 50 + x);
        seenEdge[y * 50 + x] = 1;
    };
    for (let x = 0; x < 50; x++) pushEdge(x, 0);
    for (let x = 0; x < 50; x++) pushEdge(x, 49);
    for (let y = 1; y < 49; y++) pushEdge(0, y);
    for (let y = 1; y < 49; y++) pushEdge(49, y);
    let seg = [];
    const flush = () => {
        if (!seg.length) return;
        let best = seg[0];
        let bestD = 99;
        for (let i = 0; i < seg.length; i++) {
            const x = seg[i] % 50;
            const y = (seg[i] / 50) | 0;
            const d = Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y));
            if (d < bestD) { bestD = d; best = seg[i]; }
        }
        goals.push({x: best % 50, y: (best / 50) | 0});
        seg = [];
    };
    for (let i = 0; i < edge.length; i++) {
        if (i && Math.max(Math.abs((edge[i] % 50) - (edge[i - 1] % 50)), Math.abs(((edge[i] / 50) | 0) - ((edge[i - 1] / 50) | 0))) > 1) flush();
        seg.push(edge[i]);
    }
    flush();
    const reserve = new Uint8Array(2500);
    const paint = (idx) => {
        const x = idx % 50;
        const y = (idx / 50) | 0;
        if (Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)) <= 1) return;
        // The road itself only. A margin made the road net detour and grew the seal.
        reserve[idx] = 1;
    };
    for (let g = 0; g < goals.length; g++) {
        let best = -1;
        let bestD = 99;
        const gx = goals[g].x;
        const gy = goals[g].y;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const nx = gx + dx;
                const ny = gy + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                if (parent[ny * 50 + nx] === -1) continue;
                const d = Math.max(Math.abs(dx), Math.abs(dy));
                if (d < bestD) { bestD = d; best = ny * 50 + nx; }
            }
        }
        if (best < 0) continue;
        let cur = best;
        let guard = 0;
        while (cur >= 0 && guard++ < 2500) {
            paint(cur);
            const prev = parent[cur];
            if (prev === cur || prev < 0) break;
            cur = prev;
        }
    }
    const packed = [];
    for (let i = 0; i < 2500; i++) if (reserve[i]) packed.push(i);
    room._coreReserve = reserve;
    room.memory.coreCorridor = packed;
    room.memory.coreCorridorKey = key;
    return reserve;
}

function labChokeKeys(room, skipLabs) {
    const terrain = Game.map.getRoomTerrain(room.name);
    const tileObjs = new Map();
    const push = (o) => {
        if (!o || !o.pos) return;
        if (skipLabs && o.structureType === STRUCTURE_LAB) return;
        const k = (o.pos.y << 8) | o.pos.x;
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push({type: o.structureType, structureType: o.structureType});
    };
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) push(structs[i]);
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) push(sites[i]);
    const hub = resolveHub(room);
    if (!hub) return new Set();
    const walk = (x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49) return false;
        const list = tileObjs.get((y << 8) | x) || [];
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) return list.some((o) => o.type === STRUCTURE_ROAD);
        for (let i = 0; i < list.length; i++) {
            const t = list[i].type;
            if (t === 'spawn' || t === 'extension' || t === 'tower' || t === 'lab' || t === 'link'
                || t === 'storage' || t === 'terminal' || t === 'factory' || t === 'observer'
                || t === 'powerSpawn' || t === 'nuker' || t === 'constructedWall' || t === 'wall') return false;
        }
        return true;
    };
    let sx = hub.x;
    let sy = hub.y;
    let found = false;
    for (let dy = -1; dy <= 1 && !found; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (!walk(hub.x + dx, hub.y + dy)) continue;
            sx = hub.x + dx;
            sy = hub.y + dy;
            found = true;
            break;
        }
    }
    const goals = [];
    const sources = room.sources || [];
    for (let s = 0; s < sources.length; s++) {
        const p = sources[s] && sources[s].pos;
        if (p) goals.push(p);
    }
    if (room.controller && room.controller.pos) goals.push(room.controller.pos);
    const chokes = new Set();
    const pathTo = (goal, cut) => {
        const seen = new Uint8Array(2500);
        const parent = new Int32Array(2500);
        parent.fill(-1);
        const si = sy * 50 + sx;
        parent[si] = si;
        seen[si] = 1;
        const q = [sx, sy];
        let qi = 0;
        let hit = -1;
        while (qi < q.length && hit < 0) {
            const x = q[qi++];
            const y = q[qi++];
            if (Math.max(Math.abs(x - goal.x), Math.abs(y - goal.y)) <= 1) { hit = y * 50 + x; break; }
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const nx = x + dx;
                    const ny = y + dy;
                    if (cut && nx === cut.x && ny === cut.y) continue;
                    if (!walk(nx, ny)) continue;
                    const ni = ny * 50 + nx;
                    if (seen[ni]) continue;
                    seen[ni] = 1;
                    parent[ni] = y * 50 + x;
                    q.push(nx, ny);
                }
            }
        }
        if (hit < 0) return null;
        const path = [];
        let cur = hit;
        let guard = 0;
        while (cur >= 0 && guard++ < 2500) {
            path.push(cur);
            const prev = parent[cur];
            if (prev === cur || prev < 0) break;
            cur = prev;
        }
        path.reverse();
        return path;
    };
    for (let g = 0; g < goals.length; g++) {
        const path = pathTo(goals[g], null);
        if (!path || path.length < 3) continue;
        for (let i = 1; i < path.length - 1; i++) {
            const x = path[i] % 50;
            const y = (path[i] / 50) | 0;
            const alt = pathTo(goals[g], {x: x, y: y});
            if (!alt) chokes.add(x + ',' + y);
        }
    }
    return chokes;
}

function labRetryIfChoke(room) {
    const cache = room.memory && room.memory.labClusterCache;
    if (!cache || cache.x == null || !cache.tiles || !cache.tiles.length) return false;
    if (cache.trafficChecked || Game.time < 240) return false;
    if (cache.phase === 'stamp') return false;
    const placedLabs = (room.labs || []).length + (room.constructionSites || []).filter(function (s) {
        return s && s.structureType === STRUCTURE_LAB;
    }).length;
    if (placedLabs < 8) return false;
    cache.trafficChecked = 1;
    const withLabs = labChokeKeys(room, false);
    if (!withLabs.size) return false;
    const freed = labChokeKeys(room, true);
    const added = [];
    withLabs.forEach(function (k) {
        if (!freed.has(k)) added.push(k);
    });
    if (!added.length) return false;
    labDbgAdd(room, 'choke');
    if (typeof console !== 'undefined' && console.log) {
        console.log('[lab] ' + room.name + ' implicated ' + added.join(' '));
    }
    const retries = (cache.retries || 0) + 1;
    destroyLabsNotIn(room, []);
    clearLabHubAnchor(room);
    if (retries > 6) {
        const d = room.memory && room.memory.labDbg;
        if (d && typeof console !== 'undefined' && console.log) {
            console.log('[lab] ' + room.name + ' exhausted'
                + ' short=' + (d.short || 0) + ' noStand=' + (d.noStand || 0)
                + ' choke=' + (d.choke || 0) + ' ok=' + (d.ok || 0));
        }
        room.memory.labClusterCache = {key: cache.key, none: 1, phase: 'direct'};
        room.memory.labHubSearchFailed = Game.time + LAB_HUB_SEARCH_COOLDOWN;
        return true;
    }
    const next = {key: cache.key, retries: retries, phase: cache.resumePhase || 'direct'};
    if (next.phase === 'stamp') next.cursor = cache.resumeCursor || 0;
    else next.at = cache.resumeAt || 0;
    room.memory.labClusterCache = next;
    room._labJob = null;
    room._labPairs = null;
    return true;
}

function tileHasFixedStructure(room, x, y) {
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos || s.pos.x !== x || s.pos.y !== y) continue;
            const t = s.structureType || s.type;
            if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_LAB) continue;
            return true;
        }
    }
    return false;
}

function seedBuiltLabCluster(room) {
    const list = room.labs || [];
    const labs = [];
    for (let i = 0; i < list.length; i++) {
        const lab = list[i];
        if (!lab || !lab.pos) continue;
        labs.push({x: lab.pos.x | 0, y: lab.pos.y | 0});
    }
    if (labs.length < 3) return false;
    const cache = room.memory && room.memory.labClusterCache;
    // A cluster this planner already accepted keeps its tiles. Rebuilding from
    // the labs that happen to be finished swaps in a tile that boxes one in.
    if (cache && cache.accepted) return !!cache.built;
    if (cache && cache.built && cache.tiles && cache.tiles.length >= labs.length) return true;
    let bestA = 0;
    let bestB = 1;
    let bestN = -1;
    for (let a = 0; a < labs.length; a++) {
        for (let b = a + 1; b < labs.length; b++) {
            const sep = Math.max(Math.abs(labs[a].x - labs[b].x), Math.abs(labs[a].y - labs[b].y));
            if (sep < 1 || sep > 2) continue;
            let n = 0;
            for (let k = 0; k < labs.length; k++) {
                const da = Math.max(Math.abs(labs[k].x - labs[a].x), Math.abs(labs[k].y - labs[a].y));
                const db = Math.max(Math.abs(labs[k].x - labs[b].x), Math.abs(labs[k].y - labs[b].y));
                if (da <= 2 && db <= 2) n++;
            }
            if (n > bestN) {
                bestN = n;
                bestA = a;
                bestB = b;
            }
        }
    }
    if (bestN < 0) {
        bestA = 0;
        bestB = 0;
    }
    const ax = labs[bestA].x;
    const ay = labs[bestA].y;
    const bx = labs[bestB].x;
    const by = labs[bestB].y;
    const have = new Set();
    const tiles = [];
    for (let i = 0; i < labs.length; i++) {
        const key = labs[i].x + labs[i].y * 50;
        if (have.has(key)) continue;
        have.add(key);
        tiles.push(labs[i]);
    }
    if (tiles.length < 10 && bestN >= 0) {
        const terrain = Game.map.getRoomTerrain(room.name);
        const reserved = new Set();
        const plannedTowers = resolveTowerHubs(room) || [];
        for (let i = 0; i < plannedTowers.length; i++) {
            const t = plannedTowers[i];
            if (t) reserved.add(t.x + ',' + t.y);
        }
        const builtTowers = room.towers || [];
        for (let i = 0; i < builtTowers.length; i++) {
            const t = builtTowers[i];
            if (t && t.pos) reserved.add(t.pos.x + ',' + t.pos.y);
        }
        const extra = [];
        const minX = Math.max(1, Math.min(ax, bx) - 2);
        const maxX = Math.min(48, Math.max(ax, bx) + 2);
        const minY = Math.max(1, Math.min(ay, by) - 2);
        const maxY = Math.min(48, Math.max(ay, by) + 2);
        for (let y = minY; y <= maxY; y++) {
            for (let x = minX; x <= maxX; x++) {
                if (Math.max(Math.abs(x - ax), Math.abs(y - ay)) > 2) continue;
                if (Math.max(Math.abs(x - bx), Math.abs(y - by)) > 2) continue;
                if (have.has(x + y * 50)) continue;
                if (reserved.has(x + ',' + y)) continue;
                if (terrain.get(x, y) & TERRAIN_MASK_WALL) continue;
                if (tileHasFixedStructure(room, x, y)) continue;
                extra.push({x: x, y: y});
            }
        }
        extra.sort(function (p, q) {
            const dp = Math.max(Math.abs(p.x - bx), Math.abs(p.y - by));
            const dq = Math.max(Math.abs(q.x - bx), Math.abs(q.y - by));
            if (dp !== dq) return dp - dq;
            if (p.y !== q.y) return p.y - q.y;
            return p.x - q.x;
        });
        for (let i = 0; i < extra.length && tiles.length < 10; i++) tiles.push(extra[i]);
    }
    const packed = [];
    for (let i = 0; i < tiles.length; i++) packed.push(tiles[i].x + tiles[i].y * 50);
    if (!room.memory) room.memory = {};
    room.memory.labClusterCache = {
        key: labPlanKey(room),
        x: bx,
        y: by,
        tiles: packed,
        built: 1,
        accepted: 1,
        pending: 0,
        partial: tiles.length < 10 ? 1 : 0,
        phase: 'direct',
    };
    commitFoundLabHub(room, {x: bx, y: by}, tiles.length < 10);
    return true;
}

function findLabHub(room) {
    if (!room.memory) room.memory = {};
    // A cluster that is already built is the plan. Do not score it away.
    if (seedBuiltLabCluster(room)) return true;
    if (room.memory.labClusterCache && room.memory.labClusterCache.pending) {
        if (!labTrialStep(room)) return false;
    }
    if (resolveLabHub(room).hub) return true;
    const hub = resolveHub(room);
    if (!hub) return false;

    const key = labPlanKey(room);
    const cache = room.memory.labClusterCache;
    // An early miss is not final: the road plan is still moving, and a later
    // pass has to be allowed to find the cluster the settled plan can hold.
    if (cache && cache.none && cache.key === key) return false;
    if (cache && cache.wait && cache.key === key && Game.time < 260) return false;
    // Towers are seated before labs. Searching while a tower is still a site
    // lets the lab stamp steal the tile and the tower plan moves.
    const towerHubs = resolveTowerHubs(room) || [];
    const builtTowers = (room.towers || []).length;
    if (!towerHubs.length) {
        if (Game.time < 40) return false;
    } else if (builtTowers < towerHubs.length) return false;
    if (cache && cache.accepted && cache.x != null) {
        return commitFoundLabHub(room, cache, !!cache.partial);
    }

    // A finished 10 can be recovered. Nine labs are a stalled stamp, not a hub.
    if ((room.labs || []).length >= 10 && recoverLabHubFromLabs(room)) return true;
    if (room._labScanTick === Game.time) return false;

    const roadLayer = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads;
    if (roadLayer && (!roadLayer.packed || !roadLayer.packed.length)) return false;
    if (Game.time < 12) return false;
    let sealReady = true;
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name) || [];
        sealReady = spots.length > 0;
    } catch (e) {
        sealReady = false;
    }
    // The haul plan and the seal settle first. Searching from tick 40 paid
    // the lab budget on every heavy road tick in gen-controller-against-wall.
    if (Game.time < 220) return false;
    labSearchBegin();
    const started = 0;
    room._labScanTick = Game.time;
    reserveCoreCorridor(room);
    const direct = cache && cache.phase === 'direct';
    if (!direct && room._labMaskKey !== key) {
        room._labJob = null;
        room._labDbg = null;
        room._labFree = null;
        room._labPairs = null;
        room._labBuilt = buildLabPlaceMask(room, hub);
        room._labMaskKey = key;
    } else if (!room._labBuilt) {
        room._labBuilt = buildLabPlaceMask(room, hub);
        room._labMaskKey = key;
    }
    const same = cache && (cache.key === key || direct);
    const phase = direct ? 'direct' : 'stamp';
    if (labSearchOver(started)) {
        if (phase === 'stamp') {
            room.memory.labClusterCache = {key: key, phase: 'stamp', cursor: same && cache.cursor ? cache.cursor : 0};
        } else {
            room.memory.labClusterCache = {
                key: key, phase: 'direct',
                at: same && cache.at != null ? cache.at : 0,
                retries: cache && cache.retries || 0,
            };
        }
        return false;
    }
    let scanned;
    if (phase === 'stamp') {
        const cursor = cache && cache.cursor ? cache.cursor : 0;
        scanned = stepLabStamp(room, hub, started, cursor);
        if (scanned.waiting) return false;
        if (scanned.more) {
            const ticks = (cache && cache.stampTicks || 0) + 1;
            if (ticks < 6) {
                room.memory.labClusterCache = {key: key, phase: 'stamp', cursor: scanned.cursor, stampTicks: ticks};
                return false;
            }
            room._labJob = null;
            scanned = stepLabScan(room, hub, started, {at: 0});
        }
        if (!scanned.chosen) {
            room._labJob = null;
            scanned = stepLabScan(room, hub, started, {at: 0});
        }
    } else {
        scanned = stepLabScan(room, hub, started, {
            at: same && cache.at != null ? cache.at : 0,
        });
    }
    if (!scanned || scanned.waiting) return false;
    if (scanned.more) {
        room.memory.labClusterCache = {
            key: key, phase: 'direct', at: scanned.cursor.at,
            retries: cache && cache.retries || 0,
        };
        return false;
    }
    if (!scanned.chosen) {
        labDbgFlush(room);
        const d = room.memory && room.memory.labDbg;
        if (d && typeof console !== 'undefined' && console.log) {
            console.log('[lab] ' + room.name + ' exhausted'
                + ' short=' + (d.short || 0) + ' noStand=' + (d.noStand || 0)
                + ' choke=' + (d.choke || 0) + ' ok=' + (d.ok || 0));
        }
        room._labJob = null;
        if (Game.time < 260) {
            room.memory.labClusterCache = {key: key, phase: 'direct', wait: 1};
            return false;
        }
        room.memory.labClusterCache = {key: key, none: 1, phase: 'direct'};
        // Same cooldown dev uses when no cluster fits, so the checker still
        // jumps to the lab retry instead of ending the run early.
        room.memory.labHubSearchFailed = Game.time + LAB_HUB_SEARCH_COOLDOWN;
        return false;
    }
    const chosen = scanned.chosen;
    labDbgFlush(room);
    const attempts = (room.memory.labAttempts || 0) + 1;
    room.memory.labAttempts = attempts;
    if (attempts > 3) {
        const why = room.memory.labDrop || [];
        console.log('[lab] ' + room.name + ' none ' + (why.join('; ') || 'attempts'));
        room.memory.labClusterCache = {key: key, none: 1, phase: 'direct'};
        room.memory.labHubSearchFailed = Game.time + LAB_HUB_SEARCH_COOLDOWN;
        room._labJob = null;
        return false;
    }
    const packed = [];
    for (let i = 0; i < chosen.tiles.length; i++) {
        packed.push(chosen.tiles[i].x + chosen.tiles[i].y * 50);
    }
    const useStamp = chosen.nextAt == null && phase === 'stamp' && !chosen.base;
    room.memory.labClusterCache = {
        key: key,
        x: chosen.x,
        y: chosen.y,
        rot: chosen.rot || 0,
        tiles: packed,
        partial: false,
        score: chosen.score,
        base: chosen.base ? 1 : 0,
        phase: useStamp ? 'stamp' : 'direct',
        resumePhase: chosen.nextAt != null ? 'direct' : 'stamp',
        resumeAt: chosen.nextAt != null ? chosen.nextAt : 0,
        resumeCursor: chosen.nextAt != null ? 0 : (scanned.cursor || 0),
        pending: 1,
        checkAt: 0,
        attempts: attempts,
    };
    room._labJob = null;
    return false;
}

function rampartBaseLabs(room) {
    const cache = room.memory && room.memory.labClusterCache;
    if (!cache || !cache.base || !cache.tiles || isPlannerShadow(room)) return 0;
    let n = 0;
    for (let i = 0; i < cache.tiles.length; i++) {
        const t = cache.tiles[i] | 0;
        const pos = new RoomPosition(t % 50, (t / 50) | 0, room.name);
        try {
            const res = siteBudget.tryPlace(room, 'ramparts', pos, STRUCTURE_RAMPART);
            if (res && res.ok) n++;
        } catch (e) { /* rampart follows the lab */
        }
    }
    return n;
}

function labCheckerApi() {
    if (labCheckerApi.v !== undefined) return labCheckerApi.v;
    try {
        labCheckerApi.v = require('checker.bundle');
    } catch (e) {
        console.log('[lab] checker ' + (e && e.message));
        labCheckerApi.v = null;
    }
    return labCheckerApi.v;
}

function labAccessPacked(room, hub, tileNums) {
    const roads = new Set();
    const plan = room.memory && room.memory.plan;
    const packed = plan && plan.layers && plan.layers.roads && plan.layers.roads.packed;
    if (packed) {
        for (let i = 0; i < packed.length; i++) roads.add(packed[i] | 0);
    }
    const labs = new Set();
    for (let i = 0; i < tileNums.length; i++) labs.add(tileNums[i] | 0);
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = new Set();
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos) continue;
            const t = s.structureType;
            if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_LAB) continue;
            blocked.add(s.pos.y * 50 + s.pos.x);
        }
    }
    const plannedTowers = resolveTowerHubs(room) || [];
    for (let i = 0; i < plannedTowers.length; i++) {
        const t = plannedTowers[i];
        if (t) blocked.add(t.y * 50 + t.x);
    }
    const builtTowers = room.towers || [];
    for (let i = 0; i < builtTowers.length; i++) {
        const t = builtTowers[i];
        if (t && t.pos) blocked.add(t.pos.y * 50 + t.pos.x);
    }
    const walk = (i) => {
        if (i < 0 || i >= 2500 || labs.has(i) || blocked.has(i)) return false;
        const x = i % 50;
        const y = (i / 50) | 0;
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) return roads.has(i);
        return true;
    };
    const starts = [];
    for (let i = 0; i < tileNums.length; i++) {
        const t = tileNums[i] | 0;
        const x = t % 50;
        const y = (t / 50) | 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const ni = ny * 50 + nx;
                if (walk(ni)) starts.push(ni);
            }
        }
    }
    if (!starts.length) return [];
    const parent = new Int32Array(2500);
    parent.fill(-1);
    const q = [];
    for (let i = 0; i < starts.length; i++) {
        parent[starts[i]] = starts[i];
        q.push(starts[i]);
    }
    let qi = 0;
    let goal = -1;
    while (qi < q.length && goal < 0) {
        const cur = q[qi++];
        if (roads.has(cur) && (!room._labParent || room._labParent[cur] !== -1)) { goal = cur; break; }
        const x = cur % 50;
        const y = (cur / 50) | 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const ni = ny * 50 + nx;
                if (parent[ni] !== -1 || !walk(ni)) continue;
                parent[ni] = cur;
                q.push(ni);
            }
        }
    }
    if (goal < 0) return [];
    const path = [];
    let cur = goal;
    let guard = 0;
    while (guard++ < 80) {
        if (!roads.has(cur)) path.push(cur);
        const prev = parent[cur];
        if (prev === cur || prev < 0) break;
        cur = prev;
    }
    return path;
}

function labWriteAccess(room, access) {
    if (!access || !access.length || !room.memory || !room.memory.plan) return;
    const layer = room.memory.plan.layers && room.memory.plan.layers.roads;
    if (!layer) return;
    const have = new Set();
    const next = [];
    const cur = layer.packed || [];
    for (let i = 0; i < cur.length; i++) {
        const n = cur[i] | 0;
        if (have.has(n)) continue;
        have.add(n);
        next.push(n);
    }
    for (let i = 0; i < access.length; i++) {
        const n = access[i] | 0;
        if (have.has(n)) continue;
        have.add(n);
        next.push(n);
    }
    next.sort(function (a, b) { return a - b; });
    layer.packed = next;
}

function labTrialPack(room, hub, tiles, access, withLabs) {
    const graph = labPlanGraph(room, hub);
    const objects = graph.objects.slice();
    if (withLabs) {
        for (let i = 0; i < tiles.length; i++) objects.push({type: 'lab', x: tiles[i].x, y: tiles[i].y});
        for (let i = 0; i < access.length; i++) objects.push({type: 'road', x: access[i].x, y: access[i].y});
    }
    return {layout: graph.layout, objects: objects, plan: graph.plan};
}

function labTrialFails(api, name, pack) {
    let result;
    if (name === 'path') result = api.checkPathability(pack.layout, pack.objects, pack.plan);
    else if (name === 'traffic') result = api.checkTraffic(pack.layout, pack.objects, pack.plan);
    else if (name === 'walls') result = api.checkSeal(pack.layout, pack.objects, pack.plan);
    else result = api.checkBuildOrder(pack.layout, pack.objects, pack.plan);
    return (result && result.failures) ? result.failures.length : 0;
}

function labLivePack(room, hub) {
    const terrainSrc = Game.map.getRoomTerrain(room.name);
    const terrain = new Array(2500);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) terrain[y * 50 + x] = terrainSrc.get(x, y) & 3;
    }
    const objects = [];
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos) continue;
            objects.push({
                type: s.structureType || s.type,
                structureType: s.structureType,
                x: s.pos.x,
                y: s.pos.y,
            });
        }
    }
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const p = sources[i] && sources[i].pos;
        if (p) objects.push({type: 'source', x: p.x, y: p.y});
    }
    if (room.controller && room.controller.pos) {
        objects.push({type: 'controller', x: room.controller.pos.x, y: room.controller.pos.y});
    }
    if (room.mineral && room.mineral.pos) {
        objects.push({type: 'mineral', x: room.mineral.pos.x, y: room.mineral.pos.y});
    }
    const layout = {
        terrain: terrain,
        sources: sources.filter(function (s) { return s && s.pos; }).map(function (s) {
            return {x: s.pos.x, y: s.pos.y};
        }),
        controller: room.controller && room.controller.pos
            ? {x: room.controller.pos.x, y: room.controller.pos.y} : null,
        mineral: room.mineral && room.mineral.pos
            ? {x: room.mineral.pos.x, y: room.mineral.pos.y} : null,
    };
    return {layout: layout, objects: objects, plan: {anchors: {hub: {x: hub.x, y: hub.y}}}};
}

function labStripAttempt(objects, tileNums, snapRoads) {
    const labs = new Set();
    for (let i = 0; i < tileNums.length; i++) labs.add(tileNums[i] | 0);
    const keep = new Set();
    for (let i = 0; i < (snapRoads || []).length; i++) keep.add(snapRoads[i] | 0);
    const out = [];
    const haveRoad = new Set();
    for (let i = 0; i < objects.length; i++) {
        const o = objects[i];
        const idx = o.y * 50 + o.x;
        if (o.type === 'lab' && labs.has(idx)) continue;
        if (o.type === 'road' && !keep.has(idx)) continue;
        if (o.type === 'road') haveRoad.add(idx);
        out.push(o);
    }
    keep.forEach(function (idx) {
        if (haveRoad.has(idx)) return;
        out.push({type: 'road', x: idx % 50, y: (idx / 50) | 0});
    });
    return out;
}

function labRollbackAttempt(room, cache) {
    destroyLabsNotIn(room, []);
    const keep = new Set();
    const snap = room.memory && room.memory.labRoadSnap;
    for (let i = 0; i < (snap || []).length; i++) keep.add(snap[i] | 0);
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos || s.structureType !== STRUCTURE_ROAD) continue;
            if (keep.has(s.pos.y * 50 + s.pos.x)) continue;
            try {
                if (!require('planRoads').mayRemoveBuilt(room, s, 'lab-rollback')) continue;
                if (typeof s.destroy === 'function') s.destroy();
            } catch (e) { /* rolled back */ }
        }
    }
    const layer = room.memory && room.memory.plan && room.memory.plan.layers && room.memory.plan.layers.roads;
    if (layer && room.memory.labRoadSnap) layer.packed = room.memory.labRoadSnap.slice();
    room.memory.labBare = {};
    clearLabHubAnchor(room);
}

function labPathTiles(room, hub) {
    const key = labPlanKey(room);
    if (room._labPathKey === key && room._labPath) return room._labPath;
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = new Uint8Array(2500);
    const roads = new Uint8Array(2500);
    const packed = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads && room.memory.plan.layers.roads.packed;
    if (packed) {
        for (let i = 0; i < packed.length; i++) roads[packed[i] | 0] = 1;
    }
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos) continue;
            const t = s.structureType || s.type;
            if (t === 'road' || t === 'rampart' || t === 'container') {
                roads[s.pos.y * 50 + s.pos.x] = 1;
                continue;
            }
            blocked[s.pos.y * 50 + s.pos.x] = 1;
        }
    }
    const walk = (i) => {
        if (i < 0 || i >= 2500 || blocked[i]) return false;
        const x = i % 50;
        const y = (i / 50) | 0;
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) return roads[i] === 1;
        return true;
    };
    const parent = new Int32Array(2500);
    parent.fill(-1);
    const q = [];
    // Same first start as checkTraffic: dy-outer, dx-inner, hub then the core.
    const seeds = [{x: hub.x, y: hub.y}];
    const pushSeed = (x, y) => { if (x != null && y != null) seeds.push({x: x, y: y}); };
    if (room.storage && room.storage.pos) pushSeed(room.storage.pos.x, room.storage.pos.y);
    if (room.terminal && room.terminal.pos) pushSeed(room.terminal.pos.x, room.terminal.pos.y);
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) {
        if (spawns[i] && spawns[i].pos) pushSeed(spawns[i].pos.x, spawns[i].pos.y);
    }
    let started = false;
    for (let s = 0; s < seeds.length && !started; s++) {
        for (let dy = -1; dy <= 1 && !started; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = seeds[s].x + dx;
                const ny = seeds[s].y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const ni = ny * 50 + nx;
                if (!walk(ni)) continue;
                parent[ni] = ni;
                q.push(ni);
                started = true;
                break;
            }
        }
    }
    let qi = 0;
    while (qi < q.length) {
        const cur = q[qi++];
        const x = cur % 50;
        const y = (cur / 50) | 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const ni = ny * 50 + nx;
                if (parent[ni] !== -1 || !walk(ni)) continue;
                parent[ni] = cur;
                q.push(ni);
            }
        }
    }
    const path = new Uint8Array(2500);
    const paint = (gx, gy) => {
        let best = -1;
        let bestD = 99;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const nx = gx + dx;
                const ny = gy + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const ni = ny * 50 + nx;
                if (parent[ni] === -1) continue;
                const d = Math.max(Math.abs(dx), Math.abs(dy));
                if (d < bestD) { bestD = d; best = ni; }
            }
        }
        let guard = 0;
        while (best >= 0 && guard++ < 80 && !path[best]) {
            path[best] = 1;
            const prev = parent[best];
            if (prev === best || prev < 0) break;
            best = prev;
        }
    };
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const p = sources[i] && sources[i].pos;
        if (p) paint(p.x, p.y);
    }
    if (room.controller && room.controller.pos) paint(room.controller.pos.x, room.controller.pos.y);
    room._labPath = path;
    room._labPathKey = key;
    room._labParent = parent;
    room._labWalkBlocked = blocked;
    return path;
}

function labAddsCut(room, tileNums) {
    const path = room._labPath;
    const parent = room._labParent;
    const blocked = room._labWalkBlocked;
    if (!path || !parent || !blocked) return false;
    const labs = new Uint8Array(2500);
    const near = [];
    for (let i = 0; i < tileNums.length; i++) {
        const t = tileNums[i] | 0;
        labs[t] = 1;
        const x = t % 50;
        const y = (t / 50) | 0;
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const ni = ny * 50 + nx;
                if (path[ni]) near.push(ni);
            }
        }
    }
    const terrain = Game.map.getRoomTerrain(room.name);
    const roads = new Uint8Array(2500);
    const packed = room.memory.plan.layers.roads.packed;
    for (let i = 0; i < packed.length; i++) roads[packed[i] | 0] = 1;
    const walk = (i, useLabs) => {
        if (i < 0 || i >= 2500 || blocked[i]) return false;
        if (useLabs && labs[i]) return false;
        const x = i % 50;
        const y = (i / 50) | 0;
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) return roads[i] === 1;
        return true;
    };
    const bypass = (start, blockedTile, goal, useLabs) => {
        if (!walk(start, useLabs) || !walk(goal, useLabs)) return false;
        const seen = new Uint8Array(2500);
        const q = [start];
        seen[start] = 1;
        const sx = blockedTile % 50;
        const sy = (blockedTile / 50) | 0;
        let qi = 0;
        while (qi < q.length && qi < 40) {
            const cur = q[qi++];
            if (cur === goal) return true;
            const x = cur % 50;
            const y = (cur / 50) | 0;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const nx = x + dx;
                    const ny = y + dy;
                    if (Math.max(Math.abs(nx - sx), Math.abs(ny - sy)) > 2) continue;
                    const ni = ny * 50 + nx;
                    if (ni === blockedTile || seen[ni] || !walk(ni, useLabs)) continue;
                    seen[ni] = 1;
                    q.push(ni);
                }
            }
        }
        return false;
    };
    for (let i = 0; i < near.length; i++) {
        const tile = near[i];
        const prev = parent[tile];
        if (!roads[tile]) continue;
        if (prev < 0 || prev === tile) continue;
        let next = -1;
        const x = tile % 50;
        const y = (tile / 50) | 0;
        for (let dy = -1; dy <= 1 && next < 0; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const ni = (y + dy) * 50 + (x + dx);
                if (ni >= 0 && ni < 2500 && path[ni] && parent[ni] === tile) { next = ni; break; }
            }
        }
        if (next < 0) continue;
        const open = bypass(prev, tile, next, false);
        if (!open) continue;
        if (!bypass(prev, tile, next, true)) return true;
    }
    return false;
}

function labStandReached(room, tileNums) {
    const parent = room._labParent;
    if (!parent) return true;
    const labs = new Set();
    for (let i = 0; i < tileNums.length; i++) labs.add(tileNums[i] | 0);
    for (let i = 0; i < tileNums.length; i++) {
        const t = tileNums[i] | 0;
        const x = t % 50;
        const y = (t / 50) | 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const ni = ny * 50 + nx;
                if (labs.has(ni) || parent[ni] === -1) continue;
                return true;
            }
        }
    }
    return false;
}

function labTouchesRoad(room, tileNums) {
    const roads = new Set();
    const packed = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads && room.memory.plan.layers.roads.packed;
    if (packed) {
        for (let i = 0; i < packed.length; i++) roads.add(packed[i] | 0);
    }
    if (!roads.size) return true;
    for (let i = 0; i < tileNums.length; i++) {
        const t = tileNums[i] | 0;
        const x = t % 50;
        const y = (t / 50) | 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                if (roads.has(ny * 50 + nx)) return true;
            }
        }
    }
    return false;
}

function labTrialStep(room) {
    const cache = room.memory && room.memory.labClusterCache;
    const hub = resolveHub(room);
    if (!cache || !cache.pending || !hub) return true;
    if (cache.built) {
        cache.pending = 0;
        cache.accepted = 1;
        cache.built = 1;
        return true;
    }
    // Leave the road and rampart planners alone until the plan has settled.
    // Scoring a placed cluster made them recompute around the labs all run.
    if (Game.time < 282) return false;
    const packedRoads = room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads && room.memory.plan.layers.roads.packed;
    let worse = false;
    let whyName = 'path';
    if (packedRoads && packedRoads.length) {
        // The walk and the checker are separate ticks. Together they were
        // large enough to stack past the max-tick gate.
        if (cache.prepKey !== cache.key + ':' + cache.x + ':' + cache.y) {
            labPathTiles(room, hub);
            if (cache.phase !== 'stamp') cache.access = labAccessPacked(room, hub, cache.tiles);
            cache.prepKey = cache.key + ':' + cache.x + ':' + cache.y;
            return false;
        }
        const api = labCheckerApi();
        if (!api) {
            if (cache.phase !== 'stamp' && !cache.access.length && !labStandReached(room, cache.tiles)) {
                worse = true;
                whyName = 'path';
            }
        } else {
            const live = labLivePack(room, hub);
            const haveRoad = new Set();
            for (let i = 0; i < live.objects.length; i++) {
                const o = live.objects[i];
                if (o.type === 'road') haveRoad.add(o.y * 50 + o.x);
            }
            for (let i = 0; i < packedRoads.length; i++) {
                const n = packedRoads[i] | 0;
                if (haveRoad.has(n)) continue;
                live.objects.push({type: 'road', x: n % 50, y: (n / 50) | 0});
            }
            const withObjs = live.objects.slice();
            for (let i = 0; i < cache.tiles.length; i++) {
                const t = cache.tiles[i] | 0;
                withObjs.push({type: 'lab', x: t % 50, y: (t / 50) | 0});
            }
            const withPack = {layout: live.layout, objects: withObjs, plan: live.plan};
            const stepName = (cache.scored || 0) === 0 ? 'path' : 'traffic';
            const bareKey = labPlanKey(room);
            if (!room._labBareScore || room._labBareKey !== bareKey) {
                room._labBareScore = {};
                room._labBareKey = bareKey;
            }
            // One checker call per tick. The with-labs score and the baseline
            // score never share a tick, so a traffic pass cannot set the max.
            if (cache.holdStep === stepName && cache.withHold != null) {
                if (room._labBareScore[stepName] == null) {
                    room._labBareScore[stepName] = labTrialFails(api, stepName, live);
                }
                if (cache.withHold > room._labBareScore[stepName]) {
                    worse = true;
                    whyName = stepName;
                }
                cache.holdStep = '';
                cache.withHold = null;
            } else {
                const withFails = labTrialFails(api, stepName, withPack);
                if (withFails > 0) {
                    cache.withHold = withFails;
                    cache.holdStep = stepName;
                    return false;
                }
            }
            if (!worse) {
                cache.scored = (cache.scored || 0) + 1;
                if (cache.scored < 2) return false;
            }
        }
    }
    if (worse) {
        labBlacklistAdd(room, cache.x, cache.y);
        const why = room.memory.labDrop || [];
        why.push(cache.x + ',' + cache.y + ' ' + whyName);
        room.memory.labDrop = why;
        if ((cache.attempts || 1) >= 2 || Game.time > 290) {
            console.log('[lab] ' + room.name + ' none ' + why.join('; '));
            room.memory.labClusterCache = {key: cache.key, none: 1, phase: 'direct'};
            room.memory.labHubSearchFailed = Game.time + LAB_HUB_SEARCH_COOLDOWN;
            return true;
        }
        room.memory.labClusterCache = {
            key: cache.key,
            phase: cache.resumePhase || 'direct',
            at: cache.resumeAt || 0,
            cursor: cache.resumeCursor || 0,
            attempts: cache.attempts || 1,
        };
        room._labPath = null;
        return false;
    }
    if (!cache.access) cache.access = cache.phase === 'stamp' ? [] : labAccessPacked(room, hub, cache.tiles);
    labWriteAccess(room, cache.access);
    if (cache.access && cache.access.length) {
        const budget = require('planSiteBudget');
        for (let i = 0; i < cache.access.length; i++) {
            const n = cache.access[i] | 0;
            try {
                budget.tryPlace(room, 'roads', new RoomPosition(n % 50, (n / 50) | 0, room.name), STRUCTURE_ROAD);
            } catch (e) { /* the packed tile is enough when the budget is closed */ }
        }
    }
    cache.pending = 0;
    cache.accepted = 1;
    commitFoundLabHub(room, {x: cache.x, y: cache.y}, false);
    try { require('planEconomy').placeLabs(room); } catch (e) { /* place on the next visit */ }
    if (cache.base) rampartBaseLabs(room);
    return true;
}

function planLabsAfterSeal(room) {
    if (!room) return {ok: false, reason: 'no_room'};
    // Roads and the min-cut already ran this tick. Doing the lab search or
    // the checker on top of them is the gen-controller-corner max-tick spike.
    if (room._heavyPlan === Game.time) return {ok: false, reason: 'defer'};
    room._planLabsAfterSeal = true;
    let hubRes = {ok: false, reason: 'skipped'};
    try {
        hubRes = ensureLabHub(room);
        if (hubRes && hubRes.ok) {
            require('planEconomy').placeLabs(room);
            rampartBaseLabs(room);
        }
    } catch (e) {
        hubRes = {ok: false, reason: 'error'};
    }
    room._planLabsAfterSeal = false;
    return hubRes;
}

function ensureLabHub(room) {
    if (!room || !room._planLabsAfterSeal) {
        return {ok: false, lab: null, reason: 'wait-seal'};
    }
    if (!resolveHub(room)) {
        return {ok: false, lab: null, reason: 'no_hub'};
    }
    if (seedBuiltLabCluster(room)) {
        const kept = resolveLabHub(room);
        return {
            ok: !!(kept && kept.hub),
            lab: kept && kept.hub,
            partial: !!(kept && kept.partial),
            reason: 'built',
        };
    }
    // A candidate is committed onto the room so roads and ramparts plan around
    // it, but it stays pending until that finished plan passes. Returning the
    // hub here used to skip the rest of the trial.
    if (room.memory && room.memory.labClusterCache && room.memory.labClusterCache.pending) {
        if (!findLabHub(room)) return {ok: false, lab: null, reason: 'trial'};
    }
    const existing = resolveLabHub(room);
    if (existing.hub && room.memory.labClusterCache && room.memory.labClusterCache.accepted) {
        return {
            ok: true,
            lab: existing.hub,
            partial: existing.partial,
            reason: 'accepted',
        };
    }
    if (existing.hub) {
        if (labStampStillUsable(room, existing.hub, existing.partial)) {
            return {
                ok: true,
                lab: existing.hub,
                partial: existing.partial,
                reason: 'existing',
            };
        }
        if (labClusterStillOpen(room, existing.hub)) {
            if (room.memory && room.memory.labClusterCache) {
                room.memory.labClusterCache.key = labPlanKey(room);
            }
            return {
                ok: true,
                lab: existing.hub,
                partial: existing.partial,
                reason: 'existing',
            };
        }
        const repaired = repairLabTiles(room, existing.hub);
        if (repaired) {
            const packed = [];
            for (let i = 0; i < repaired.length; i++) {
                packed.push(repaired[i].x + repaired[i].y * 50);
            }
            if (room.memory && room.memory.labClusterCache) {
                room.memory.labClusterCache.tiles = packed;
                room.memory.labClusterCache.key = labPlanKey(room);
            }
            destroyLabsNotIn(room, repaired);
            return {
                ok: true,
                lab: existing.hub,
                partial: existing.partial,
                reason: 'repaired',
            };
        }
        if (typeof log !== 'undefined' && log.a) {
            log.a(room.name + ' dropping stale lab hub at (' + existing.hub.x + ',' + existing.hub.y + ')', 'PLANNER');
        }
        removeLabSitesOnHub(room, existing.hub);
        destroyLabsNotIn(room, []);
        clearLabHubAnchor(room);
        room._labJob = null;
        room._labMaskKey = null;
        room._labDbg = null;
        if (room.memory) {
            room.memory.labClusterCache = {key: labPlanKey(room), far: 1, near: -1};
        }
    }

    const result = findLabHub(room);
    syncAnchorsToPlan(room);
    const lab = resolveLabHub(room);
    if (!lab.hub) {
        return {ok: false, lab: null, reason: result === false ? 'search_failed' : 'pending'};
    }
    return {
        ok: true,
        lab: lab.hub,
        partial: lab.partial,
        reason: 'search',
    };
}

// ---------------------------------------------------------------------------
// Tower hubs — interior band along the min-cut seal.
// Greedy maximin of tower damage on every seal tile so firepower is even.
// Bump TOWER_LAYOUT_VERSION to migrate; off-plan towers are destroyed once.
// Do not re-pick when the seal later grows around those towers.
// After a global reset ROOM_RAMPART_SPOTS is empty — never treat the stamp-ring
// fallback as a new seal (that shifted hubs one tile).
// ---------------------------------------------------------------------------

function cheby(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

/** Distance to the sampled seal / stamp-ring. Not hub range — those must not share sealDist. */
function minDistToWalls(x, y, walls) {
    if (!walls || !walls.length) return 99;
    let min = 99;
    for (let i = 0; i < walls.length; i++) {
        const d = cheby(x, y, walls[i].x, walls[i].y);
        if (d < min) min = d;
    }
    return min;
}

function towerTileKey(x, y) {
    return (x | 0) + ',' + (y | 0);
}

/** Lab stamp plus collar stand/walk tiles. A tower on the collar can trap a lab. */
function labTowerReserveKeys(room) {
    const keys = new Set();
    const cache = room.memory && room.memory.labClusterCache;
    if (cache && cache.tiles && cache.tiles.length) {
        for (let i = 0; i < cache.tiles.length; i++) {
            const n = cache.tiles[i] | 0;
            keys.add(towerTileKey(n % 50, (n / 50) | 0));
        }
        return keys;
    }
    const lab = resolveLabHub(room);
    if (!lab || !lab.hub || !labTemplate) return keys;
    const hx = lab.hub.x;
    const hy = lab.hub.y;
    for (let i = 0; i < labTemplate.length; i++) {
        keys.add(towerTileKey(hx + labTemplate[i].x, hy + labTemplate[i].y));
    }
    return keys;
}

function bunkerStampRadius() {
    try {
        return require('planGeomRamparts').templateStampRadius(bunkerTemplate) || 5;
    } catch (e) {
        return 5;
    }
}

function towerHubRingMinDist(room) {
    if (room.memory && room.memory.dynamicLayout) return TOWER_HUB_FALLBACK_MIN_DIST;
    return bunkerStampRadius() + 1;
}

function collectBunkerStampKeys(hubX, hubY) {
    const keys = new Set();
    const hx = hubX | 0;
    const hy = hubY | 0;
    const r = bunkerStampRadius();
    for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
            keys.add(towerTileKey(hx + dx, hy + dy));
        }
    }
    for (let e = 0; e < bunkerTemplate.length; e++) {
        const pos = (bunkerTemplate[e] && bunkerTemplate[e].pos) || [];
        for (let i = 0; i < pos.length; i++) {
            keys.add(towerTileKey(hx + pos[i].x, hy + pos[i].y));
        }
    }
    return keys;
}

function blockedSetForTowers(room) {
    const core = resolveHub(room);
    if (!core) return new Set();
    return collectTowerBlockedKeys(room, core.x, core.y);
}

function coordsOnBlockedTiles(room, coords, blocked) {
    if (!coords || !coords.length) return false;
    const keys = blocked || blockedSetForTowers(room);
    if (!keys.size) return false;
    for (let i = 0; i < coords.length; i++) {
        const p = coords[i];
        if (!p) continue;
        const x = p.x !== undefined ? p.x : (p.pos && p.pos.x);
        const y = p.y !== undefined ? p.y : (p.pos && p.pos.y);
        if (x === undefined || y === undefined) continue;
        if (keys.has(towerTileKey(x, y))) return true;
    }
    return false;
}

function towerHubsOnBlockedTiles(room, hubs) {
    return coordsOnBlockedTiles(room, hubs);
}

function liveTowersOnBlockedTiles(room) {
    const keys = blockedSetForTowers(room);
    if (coordsOnBlockedTiles(room, room.towers || [], keys)) return true;
    const sites = room.constructionSites || [];
    const towerSites = [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i] && sites[i].structureType === STRUCTURE_TOWER) towerSites.push(sites[i]);
    }
    return coordsOnBlockedTiles(room, towerSites, keys);
}

/** Core/lab/special stamps a tower must not occupy. Bunker roads are not shareable. */
function collectTowerBlockedKeys(room, hubX, hubY) {
    const blocked = reservedHubTileKeys({x: hubX, y: hubY});
    if (room.memory && room.memory.dynamicLayout) {
        const tmpl = coreTemplate;
        for (let e = 0; e < tmpl.length; e++) {
            const entry = tmpl[e];
            if (!entry) continue;
            const pos = entry.pos || [];
            for (let i = 0; i < pos.length; i++) {
                blocked.add(towerTileKey(hubX + pos[i].x, hubY + pos[i].y));
            }
        }
        const assignments = getDynamicSpecialAssignments(room) || [];
        for (let i = 0; i < assignments.length; i++) {
            blocked.add(towerTileKey(assignments[i].x, assignments[i].y));
        }
    } else {
        // Whole bunker disk, including roads. Towers are impassable, so a
        // stamp-road hub cuts the bunker traffic grid.
        collectBunkerStampKeys(hubX, hubY).forEach(function (key) {
            blocked.add(key);
        });
    }
    labTowerReserveKeys(room).forEach(function (key) {
        blocked.add(key);
    });
    return blocked;
}

function collectExtensionStampKeys(room, hubX, hubY) {
    const keys = new Set();
    if (room.memory.dynamicLayout) {
        try {
            const tiles = require('planGeomRamparts').getDynamicExtensionProtectTiles(room) || [];
            for (let i = 0; i < tiles.length; i++) {
                if (tiles[i]) keys.add(towerTileKey(tiles[i].x, tiles[i].y));
            }
        } catch (e) { /* ignore */
        }
        const exts = room.extensions || [];
        for (let i = 0; i < exts.length; i++) {
            if (exts[i] && exts[i].pos) keys.add(towerTileKey(exts[i].pos.x, exts[i].pos.y));
        }
        return keys;
    }
    for (let e = 0; e < bunkerTemplate.length; e++) {
        const entry = bunkerTemplate[e];
        if (!entry || entry.structureType !== STRUCTURE_EXTENSION) continue;
        const pos = entry.pos || [];
        for (let i = 0; i < pos.length; i++) {
            keys.add(towerTileKey(hubX + pos[i].x, hubY + pos[i].y));
        }
    }
    return keys;
}

function worldBlockedTowerKeys(room) {
    if (room._towerWorldBlockedTick === Game.time) return room._towerWorldBlocked;
    const keys = new Set();
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        const t = s.structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART) continue;
        if (t === STRUCTURE_EXTENSION || t === STRUCTURE_CONTAINER || t === STRUCTURE_WALL) continue;
        if (t === STRUCTURE_TOWER) continue;
        keys.add(towerTileKey(s.pos.x, s.pos.y));
    }
    room._towerWorldBlocked = keys;
    room._towerWorldBlockedTick = Game.time;
    return keys;
}

function isTowerTileBlockedByWorld(room, x, y) {
    return worldBlockedTowerKeys(room).has(towerTileKey(x, y));
}

/**
 * Tiles the towers must cover: planned hub seal if it exists, otherwise the
 * walkable cheby ring just outside the stamp (proxy for hub walls/ramparts).
 */
function sampleHubWallTiles(room, hubX, hubY, terrain) {
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name);
        if (spots && spots.length) {
            return spots.map(function (p) {
                return {x: p.x, y: p.y};
            });
        }
    } catch (e) { /* fall through to stamp ring */
    }

    if (room.memory && room.memory.dynamicLayout) {
        let r = 0;
        try {
            const tiles = require('planGeomRamparts').getDynamicExtensionProtectTiles(room) || [];
            for (let i = 0; i < tiles.length; i++) {
                const d = cheby(tiles[i].x, tiles[i].y, hubX, hubY);
                if (d > r) r = d;
            }
        } catch (e) { /* ignore */
        }
        if (r < 2) return [];
        r += 1;
        const samples = [];
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (cheby(dx, dy, 0, 0) !== r) continue;
                const x = hubX + dx;
                const y = hubY + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
                samples.push({x, y});
            }
        }
        return samples;
    }

    const tmpl = bunkerTemplate;
    let radius = 5;
    try {
        radius = require('planGeomRamparts').templateStampRadius(tmpl) || 5;
    } catch (e) { /* default bunker ring */
    }
    const r = radius + 1;
    const samples = [];
    for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
            if (cheby(dx, dy, 0, 0) !== r) continue;
            const x = hubX + dx;
            const y = hubY + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            samples.push({x, y});
        }
    }
    return samples;
}

function collectExitTiles(room) {
    const neighboring = Game.map.describeExits(room.name);
    const dirToFind = {'1': FIND_EXIT_TOP, '3': FIND_EXIT_RIGHT, '5': FIND_EXIT_BOTTOM, '7': FIND_EXIT_LEFT};
    const tiles = [];
    for (const dir in dirToFind) {
        if (!neighboring[dir]) continue;
        const exits = room.find(dirToFind[dir]) || [];
        for (let i = 0; i < exits.length; i++) tiles.push(exits[i]);
    }
    return tiles;
}

function minExitDist(x, y, exitTiles) {
    let min = Infinity;
    for (let i = 0; i < exitTiles.length; i++) {
        const d = cheby(x, y, exitTiles[i].x, exitTiles[i].y);
        if (d < min) min = d;
    }
    return min;
}

function floodInteriorBehindSeal(hubXY, sealSet, terrain) {
    const interior = new Set();
    if (!hubXY || !terrain) return interior;
    const start = towerTileKey(hubXY.x, hubXY.y);
    if (sealSet && sealSet.has(start)) {
        interior.add(start);
        return interior;
    }
    interior.add(start);
    const q = [hubXY.x, hubXY.y];
    let qi = 0;
    const oct = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let i = 0; i < 8; i++) {
            const nx = x + oct[i][0];
            const ny = y + oct[i][1];
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const key = towerTileKey(nx, ny);
            if (interior.has(key) || (sealSet && sealSet.has(key))) continue;
            if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
            interior.add(key);
            q.push(nx, ny);
        }
    }
    return interior;
}

function collectSpawnTiles(room, hubX, hubY) {
    const tiles = [];
    const seen = new Set();
    const add = (x, y) => {
        const key = towerTileKey(x, y);
        if (seen.has(key)) return;
        seen.add(key);
        tiles.push({x, y});
    };
    const tmpl = room.memory && room.memory.dynamicLayout ? coreTemplate : bunkerTemplate;
    for (let e = 0; e < tmpl.length; e++) {
        const entry = tmpl[e];
        if (!entry || entry.structureType !== STRUCTURE_SPAWN) continue;
        const pos = entry.pos || [];
        for (let i = 0; i < pos.length; i++) add(hubX + pos[i].x, hubY + pos[i].y);
    }
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) {
        if (spawns[i] && spawns[i].pos) add(spawns[i].pos.x, spawns[i].pos.y);
    }
    return tiles;
}

function tooCloseToSpawn(x, y, spawnTiles) {
    for (let i = 0; i < spawnTiles.length; i++) {
        if (cheby(x, y, spawnTiles[i].x, spawnTiles[i].y) < TOWER_SPAWN_CLEARANCE) return true;
    }
    return false;
}

function spawnTilesForTowers(room, hubXY) {
    if (!hubXY) return [];
    const key = hubXY.x + ',' + hubXY.y;
    if (room._towerSpawnTilesTick === Game.time && room._towerSpawnTilesHub === key) {
        return room._towerSpawnTiles;
    }
    const tiles = collectSpawnTiles(room, hubXY.x, hubXY.y);
    room._towerSpawnTiles = tiles;
    room._towerSpawnTilesTick = Game.time;
    room._towerSpawnTilesHub = key;
    return tiles;
}

function towerHubsTooCloseToSpawn(room, hubs) {
    if (!hubs || !hubs.length) return false;
    const hub = resolveHub(room);
    if (!hub) return false;
    const spawnTiles = spawnTilesForTowers(room, hub);
    for (let i = 0; i < hubs.length; i++) {
        if (tooCloseToSpawn(hubs[i].x, hubs[i].y, spawnTiles)) return true;
    }
    return false;
}

function candidateAllowed(room, x, y, blocked, srcPos, ctrlPos, extensionStamp, hubXY, skipExit) {
    if (x < 2 || x > 47 || y < 2 || y > 47) return null;
    const terrain = Game.map.getRoomTerrain(room.name);
    if (terrain.get(x, y) === TERRAIN_MASK_WALL) return null;
    const key = towerTileKey(x, y);
    if (blocked.has(key)) return null;
    if (isTowerTileBlockedByWorld(room, x, y)) return null;
    if (tooCloseToSpawn(x, y, spawnTilesForTowers(room, hubXY))) return null;
    for (let i = 0; i < srcPos.length; i++) {
        if (cheby(x, y, srcPos[i].x, srcPos[i].y) < TOWER_ANCHOR_CLEARANCE) return null;
    }
    if (ctrlPos && cheby(x, y, ctrlPos.x, ctrlPos.y) < TOWER_ANCHOR_CLEARANCE) return null;
    if (isNearAnyMineral(new RoomPosition(x, y, room.name), room, TOWER_ANCHOR_CLEARANCE - 1)) return null;
    if (!skipExit) {
        const exitTiles = collectExitTiles(room);
        if (exitTiles.length && minExitDist(x, y, exitTiles) < TOWER_EXIT_CLEARANCE) return null;
    }
    const extensionTile = extensionStamp.has(key);
    return {x, y, key, soft: extensionTile ? 1 : 0};
}

function collectSealBandCandidates(room, hubXY, walls, sealSet, interior, blocked, srcPos, ctrlPos, extensionStamp) {
    const candidates = [];
    const seen = new Set();
    const addAt = (x, y, sealDist) => {
        const key = towerTileKey(x, y);
        if (seen.has(key)) return;
        if (sealSet.has(key)) return;
        if (interior && interior.size && !interior.has(key)) return;
        const c = candidateAllowed(room, x, y, blocked, srcPos, ctrlPos, extensionStamp, hubXY, true);
        if (!c) return;
        seen.add(key);
        c.sealDist = sealDist;
        c.hubDist = cheby(x, y, hubXY.x, hubXY.y);
        candidates.push(c);
    };
    const fillBand = (maxDist) => {
        for (let w = 0; w < walls.length; w++) {
            const wx = walls[w].x;
            const wy = walls[w].y;
            for (let r = TOWER_SEAL_BAND_MIN; r <= maxDist; r++) {
                forEachChebyshevRing(wx, wy, r, 2, 47, 2, 47, function (x, y) {
                    addAt(x, y, r);
                });
            }
        }
    };
    fillBand(TOWER_SEAL_BAND_MAX);
    if (candidates.length < MAX_TOWER_HUBS * 3 && !plannerShouldStop()) fillBand(TOWER_SEAL_BAND_WIDEN);
    return candidates;
}

function collectHubRingCandidates(room, hubXY, blocked, srcPos, ctrlPos, extensionStamp, skipExit, maxDist, walls) {
    const candidates = [];
    const minR = towerHubRingMinDist(room);
    const maxR = maxDist || Math.max(TOWER_HUB_MAX_DIST, minR + 2);
    for (let r = minR; r <= maxR; r++) {
        forEachChebyshevRing(hubXY.x, hubXY.y, r, 2, 47, 2, 47, function (x, y) {
            const c = candidateAllowed(room, x, y, blocked, srcPos, ctrlPos, extensionStamp, hubXY, !!skipExit);
            if (!c) return;
            c.hubDist = r;
            c.sealDist = minDistToWalls(x, y, walls);
            candidates.push(c);
        });
    }
    return candidates;
}

const TOWER_COVERAGE_WALL_CAP = 40;

function wallsForCoverage(walls) {
    if (!walls || walls.length <= TOWER_COVERAGE_WALL_CAP) return walls || [];
    const out = [];
    const step = walls.length / TOWER_COVERAGE_WALL_CAP;
    for (let i = 0; i < TOWER_COVERAGE_WALL_CAP; i++) {
        out.push(walls[Math.min(walls.length - 1, Math.floor(i * step))]);
    }
    return out;
}

/** Greedy maximin coverage of seal tiles, then total damage, then closer to the wall. */
function pickEvenSealTowers(candidates, walls) {
    const selected = [];
    const used = new Set();
    walls = wallsForCoverage(walls);
    const wallDmg = [];
    for (let w = 0; w < walls.length; w++) wallDmg.push(0);

    while (selected.length < MAX_TOWER_HUBS) {
        let best = null;
        let bestMin = -1;
        let bestSum = -1;
        let bestSeal = 99;
        let bestSoft = 2;
        for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            const key = towerTileKey(c.x, c.y);
            if (used.has(key)) continue;
            let ok = true;
            for (let j = 0; j < selected.length; j++) {
                if (cheby(c.x, c.y, selected[j].x, selected[j].y) < TOWER_HUB_SEPARATION) {
                    ok = false;
                    break;
                }
            }
            if (!ok) continue;

            let min = walls.length ? Infinity : 0;
            let sum = 0;
            for (let w = 0; w < walls.length; w++) {
                const d = wallDmg[w] + determineTowerDamage(cheby(c.x, c.y, walls[w].x, walls[w].y));
                if (d < min) min = d;
                sum += d;
            }
            const sealDist = c.sealDist != null ? c.sealDist : 99;
            const better = !best
                || min > bestMin
                || (min === bestMin && sum > bestSum)
                || (min === bestMin && sum === bestSum && sealDist < bestSeal)
                || (min === bestMin && sum === bestSum && sealDist === bestSeal && c.soft < bestSoft);
            if (better) {
                best = c;
                bestMin = min;
                bestSum = sum;
                bestSeal = sealDist;
                bestSoft = c.soft;
            }
        }
        if (!best) break;
        selected.push(best);
        used.add(towerTileKey(best.x, best.y));
        for (let w = 0; w < walls.length; w++) {
            wallDmg[w] += determineTowerDamage(cheby(best.x, best.y, walls[w].x, walls[w].y));
        }
    }
    return selected;
}

function selectTowerHubs(room) {
    const coreHub = resolveHub(room);
    if (!coreHub) {
        return {hubs: [], reason: 'no_hub'};
    }

    const hubX = coreHub.x;
    const hubY = coreHub.y;
    const hubXY = {x: hubX, y: hubY};
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = collectTowerBlockedKeys(room, hubX, hubY);
    const extensionStamp = collectExtensionStampKeys(room, hubX, hubY);
    const srcPos = (room.sources || []).map(s => s.pos);
    const ctrlPos = room.controller ? room.controller.pos : null;
    const walls = sampleHubWallTiles(room, hubX, hubY, terrain);

    let candidates;
    if (walls.length) {
        const sealSet = new Set();
        for (let i = 0; i < walls.length; i++) sealSet.add(towerTileKey(walls[i].x, walls[i].y));
        const interior = floodInteriorBehindSeal(hubXY, sealSet, terrain);
        candidates = collectSealBandCandidates(
            room, hubXY, walls, sealSet, interior, blocked, srcPos, ctrlPos, extensionStamp);
        // Hub-on-seal or a packed interior yields 0 band tiles. Fill from the
        // hub ring so rooms still get towers. skipExit: pre-bunker hubs sit
        // closer to exits than the RCL6 seal, and exit clearance of 5 wipes
        // the whole ring.
        if (candidates.length < MAX_TOWER_HUBS) {
            const ring = collectHubRingCandidates(
                room, hubXY, blocked, srcPos, ctrlPos, extensionStamp, true, undefined, walls);
            const seen = new Set();
            for (let i = 0; i < candidates.length; i++) seen.add(candidates[i].key);
            for (let i = 0; i < ring.length; i++) {
                if (seen.has(ring[i].key)) continue;
                seen.add(ring[i].key);
                candidates.push(ring[i]);
            }
        }
    } else {
        let atSeal = false;
        try {
            atSeal = require('planGeomRamparts').roomAllowsBunkerPerimeter(room);
        } catch (e) {
            atSeal = !!(room.controller && room.controller.level >= 6);
        }
        if (room.memory && room.memory.dynamicLayout && atSeal) {
            return {
                hubs: [],
                candidateCount: 0,
                alongSeal: false,
                reason: 'no_seal',
            };
        }
        const preBunker = !atSeal;
        candidates = collectHubRingCandidates(
            room, hubXY, blocked, srcPos, ctrlPos, extensionStamp, preBunker, undefined, walls);
    }

    if (candidates.length < MAX_TOWER_HUBS) {
        const wide = collectHubRingCandidates(
            room, hubXY, blocked, srcPos, ctrlPos, extensionStamp, true,
            Math.max(TOWER_HUB_MAX_DIST + 3, towerHubRingMinDist(room) + 4), walls);
        const seen = new Set();
        for (let i = 0; i < candidates.length; i++) seen.add(candidates[i].key);
        for (let i = 0; i < wide.length; i++) {
            if (seen.has(wide[i].key)) continue;
            seen.add(wide[i].key);
            candidates.push(wide[i]);
        }
    }

    let picked = pickEvenSealTowers(candidates, walls);
    let emergency = false;
    if (!picked.length) {
        // Source/mineral/exit clearance can wipe the band. Last resort still
        // rejects spawn/storage/terminal and the bunker stamp; extensions
        // outside the stamp are soft, not skipped.
        const loose = collectEmergencyTowerCandidates(room, hubXY, blocked, extensionStamp, walls);
        picked = pickEvenSealTowers(loose, walls.length ? walls : loose);
        if (picked.length) {
            candidates = loose;
            emergency = true;
        }
    }
    const filtered = [];
    for (let i = 0; i < picked.length; i++) {
        const c = picked[i];
        if (c && !blocked.has(towerTileKey(c.x, c.y))) filtered.push(c);
    }
    const selected = filtered.map(function (c) {
        return {x: c.x, y: c.y};
    });
    return {
        hubs: selected,
        candidateCount: candidates.length,
        alongSeal: walls.length > 0,
        emergency: emergency || undefined,
        reason: selected.length ? (emergency ? 'emergency' : undefined) : 'no_candidates',
    };
}

/**
 * Last-resort tower tiles: walkable, not a core/bunker stamp. Hard world
 * structures (spawn/storage/terminal/…) still block; extensions/containers/walls
 * outside the stamp do not.
 */
function collectEmergencyTowerCandidates(room, hubXY, blocked, extensionStamp, walls) {
    const candidates = [];
    const terrain = Game.map.getRoomTerrain(room.name);
    const spawnTiles = spawnTilesForTowers(room, hubXY);
    const minR = towerHubRingMinDist(room);
    for (let r = minR; r <= TOWER_HUB_MAX_DIST + 5; r++) {
        forEachChebyshevRing(hubXY.x, hubXY.y, r, 2, 47, 2, 47, function (x, y) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) return;
            const key = towerTileKey(x, y);
            if (blocked.has(key)) return;
            if (tooCloseToSpawn(x, y, spawnTiles)) return;
            if (isTowerTileBlockedByWorld(room, x, y)) return;
            const sealDist = minDistToWalls(x, y, walls);
            if (extensionStamp && extensionStamp.has(key)
                && (!walls || !walls.length || sealDist > TOWER_SEAL_BAND_MAX)) {
                return;
            }
            const extensionTile = !!(extensionStamp && extensionStamp.has(key));
            candidates.push({
                x, y, key,
                soft: extensionTile ? 1 : 0,
                sealDist,
                hubDist: r,
            });
        });
        if (candidates.length >= MAX_TOWER_HUBS * 2) break;
    }
    return candidates;
}

function recoverTowerHubsFromWorld(room) {
    const positions = [];
    const seen = new Set();
    const add = (x, y) => {
        const key = x + ',' + y;
        if (seen.has(key)) return;
        seen.add(key);
        positions.push({x, y});
    };

    const towers = room.towers || [];
    for (let i = 0; i < towers.length; i++) add(towers[i].pos.x, towers[i].pos.y);

    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === STRUCTURE_TOWER) add(sites[i].pos.x, sites[i].pos.y);
    }
    return positions.slice(0, MAX_TOWER_HUBS);
}

/** Expand the perimeter wrap to new tower hubs without tearing down the current seal. */
function refreshPerimeterAfterTowerHubs(room) {
    let atSeal = false;
    try {
        atSeal = require('planGeomRamparts').roomAllowsBunkerPerimeter(room);
    } catch (e) {
        atSeal = !!(room.controller && room.controller.level >= 6);
    }
    if (!atSeal) {
        return;
    }
    if (plannerShouldStop() || !canAffordMinCut()) {
        if (room.memory) room.memory._perimeterDirty = 1;
        return;
    }
    try {
        require('planRamparts').recalculateRampartsForRoom(room, undefined, {destroyOffPlan: false});
    } catch (e) { /* optional */
    }
}

function perimeterRevForTowers() {
    try {
        return require('planGeomRamparts').PERIMETER_PLAN_REV;
    } catch (e) {
        return 0;
    }
}

function hasCachedSealSpots(room) {
    return !!(room && typeof ROOM_RAMPART_SPOTS !== 'undefined' && ROOM_RAMPART_SPOTS[room.name]);
}

function currentSealKey(room) {
    // Stamp-ring fallback is not the min-cut seal. After a global reset
    // ROOM_RAMPART_SPOTS is empty; hashing that ring looks like a 1-tile drift.
    if (!hasCachedSealSpots(room)) return 'none';
    const hub = resolveHub(room);
    if (!hub) return 'none';
    const terrain = Game.map.getRoomTerrain(room.name);
    const walls = sampleHubWallTiles(room, hub.x, hub.y, terrain);
    if (!walls.length) return 'none';
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < walls.length; i++) {
        sx += walls[i].x;
        sy += walls[i].y;
    }
    return walls.length + ':' + Math.round(sx / walls.length) + ':' + Math.round(sy / walls.length);
}

function parseSealKey(key) {
    if (!key || key === 'none') return null;
    const parts = String(key).split(':');
    if (parts.length !== 3) return null;
    const n = +parts[0];
    const x = +parts[1];
    const y = +parts[2];
    if (!(n >= 0) || !(x >= 0) || !(y >= 0)) return null;
    return {n, x, y};
}

function dynamicSealDrifted(room) {
    if (!room || !room.memory || !room.memory.dynamicLayout) return false;
    if (!room.memory.towerSealLocked) return false;
    if (!hasCachedSealSpots(room)) return false;
    const now = parseSealKey(currentSealKey(room));
    const was = parseSealKey(room.memory.towerSealKey);
    if (!now || !was) return false;
    return Math.abs(now.n - was.n) >= TOWER_SEAL_DRIFT_COUNT
        || Math.abs(now.x - was.x) >= TOWER_SEAL_DRIFT_CENTROID
        || Math.abs(now.y - was.y) >= TOWER_SEAL_DRIFT_CENTROID;
}

/**
 * The Rampart v3 wipe has produced this room's seal. RCL under 6 never gets
 * one. A lock taken before this returns is the pre-wipe ring (W9N9).
 */
function rampartPlanCompleted(room) {
    if (!room || !room.memory || !room.controller || !room.controller.my) return true;
    if ((room.controller.level || 0) < 6 || !resolveHub(room)) return true;
    if (typeof RAMPART_VERSION === 'undefined') return true;
    if (typeof Memory === 'undefined' || Memory.rampartVersion !== RAMPART_VERSION) return false;
    if (room.memory.perimeterPlanRev !== perimeterRevForTowers()) return false;
    return hasCachedSealSpots(room);
}

/** Tower sites wait until the seal matches the lab decision, not an earlier cut. */
function towerSitesReady(room) {
    if (!rampartPlanCompleted(room)) return false;
    if (!room || !room.controller || (room.controller.level || 0) < 6) return true;
    const lab = resolveLabHub(room);
    if (lab && lab.hub) return true;
    if (room.memory.labHubSearchFailed && room.memory.labHubSearchFailed > Game.time) return true;
    const cache = room.memory.labClusterCache;
    if (cache && (cache.none || (cache.tiles && cache.tiles.length))) return true;
    return false;
}

function perimeterRevBump(room) {
    const rev = perimeterRevForTowers();
    return !!(rev && room.memory && room.memory.towerSealRev != null
        && room.memory.towerSealRev !== rev);
}

function anchorHasBuiltTower(room) {
    const hubs = resolveTowerHubs(room);
    if (!hubs.length) return false;
    const set = new Set();
    for (let i = 0; i < hubs.length; i++) set.add(towerTileKey(hubs[i].x, hubs[i].y));
    const list = room.towers || [];
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t && t.pos && set.has(towerTileKey(t.pos.x, t.pos.y))) return true;
    }
    return false;
}

/** Short of 6 towers. Retried on the reseat cooldown, not every visit. */
function towerLayoutNeedsTopUp(room) {
    const hubs = resolveTowerHubs(room);
    if (hubs.length >= MAX_TOWER_HUBS) return false;
    if (getTowerDeficit(room) <= 0) return false;
    if (room.memory.towerReseatTick && room.memory.towerReseatTick > Game.time) return false;
    return true;
}

function towerLayoutStale(room) {
    if (!room || !room.memory) return true;
    const locked = !!room.memory.towerSealLocked;
    const versionBehind = room.memory.towerLayoutVersion !== TOWER_LAYOUT_VERSION;
    const planDone = rampartPlanCompleted(room);

    // Perimeter rev moved, and either nothing is built on the old anchors or
    // the rampart plan has not finished. One re-pick; stamp writes the new rev.
    // Built towers on legal tiles are kept by hubsKeepingLegalTowers.
    if (locked && perimeterRevBump(room) && (!anchorHasBuiltTower(room) || !planDone)) {
        return true;
    }
    // One pass once Rampart v3 has cut the room. Pre-wipe towers are not in
    // the boot snapshot, so this pass can move them onto the finished seal.
    // Towers that were already standing are in the snapshot and stay.
    if (planDone && !room.memory.towerRampartSettled) return true;

    if (versionBehind) {
        // E44S23: a built ring on a locked seal is topped up, not replaced.
        if (locked && anchorHasBuiltTower(room)) return towerLayoutNeedsTopUp(room);
        return true;
    }
    // Seal drift is not a reset. That was the second wipe, hours later.
    if (locked) return towerLayoutNeedsTopUp(room);
    if (!hasCachedSealSpots(room)) return false;
    // Re-pick an unlocked ring once the rampart plan exists. Before that the
    // stamp-ring key must not be refreshed every visit.
    if (!room.memory.towerSealKey || room.memory.towerSealKey === 'none') return planDone;
    return false;
}

/** Stamp vN on the plan and on memory, so syncToLegacy cannot roll it back. */
function applyTowerLayoutVersion(room) {
    if (!room || !room.memory) return false;
    const prev = room.memory.towerLayoutVersion;
    const plan = getPlan(room);
    if (plan) {
        plan.meta = plan.meta || {};
        plan.meta.layoutVersions = plan.meta.layoutVersions || {};
        plan.meta.layoutVersions.towers = TOWER_LAYOUT_VERSION;
    }
    room.memory.towerLayoutVersion = TOWER_LAYOUT_VERSION;
    if (prev !== TOWER_LAYOUT_VERSION && typeof log !== 'undefined' && log.a) {
        log.a(room.name + ': tower layout v' + TOWER_LAYOUT_VERSION
            + ' applied (existing towers kept; short rings only top up)', 'PLANNER');
    }
    return prev !== TOWER_LAYOUT_VERSION;
}

function towerTileForbidden(room, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return true;
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) { /* no map */
    }
    if (terrain && terrain.get(x, y) === TERRAIN_MASK_WALL) return true;
    if (blockedSetForTowers(room).has(towerTileKey(x, y))) return true;
    const core = resolveHub(room);
    if (core && tooCloseToSpawn(x, y, spawnTilesForTowers(room, core))) return true;
    if (isTowerTileBlockedByWorld(room, x, y)) return true;
    return false;
}

function legalBuiltTowerTiles(room) {
    const out = [];
    const seen = new Set();
    const list = getLiveTowerStructures(room);
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || !t.pos) continue;
        if (towerTileForbidden(room, t.pos.x, t.pos.y)) continue;
        const key = towerTileKey(t.pos.x, t.pos.y);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({x: t.pos.x | 0, y: t.pos.y | 0});
        if (out.length >= MAX_TOWER_HUBS) break;
    }
    return out;
}

/** Legal built towers first. New tiles only fill slots those towers did not take. */
function hubsKeepingLegalTowers(room, proposed) {
    const keep = legalBuiltTowerTiles(room);
    const out = [];
    const seen = new Set();
    const add = (x, y) => {
        const key = towerTileKey(x, y);
        if (seen.has(key) || out.length >= MAX_TOWER_HUBS) return;
        seen.add(key);
        out.push({x: x | 0, y: y | 0});
    };
    for (let i = 0; i < keep.length; i++) add(keep[i].x, keep[i].y);
    const list = proposed || [];
    for (let i = 0; i < list.length; i++) {
        const p = list[i];
        if (!p || towerTileForbidden(room, p.x, p.y)) continue;
        let separated = true;
        for (let j = 0; j < out.length; j++) {
            if (cheby(p.x, p.y, out[j].x, out[j].y) < TOWER_HUB_SEPARATION) {
                separated = false;
                break;
            }
        }
        if (!separated) continue;
        add(p.x, p.y);
    }
    if (!out.length) {
        for (let i = 0; i < list.length && out.length < MAX_TOWER_HUBS; i++) {
            if (list[i]) add(list[i].x, list[i].y);
        }
    }
    return out;
}

function hubsMatch(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    const set = new Set();
    for (let i = 0; i < a.length; i++) set.add(towerTileKey(a[i].x, a[i].y));
    for (let i = 0; i < b.length; i++) {
        if (!set.has(towerTileKey(b[i].x, b[i].y))) return false;
    }
    return true;
}

function roomHasCombatHostiles(room) {
    if (!room) return true;
    if (room.memory && room.memory.dangerousAttack) return true;
    const hostiles = room.hostileCreeps || [];
    for (let i = 0; i < hostiles.length; i++) {
        const c = hostiles[i];
        if (!c) continue;
        if (c.hasActiveBodyparts && (c.hasActiveBodyparts(ATTACK)
            || c.hasActiveBodyparts(RANGED_ATTACK) || c.hasActiveBodyparts(WORK))) {
            return true;
        }
    }
    return false;
}

function roomUnsafeForTowerMove(room) {
    if (!room) return true;
    try {
        if (isAttackRecoveryMode(room)) return true;
    } catch (e) { /* ignore */
    }
    const intel = typeof INTEL !== 'undefined' ? INTEL[room.name] : null;
    if (intel && intel.threatLevel) return true;
    return roomHasCombatHostiles(room);
}

function rememberLiveTowers(room) {
    if (!room || !room.memory || room.memory.liveTowerSnapshot) return;
    const keys = [];
    const list = room.towers || [];
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t && t.pos) keys.push(towerTileKey(t.pos.x, t.pos.y));
    }
    room.memory.liveTowerSnapshot = keys;
}

function withBuiltTowers(room, picked) {
    const prior = room.memory && room.memory.liveTowerSnapshot;
    if (!prior || !prior.length) return picked || [];
    const built = [];
    const seen = new Set();
    const list = room.towers || [];
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || !t.pos) continue;
        const key = towerTileKey(t.pos.x, t.pos.y);
        if (prior.indexOf(key) === -1 || seen.has(key)) continue;
        seen.add(key);
        built.push({x: t.pos.x | 0, y: t.pos.y | 0});
    }
    if (!built.length) return picked || [];
    const out = built.slice(0, MAX_TOWER_HUBS);
    const rest = picked || [];
    for (let i = 0; i < rest.length && out.length < MAX_TOWER_HUBS; i++) {
        const key = towerTileKey(rest[i].x, rest[i].y);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({x: rest[i].x | 0, y: rest[i].y | 0});
    }
    return out;
}

function towerSnapshot(room) {
    const prior = room.memory && room.memory.liveTowerSnapshot;
    const set = new Set();
    if (!prior) return set;
    for (let i = 0; i < prior.length; i++) set.add(prior[i]);
    return set;
}

function relocateOffPlanTowers(room, hubs) {
    const none = {destroyed: 0, sitesRemoved: 0, deferred: 0};
    if (!hubs || !hubs.length) return none;
    const hubSet = new Set();
    for (let i = 0; i < hubs.length; i++) {
        hubSet.add(towerTileKey(hubs[i].x, hubs[i].y));
    }
    const snap = towerSnapshot(room);
    const settled = !!(room.memory && room.memory.towerRampartSettled);
    const liveTowers = getLiveTowerStructures(room);
    const off = [];
    for (let i = 0; i < liveTowers.length; i++) {
        const t = liveTowers[i];
        if (!t || !t.pos) continue;
        const key = towerTileKey(t.pos.x, t.pos.y);
        if (hubSet.has(key)) continue;
        // A tower that was already standing on a legal tile is never removed.
        if (snap.has(key) && !towerTileForbidden(room, t.pos.x, t.pos.y)) continue;
        // After the rampart plan is frozen, any legal tile is kept. Before
        // that, a tower built on the pre-wipe ring may move, one per call.
        if (settled && !towerTileForbidden(room, t.pos.x, t.pos.y)) continue;
        off.push(t);
    }
    let sitesRemoved = 0;
    const liveSites = getLiveTowerSites(room);
    for (let i = 0; i < liveSites.length; i++) {
        const s = liveSites[i];
        if (!s || !s.pos) continue;
        if (hubSet.has(towerTileKey(s.pos.x, s.pos.y))) continue;
        try {
            if (s.remove() === OK) sitesRemoved++;
        } catch (e) { /* ignore */
        }
    }
    if (!off.length) {
        if (sitesRemoved) invalidateRoomCaches(room);
        return {destroyed: 0, sitesRemoved, deferred: 0};
    }
    if (roomUnsafeForTowerMove(room)) {
        if (sitesRemoved) invalidateRoomCaches(room);
        return {destroyed: 0, sitesRemoved, deferred: off.length};
    }
    // A locked room is the live defense: one tower, and never under 4.
    // An unlocked room is still on the pre-wipe ring; towers that were not
    // already standing (the boot snapshot) can leave in this call so the
    // finished seal is not stuck with them. Snapshot / locked legal towers
    // were filtered out above.
    const cap = settled ? 1 : off.length;
    if (settled && liveTowers.length - 1 < TOWER_MOVE_MIN_ACTIVE) {
        if (sitesRemoved) invalidateRoomCaches(room);
        return {destroyed: 0, sitesRemoved, deferred: off.length};
    }
    let destroyed = 0;
    const roads = require('planRoads');
    for (let i = 0; i < off.length && destroyed < cap; i++) {
        if (settled && liveTowers.length - destroyed - 1 < TOWER_MOVE_MIN_ACTIVE) break;
        try {
            if (!roads.mayRemoveBuilt(room, off[i], 'tower-relocate')) continue;
            if (off[i].destroy() === OK) destroyed++;
        } catch (e) { /* ignore */
        }
    }
    if (destroyed && typeof log !== 'undefined' && log.a) {
        log.a(room.name + ': moved ' + destroyed + ' tower(s)', 'PLANNER');
    }
    if (destroyed || sitesRemoved) invalidateRoomCaches(room);
    return {destroyed, sitesRemoved, deferred: off.length - destroyed};
}

function ensureTowerRamparts(room, hubs) {
    if (!hubs || !hubs.length || isPlannerShadow(room)) return 0;
    let placed = 0;
    for (let i = 0; i < hubs.length; i++) {
        const pos = new RoomPosition(hubs[i].x, hubs[i].y, room.name);
        if (pos.checkForRampart && pos.checkForRampart()) continue;
        const sites = pos.lookFor ? pos.lookFor(LOOK_CONSTRUCTION_SITES) : [];
        if (sites.some(s => s.structureType === STRUCTURE_RAMPART)) continue;
        const structs = pos.lookFor ? pos.lookFor(LOOK_STRUCTURES) : [];
        const hasTower = structs.some(s => s.structureType === STRUCTURE_TOWER)
            || sites.some(s => s.structureType === STRUCTURE_TOWER);
        if (!hasTower) continue;
        try {
            const res = siteBudget.tryPlace(room, 'ramparts', pos, STRUCTURE_RAMPART);
            if (res && res.ok) placed++;
        } catch (e) { /* optional */
        }
    }
    return placed;
}

function stampTowerLayoutMeta(room) {
    if (!room || !room.memory) return;
    applyTowerLayoutVersion(room);
    room.memory.towerSealRev = perimeterRevForTowers();
}

function freezeTowerSeal(room) {
    if (!room || !room.memory) return;
    // A lock before Rampart v3 rewrites the seal is what stuck W9N9 on the
    // pre-wipe ring. Freeze only against that plan.
    if (!rampartPlanCompleted(room)) return;
    room.memory.towerRampartSettled = 1;
    if (!hasCachedSealSpots(room)) return;
    room.memory.towerSealKey = currentSealKey(room);
    room.memory.towerSealLocked = 1;
}

function stampTowerLayout(room) {
    stampTowerLayoutMeta(room);
    freezeTowerSeal(room);
    if (room.memory.dynamicLayout) {
        room.memory.towerReseatTick = Game.time + TOWER_RESEAT_COOLDOWN;
    }
}

function keepExistingTowerHubs(room, hubs, reason) {
    stampTowerLayoutMeta(room);
    freezeTowerSeal(room);
    if (getTowerDeficit(room) > 0) placeTowerSites(room, Math.min(2, getTowerDeficit(room)));
    ensureTowerRamparts(room, hubs);
    return {ok: true, hubs: hubs.slice(), reason: reason || 'existing'};
}

function ensureTowerHubs(room, options) {
    const opts = options || {};
    if (!resolveHub(room)) {
        return {ok: false, hubs: [], reason: 'no_hub'};
    }

    rememberLiveTowers(room);
    const existingNow = resolveTowerHubs(room);
    const reseatSpawn = existingNow.length && towerHubsTooCloseToSpawn(room, existingNow);
    const stampStuck = (existingNow.length && towerHubsOnBlockedTiles(room, existingNow))
        || liveTowersOnBlockedTiles(room);
    const stale = opts.forceSearch || towerLayoutStale(room) || reseatSpawn || stampStuck;
    const combat = roomHasCombatHostiles(room);
    const unsafe = combat || (!stampStuck && roomUnsafeForTowerMove(room));
    if (!stale) {
        const existing = existingNow;
        if (existing.length) {
            if (!isPlannerShadow(room) && !unsafe) {
                relocateOffPlanTowers(room, existing);
            }
            return keepExistingTowerHubs(room, existing, 'existing');
        }
        const recovered = recoverTowerHubsFromWorld(room);
        if (recovered.length && !towerHubsOnBlockedTiles(room, recovered)) {
            commitTowerHubs(room, recovered);
            refreshPerimeterAfterTowerHubs(room);
            stampTowerLayout(room);
            ensureTowerRamparts(room, recovered);
            if (typeof log !== 'undefined' && log.a) {
                log.a(room.name + ': recovered ' + recovered.length + ' tower hub(s) from existing towers', 'PLANNER');
            }
            return {ok: true, hubs: recovered, reason: 'recovered'};
        }
    }

    if (stale && !opts.forceSearch && unsafe && !stampStuck) {
        const existing = resolveTowerHubs(room);
        if (existing.length) {
            return {ok: true, hubs: existing.slice(), reason: 'defer_relocate'};
        }
    }

    let atBunker = false;
    try {
        atBunker = require('planGeomRamparts').roomAllowsBunkerPerimeter(room);
    } catch (e) {
        atBunker = !!(room.controller && room.controller.level >= 6);
    }
    const hasRecordedSeal = !!(room.memory.towerSealLocked
        || (room.memory.towerSealKey && room.memory.towerSealKey !== 'none'));
    let postResetHold = false;
    try {
        postResetHold = !!(typeof global.isPostResetDangerWindow === 'function'
            && global.isPostResetDangerWindow());
    } catch (e) { /* optional */
    }
    // Cold-cache ticks after a global reset can rebuild a slightly different
    // min-cut (structure lists still filling). Don't tear down a recorded layout.
    if (!opts.forceSearch && !stampStuck && !reseatSpawn && existingNow.length
        && hasRecordedSeal && postResetHold) {
        if (!isPlannerShadow(room) && !unsafe) {
            relocateOffPlanTowers(room, existingNow);
        }
        return keepExistingTowerHubs(room, existingNow, 'post_reset_hold');
    }
    try {
        const geom = require('planGeomRamparts');
        if (atBunker && room.memory.perimeterPlanRev !== geom.PERIMETER_PLAN_REV) {
            require('planRamparts').recalculateRampartsForRoom(room, undefined, {destroyOffPlan: true});
            room.memory.perimeterPlanRev = geom.PERIMETER_PLAN_REV;
        } else if (atBunker && !hasCachedSealSpots(room) && !plannerShouldStop() && canAffordMinCut()) {
            // Refill heap cache after a global reset. Never destroyOffPlan here —
            // the old ring is still the live seal.
            require('planRamparts').recalculateRampartsForRoom(room, undefined, {destroyOffPlan: false});
        }
    } catch (e) { /* optional */
    }

    // Don't re-pick against the stamp-ring fallback while the real seal cache
    // is empty. That is what shifted hubs one tile after a global reset.
    if (!opts.forceSearch && !stampStuck && !reseatSpawn && existingNow.length
        && atBunker && !hasCachedSealSpots(room)) {
        if (!isPlannerShadow(room) && !unsafe) {
            relocateOffPlanTowers(room, existingNow);
        }
        return keepExistingTowerHubs(room, existingNow, 'wait_seal_cache');
    }

    const selected = selectTowerHubs(room);
    // Towers that were already standing when planning started stay on the
    // anchor list. Towers built on a pre-wipe ring do not, so the settle
    // pass can move them one at a time onto the finished seal.
    selected.hubs = withBuiltTowers(room, selected.hubs).filter(function (h) {
        return h && !towerTileForbidden(room, h.x, h.y);
    });
    if (!selected.hubs.length) selected.hubs = withBuiltTowers(room, []);
    const existing = resolveTowerHubs(room);
    if (!selected.hubs.length) {
        if (selected.reason === 'no_seal') {
            if (existing.length) ensureTowerRamparts(room, existing);
            return {
                ok: !!existing.length,
                hubs: existing.slice(),
                reason: 'wait_seal',
                candidateCount: 0,
                alongSeal: false,
            };
        }
        if (existing.length) {
            const core = resolveHub(room);
            const reserved = core
                ? collectTowerBlockedKeys(room, core.x, core.y)
                : labTowerReserveKeys(room);
            const kept = [];
            for (let i = 0; i < existing.length; i++) {
                if (!reserved.has(towerTileKey(existing[i].x, existing[i].y))) kept.push(existing[i]);
            }
            if (kept.length) {
                if (kept.length !== existing.length) {
                    commitTowerHubs(room, kept);
                    if (!isPlannerShadow(room) && !unsafe) {
                        relocateOffPlanTowers(room, kept);
                    }
                }
                ensureTowerRamparts(room, kept);
                return {
                    ok: true,
                    hubs: kept.slice(),
                    reason: kept.length === existing.length ? 'search_empty_keep' : 'search_empty_drop_blocked',
                    candidateCount: selected.candidateCount,
                    alongSeal: selected.alongSeal,
                };
            }
        }
        return {
            ok: false,
            hubs: [],
            reason: selected.reason || 'no_candidates',
            candidateCount: selected.candidateCount,
            alongSeal: selected.alongSeal,
        };
    }
    const same = hubsMatch(existing, selected.hubs);
    if (!same) commitTowerHubs(room, selected.hubs);

    let relocated = null;
    if (!isPlannerShadow(room) && !unsafe) {
        relocated = relocateOffPlanTowers(room, selected.hubs);
        if (relocated.destroyed && typeof log !== 'undefined' && log.a) {
            log.a(room.name + ': moved towers — destroyed ' + relocated.destroyed
                + ' off-plan tower(s), ' + relocated.sitesRemoved + ' site(s)', 'PLANNER');
        }
        if (!same || (relocated && relocated.destroyed)) refreshPerimeterAfterTowerHubs(room);
    }
    // Stamp after refresh so the frozen key is the post-tower-wrap seal, not the
    // stamp-ring fallback from a cleared ROOM_RAMPART_SPOTS cache.
    stampTowerLayout(room);
    placeTowerSites(room, 2);
    ensureTowerRamparts(room, selected.hubs);
    if (typeof log !== 'undefined' && log.a && !same) {
        log.a(room.name + ': ' + selected.hubs.length + ' tower hubs along seal (anchors)', 'PLANNER');
    }
    return {
        ok: true,
        hubs: selected.hubs.slice(),
        reason: same ? 'researched_same' : (selected.reason || 'search'),
        candidateCount: selected.candidateCount,
        alongSeal: selected.alongSeal,
        relocated,
    };
}

/** Legacy name — ensure tower hubs exist (writes memory). */
function findTowerHub(room, options) {
    ensureTowerHubs(room, options || {});
}

function ensureAllAnchors(room, options) {
    const opts = options || {};
    const hub = ensureCoreHub(room);
    if (!hub.ok) {
        return {ok: false, hub, towers: null, lab: null};
    }
    const towers = ensureTowerHubs(room, {forceSearch: !!opts.forceTowerSearch});
    const lab = ensureLabHub(room);
    return {ok: true, hub, towers, lab};
}

// ---------------------------------------------------------------------------
// Tower placement (siteBudget only)
// ---------------------------------------------------------------------------

function countMyTowers(room) {
    const list = room.towers || [];
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t && t.my) n++;
    }
    return n;
}

function getTowerDeficit(room) {
    if (!room.controller || !room.controller.my) return 0;
    if (room._towerDeficitTick === Game.time) return room._towerDeficit;
    // Missing towers count even with no hubs — otherwise the room never enters
    // SOFT_LAYOUT. Ignore same-tick pending: createConstructionSite OK on
    // memhack does not mean a site exists, and it was zeroing the deficit.
    const allowed = CONTROLLER_STRUCTURES[STRUCTURE_TOWER][room.controller.level] || 0;
    const current = countMyTowers(room)
        + countLiveRoomConstructionSitesOfType(room.name, STRUCTURE_TOWER);
    const n = Math.max(0, allowed - current);
    room._towerDeficit = n;
    room._towerDeficitTick = Game.time;
    return n;
}

function invalidateRoomCaches(room) {
    if (room._invalidateStructureCaches) room._invalidateStructureCaches();
    invalidateRoomConstructionSiteCache(room);
}

/**
 * Drop idle (then low-progress) roads/barriers in `target` so a tower can take
 * a construction-site slot. Used for both the local room cap and the global 100.
 * @returns {number} sites removed
 */
function removeReclaimableSitesInRoom(target, want) {
    if (want <= 0 || !target) return 0;
    let freed = 0;
    const sites = target.constructionSites || [];
    const removeSites = (list) => {
        for (let i = 0; i < list.length; i++) {
            if (freed >= want) break;
            try {
                if (list[i].remove() === OK) freed++;
            } catch (e) { /* ignore */
            }
        }
    };

    const reclaim = [STRUCTURE_ROAD, STRUCTURE_WALL, STRUCTURE_RAMPART];
    for (let t = 0; t < reclaim.length; t++) {
        if (freed >= want) break;
        const type = reclaim[t];
        removeSites(sites.filter(s => s.structureType === type && !s.progress));
    }
    if (freed < want) {
        const low = sites
            .filter(s =>
                (s.structureType === STRUCTURE_ROAD
                    || s.structureType === STRUCTURE_WALL
                    || s.structureType === STRUCTURE_RAMPART)
                && s.progress > 0
                && s.progress < Math.max(1, (s.progressTotal || 1) * 0.25))
            .sort((a, b) => a.progress - b.progress);
        removeSites(low);
    }
    if (freed) {
        markFreedSiteSlots(target);
        invalidateRoomCaches(target);
    }
    return freed;
}

/**
 * Free a site slot for a tower. Local reclaim first; if this room has nothing
 * to drop and the global cap is full, steal idle roads/barriers from other
 * owned rooms (0 local sites otherwise starve towers forever).
 * @returns {number} sites removed
 */
function freeSiteSlotsForTowers(room, want) {
    if (want <= 0 || isPlannerShadow(room)) return 0;
    if (canPlaceConstructionSite(room)) return 0;

    let freed = removeReclaimableSitesInRoom(room, want);
    if (freed < want && globalConstructionSiteBudget() <= 0) {
        const idle = [];
        const low = [];
        for (const id in Game.constructionSites) {
            const s = Game.constructionSites[id];
            if (!s || !s.pos || s.pos.roomName === room.name) continue;
            const t = s.structureType;
            if (t !== STRUCTURE_ROAD && t !== STRUCTURE_WALL && t !== STRUCTURE_RAMPART) continue;
            if (!s.progress) idle.push(s);
            else if (s.progress < Math.max(1, (s.progressTotal || 1) * 0.25)) low.push(s);
        }
        low.sort((a, b) => a.progress - b.progress);
        const steal = idle.concat(low);
        const stolenFrom = Object.create(null);
        for (let i = 0; i < steal.length && freed < want; i++) {
            try {
                if (steal[i].remove() !== OK) continue;
                freed++;
                stolenFrom[steal[i].pos.roomName] = (stolenFrom[steal[i].pos.roomName] || 0) + 1;
            } catch (e) { /* ignore */
            }
        }
        if (freed) {
            markFreedSiteSlots(room);
            invalidateRoomCaches(room);
            for (const name in stolenFrom) {
                const other = Game.rooms[name];
                if (other) invalidateRoomCaches(other);
                if (typeof log !== 'undefined' && log.a) {
                    log.a(room.name + ' reclaimed ' + stolenFrom[name] + ' site(s) from '
                        + name + ' for towers', 'PLANNER');
                }
            }
        }
    } else if (freed && typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' removed ' + freed + ' site(s) to free slots for towers', 'PLANNER');
    }
    return freed;
}

function towerTileBlockedForPlacement(pos) {
    if (!pos || !pos.lookFor) {
        return !!(pos.checkForAllStructure && pos.checkForAllStructure())
            || !!(pos.checkForConstructionSites && pos.checkForConstructionSites());
    }
    const structs = pos.lookFor(LOOK_STRUCTURES) || [];
    for (let i = 0; i < structs.length; i++) {
        const t = structs[i].structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART) continue;
        return true;
    }
    if (typeof LOOK_RUINS !== 'undefined' && pos.lookFor(LOOK_RUINS).length) return true;
    return (pos.lookFor(LOOK_CONSTRUCTION_SITES) || []).length > 0;
}

/**
 * Free a tower hub tile for STRUCTURE_TOWER (parity with spawn clearSpawnTile).
 * Any non-tower site occupies the tile — a progressed rampart/wall site would
 * otherwise block the hub forever. Soft obstacles (extension/container/wall)
 * are destroyed; roads and built ramparts can share the tile.
 * @returns {boolean} true if anything was removed/destroyed
 */
function towerMayClaimExtensionTile(room, pos) {
    const hub = resolveHub(room);
    if (!hub || !pos) return false;
    const terrain = Game.map.getRoomTerrain(room.name);
    const walls = sampleHubWallTiles(room, hub.x, hub.y, terrain);
    if (!walls.length) return false;
    return minDistToWalls(pos.x, pos.y, walls) <= TOWER_SEAL_BAND_MAX;
}

function clearTowerHubBlockers(room, pos) {
    let changed = false;

    const sites = pos.lookFor ? pos.lookFor(LOOK_CONSTRUCTION_SITES) : [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (site.structureType === STRUCTURE_TOWER) continue;
        try {
            site.remove();
            changed = true;
        } catch (e) { /* ignore */
        }
    }

    const structs = pos.lookFor ? pos.lookFor(LOOK_STRUCTURES) : [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s.structureType === STRUCTURE_TOWER) continue;
        if (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_ROAD) continue;
        // Soft obstacles only — do not destroy storage/terminal/spawn on a bad hub tile.
        if (s.structureType !== STRUCTURE_EXTENSION && s.structureType !== STRUCTURE_CONTAINER
            && s.structureType !== STRUCTURE_WALL) {
            continue;
        }
        if (s.structureType === STRUCTURE_EXTENSION
            && !(room.memory && room.memory.dynamicLayout && towerMayClaimExtensionTile(room, pos))) {
            continue;
        }
        try {
            if (!require('planRoads').mayRemoveBuilt(room, s, 'tower-hub')) continue;
            if (s.destroy() === OK) {
                changed = true;
                if (typeof log !== 'undefined' && log.a) {
                    log.a(room.name + ': cleared ' + s.structureType + ' on tower hub ('
                        + pos.x + ',' + pos.y + ')', 'PLANNER');
                }
            }
        } catch (e) { /* ignore */
        }
    }

    if (changed) invalidateRoomCaches(room);
    return changed;
}

function placeTowerSites(room, maxPerCall) {
    const limit = maxPerCall === undefined ? 1 : maxPerCall;
    const attempts = [];
    let placed = 0;

    if (!room.controller || !room.controller.my) {
        return {placed: 0, attempts, code: FailureCodes.RCL_GATE};
    }
    let hubs = resolveTowerHubs(room);
    let search = null;
    const coreHub = resolveHub(room);
    if (hubs && hubs.length
        && (towerHubsTooCloseToSpawn(room, hubs) || towerHubsOnBlockedTiles(room, hubs))) {
        hubs = [];
    }
    if (!hubs || !hubs.length) {
        search = selectTowerHubs(room);
        if (search.hubs && search.hubs.length) {
            commitTowerHubs(room, search.hubs);
            if (!isPlannerShadow(room)) {
                relocateOffPlanTowers(room, search.hubs);
                refreshPerimeterAfterTowerHubs(room);
            }
            hubs = search.hubs;
        } else {
            return {
                placed: 0,
                attempts,
                code: FailureCodes.PLAN_EMPTY,
                search,
            };
        }
    }
    if (coreHub) {
        const spawnTiles = spawnTilesForTowers(room, coreHub);
        hubs = hubs.filter(h => !tooCloseToSpawn(h.x, h.y, spawnTiles));
        if (!hubs.length) {
            return {placed: 0, attempts, code: FailureCodes.PLAN_EMPTY, reason: 'spawn_clearance'};
        }
    }

    const shadow = isPlannerShadow(room);

    for (let n = 0; n < limit; n++) {
        if (getTowerDeficit(room) <= 0) break;

        let req = siteBudget.request(room, 'towers', 1);
        if (req.allowed < 1 && !shadow) {
            const freed = freeSiteSlotsForTowers(room, 1);
            if (freed > 0) req = siteBudget.request(room, 'towers', 1);
        }
        if (req.allowed < 1) {
            attempts.push({ok: false, code: req.code, budget: true});
            const plan = getPlan(room);
            if (plan && req.code) {
                pushFailure(plan, {
                    code: req.code,
                    layer: 'towers',
                    detail: req,
                    tick: Game.time,
                    source: 'planAnchors.placeTowerSites',
                });
            }
            break;
        }

        let didPlace = false;
        // Try every hub, not just the first `allowed`. At RCL5 only 2 towers
        // are allowed; if those two tiles are extensions the rest were never
        // attempted. Prefer tiles that are already clear — same-tick
        // destroy/remove still occupies the tile on memhack.
        for (let i = 0; i < hubs.length; i++) {
            const x = hubs[i].x;
            const y = hubs[i].y;
            const pos = new RoomPosition(x, y, room.name);
            if (towerTileBlockedForPlacement(pos)) continue;

            if (shadow) {
                attempts.push({ok: true, shadow: true, x, y});
                placed++;
                didPlace = true;
                break;
            }

            const res = siteBudget.tryPlace(room, 'towers', pos, STRUCTURE_TOWER);
            attempts.push({ok: res.ok, result: res.result, code: res.code, x, y, shadow: res.shadow});
            if (res.ok) {
                placed++;
                didPlace = true;
                try {
                    siteBudget.tryPlace(room, 'ramparts', pos, STRUCTURE_RAMPART);
                } catch (e) { /* protective pass retries */
                }
                break;
            }
            if (res.code === FailureCodes.SITE_BUDGET_GLOBAL
                || res.code === FailureCodes.SITE_BUDGET_ROOM
                || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
                break;
            }
        }
        if (didPlace) continue;

        // Clear blocked hubs, then retry once (official destroy is same-tick;
        // memhack may still fail and land the site next tick).
        if (!shadow) {
            const need = Math.max(1, getTowerDeficit(room));
            let cleared = 0;
            for (let i = 0; i < hubs.length && cleared < need; i++) {
                const pos = new RoomPosition(hubs[i].x, hubs[i].y, room.name);
                if (!towerTileBlockedForPlacement(pos)) continue;
                if (clearTowerHubBlockers(room, pos)) cleared++;
            }
            if (cleared) attempts.push({ok: false, code: FailureCodes.TILE_BLOCKED, cleared});
            for (let i = 0; i < hubs.length; i++) {
                const x = hubs[i].x;
                const y = hubs[i].y;
                const pos = new RoomPosition(x, y, room.name);
                if (towerTileBlockedForPlacement(pos)) continue;
                const res = siteBudget.tryPlace(room, 'towers', pos, STRUCTURE_TOWER);
                attempts.push({ok: res.ok, result: res.result, code: res.code, x, y, retry: true});
                if (res.ok) {
                    placed++;
                    didPlace = true;
                    try {
                        siteBudget.tryPlace(room, 'ramparts', pos, STRUCTURE_RAMPART);
                    } catch (e) { /* optional */
                    }
                    break;
                }
            }
        }
        if (!didPlace) break;
    }

    return {placed, shadow: shadow || undefined, attempts, search: search || undefined};
}

/** Legacy API: number of sites placed. */
function placeTowerSitesUpToDeficit(room, maxPerCall) {
    return placeTowerSites(room, maxPerCall).placed || 0;
}

/** Legacy API: place one tower site if possible. */
function buildTowersFromHubs(room) {
    return placeTowerSites(room, 1).placed > 0;
}

function auditTowerHubTiles(room) {
    const hubs = resolveTowerHubs(room);
    const coreHub = resolveHub(room);
    const level = room.controller && room.controller.level;
    const allowed = level ? CONTROLLER_STRUCTURES[STRUCTURE_TOWER][level] : 0;
    const terrain = Game.map.getRoomTerrain(room.name);
    const lastSiteError = room.memory.plannerLastSiteError;
    const search = (!hubs || !hubs.length) ? selectTowerHubs(room) : null;
    const blockedKeys = coreHub ? collectTowerBlockedKeys(room, coreHub.x, coreHub.y) : new Set();
    return {
        rcl: level,
        allowed,
        coreHub: coreHub ? {x: coreHub.x, y: coreHub.y} : null,
        search: search && {
            reason: search.reason,
            candidateCount: search.candidateCount,
            alongSeal: search.alongSeal,
            emergency: search.emergency,
            found: (search.hubs || []).length,
        },
        current: countMyTowers(room)
            + countLiveRoomConstructionSitesOfType(room.name, STRUCTURE_TOWER),
        pendingSites: countRoomConstructionSitesOfType(room.name, STRUCTURE_TOWER)
            - countLiveRoomConstructionSitesOfType(room.name, STRUCTURE_TOWER),
        siteBudget: roomConstructionSiteBudget(room),
        canPlace: canPlaceConstructionSite(room),
        totalSites: countRoomConstructionSites(room.name),
        inStamp: {
            dynamic: !!(room.memory && room.memory.dynamicLayout),
            hubs: towerHubsOnBlockedTiles(room, hubs),
            live: liveTowersOnBlockedTiles(room),
        },
        hubs: hubs.map(function (h) {
            const x = h.x;
            const y = h.y;
            const pos = new RoomPosition(x, y, room.name);
            const structure = pos.checkForAllStructure && pos.checkForAllStructure();
            const site = pos.checkForConstructionSites && pos.checkForConstructionSites();
            return {
                x,
                y,
                terrain: terrain.get(x, y) === TERRAIN_MASK_WALL ? 'wall' : 'clear',
                structure: structure && structure.structureType,
                site: site && site.structureType,
                siteProgress: site && site.progress,
                blocked: !!(structure || site),
                inStamp: blockedKeys.has(towerTileKey(x, y)),
            };
        }),
        lastSiteError: lastSiteError && {
            tick: lastSiteError.tick,
            age: Game.time - lastSiteError.tick,
            structureType: lastSiteError.structureType,
            result: lastSiteError.result,
        },
    };
}

// ---------------------------------------------------------------------------
// Tower layout reset (always budgeted place)
// ---------------------------------------------------------------------------

function getLiveTowerStructures(room) {
    invalidateRoomCaches(room);
    if (room.__nativeFind) {
        try {
            return room.__nativeFind(FIND_MY_STRUCTURES, {filter: {structureType: STRUCTURE_TOWER}}) || [];
        } catch (e) { /* fall through */
        }
    }
    return room.find(FIND_MY_STRUCTURES, {filter: {structureType: STRUCTURE_TOWER}});
}

function getLiveTowerSites(room) {
    invalidateRoomCaches(room);
    if (room.__nativeFind) {
        try {
            return room.__nativeFind(FIND_CONSTRUCTION_SITES, {filter: {structureType: STRUCTURE_TOWER}}) || [];
        } catch (e) { /* fall through */
        }
    }
    return room.find(FIND_CONSTRUCTION_SITES, {filter: {structureType: STRUCTURE_TOWER}});
}

function wipeTowersInRoom(room) {
    // No caller. A full wipe is not a planner path: at most one illegal tower.
    const hubs = resolveTowerHubs(room);
    const moved = relocateOffPlanTowers(room, hubs.length ? hubs : [{x: 0, y: 0}]);
    return {towers: moved.destroyed || 0, sites: moved.sitesRemoved || 0, failed: 0};
}

function resetTowerLayoutForRoom(room) {
    if (!room || !room.controller || !room.controller.my) {
        return {roomName: room && room.name, skipped: true, reason: 'not owned'};
    }
    if (!resolveHub(room)) {
        return {roomName: room.name, skipped: true, reason: 'no hub'};
    }
    // Shadow canary: refuse a layout pass (console must go live first).
    if (isPlannerShadow(room)) {
        return {
            roomName: room.name,
            skipped: true,
            reason: 'shadow',
            hint: "planner.enable(['" + room.name + "']) without shadow, or reset after disable shadow",
        };
    }
    if (room.memory.towerLayoutVersion === TOWER_LAYOUT_VERSION) {
        return {
            roomName: room.name,
            skipped: true,
            reason: 'version_current',
            towerLayoutVersion: TOWER_LAYOUT_VERSION,
            towers: getLiveTowerStructures(room).length,
        };
    }

    const before = getLiveTowerStructures(room).length;
    const oldTowerHubs = resolveTowerHubs(room).length;
    ensureTowerHubs(room, {forceSearch: true});
    const after = getLiveTowerStructures(room).length;
    const destroyed = Math.max(0, before - after);
    const newTowerHubs = resolveTowerHubs(room).length;

    syncAnchorsToPlan(room);
    const res = placeTowerSites(room, getTowerDeficit(room));
    const towerSitesPlaced = (res && res.placed) || 0;
    stampTowerLayout(room);
    ensureTowerRamparts(room, resolveTowerHubs(room));
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' tower layout migrate v' + TOWER_LAYOUT_VERSION
            + ': destroyed ' + destroyed + ' tower(s), kept ' + after
            + ', hubs ' + oldTowerHubs + '->' + newTowerHubs
            + ', placed ' + towerSitesPlaced + ' site(s)', 'PLANNER');
    }

    return {
        roomName: room.name,
        wiped: {towers: destroyed, sites: 0, failed: 0},
        oldTowerHubs,
        newTowerHubs,
        towerHubs: resolveTowerHubs(room),
        towerSitesPlaced,
        towerPlacePath: 'budget',
        towerLayoutVersion: TOWER_LAYOUT_VERSION,
    };
}

/** After Rampart v3 rewrites the seal, move tower sites onto it the same tick. */
function reseatTowersAfterRampartPlan(room) {
    if (!room || !room.memory || room.memory.towerRampartSettled) return null;
    if (!towerSitesReady(room)) return null;
    return ensureTowerHubs(room);
}

function queueTowerLayoutReset(roomNames) {
    const pending = (Memory.towerLayoutResetQueue || []).slice();
    const seen = new Set(pending);
    let added = 0;
    const list = Array.isArray(roomNames) ? roomNames : (roomNames ? [roomNames] : []);
    for (let i = 0; i < list.length; i++) {
        const name = list[i];
        if (!name || seen.has(name)) continue;
        seen.add(name);
        pending.push(name);
        added++;
    }
    if (pending.length) Memory.towerLayoutResetQueue = pending;
    else delete Memory.towerLayoutResetQueue;
    return {queued: pending.length, added};
}

/** Drop no-vision queue entries after this many consecutive misses. */
const TOWER_RESET_NO_VISION_MAX = 50;

function processTowerLayoutResetQueue() {
    const queue = Memory.towerLayoutResetQueue;
    if (!queue || !queue.length) return null;

    const roomName = queue.shift();
    const room = Game.rooms[roomName];
    if (!room) {
        // Temporary no-vision: requeue at end; drop after many misses.
        if (!Memory._plannerTowerResetMiss) Memory._plannerTowerResetMiss = {};
        const misses = (Memory._plannerTowerResetMiss[roomName] || 0) + 1;
        Memory._plannerTowerResetMiss[roomName] = misses;
        if (misses < TOWER_RESET_NO_VISION_MAX) {
            queue.push(roomName);
        } else {
            delete Memory._plannerTowerResetMiss[roomName];
        }
        if (queue.length) Memory.towerLayoutResetQueue = queue;
        else delete Memory.towerLayoutResetQueue;
        return {
            roomName,
            error: 'no vision',
            requeued: misses < TOWER_RESET_NO_VISION_MAX,
            misses,
            remaining: queue.length,
        };
    }

    if (Memory._plannerTowerResetMiss) {
        delete Memory._plannerTowerResetMiss[roomName];
    }
    if (!queue.length) delete Memory.towerLayoutResetQueue;
    else Memory.towerLayoutResetQueue = queue;

    const result = resetTowerLayoutForRoom(room);
    result.remaining = queue.length;
    return result;
}

function roomHasBuiltCollar(room) {
    if (!room) return false;
    if (room.storage || room.terminal) return true;
    return !!(room.spawns && room.spawns.length);
}

function clearHubAnchor(room) {
    if (!room || !room.memory) return;
    const plan = getPlan(room);
    if (plan && plan.anchors) plan.anchors.hub = null;
    delete room.memory.bunkerHub;
    delete room.memory.hubSearchFailTick;
    delete room.memory.hubCollarSnapTick;
    room._hub = undefined;
    clearDynamicLayoutMemory(room);
}

/**
 * Empty dynamic rooms that landed in a spawn-trapping pocket. Skip once a
 * spawn/storage/terminal exists — moving the hub then orphans the collar.
 */
function maybeReseatBoxedDynamicHub(room) {
    // Never drop a stored hub to search again. A nuke removes the collar and
    // the re-search was landing on a different tile (W17N3, gen-controller-against-wall).
    if (resolveHub(room)) return false;
    if (!room || !room.memory || !room.memory.dynamicLayout) return false;
    if (roomHasBuiltCollar(room)) return false;
    const hub = resolveHub(room);
    if (!hub) return false;
    const anchors = hubSearchAnchors(room);
    if (coreBlockOpen(hub, anchors)) return false;
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' dynamic hub (' + hub.x + ',' + hub.y
            + ') has no 4x4 footprint — re-searching.', 'PLANNER');
    }
    clearHubAnchor(room);
    return findHub(room);
}

function hubScoreSnapshot(room, hub) {
    if (!hub) return null;
    const sources = room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES);
    const anchors = hubSearchAnchors(room, sources);
    const geom = require('planGeomRamparts');
    const terrain = anchors.terrain;
    const dynamic = !!(room.memory && room.memory.dynamicLayout);
    const tmpl = dynamic ? coreTemplate : bunkerTemplate;
    const eco = hubEconomyParts(room, hub, sources);
    const sectors = geom.countOpenExitSectors(terrain, hub.x, hub.y);
    const offs = spawnOffsets();
    const spawnTiles = [];
    for (let i = 0; i < offs.length; i++) {
        spawnTiles.push({x: hub.x + offs[i].x, y: hub.y + offs[i].y});
    }
    return {
        x: hub.x,
        y: hub.y,
        sectors,
        band: hubDefenseBand(sectors),
        ring: geom.countOpenStampRing(terrain, hub.x, hub.y, geom.templateStampRadius(tmpl)),
        sourceDist: eco.sourceDist,
        controllerDist: eco.controllerDist,
        centroid: eco.centroid,
        centroidDist: eco.centroidDist,
        economy: Math.round(eco.economy * 10) / 10,
        stampFits: isValidHubPosition(hub, room, sources, anchors),
        block4x4: coreBlockOpen(hub, anchors),
        spawnEgress: coreHasSpawnEgress(hub, anchors),
        spawnTiles,
    };
}

/** Console: defensibility + spawn-apron check for the current hub. */
function inspectHub(room) {
    if (!room) return {error: 'no room'};
    const hub = resolveHub(room);
    return {
        room: room.name,
        mode: getPlanMode(room),
        dynamicLayout: !!(room.memory && room.memory.dynamicLayout),
        hub: hubScoreSnapshot(room, hub),
        rank: '4x4, then choke band (1–3 sectors tie) → centroid economy → ring',
    };
}

/** Console: score an arbitrary tile the same way reseat ranks candidates. */
function scoreHubTile(room, x, y) {
    if (!room) return {error: 'no room'};
    if (x == null || y == null) return {error: 'need x,y', room: room.name};
    const score = hubScoreSnapshot(room, {x: +x, y: +y});
    const sources = room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES);
    const anchors = hubSearchAnchors(room, sources);
    return {
        room: room.name,
        ok: coreCandidateDistanceOk(room, +x, +y, sources)
            && score.block4x4
            && coreStampsTerrainValid(room, +x, +y, {requireLink: true}, anchors),
        current: hubScoreSnapshot(room, resolveHub(room)),
        tile: score,
    };
}

/**
 * Console: drop the planned hub and re-search with a 4x4 footprint + defense rank.
 * Refuses when storage/terminal exist unless {force:true}. An existing spawn
 * that is off the new stamp is left for you to destroy.
 */
function reseatHub(room, options) {
    if (!room) return {error: 'no room'};
    const force = !!(options && options.force);
    const before = resolveHub(room);
    const beforeScore = hubScoreSnapshot(room, before);
    const builtHeavy = !!(room.storage || room.terminal);
    if (builtHeavy && !force) {
        return {
            error: 'developed-collar',
            room: room.name,
            hub: beforeScore,
            hint: 'planner.reseatHub(name, {force:true}) re-searches. Destroy off-plan storage/terminal/spawn yourself.',
        };
    }
    clearHubAnchor(room);
    const ok = findHub(room);
    const after = resolveHub(room);
    const spawn = room.spawns && room.spawns[0];
    const spawnOnPlan = !!(after && spawn && spawnOnCoreStamp(after, spawn));
    return {
        room: room.name,
        ok: !!ok && !!after,
        mode: getPlanMode(room),
        before: beforeScore,
        after: hubScoreSnapshot(room, after),
        orphanSpawn: !!(spawn && !spawnOnPlan),
        hint: spawn && !spawnOnPlan
            ? 'Destroy the off-plan spawn (and its site), then planner.ensureSpawn(room) places the stamp spawn.'
            : undefined,
    };
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

function inspectAnchors(room) {
    const plan = getPlan(room);
    const validateUntil = room.memory.hubExtensionValidateTick || 0;
    const labFailUntil = room.memory.labHubSearchFailed || 0;
    const resolved = {
        hub: resolveHub(room),
        towers: resolveTowerHubs(room),
        lab: resolveLabHub(room),
    };
    return {
        room: room.name,
        legacy: {
            bunkerHub: room.memory.bunkerHub || null,
            dynamicLayout: !!room.memory.dynamicLayout,
            towerHubs: room.memory.towerHubs || null,
            labHub: room.memory.labHub || null,
            labHubPartial: !!room.memory.labHubPartial,
            towerLayoutVersion: room.memory.towerLayoutVersion,
        },
        plan: plan ? {
            mode: plan.mode,
            anchors: plan.anchors,
            authority: plan.meta && plan.meta.authority,
        } : null,
        /** Effective anchors used for placement (plan first). */
        resolved,
        hubValid: !!resolved.hub,
        stampFits: !!(resolved.hub && isValidHubPosition(resolved.hub, room)),
        hubScore: hubScoreSnapshot(room, resolved.hub),
        hubValidate: {
            cooldownUntil: validateUntil || null,
            onCooldown: validateUntil > Game.time,
            remaining: validateUntil > Game.time ? validateUntil - Game.time : 0,
            period: HUB_EXTENSION_VALIDATE_COOLDOWN,
        },
        labSearch: {
            failedUntil: labFailUntil || null,
            onCooldown: labFailUntil > Game.time,
            remaining: labFailUntil > Game.time ? labFailUntil - Game.time : 0,
        },
        towerLayout: {
            version: room.memory.towerLayoutVersion,
            target: TOWER_LAYOUT_VERSION,
            stale: towerLayoutStale(room),
            drifted: dynamicSealDrifted(room),
            locked: !!room.memory.towerSealLocked,
            cachedSeal: hasCachedSealSpots(room),
            sealKey: room.memory.towerSealKey || null,
            sealRev: room.memory.towerSealRev != null ? room.memory.towerSealRev : null,
            targetRev: perimeterRevForTowers(),
            resetQueue: typeof Memory !== 'undefined' ? (Memory.towerLayoutResetQueue || []) : [],
            pendingReset: typeof Memory !== 'undefined'
                && Array.isArray(Memory.towerLayoutResetQueue)
                && Memory.towerLayoutResetQueue.indexOf(room.name) !== -1,
        },
        towerDeficit: getTowerDeficit(room),
        canPlace: canPlaceConstructionSite(room),
        towerSites: countRoomConstructionSitesOfType(room.name, STRUCTURE_TOWER),
        towersBuilt: room.towers ? room.towers.length : 0,
        hubTiles: auditTowerHubTiles(room),
    };
}

module.exports = {
    rememberLiveTowers,
    TOWER_LAYOUT_VERSION,
    TOWER_HUB_MIN_DIST,
    TOWER_HUB_MAX_DIST,
    MAX_TOWER_HUBS,
    HUB_EXTENSION_VALIDATE_COOLDOWN,
    // Dual-write / plan-first
    syncAnchorsToPlan,
    commitCoreHub,
    commitTowerHubs,
    commitLabHub,
    clearLabHubAnchor,
    removeLabSitesOnHub,
    resolveHub,
    resolveTowerHubs,
    resolveLabHub,
    // Hub
    findHub,
    hubCheck,
    findCoreHub,
    ensureCoreHub,
    validateHubExtensionCapacity,
    maybePromoteUnfitStampToDynamic,
    reclassifyHub,
    inspectHub,
    scoreHubTile,
    reseatHub,
    // Lab
    findLabHub,
    ensureLabHub,
    planLabsAfterSeal,
    reserveCoreCorridor,
    isLabTemplateTileOpen,
    labPlacementTiles,
    abandonLabCluster,
    // Towers
    selectTowerHubs,
    recoverTowerHubsFromWorld,
    ensureTowerHubs,
    findTowerHub,
    ensureAllAnchors,
    getTowerDeficit,
    placeTowerSites,
    placeTowerSitesUpToDeficit,
    buildTowersFromHubs,
    auditTowerHubTiles,
    clearTowerHubBlockers,
    resetTowerLayoutForRoom,
    reseatTowersAfterRampartPlan,
    queueTowerLayoutReset,
    processTowerLayoutResetQueue,
    inspectAnchors,
};
