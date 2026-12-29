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
    fastfillStampLeavesExits,
    fastfillStampBlocksCorridor,
    fastfillStampTrafficOk,
    fastfillStampKeyPaths,
    fastfillStampHarvestOk,
    fastfillLabsFit,
    fastfillCountOpenExtensions,
    fastfillCountHopExtensions,
    fastfillFitRotation,
    fastfillFitStamp,
    applyFastfillAnchors,
    geomFor,
    geomForRoom,
    FASTFILL_STANDOFF_CORE,
    FASTFILL_SEAT_OFFSETS,
    FASTFILL_BUFFER_OFFSETS,
    FASTFILL_ROAD_OFFSETS,
    stampForRoom,
    roomLayoutMode,
    fastfillRotationOf,
    fastfillVariantOf,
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
    provisionalLabCenter,
    DYNAMIC_EXTENSION_FLOOR,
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
    roomForcedFastfill,
    rebuildActive,
    startRebuild,
    wipePackedLayoutLayers,
    applyFastfillConvert,
    selectFreshPlanMode,
} = require('planDoc');
const siteBudget = require('planSiteBudget');
const {isPlannerShadow} = require('planFlag');
const {
    plannerShouldStop, canAffordMinCut, cpuBudgetExhausted, noteHeavySolve, constructionLayoutRun,
    plannerCpuSpent, PLANNER_TICK_BUDGET, enterPlannerUnit, plannerTickBudgetExhausted,
} = require('planState');
const planLabs = require('planLabs');
const {
    isValidXY,
    clearLabHubAnchor,
} = require('planAnchorsDoc');

const LAB_HUB_SEARCH_COOLDOWN = 500;
const LAB_HUB_SEARCH_CPU_RESERVE = planLabs.LAB_CPU_RESERVE;
const LAB_OCTALS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
const HUB_EXTENSION_VALIDATE_COOLDOWN = 500;
const HUB_COLLAR_SNAP_COOLDOWN = 50;
const HUB_SEARCH_MIN = 7;
const HUB_SEARCH_MAX = 42;
const HUB_SEARCH_FAIL_COOLDOWN = 500;
// A hub search yields (and resumes next tick) after this share of Game.cpu.limit.
const HUB_SEARCH_SLICE_FRAC = 0.05;
// Shared cap on hub-search CPU across every room in one tick.
const HUB_SEARCH_TICK_FRAC = 0.1;
// A deferred search (yield or CPU bail-out) waits this many ticks before resuming.
const HUB_SEARCH_DEFER_COOLDOWN = 4;
const FASTFILL_SEARCH_TILES = 120;
const FASTFILL_SEARCH_KEEP = 16;
const FASTFILL_PICK_PER_TICK = 2;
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

/**
 * Mirror legacy keys into plan (or plan to legacy when V2). Prefer ensurePlan resync.
 * Safe to call after direct legacy writes.
 */
function syncAnchorsToPlan(room) {
    if (!room || !room.memory) return null;
    return ensurePlan(room, {resync: true});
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
    delete room.memory._perimeterDirty;
    try {
        require('planGeomRamparts').invalidateRampartSpots(room);
    } catch (e) { /* optional */
    }
    commitTowerHubs(room, []);
    // The accepted lab cluster belongs to the old seal and hub: search again
    // inside the new seal (live labs are not a plan during a dynamic rebuild).
    delete room.memory.labClusterCache;
    delete room.memory.labHubSearchFailed;
    room._labJob = null;
    room._labBuilt = null;
    room._labMaskKey = null;
    // Lab stamp is chosen from the core hub. Drop the planned hub so the next
    // ensureLabHub recovers from live labs or re-searches at the new origin.
    clearLabHubAnchor(room);
}

function commitCoreHub(room, hub, options) {
    if (!isValidXY(hub)) return false;
    const prev = resolveHub(room);
    let fastfill = !!(options && options.fastfill);
    // A bunker/dynamic room, or any room that already has economy buildings,
    // cannot be flipped into fastfill from this writer unless forceFastfill.
    if (fastfill && getPlanMode(room) !== 'fastfill' && !roomEligibleForFastfill(room)
        && !(options && options.recoverFastfill)) {
        fastfill = false;
    }
    const dynamic = !!(options && options.dynamicLayout) && !fastfill;
    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (fastfill && !plan) fastfill = false;
    if (plan) {
        plan.anchors.hub = {x: hub.x, y: hub.y};
        plan.mode = fastfill ? 'fastfill' : (dynamic ? 'dynamic' : 'bunker');
        if (fastfill) {
            const rot = options && options.fastfillRot;
            applyFastfillAnchors(plan, hub, rot, options && options.fastfillVariant);
            pinFastfillLabsAndTowers(room, hub, rot, options && options.fastfillVariant);
        } else {
            delete plan.anchors.seats;
            delete plan.anchors.buffers;
            delete plan.anchors.fastfillRot;
            delete plan.anchors.fastfillVariant;
        }
        plan.meta.authority = 'plan';
        // Mirror bunkerHub so a Memory-wiped nuke replan (and inferHubFromLiveCollar
        // after the collar is gone) still has the committed origin.
        syncToLegacy(room, plan, {anchors: true});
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
        syncToLegacy(room, plan);
    } else {
        room.memory.towerHubs = list;
    }
    // Version gate still on memory for clearance/reset consumers.
    room.memory.towerLayoutVersion = TOWER_LAYOUT_VERSION;
    room._towerDeficitTick = undefined;
    // Do not clear ROOM_RAMPART_SPOTS: currentSealKey would fall back to the
    // stamp ring and the next tick would destroy the towers just committed.
    return list;
}

function labCapFromRoom(room) {
    const plan = room && room.memory && room.memory.plan;
    if (plan && plan.anchors && plan.anchors.labCap != null) return plan.anchors.labCap | 0;
    if (room && room.memory && room.memory.labCap != null) return room.memory.labCap | 0;
    // A partial hub is a cook stamp still growing toward 10 (RCL6/7 build-up).
    // Its padded tiles are not a finished boost pack.
    if ((plan && plan.anchors && plan.anchors.labPartial) || (room && room.memory && room.memory.labHubPartial)) return 10;
    const cache = room && room.memory && room.memory.labClusterCache;
    if (cache && cache.tiles && cache.tiles.length) return cache.tiles.length | 0;
    return 10;
}

function labRoleFromTiles(n) {
    return (n | 0) < 10 ? 'boost' : 'cook';
}

function commitLabHub(room, lab, partial, extra) {
    if (!isValidXY(lab)) return false;
    const n = extra && extra.cap != null ? (extra.cap | 0)
        : (extra && extra.tiles && extra.tiles.length) || labCapFromRoom(room);
    const role = (extra && extra.role) || labRoleFromTiles(n);
    const cap = n > 0 ? n : (role === 'boost' ? 4 : 10);
    // Boost packs are a finished plan, not a partial 10-stamp.
    const isPartial = role === 'boost' ? false : !!partial;
    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (plan) {
        plan.anchors.lab = {x: lab.x, y: lab.y};
        plan.anchors.labPartial = isPartial;
        plan.anchors.labCap = cap;
        plan.anchors.labRole = role;
        plan.meta.authority = 'plan';
        syncToLegacy(room, plan);
    }
    // Always mirror. syncToLegacy only writes anchors when opts.anchors is set,
    // and getPlan() can reject a mid-rebuild doc, leaving resolveLabHub empty
    // and re-logging a "placed" ALERT every planner visit.
    if (room.memory) {
        room.memory.labHub = {x: lab.x, y: lab.y};
        if (isPartial) room.memory.labHubPartial = true;
        else delete room.memory.labHubPartial;
        room.memory.labCap = cap;
        room.memory.labRolePlan = role;
    }
    delete room.memory.labHubSearchFailed;
    try {
        require('planGeomRamparts').invalidateRampartSpots(room, {soft: true});
    } catch (e) { /* optional */
    }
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
    // A staged rebuild moved the hub on purpose; the old collar is off-plan.
    if (rebuildActive(room)) return false;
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

/**
 * Compactness of a dynamic base around a hub. The base needs roughly
 * COMPACT_BLOB open tiles (core, 60 extensions, labs, towers, specials and
 * the walks between them). Take that many tiles in walk order from the hub:
 *  - short:     tiles missing when the hub's open area is smaller than that
 *  - meanWalk:  mean walk to them (filler trips)
 *  - ramparts:  min-cut seal size around them (repair cost, defense)
 *  - econWalk:  mean walk to sources and controller (terrain aware; the
 *               economy term in rankDefensibleHubs is straight-line)
 */
const COMPACT_BLOB = 190;
const COMPACT_TOPK = 12;
const COMPACT_SPACING = 3;
const COMPACT_SWITCH_MARGIN = 5;
const COMPACT_W = {ramparts: 3, meanWalk: 4, econWalk: 2, short: 10};
// Required structures must fit inside the cut: a lab pack (10 labs) that
// fits nowhere inside costs LAB_MISS; the cut area must hold the core, 60
// extensions on a checkerboard, towers, specials and labs (CAP_NEED tiles).
const COMPACT_LAB_MISS = 40;
const COMPACT_CAP_NEED = 173;
const COMPACT_CAP_W = 2;
// A staged rebuild pays for every live core structure the new base leaves
// outside its blob (it has to be rebuilt, not reused).
const COMPACT_MOVE_W = 1.5;
const MOVE_TYPES = ['lab', 'tower', 'spawn', 'storage', 'terminal', 'factory', 'powerSpawn', 'nuker', 'observer'];

function labPackFits(inside, hub) {
    const tpl = labTemplate || [];
    if (!tpl.length) return 1;
    let n = 0;
    for (let rot = 0; rot < 4; rot++) {
        const pts = tpl.map((t) => {
            let x = t.x;
            let y = t.y;
            for (let r = 0; r < rot; r++) {
                const nx = -y;
                y = x;
                x = nx;
            }
            return {x, y};
        });
        // One placement is enough: the planner scores the real pack later.
        for (const k of inside) {
            const ox = k % 50;
            const oy = (k / 50) | 0;
            if (Math.max(Math.abs(ox - hub.x), Math.abs(oy - hub.y)) <= 3) continue;
            let fit = true;
            for (let i = 0; i < pts.length && fit; i++) {
                const px = ox + pts[i].x;
                const py = oy + pts[i].y;
                if (!inside.has(px + py * 50)
                    || Math.max(Math.abs(px - hub.x), Math.abs(py - hub.y)) <= 2) fit = false;
            }
            if (fit) return 1;
        }
    }
    return n;
}
const FASTFILL_SITE_EPS = 3;

function walkFlood(terrain, start, limit) {
    const dist = new Map();
    const order = [];
    const k0 = start.x + start.y * 50;
    dist.set(k0, 0);
    order.push(k0);
    for (let qi = 0; qi < order.length; qi++) {
        const k = order[qi];
        const x = k % 50;
        const y = (k / 50) | 0;
        const d = dist.get(k);
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const nk = nx + ny * 50;
                if (dist.has(nk) || terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
                dist.set(nk, d + 1);
                order.push(nk);
                if (limit && order.length >= limit) return {dist, order};
            }
        }
    }
    return {dist, order};
}

function hubCompactness(room, hub, terrainIn, sources, opts) {
    if (!(opts && opts.live) && room && hub) {
        const hit = hubSearchStore()['c|' + hubLayoutKey(room, sources) + '|' + hub.x + ',' + hub.y];
        if (hit) return hit;
    }
    const terrain = terrainIn || Game.map.getRoomTerrain(room.name);
    const full = walkFlood(terrain, hub, 0);
    const blob = [];
    let walkSum = 0;
    for (let i = 0; i < full.order.length && blob.length < COMPACT_BLOB; i++) {
        const k = full.order[i];
        const x = k % 50;
        const y = (k / 50) | 0;
        if (x < 3 || x > 46 || y < 3 || y > 46) continue;
        blob.push({x, y});
        walkSum += full.dist.get(k);
    }
    const short = Math.max(0, COMPACT_BLOB - blob.length);
    const meanWalk = blob.length ? walkSum / blob.length : 50;
    let ramparts = 99;
    let cutSet = null;
    try {
        const cut = require('planGeomRamparts').computeMinCutSpots(room.name, blob);
        if (cut && cut.pending) {
            return {pending: true, score: 1e9, ramparts: 99};
        }
        if (cut) {
            ramparts = cut.length;
            cutSet = new Set(cut.map((p) => p.x + p.y * 50));
        }
    } catch (e) { /* keep the penalty */ }
    // Area the cut keeps with the hub, and whether the lab pack fits in it.
    const blobSet = new Set(blob.map((t) => t.x + t.y * 50));
    const inside = new Set();
    const hk = hub.x + hub.y * 50;
    if (blobSet.has(hk) && !(cutSet && cutSet.has(hk))) {
        inside.add(hk);
        const q = [hk];
        for (let qi = 0; qi < q.length; qi++) {
            const k = q[qi];
            const x = k % 50;
            const y = (k / 50) | 0;
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const nk = (x + dx) + (y + dy) * 50;
                    if (inside.has(nk) || !blobSet.has(nk) || (cutSet && cutSet.has(nk))) continue;
                    inside.add(nk);
                    q.push(nk);
                }
            }
        }
    }
    const labFit = labPackFits(inside, hub);
    const capMiss = Math.max(0, COMPACT_CAP_NEED - inside.size);
    let move = 0;
    if (opts && opts.live) {
        const lists = [room.structures || [], room.constructionSites || []];
        for (let L = 0; L < lists.length; L++) {
            for (let i = 0; i < lists[L].length; i++) {
                const st = lists[L][i];
                if (!st || !st.pos || MOVE_TYPES.indexOf(st.structureType) === -1 || st.my === false) continue;
                if (!blobSet.has(st.pos.x + st.pos.y * 50)) move++;
            }
        }
    }
    const targets = (sources || []).map((s) => s.pos || s);
    if (room.controller && room.controller.pos) targets.push(room.controller.pos);
    let econ = 0;
    for (let i = 0; i < targets.length; i++) {
        let best = 99;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                const d = full.dist.get((targets[i].x + dx) + (targets[i].y + dy) * 50);
                if (d != null && d < best) best = d;
            }
        }
        econ += best;
    }
    const econWalk = targets.length ? econ / targets.length : 0;
    const score = COMPACT_W.ramparts * ramparts + COMPACT_W.meanWalk * meanWalk
        + COMPACT_W.econWalk * econWalk + COMPACT_W.short * short
        + (labFit ? 0 : COMPACT_LAB_MISS) + COMPACT_CAP_W * capMiss + COMPACT_MOVE_W * move;
    const out = {ramparts, meanWalk: Math.round(meanWalk * 10) / 10, econWalk: Math.round(econWalk * 10) / 10,
        short, area: inside.size, labFit: labFit, move, score: Math.round(score * 10) / 10};
    if (!(opts && opts.live) && room && hub) {
        hubSearchStore()['c|' + hubLayoutKey(room, sources) + '|' + hub.x + ',' + hub.y] = out;
    }
    return out;
}

/**
 * Re-rank the best-band candidates by compactness. Candidates are thinned to
 * one per COMPACT_SPACING tiles (in rank order) so the whole open area is
 * sampled, not just the economy-best pocket; at most COMPACT_TOPK min-cuts.
 */
function rankCompactHubs(room, ranked, sources, opts) {
    if (!ranked.length) return ranked;
    const band = ranked[0]._band;
    // Fresh (uncached) flood + min-cut evaluations done in this call.
    let fresh = 0;
    const terrain = Game.map.getRoomTerrain(room.name);
    const picked = [];
    for (let i = 0; i < ranked.length && picked.length < COMPACT_TOPK; i++) {
        const c = ranked[i];
        if (c._band !== band) break;
        let near = false;
        for (let j = 0; j < picked.length; j++) {
            if (Math.max(Math.abs(picked[j].x - c.x), Math.abs(picked[j].y - c.y)) < COMPACT_SPACING) {
                near = true;
                break;
            }
        }
        if (near) continue;
        if (opts && opts.deadline != null && !opts.live) {
            // hubCompactness caches per hub, so a yielded rank resumes from
            // the cache and picks the same hub as an uninterrupted one.
            if (!hubSearchStore()[compactCacheKey(room, c, sources)]) {
                if (fresh >= 1 && hubSearchOverDeadline(opts.deadline)) return {pending: true};
                fresh++;
            }
        }
        c._compact = hubCompactness(room, c, terrain, sources, opts);
        if (c._compact && c._compact.pending) return {pending: true};
        picked.push(c);
    }
    const econBest = picked[0];
    picked.sort((a, b) => a._compact.score - b._compact.score || a._economy - b._economy || a.x - b.x || a.y - b.y);
    // The proxy seal is coarse: leave the economy-best hub in place unless
    // another one is clearly more compact.
    if (econBest && picked[0] !== econBest
        && econBest._compact.score - picked[0]._compact.score < COMPACT_SWITCH_MARGIN) {
        picked.splice(picked.indexOf(econBest), 1);
        picked.unshift(econBest);
    }
    // A hub chosen for compactness is planned with the compact packer.
    picked[0]._compactPick = picked[0] !== econBest;
    return picked;
}

/**
 * Dynamic-layout hub search: terrain + anchors only, ranked by
 * rankDefensibleHubs, then by compactness (rankCompactHubs). Returns the
 * best tile (with rank fields) or null. Commits nothing. Heap-cached by
 * room + source/controller; terrain does not change between planner visits.
 */
const NEW_HUB_MIN_SHIFT = 2;

function hubSearchStore() {
    return global._hubSearchCache || (global._hubSearchCache = {});
}

let hubSpentTick = -1;
let hubSpentCpu = 0;

/** CPU spent by hub searches so far this tick, summed across all rooms. */
function hubTickSpent() {
    if (hubSpentTick !== Game.time) {
        hubSpentTick = Game.time;
        hubSpentCpu = 0;
    }
    return hubSpentCpu;
}

/**
 * CPU reading at which a hub search should yield. Infinity = never yield.
 * Each search gets a slice, but the sum over every room in the tick is capped
 * at HUB_SEARCH_TICK_FRAC of Game.cpu.limit.
 */
function hubSearchDeadline(t0) {
    const used = Game.cpu && typeof Game.cpu.getUsed === 'function' ? Game.cpu.getUsed() : t0;
    let untilBudget = Infinity;
    if (!constructionLayoutRun() && typeof plannerCpuSpent === 'function') {
        const spent = plannerCpuSpent() || 0;
        const cap = PLANNER_TICK_BUDGET || 5;
        untilBudget = used + Math.max(0, cap - spent);
    }
    const limit = Game.cpu && Game.cpu.limit;
    if (!limit) return untilBudget;
    const left = limit * HUB_SEARCH_TICK_FRAC - hubTickSpent();
    const slice = Math.max(0, Math.min(limit * HUB_SEARCH_SLICE_FRAC, left));
    const sliced = t0 + slice;
    return untilBudget < sliced ? untilBudget : sliced;
}

function hubSearchOverDeadline(deadline) {
    if (typeof plannerTickBudgetExhausted === 'function' && plannerTickBudgetExhausted()) return true;
    if (deadline == null || deadline === Infinity) return false;
    if (!Game.cpu || typeof Game.cpu.getUsed !== 'function') return false;
    return Game.cpu.getUsed() > deadline;
}

function compactCacheKey(room, hub, sources) {
    return 'c|' + hubLayoutKey(room, sources) + '|' + hub.x + ',' + hub.y;
}

function hubLayoutKey(room, sources) {
    let k = room && room.name ? room.name : '';
    const src = sources || [];
    for (let i = 0; i < src.length; i++) {
        const p = src[i] && (src[i].pos || src[i]);
        if (p && p.x != null) k += '|' + p.x + ',' + p.y;
    }
    const c = room && room.controller && room.controller.pos;
    if (c) k += '|c' + c.x + ',' + c.y;
    return k;
}

function dynamicHubTileOk(room, x, y, sources, anchors) {
    if (x < 3 || x > 46 || y < 3 || y > 46) return false;
    if (anchors.terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
    if (!hubLinkTileBuildable(room, {x, y})) return false;
    if (!coreStampsTerrainValid(room, x, y, {requireLink: true}, anchors)) return false;
    if (!coreCandidateDistanceOk(room, x, y, sources)) return false;
    return coreBlockOpen({x, y}, anchors);
}

function searchDynamicHub(room, sourcesIn, anchorsIn, options) {
    const sources = sourcesIn || (room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES));
    const anchors = anchorsIn || hubSearchAnchors(room, sources);
    const exclude = options && options.exclude;
    const live = !!(options && options.live);
    let cacheKey;
    if (!live) {
        cacheKey = 'd|' + hubLayoutKey(room, sources)
            + (exclude ? '|x' + exclude.x + ',' + exclude.y + ',' + (exclude.range || 0) : '')
            + ((options && options.compact === false) ? '|n' : '')
            + ((options && options.list) ? '|l' + options.list : '');
        const bag = hubSearchStore();
        if (cacheKey in bag) return bag[cacheKey];
    }
    const possiblePos = [];
    const scanKey = cacheKey ? 'ds|' + cacheKey : '';
    const bagScan = !live ? hubSearchStore() : null;
    const scan = scanKey && bagScan ? bagScan[scanKey] : null;
    if (scan && scan.list) {
        for (let i = 0; i < scan.list.length; i++) possiblePos.push(scan.list[i]);
    }
    const x0 = scan && scan.x != null ? scan.x : 3;
    const y0 = scan && scan.y != null ? scan.y : 3;
    const deadline = options && options.deadline;
    for (let x = x0; x <= 46; x++) {
        const yStart = (x === x0) ? y0 : 3;
        for (let y = yStart; y <= 46; y++) {
            if (hubSearchOverDeadline(deadline)) {
                if (scanKey && bagScan) bagScan[scanKey] = {x: x, y: y, list: possiblePos};
                return {pending: true};
            }
            if (exclude && Math.max(Math.abs(exclude.x - x), Math.abs(exclude.y - y)) <= (exclude.range || 0)) continue;
            if (dynamicHubTileOk(room, x, y, sources, anchors)) possiblePos.push({x, y});
        }
    }
    if (scanKey && bagScan) delete bagScan[scanKey];
    let ranked = rankDefensibleHubs(room, possiblePos, coreTemplate, sources);
    if (!ranked.length) {
        if (cacheKey) hubSearchStore()[cacheKey] = null;
        return null;
    }
    if (!(options && options.compact === false)) {
        ranked = rankCompactHubs(room, ranked, sources, options);
        // Yielded mid-rank: nothing is cached for the result, resume next tick.
        if (ranked && ranked.pending) return {pending: true};
    }
    const best = ranked[0];
    best._candidates = possiblePos.length;
    if (options && options.list) best._ranked = ranked.slice(0, options.list);
    if (cacheKey) hubSearchStore()[cacheKey] = best;
    return best;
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
    const deadline = options && options.deadline;
    const bestPos = searchDynamicHub(room, sources, anchors,
        deadline != null ? {deadline: deadline} : undefined);
    if (bestPos && bestPos.pending) return 'pending';
    if (!bestPos) return false;
    commitCoreHub(room, bestPos, {dynamicLayout: true});
    if (bestPos._compactPick && room.memory) room.memory.compactPack = 1;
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
    if (room && room.memory && room.memory.hubDeferTick) delete room.memory.hubDeferTick;
}

/** A deferred (yielded or bailed) search waits before running again. */
function hubDeferCoolingDown(room) {
    return !!(room && room.memory && room.memory.hubDeferTick > Game.time);
}

function pinFastfillLabsAndTowers(room, hub, rot, variantOpt) {
    const variant = variantOpt != null ? variantOpt
        : (room && room.memory && room.memory.plan
            && room.memory.plan.anchors && room.memory.plan.anchors.fastfillVariant);
    const geom = geomFor(rot, variant);
    if (!room.memory) room.memory = {};
    const towers = [];
    for (let i = 0; i < geom.towers.length; i++) {
        towers.push({x: hub.x + geom.towers[i].x, y: hub.y + geom.towers[i].y});
    }
    commitTowerHubs(room, towers);
    // Labs are not stamped here. findLabHub (#293) scores diamond / 2x5 / L /
    // free packs against the settled seal so tight maps keep a 10-pack.
}

function cachedExitDist(room, terrain) {
    if (room && room._ffExitDist) return room._ffExitDist;
    if (terrain && terrain._ffExitDist && !terrain._ffExitDist.pending) {
        if (room) room._ffExitDist = terrain._ffExitDist;
        return terrain._ffExitDist;
    }
    const job = (room && room._ffExitDistJob) || (terrain && terrain._ffExitDistJob);
    const dist = buildExitDist(terrain, job);
    if (dist && dist.pending) {
        if (room) room._ffExitDistJob = dist;
        if (terrain) terrain._ffExitDistJob = dist;
        return dist;
    }
    if (room) {
        room._ffExitDist = dist;
        delete room._ffExitDistJob;
    }
    if (terrain) {
        terrain._ffExitDist = dist;
        delete terrain._ffExitDistJob;
    }
    return dist;
}

function buildExitDist(terrain, job) {
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    let dist;
    let q;
    let qi;
    if (job && job.dist) {
        dist = job.dist;
        q = job.q;
        qi = job.qi;
    } else {
        dist = new Uint8Array(2500);
        for (let i = 0; i < 2500; i++) dist[i] = 255;
        q = [];
        qi = 0;
    }
    const push = (x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49) return;
        const i = y * 50 + x;
        if (dist[i] !== 255) return;
        if (terrain.get(x, y) === wall) return;
        dist[i] = 0;
        q.push(x, y);
    };
    if (!(job && job.dist)) {
        for (let i = 0; i < 50; i++) {
            push(i, 0);
            push(i, 49);
            push(0, i);
            push(49, i);
        }
    }
    const startQi = qi;
    while (qi < q.length) {
        if ((qi & 63) === 0 && qi !== startQi && hubSearchOverDeadline()) {
            return {pending: true, dist: dist, q: q, qi: qi};
        }
        const x = q[qi++];
        const y = q[qi++];
        const d = dist[y * 50 + x];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
                if (terrain.get(nx, ny) === wall) continue;
                const ni = ny * 50 + nx;
                const nd = d + 1;
                if (dist[ni] <= nd) continue;
                dist[ni] = nd;
                q.push(nx, ny);
            }
        }
    }
    return dist;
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
function liveStampPositions(list) {
    const out = [];
    for (let i = 0; i < (list || []).length; i++) {
        const p = list[i] && (list[i].pos || list[i]);
        if (p && p.x != null && p.y != null) out.push(p);
    }
    return out;
}

function countStampHits(live, hubX, hubY, offsets) {
    if (!offsets || !offsets.length || !live.length) return 0;
    const keys = new Set();
    for (let i = 0; i < live.length; i++) keys.add(live[i].x + ',' + live[i].y);
    let n = 0;
    for (let i = 0; i < offsets.length; i++) {
        if (keys.has((hubX + offsets[i].x) + ',' + (hubY + offsets[i].y))) n++;
    }
    return n;
}

function spawnOffsetsOf(geom) {
    const out = [];
    const core = (geom && geom.core) || [];
    for (let i = 0; i < core.length; i++) {
        if (core[i].structureType === STRUCTURE_SPAWN) out.push(core[i]);
    }
    return out;
}

/**
 * Recover a fastfill hub from surviving stamp structures after a nuke.
 * Square-corner spawns and labs sit outside blast range 2, so bunker
 * collar infer misses them and a fresh bunker search would move the hub.
 */
function liveStampGroups(room) {
    let labs = liveStampPositions(room.labs);
    let spawns = liveStampPositions(room.spawns);
    let links = liveStampPositions(room.links);
    if (labs.length + spawns.length + links.length) return {labs, spawns, links};
    labs = [];
    spawns = [];
    links = [];
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        const p = s && (s.pos || s);
        if (!p || p.x == null) continue;
        const kind = s.structureType || s.type;
        if (kind === STRUCTURE_LAB) labs.push(p);
        else if (kind === STRUCTURE_SPAWN) spawns.push(p);
        else if (kind === STRUCTURE_LINK) links.push(p);
    }
    return {labs, spawns, links};
}

function inferFastfillHubFromLive(room) {
    if (!room) return null;
    const {labs, spawns, links} = liveStampGroups(room);
    const sources = room.sources && room.sources.length ? room.sources
        : (room.find ? room.find(FIND_SOURCES) : []);
    const anchors = hubSearchAnchors(room, sources);
    const terrain = anchors.terrain;
    if (!terrain) return null;
    const tileOk = (x, y) => coreTileTerrainOk(anchors, x, y);
    const exitDist = cachedExitDist(room, terrain);
    if (exitDist && exitDist.pending) return {pending: true};
    const plan = room.memory && room.memory.plan;
    const cur = plan && plan.anchors && plan.anchors.hub;
    const curRot = plan && plan.anchors && plan.anchors.fastfillRot;
    const curVar = plan && plan.anchors && plan.anchors.fastfillVariant;
    if (plan && plan.mode === 'fastfill' && cur
        && fastfillStampFits(terrain, cur.x, cur.y, tileOk, curRot, exitDist, true, curVar, true, true)) {
        const geom = geomFor(curRot, curVar);
        const hits = countStampHits(labs, cur.x, cur.y, geom.labs)
            + countStampHits(spawns, cur.x, cur.y, spawnOffsetsOf(geom))
            + countStampHits(links, cur.x, cur.y, geom.squareLinks);
        if (hits >= 1 || labs.length + spawns.length + links.length >= 1) {
            return {x: cur.x, y: cur.y, rot: curRot, variant: curVar || 0};
        }
    }
    if (labs.length < 2 && spawns.length < 2 && links.length < 2) return null;
    let best = null;
    let bestScore = 0;
    const seen = new Set();
    const consider = (hubX, hubY, rot, variant, hits, squareHits) => {
        const geom = geomFor(rot, variant);
        const need = geom.squareLinks.length ? 2 : 1;
        if (hits < need) return;
        const key = hubX + ',' + hubY + ':' + rot + ':' + (variant || 0);
        if (seen.has(key)) return;
        seen.add(key);
        if (geom.squareLinks.length && squareHits < 1) return;
        if (!geom.squareLinks.length && countStampHits(spawns, hubX, hubY, spawnOffsetsOf(geom)) < 1) return;
        if (!fastfillStampFits(terrain, hubX, hubY, tileOk, rot, exitDist, true, variant, true, true)) return;
        const score = squareHits * 50 + hits;
        if (best && score < bestScore) return;
        if (best && score === bestScore
            && (hubX > best.x || (hubX === best.x && hubY > best.y))) return;
        bestScore = score;
        best = {x: hubX, y: hubY, rot, variant: variant || 0};
    };
    for (let variant = 0; variant < 3; variant++) {
    for (let rot = 0; rot < 4; rot++) {
        const geom = geomFor(rot, variant);
        const spawnOff = spawnOffsetsOf(geom);
        const squareSpawns = [];
        for (let s = 0; s < spawnOff.length; s++) {
            if (Math.max(Math.abs(spawnOff[s].x), Math.abs(spawnOff[s].y)) > 2) {
                squareSpawns.push(spawnOff[s]);
            }
        }
        const probe = (origin, offsets, minHits) => {
            for (let i = 0; i < origin.length; i++) {
                for (let j = 0; j < offsets.length; j++) {
                    const hx = origin[i].x - offsets[j].x;
                    const hy = origin[i].y - offsets[j].y;
                    const squareHits = countStampHits(links, hx, hy, geom.squareLinks)
                        + countStampHits(spawns, hx, hy, squareSpawns);
                    const hits = countStampHits(labs, hx, hy, geom.labs)
                        + countStampHits(spawns, hx, hy, spawnOff)
                        + countStampHits(links, hx, hy, geom.squareLinks);
                    if (hits >= minHits) consider(hx, hy, rot, variant, hits, squareHits);
                }
            }
        };
        if (links.length) probe(links, geom.squareLinks.concat(geom.hubLink ? [geom.hubLink] : []), 2);
        if (spawns.length) probe(spawns, spawnOff, geom.squareLinks.length ? 2 : 1);
        if (labs.length >= 3) probe(labs, geom.labs, 6);
    }
    }
    return best;
}

function findFastfillAnchor(room, opts) {
    if (!roomEligibleForFastfill(room)) return null;
    const sources = room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES);
    const anchors = hubSearchAnchors(room, sources);
    const terrain = anchors.terrain;
    if (!terrain) return null;
    try { noteHeavySolve(); } catch (e) { /* schedule only */ }
    const tileOk = (x, y) => coreTileTerrainOk(anchors, x, y);
    const exitDist = cachedExitDist(room, terrain);
    if (exitDist && exitDist.pending) return {pending: true};
    if (!room.memory) room.memory = {};
    const mem = room.memory;
    const scan = mem._ffScan || {y: HUB_SEARCH_MIN, x: HUB_SEARCH_MIN, ranked: []};
    const complete = !!(opts && opts.complete);
    const variants = (opts && Array.isArray(opts.variants) && opts.variants.length) ? opts.variants : [0];
    const tileCap = complete ? 1e9 : FASTFILL_SEARCH_TILES;
    let scanned = 0;
    // Tile cap only. A millisecond slice stopped the raster at a different
    // (x,y) when the host was loaded, so keepBest dropped a different set
    // and later ticks had a different hub (E2N2 / gen-many-exits flakes).
    const over = () => scanned >= tileCap;
    const keepBest = (ranked) => {
        if (ranked.length <= FASTFILL_SEARCH_KEEP) return ranked;
        ranked.sort((a, b) => {
            const qa = a.extras - (Math.min(a.x, a.y, 49 - a.x, 49 - a.y) < 12
                ? (12 - Math.min(a.x, a.y, 49 - a.x, 49 - a.y)) * 4 : 0);
            const qb = b.extras - (Math.min(b.x, b.y, 49 - b.x, 49 - b.y) < 12
                ? (12 - Math.min(b.x, b.y, 49 - b.x, 49 - b.y)) * 4 : 0);
            return (qb - qa) || (a.variant - b.variant) || (a.score - b.score)
                || (a.x - b.x) || (a.y - b.y);
        });
        ranked.length = FASTFILL_SEARCH_KEEP;
        return ranked;
    };
    // Stamp fit (hop extras) stays first; among equal fits the shared site
    // scorer (hubCompactness, which also ranks dynamic hubs: seal size,
    // filler walk, terrain-aware source/controller walk) replaces the
    // straight-line anchor score.
    const pickQuality = (c) => {
        const hop = c.hopN != null ? c.hopN : c.extras;
        const edge = Math.min(c.x, c.y, 49 - c.x, 49 - c.y);
        return hop - (edge < 12 ? (12 - edge) * 4 : 0);
    };
    const scoreSite = (c) => {
        if (c.site == null) {
            const h = hubCompactness(room, c, terrain, sources);
            c.site = h.score;
            c.siteRamparts = h.ramparts;
        }
        return c;
    };
    const betterPick = (a, b) => {
        if (!a) return true;
        const qa = pickQuality(a);
        const qb = pickQuality(b);
        if (qb !== qa) return qb > qa;
        if (b.variant !== a.variant) return b.variant < a.variant;
        // equal stamp fit: the shared site score decides (seal, walks)
        // (scored lazily: only tied candidates pay for the min-cut)
        scoreSite(a);
        scoreSite(b);
        if (Math.abs(b.site - a.site) >= FASTFILL_SITE_EPS) return b.site < a.site;
        if (b.score !== a.score) return b.score < a.score;
        return b.x < a.x || (b.x === a.x && b.y < a.y);
    };
    const trafficGoals = [];
    const srcList = sources || [];
    for (let i = 0; i < srcList.length; i++) {
        const p = srcList[i] && (srcList[i].pos || srcList[i]);
        if (p && p.x != null) trafficGoals.push({x: p.x, y: p.y});
    }
    if (room.controller && room.controller.pos) {
        trafficGoals.push({x: room.controller.pos.x, y: room.controller.pos.y});
    }
    let accessSpec = null;
    try {
        accessSpec = require('planGeomExtensions').roomAccessSpec(room);
    } catch (e) {
        accessSpec = {sources: trafficGoals.slice(), minerals: [], controller: null, exits: {}};
    }
    const keyGrowthOf = (info) => {
        let max = 0;
        const metrics = (info && info.metrics) || [];
        for (let i = 0; i < metrics.length; i++) {
            const emptyDist = metrics[i].emptyDist;
            const plannedDist = metrics[i].plannedDist;
            if (emptyDist == null) continue;
            const growth = plannedDist == null ? 99 : plannedDist - emptyDist;
            if (growth > max) max = growth;
        }
        return max;
    };
    const scoreKeyPaths = (c) => {
        if (c.keyGrowth != null) return c;
        const info = fastfillStampKeyPaths(terrain, c.x, c.y, c.rot, c.variant, accessSpec);
        c.keyOk = !!(info && info.ok);
        c.harvestOk = fastfillStampHarvestOk(info);
        c.keyGrowth = keyGrowthOf(info);
        return c;
    };
    const betterKeyPick = (a, b) => {
        if (!a) return true;
        if (!!b.keyOk !== !!a.keyOk) return !!b.keyOk;
        if (a.keyOk) return betterPick(a, b);
        if (b.keyGrowth !== a.keyGrowth) return b.keyGrowth < a.keyGrowth;
        return betterPick(a, b);
    };
    if (mem._ffPick && mem._ffPick.ranked) {
        const pick = mem._ffPick;
        let n = 0;
        while (pick.i < pick.ranked.length && n < FASTFILL_PICK_PER_TICK) {
            const c = pick.ranked[pick.i++];
            n++;
            if (!fastfillStampLeavesExits(terrain, c.x, c.y, c.rot, c.variant)) continue;
            if (!fastfillStampTrafficOk(terrain, c.x, c.y, c.rot, c.variant, trafficGoals)) continue;
            scoreKeyPaths(c);
            if (!c.harvestOk) continue;
            c.hopN = fastfillCountHopExtensions(terrain, c.x, c.y, tileOk, c.rot, exitDist, c.variant);
            if (betterKeyPick(pick.best, c)) pick.best = c;
        }
        if (pick.i < pick.ranked.length) {
            mem._ffPick = pick;
            return {pending: true};
        }
        delete mem._ffPick;
        const c = pick.best;
        if (!c) return null;
        return {x: c.x, y: c.y, rot: c.rot, variant: c.variant, extras: c.extras, hopN: c.hopN};
    }
    const ranked = scan.ranked || [];
    const y0 = scan.y != null ? scan.y : HUB_SEARCH_MIN;
    const xResume = scan.x != null ? scan.x : HUB_SEARCH_MIN;
    for (let y = y0; y <= HUB_SEARCH_MAX; y++) {
        const xStart = (y === y0) ? xResume : HUB_SEARCH_MIN;
        for (let x = xStart; x <= HUB_SEARCH_MAX; x++) {
            scanned++;
            if (over()) {
                mem._ffScan = {y, x, ranked};
                return {pending: true};
            }
            if (!coreCandidateDistanceOk(room, x, y, sources)) continue;
            const ed = exitDist[y * 50 + x];
            if (ed != null && ed < FASTFILL_STANDOFF_CORE) continue;
            let best = null;
            // Dual-square only unless the caller opts in (explicit staged
            // rebuild). Compact/ring used to force a skinny room onto 17-26
            // extras; automatic searches still fall through to dynamic.
            for (let vi = 0; vi < variants.length && !best; vi++) {
                const variant = variants[vi];
                for (let rot = 0; rot < 4; rot++) {
                    if (!fastfillStampFits(terrain, x, y, tileOk, rot, exitDist, true, variant, true)) continue;
                    if (fastfillStampBlocksCorridor(terrain, x, y, rot, variant, exitDist)) continue;
                    const labs = fastfillLabsFit(terrain, x, y, tileOk, rot, exitDist, variant);
                    const extras = fastfillCountOpenExtensions(terrain, x, y, tileOk, rot, exitDist, variant);
                    const score = fastfillAnchorScore(room, x, y, sources)
                        - (labs ? 8 : 0) - 4;
                    if (!best
                        || (!!labs && !best.labs)
                        || ((!!labs === !!best.labs) && (extras > best.extras
                            || (extras === best.extras && score < best.score)))) {
                        best = {x, y, rot, variant, score, extras, labs: !!labs};
                    }
                    break;
                }
            }
            if (best) {
                ranked.push(best);
                if (ranked.length > FASTFILL_SEARCH_KEEP * 2) keepBest(ranked);
            }
        }
    }
    delete mem._ffScan;
    if (!ranked.length) return null;
    keepBest(ranked);
    if (complete) {
        let best = null;
        for (let i = 0; i < ranked.length; i++) {
            const c = ranked[i];
            if (!fastfillStampLeavesExits(terrain, c.x, c.y, c.rot, c.variant)) continue;
            if (!fastfillStampTrafficOk(terrain, c.x, c.y, c.rot, c.variant, trafficGoals)) continue;
            scoreKeyPaths(c);
            if (!c.harvestOk) continue;
            c.hopN = fastfillCountHopExtensions(terrain, c.x, c.y, tileOk, c.rot, exitDist, c.variant);
            if (betterKeyPick(best, c)) best = c;
        }
        if (!best) return null;
        return {x: best.x, y: best.y, rot: best.rot, variant: best.variant, extras: best.extras, hopN: best.hopN};
    }
    mem._ffPick = {ranked, i: 0, best: null};
    return {pending: true};
}

const FASTFILL_VARIANT_NAMES = ['dual-square', 'compact', 'ring'];

function normalizeConvertVariants(list) {
    const out = [];
    const src = Array.isArray(list) && list.length ? list : [0, 1, 2];
    for (let i = 0; i < src.length; i++) {
        const v = src[i] === 'ring' ? 2 : src[i] === 'compact' ? 1
            : (src[i] === 'dual-square' || src[i] === 'dual' ? 0 : +src[i]);
        if ((v === 0 || v === 1 || v === 2) && out.indexOf(v) === -1) out.push(v);
    }
    return out.length ? out : [0];
}

/**
 * Staged rebuild of an existing owned room onto the fastfill stamp.
 *
 * opts.allowVariants  variant search order, default [0,1,2] (dual-square, then
 *                     compact, then ring). The first family that fits wins.
 * opts.minExt         refuse when the winning stamp holds fewer extensions
 *                     than this (default DYNAMIC_EXTENSION_FLOOR). 0 disables.
 * opts.newHub         never keep the current hub (full rebuild on a new hub).
 * opts.dryRun         search only: report the pick and change nothing.
 * opts.force          re-run on a room that already has an active rebuild.
 *
 * A refusal is a structured {ok:false, error, tried:[...]} and leaves
 * room.memory.forceFastfill as it was. A commit starts room.memory.rebuild
 * (staged retire gates in planDoc.rebuildGate) and wipes packed layers so
 * extensions/roads replan. Spawn/storage/terminal/towers/ramparts stay until
 * their replacements are built (see rebuildGate).
 */
function convertRoomToFastfill(room, opts) {
    if (!room || !room.memory) return {ok: false, error: 'no-room'};
    if (!room.controller || !room.controller.my) return {ok: false, error: 'not-owned'};
    const o = opts || {};
    const mem = room.memory;
    const variants = normalizeConvertVariants(o.allowVariants);
    const minExt = o.minExt != null ? Math.max(0, +o.minExt || 0) : DYNAMIC_EXTENSION_FLOOR;
    if (!o.force && !o.dryRun && rebuildActive(room) && getPlanMode(room) === 'fastfill') {
        const hubNow = resolveHub(room);
        return {ok: true, already: true, hub: hubNow, mode: 'fastfill',
            variant: fastfillVariantOf(room), rot: fastfillRotationOf(room), rebuild: mem.rebuild};
    }
    const hadForce = mem.forceFastfill;
    const hadPick = mem._ffPick;
    const hadScan = mem._ffScan;
    const hadNone = mem._ffNone;
    const restore = () => {
        if (hadForce === undefined) delete mem.forceFastfill;
        else mem.forceFastfill = hadForce;
        if (hadPick === undefined) delete mem._ffPick; else mem._ffPick = hadPick;
        if (hadScan === undefined) delete mem._ffScan; else mem._ffScan = hadScan;
        if (hadNone === undefined) delete mem._ffNone; else mem._ffNone = hadNone;
    };
    mem.forceFastfill = true;
    delete mem._ffScan;
    delete mem._ffPick;
    delete mem._ffNone;
    const sources = room.sources && room.sources.length ? room.sources : (room.find ? room.find(FIND_SOURCES) : []);
    const anchors = hubSearchAnchors(room, sources);
    const terrain = anchors.terrain;
    const tileOk = (x, y) => coreTileTerrainOk(anchors, x, y);
    const exitDist = terrain ? cachedExitDist(room, terrain) : null;
    if (exitDist && exitDist.pending) {
        restore();
        return {ok: false, error: 'cpu', pending: true};
    }
    const current = resolveHub(room);
    const tried = [];
    let pick = null;
    if (current && !o.newHub && variants.indexOf(0) !== -1) {
        const fit = fastfillFitStamp(terrain, current.x, current.y, tileOk, exitDist);
        if (fit && coreCandidateDistanceOk(room, current.x, current.y, sources)) {
            const hopN = fastfillCountHopExtensions(terrain, current.x, current.y, tileOk, fit.rot, exitDist, fit.variant);
            pick = {x: current.x, y: current.y, rot: fit.rot, variant: fit.variant, hopN, extras: hopN, reused: true};
        }
    }
    for (let i = 0; i < variants.length && !pick; i++) {
        const v = variants[i];
        delete mem._ffScan;
        delete mem._ffPick;
        const spot = findFastfillAnchor(room, {complete: true, variants: [v]});
        if (spot && !spot.pending) {
            pick = {x: spot.x, y: spot.y, rot: spot.rot || 0, variant: spot.variant || 0,
                hopN: spot.hopN, extras: spot.extras, reused: false};
        } else {
            tried.push({variant: v, name: FASTFILL_VARIANT_NAMES[v], fits: false});
        }
    }
    delete mem._ffScan;
    delete mem._ffPick;
    if (!pick) {
        restore();
        return {ok: false, error: 'stamp-unfit', hub: current || null, tried, variants};
    }
    const stampExt = pick.hopN != null ? pick.hopN : pick.extras;
    const summary = {
        hub: {x: pick.x, y: pick.y}, rot: pick.rot, variant: pick.variant,
        variantName: FASTFILL_VARIANT_NAMES[pick.variant], stampExt, reused: !!pick.reused,
        minExt, tried,
        note: 'stampExt counts stamp extension tiles only; fastfill backfill (planGeomExtensions.sealSafeBackfill) may add more outside the stamp at plan time',
    };
    if (minExt > 0 && stampExt < minExt) {
        restore();
        return Object.assign({ok: false, error: 'ext-cap-below-floor'}, summary);
    }
    if (o.dryRun) {
        restore();
        return Object.assign({ok: true, dryRun: true}, summary);
    }
    commitCoreHub(room, pick, {fastfill: true, fastfillRot: pick.rot, fastfillVariant: pick.variant});
    const plan = getPlan(room) || applyFastfillConvert(room, pick);
    if (plan) wipePackedLayoutLayers(plan);
    startRebuild(room, {mode: 'fastfill', hub: pick, variant: pick.variant, rot: pick.rot, stampExt});
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' converting to fastfill at (' + pick.x + ',' + pick.y + ') '
            + FASTFILL_VARIANT_NAMES[pick.variant] + ' stampExt=' + stampExt
            + (pick.reused ? ' (kept hub)' : ' (new hub)'), 'PLANNER');
    }
    return Object.assign({ok: true, mode: getPlanMode(room)}, summary, {rebuild: mem.rebuild});
}

/**
 * Console entry for a staged rebuild. mode 'fastfill' runs the forced convert
 * (see convertRoomToFastfill for opts). Other modes refuse with a structured
 * error until their hub relocation exists; the retire gates in planDoc
 * (rebuildGate) do not depend on the mode.
 */
function rebuildRoom(room, opts) {
    const o = opts || {};
    const mode = o.mode || 'fastfill';
    if (mode === 'dynamic') return rebuildRoomDynamic(room, o);
    if (mode !== 'fastfill') {
        return {ok: false, error: 'mode-unsupported', mode, supported: ['fastfill', 'dynamic']};
    }
    return convertRoomToFastfill(room, o);
}

/**
 * Staged rebuild onto a fresh dynamic layout. The hub search is the dynamic
 * one (terrain/anchors only; live structures are ignored). With newHub the
 * current hub is never kept; otherwise it is kept when it is still a valid
 * dynamic hub and the search ranks nothing better.
 *
 * opts.dryRun  report the pick, change nothing.
 * opts.force   re-run on a room that already has an active rebuild.
 *
 * Commit: drops force-fastfill and stale layout memory, commits the hub with
 * dynamicLayout, wipes packed layers so extensions/roads/specials/labs/towers
 * replan, and starts room.memory.rebuild (same rebuildGate as fastfill).
 */
function rebuildRoomDynamic(room, o) {
    if (!room || !room.memory) return {ok: false, error: 'no-room'};
    if (!room.controller || !room.controller.my) return {ok: false, error: 'not-owned'};
    const mem = room.memory;
    if (!o.force && !o.dryRun && rebuildActive(room) && mem.rebuild.mode === 'dynamic') {
        return {ok: true, already: true, mode: 'dynamic', hub: resolveHub(room), rebuild: mem.rebuild};
    }
    const sources = room.sources && room.sources.length ? room.sources : (room.find ? room.find(FIND_SOURCES) : []);
    const anchors = hubSearchAnchors(room, sources);
    let current = resolveHub(room);
    if (!current) {
        const live = inferHubFromLiveCollar(room);
        if (live && live.hub) current = {x: live.hub.x, y: live.hub.y};
    }
    let best = null;
    if (o.newHub && typeof o.newHub === 'object') {
        // explicit tile: must pass the same terrain checks as the search
        const h = o.newHub;
        if (!isValidXY(h) || !dynamicHubTileOk(room, h.x, h.y, sources, anchors)) {
            return {ok: false, error: 'hub-invalid', hub: {x: h.x, y: h.y}, current: current || null};
        }
        best = {x: h.x, y: h.y, _candidates: 1};
    } else {
        best = searchDynamicHub(room, sources, anchors, {live: true});
        if (best && best.pending) return {ok: false, error: 'cpu', pending: true};
        // newHub:true never keeps the hub in use: take the best tile clear of
        // the current core block (a shifted-by-one hub is not a new core)
        if (o.newHub && best && current
            && Math.max(Math.abs(best.x - current.x), Math.abs(best.y - current.y)) <= NEW_HUB_MIN_SHIFT) {
            best = searchDynamicHub(room, sources, anchors,
                {live: true, exclude: {x: current.x, y: current.y, range: NEW_HUB_MIN_SHIFT}});
            if (best && best.pending) return {ok: false, error: 'cpu', pending: true};
        }
    }
    const pick = best ? {x: best.x, y: best.y} : null;
    if (!pick) return {ok: false, error: 'no-dynamic-hub', hub: current || null};
    const reused = !!(current && current.x === pick.x && current.y === pick.y);
    const summary = {
        mode: 'dynamic', hub: pick, reused, current: current || null,
        candidates: best._candidates,
        rank: {band: best._band, sectors: best._sectors, ring: best._ring,
            centroid: best._centroidDist, economy: best._economy != null ? Math.round(best._economy) : undefined},
    };
    if (o.dryRun) return Object.assign({ok: true, dryRun: true}, summary);
    delete mem.forceFastfill;
    delete mem._ffScan;
    delete mem._ffPick;
    delete mem._ffNone;
    delete mem.keepLiveLayout;
    delete mem.planFallback;
    delete mem.planCheck;
    delete mem.hubSearchFailTick;
    delete mem.hubCollarSnapTick;
    clearDynamicLayoutMemory(room);
    const plan = getPlan(room);
    if (plan && plan.anchors) {
        delete plan.anchors.fastfillRot;
        delete plan.anchors.fastfillVariant;
        delete plan.anchors.seats;
        delete plan.anchors.buffers;
    }
    commitCoreHub(room, pick, {dynamicLayout: true});
    // Seal, towers and the lab stamp are chosen from the hub: replan them.
    resetSealAndTowersForHubMove(room);
    const after = getPlan(room);
    if (after) {
        after.mode = 'dynamic';
        wipePackedLayoutLayers(after);
    }
    room._hub = undefined;
    // The rebuilt layout is packed compactly; keep it that way on later replans.
    mem.compactPack = 1;
    startRebuild(room, {mode: 'dynamic', hub: pick});
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' staged rebuild: dynamic layout at (' + pick.x + ',' + pick.y + ')'
            + (reused ? ' (kept hub)' : ' (new hub)'), 'PLANNER');
    }
    return Object.assign({ok: true}, summary, {rebuild: mem.rebuild});
}

/**
 * Common exit for findHub.
 *  - ok=true:                 hub committed, clear any fail cooldown.
 *  - ok=false, stampFail:     real no-fit, stamp HUB_SEARCH_FAIL_COOLDOWN.
 *  - ok=false, !stampFail:    scan still pending or CPU bail-out. Do NOT stamp a
 *                             cooldown, so the scan resumes on the next tick.
 */
// Only stampFail=true starts the HUB_SEARCH_FAIL_COOLDOWN. A (false, false)
// return is a CPU bail or a deferred search and must not block the next tick.
function finishHubSearch(room, t0, ok, stampFail) {
    const spent = Game.cpu.getUsed() - t0;
    if (typeof noteHot === 'function') noteHot('hub', room && room.name, spent);
    hubTickSpent();
    hubSpentCpu += spent;
    if (ok) clearHubSearchFail(room);
    else if (stampFail) stampHubSearchFail(room);
    else if (room && room.memory) room.memory.hubDeferTick = Game.time + HUB_SEARCH_DEFER_COOLDOWN;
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
    if (!isHubCheck && (hubSearchCoolingDown(room) || hubDeferCoolingDown(room))) return false;

    const t0 = Game.cpu.getUsed();
    if (typeof enterPlannerUnit === 'function') enterPlannerUnit('hub');
    // Searches yield past this CPU reading and resume next tick from cached state.
    const deadline = constructionLayoutRun() ? Infinity : hubSearchDeadline(t0);
    // Spawn collar that only fits dynamic. Held until the bunker search has failed.
    let deferredCollar = null;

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

        const inferredFastfill = inferFastfillHubFromLive(room);
        if (inferredFastfill && inferredFastfill.pending) {
            return finishHubSearch(room, t0, false, false);
        }
        if (inferredFastfill) {
            commitCoreHub(room, inferredFastfill, {
                fastfill: true,
                fastfillRot: inferredFastfill.rot,
                fastfillVariant: inferredFastfill.variant,
                recoverFastfill: true,
            });
            if (typeof log !== 'undefined' && log.a) {
                log.a(room.name + ' fastfill hub recovered from stamp at ('
                    + inferredFastfill.x + ', ' + inferredFastfill.y + ')');
            }
            validateHubExtensionCapacity(room);
            return finishHubSearch(room, t0, true, false);
        }

        // A lone spawn on a bootstrap room is not a committed bunker: let the
        // fastfill stamp search run first (bunker and dynamic follow it).
        const fastfillFirst = roomEligibleForFastfill(room) && !(room.memory && room.memory._ffNone);
        const inferred = inferHubFromLiveCollar(room);
        if (inferred && inferred.hub && hubTileClearOfObstacles(room, inferred.hub.x, inferred.hub.y)
            && !(fastfillFirst && inferred.from === 'spawn')) {
            const dynamic = !!(room.memory.dynamicLayout || inferred.dynamic);
            const boxedSpawn = dynamic && inferred.from === 'spawn'
                && !coreBlockOpen(inferred.hub, hubSearchAnchors(room));
            // A spawn collar that only fits dynamic waits until the bunker search has failed.
            const collarBunker = isValidHubPosition(inferred.hub, room);
            if (!boxedSpawn && inferred.from === 'spawn' && !collarBunker) {
                deferredCollar = inferred;
            } else if (!boxedSpawn) {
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

    // Order for a room with no committed layout: fastfill stamp first (even with
    // the spawn-in spawn built), then bunker, then dynamic.
    if (!isHubCheck && roomEligibleForFastfill(room) && !(room.memory && room.memory._ffNone)) {
        const spot = findFastfillAnchor(room);
        if (spot && spot.pending) return finishHubSearch(room, t0, false, false);
        const decision = selectFreshPlanMode(room, {fastfillFits: !!(spot && !spot.pending), bunkerFits: false});
        if (decision.mode === 'fastfill' && spot && !spot.pending) {
            if (room.memory) {
                delete room.memory._ffScan;
                delete room.memory._ffPick;
                delete room.memory._ffNone;
            }
            commitCoreHub(room, spot, {
                fastfill: true,
                fastfillRot: spot.rot,
                fastfillVariant: spot.variant,
            });
            if (typeof log !== 'undefined' && log.a) {
                log.a(room.name + ' fastfill hub at (' + spot.x + ', ' + spot.y + ')'
                    + (spot.variant ? ' compact' : ''));
            }
            return finishHubSearch(room, t0, true, false);
        }
        if (room.memory) {
            delete room.memory._ffScan;
            delete room.memory._ffPick;
            room.memory._ffNone = 1;
        }
        // Dual-square miss: the next tick runs the bunker search, then dynamic.
        // Fastfill is not retried this tick so the stamp scan does not stack.
        return finishHubSearch(room, t0, false, false);
    }

    const sources = room.sources && room.sources.length ? room.sources : room.find(FIND_SOURCES);
    const anchors = hubSearchAnchors(room, sources);
    const terrain = anchors.terrain;

    // A timeout here never reached commitCoreHub or the fail cooldown, so
    // the next tick repeated the 7..42 walk. Bail while we can still return.
    // Do not stamp the 500-tick fail: that is "no fit", not "CPU was tight".
    if (!isHubCheck && !constructionLayoutRun() && Game.cpu && Game.cpu.tickLimit
        && Game.cpu.getUsed() > Game.cpu.tickLimit - 40) {
        if (room.memory) room.memory.hubSearchFailTick = Game.time + 20;
        return finishHubSearch(room, t0, false, false);
    }

    const bunkerKey = !isHubCheck ? 'b|' + hubLayoutKey(room, sources) : '';
    let possiblePos = bunkerKey ? hubSearchStore()[bunkerKey] : null;
    if (!possiblePos) {
        // Resumable grid scan: cursor is the next row; the partial list is kept.
        // Rows are scanned whole, so the result does not depend on where it yields.
        const scanKey = bunkerKey ? 'bs|' + bunkerKey : '';
        // Heap cache first; a global reset drops it, so fall back to the
        // cursor mirrored in room.memory.hubScan.
        let scan = (scanKey && hubSearchStore()[scanKey]) || null;
        if (!scan && room.memory && room.memory.hubScan && room.memory.hubScan.key === bunkerKey) {
            scan = {
                y: room.memory.hubScan.y,
                x: room.memory.hubScan.x != null ? room.memory.hubScan.x : HUB_SEARCH_MIN,
                list: (room.memory.hubScan.list || []).slice(),
            };
        }
        if (!scan) scan = {y: HUB_SEARCH_MIN, x: HUB_SEARCH_MIN, list: []};
        possiblePos = scan.list;
        for (let y = scan.y; y <= HUB_SEARCH_MAX; y++) {
            const x0 = (y === scan.y && scan.x != null) ? scan.x : HUB_SEARCH_MIN;
            for (let x = x0; x <= HUB_SEARCH_MAX; x++) {
                if (scanKey && hubSearchOverDeadline(deadline)) {
                    scan.y = y;
                    scan.x = x;
                    hubSearchStore()[scanKey] = scan;
                    if (room.memory) {
                        room.memory.hubScan = {key: bunkerKey, y: scan.y, x: scan.x, list: possiblePos.slice()};
                        room.memory.hubSearchFailTick = Game.time + 1;
                    }
                    return finishHubSearch(room, t0, false, false);
                }
                if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
                if (!isValidHubPosition({x, y}, room, sources, anchors)) continue;
                if (isHubCheck) return finishHubSearch(room, t0, true, false);
                possiblePos.push({x, y});
            }
            scan.y = y + 1;
            scan.x = HUB_SEARCH_MIN;
            if (scanKey && y < HUB_SEARCH_MAX && hubSearchOverDeadline(deadline)) {
                hubSearchStore()[scanKey] = scan;
                if (room.memory) {
                    room.memory.hubScan = {key: bunkerKey, y: scan.y, x: scan.x, list: possiblePos.slice()};
                    // Cap restarts: a yielded scan waits one short window before
                    // the next full walk is attempted.
                    room.memory.hubSearchFailTick = Game.time + 1;
                }
                // Deferred, not a miss: no fail cooldown, the scan resumes next tick.
                return finishHubSearch(room, t0, false, false);
            }
        }
        if (scanKey) delete hubSearchStore()[scanKey];
        if (room.memory) delete room.memory.hubScan;
        if (bunkerKey) hubSearchStore()[bunkerKey] = possiblePos;
    }

    if (possiblePos.length) {
        // Stamp scoring is terrain/clearance/structures only. The 2-wide
        // trunk is applied after commitCoreHub; flooding it per candidate
        // timed out the tick before the hub was stored.
        let computed = 0;
        for (let i = 0; i < possiblePos.length; i++) {
            const p = possiblePos[i];
            if (p.placeable != null) continue;
            // Yield between candidates. The list is cached under bunkerKey and
            // each tile keeps its result, so the next tick resumes here.
            if (hubSearchOverDeadline(deadline)) {
                return finishHubSearch(room, t0, false, false);
            }
            p.placeable = countPlaceableBunkerExtensionsAt(room, p.x, p.y).placeable;
            computed++;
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
    // Bunker did not fit: the deferred spawn collar is the dynamic fallback.
    if (deferredCollar && coreBlockOpen(deferredCollar.hub, hubSearchAnchors(room))) {
        clearDynamicLayoutMemory(room);
        commitCoreHub(room, deferredCollar.hub, {dynamicLayout: true});
        if (typeof log !== 'undefined' && log.a) {
            log.a(room.name + ' hub recovered from spawn (dynamic, bunker did not fit)');
        }
        validateHubExtensionCapacity(room);
        return finishHubSearch(room, t0, true, false);
    }
    const coreFound = findCoreHub(room, {deadline: deadline});
    // Compactness ranking yielded: resume next tick, do not stamp the fail cooldown.
    if (coreFound === 'pending') return finishHubSearch(room, t0, false, false);
    if (coreFound) return finishHubSearch(room, t0, true, false);
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' has been abandoned due to being unable to find a suitable layout.');
    }
    return finishHubSearch(room, t0, false, true);
}

function hubCheck(room) {
    const memo = room.memory && room.memory.hubCheckMemo;
    if (memo && memo.until > Game.time) return memo.ok;
    const ok = findHub(room, true);
    if (room.memory) {
        room.memory.hubCheckMemo = {ok: !!ok, until: Game.time + HUB_SEARCH_DEFER_COOLDOWN};
    }
    return ok;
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
        if (roomForcedFastfill(room) && getPlanMode(room) !== 'fastfill') {
            if (!hubSearchCoolingDown(room)) {
                const converted = convertRoomToFastfill(room);
                if (converted && converted.ok) {
                    syncAnchorsToPlan(room);
                    return {
                        ok: true,
                        hub: converted.hub,
                        existed: true,
                        source: 'force-fastfill',
                        switched: true,
                        reused: converted.reused,
                    };
                }
                stampHubSearchFail(room);
                return {
                    ok: !!before,
                    hub: before,
                    existed: true,
                    source: 'force-fastfill-fail',
                    error: converted && converted.error,
                };
            }
        }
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

const {labSearchBegin, labSearchOver} = require('planLabSearchBudget');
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
    const stampLabRoad = new Set();
    if (roomLayoutMode(room) === 'fastfill') {
        const geom = geomForRoom(room);
        const roads = (geom && geom.roads) || [];
        for (let i = 0; i < roads.length; i++) {
            if (roads[i].group !== 'lab') continue;
            stampLabRoad.add((hub.x + roads[i].x) + ',' + (hub.y + roads[i].y));
        }
    }
    const stamp = stampForRoom(room) || [];
    for (let e = 0; e < stamp.length; e++) {
        const entry = stamp[e];
        if (!entry || !entry.pos) continue;
        const road = entry.structureType === STRUCTURE_ROAD;
        for (let p = 0; p < entry.pos.length; p++) {
            const x = hub.x + entry.pos[p].x;
            const y = hub.y + entry.pos[p].y;
            if (road) {
                if (stampLabRoad.has(x + ',' + y)) continue;
                markRoad(x, y);
            } else {
                mark(x, y, LAB_M_SOLID | LAB_M_PLACE);
                if (roomLayoutMode(room) === 'fastfill'
                    && (entry.structureType === STRUCTURE_SPAWN
                        || entry.structureType === STRUCTURE_STORAGE
                        || entry.structureType === STRUCTURE_TERMINAL
                        || entry.structureType === STRUCTURE_FACTORY
                        || entry.structureType === STRUCTURE_NUKER
                        || entry.structureType === STRUCTURE_OBSERVER
                        || entry.structureType === STRUCTURE_POWER_SPAWN
                        || entry.structureType === STRUCTURE_LINK)) {
                    for (let dx = -1; dx <= 1; dx++) {
                        for (let dy = -1; dy <= 1; dy++) {
                            if (!dx && !dy) continue;
                            mark(x + dx, y + dy, LAB_M_PLACE);
                        }
                    }
                }
            }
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
    const extPacked = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.extensions && room.memory.plan.layers.extensions.packed;
    if (extPacked) {
        for (let i = 0; i < extPacked.length; i++) {
            const n = extPacked[i] | 0;
            mark(n % 50, Math.floor(n / 50), LAB_M_SOLID | LAB_M_PLACE);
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
            if (s.structureType === STRUCTURE_CONTAINER) continue;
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
    const spotXY = [];
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name) || [];
        spotN = spots.length;
        for (let i = 0; i < spots.length; i++) {
            mark(spots[i].x, spots[i].y, LAB_M_SPOT);
            spotXY.push(spots[i].x, spots[i].y);
        }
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
        mask: mask, hasSeal: spotN > 0, labHere: labHere, spotXY: spotXY,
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
        const sig = pairs.length + ':' + free.idx.length;
        if (room._labPairLog !== sig) {
            room._labPairLog = sig;
            console.log('[lab] ' + room.name + ' pairList=' + pairs.length + ' free=' + free.idx.length);
        }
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
    const need = 10;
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
    for (let i = 0; i < extra.length && tiles.length < need; i++) {
        if (openCount(extra[i].x, extra[i].y) === 0) continue;
        if (sealsChosen(extra[i].x, extra[i].y)) continue;
        tiles.push({x: extra[i].x, y: extra[i].y});
        labAt[extra[i].y * 50 + extra[i].x] = 1;
    }
    if (tiles.length < need) return null;
    if (openCount(ax, ay) === 0 || openCount(bx, by) === 0) return null;
    return tiles;
}

function labClusterFillable(built, tiles, need, hub) {
    if (!tiles || !tiles.length) return false;
    const want = need != null ? (need | 0) : tiles.length;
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
    if (want < 10) {
        for (let i = 0; i < tiles.length; i++) {
            if (!walks(tiles[i].x, tiles[i].y)) return false;
        }
        return true;
    }
    // Cook packs that sit on the outer rampart fail construction-direct
    // standoff (labs need FASTFILL_STANDOFF_CORE). Reject them here so the
    // search can take a near-hub 10 or fall through to a 4-lab boost pack.
    const spots = built.spotXY;
    if (spots && spots.length) {
        for (let i = 0; i < tiles.length; i++) {
            let best = 99;
            for (let s = 0; s < spots.length; s += 2) {
                const d = Math.max(Math.abs(tiles[i].x - spots[s]), Math.abs(tiles[i].y - spots[s + 1]));
                if (d < best) best = d;
            }
            if (best < FASTFILL_STANDOFF_CORE) return false;
        }
    }
    // Fastfill template labs sit at (0,-6); a 10-pack around that is Chebyshev
    // 4..8 from the core. Farther packs are the ones that spill into the seal.
    if (hub && want >= 10) {
        for (let i = 0; i < tiles.length; i++) {
            if (Math.max(Math.abs(tiles[i].x - hub.x), Math.abs(tiles[i].y - hub.y)) > 8) return false;
        }
    }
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

/** Adjacent extras around a boost pack, no range-2 rule, cap 9. */
function growBoostTiles(built, tiles, hub, maxN) {
    const cap = maxN != null ? maxN : 9;
    if (!tiles || tiles.length >= cap) return tiles;
    const have = {};
    for (let i = 0; i < tiles.length; i++) have[tiles[i].x + tiles[i].y * 50] = 1;
    const openCount = (x, y, skipX, skipY) => {
        const labAt = new Uint8Array(2500);
        for (let i = 0; i < tiles.length; i++) labAt[tiles[i].y * 50 + tiles[i].x] = 1;
        if (skipX != null) labAt[skipY * 50 + skipX] = 1;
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
    while (tiles.length < cap) {
        const extra = [];
        for (let i = 0; i < tiles.length; i++) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const x = tiles[i].x + dx;
                    const y = tiles[i].y + dy;
                    if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                    const k = x + y * 50;
                    if (have[k]) continue;
                    if (!built.freeBit || !built.freeBit[k]) continue;
                    extra.push({
                        x: x, y: y,
                        d: Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)),
                    });
                }
            }
        }
        extra.sort(function (p, q) {
            if (p.d !== q.d) return p.d - q.d;
            if (p.y !== q.y) return p.y - q.y;
            return p.x - q.x;
        });
        let added = null;
        for (let i = 0; i < extra.length; i++) {
            if (openCount(extra[i].x, extra[i].y) === 0) continue;
            let seals = false;
            for (let t = 0; t < tiles.length && !seals; t++) {
                if (Math.max(Math.abs(tiles[t].x - extra[i].x), Math.abs(tiles[t].y - extra[i].y)) > 1) continue;
                if (openCount(tiles[t].x, tiles[t].y, extra[i].x, extra[i].y) === 0) seals = true;
            }
            if (seals) continue;
            added = extra[i];
            break;
        }
        if (!added) break;
        tiles.push({x: added.x, y: added.y});
        have[added.x + added.y * 50] = 1;
    }
    return tiles;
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
    // Same walk the trial scores. A second flood here drifted off that path
    // and then the trial paid for the mismatch.
    labPathTiles(room, hub);
    if (room._labPath && room._labParent) {
        built.corridor = room._labPath;
        built.parent = room._labParent;
        built.paths = room._labGoalPaths || [];
        const reached = new Uint8Array(2500);
        const parent = room._labParent;
        for (let i = 0; i < 2500; i++) if (parent[i] !== -1) reached[i] = 1;
        built.reached = reached;
        return built.corridor;
    }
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
    built.parent = parent;
    return corridor;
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

function labTilesOnHubCollar(hub, tiles) {
    if (!hub || !tiles) return false;
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        const x = t.x != null ? t.x : (t % 50);
        const y = t.y != null ? t.y : ((t / 50) | 0);
        if (Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)) <= 3) return true;
    }
    return false;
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

function stepLabStamp(room, hub, started, cursor, need) {
    const built = room._labBuilt;
    if (!built || !built.hasSeal) return {waiting: true};
    const want = need != null ? (need | 0) : 10;
    const cands = (cursor && cursor.cands) ? cursor.cands.slice() : [];
    if (labFreeCount(built) < want) return {chosen: null, cands: cands};
    const startIndex = typeof cursor === 'number' ? cursor : (cursor && cursor.stampAt) || 0;
    const seen = {};
    for (let i = 0; i < cands.length; i++) seen[labCandSig(cands[i])] = 1;
    const tileOk = (x, y) => labTilePlaceable(built, x, y);
    // Near-hub diamonds only. Pair/pack scan covers the rest of the seal.
    const maxR = Math.min(8, Math.max(hub.x, hub.y, 49 - hub.x, 49 - hub.y));
    let index = 0;
    let stop = null;
    for (let r = 0; r <= maxR && !stop; r++) {
        forEachChebyshevRing(hub.x, hub.y, r, 1, 48, 1, 48, function (cx, cy) {
            if (stop) return;
            const my = index++;
            if (my < startIndex) return;
            if ((my & 15) === 0 && labSearchOver(started)) {
                stop = {more: true, cursor: {stampAt: my, cands: cands}};
                return;
            }
            const fits = [];
            if (want < 10) {
                const variants = planLabs.variantsForBoost(cx, cy, tileOk);
                for (let v = 0; v < variants.length; v++) {
                    growBoostTiles(built, variants[v].tiles, hub, 9);
                    fits.push(variants[v]);
                }
            } else {
                const fit = fitLabAnchor(built, cx, cy);
                if (fit) fits.push({kind: 'diamond', tiles: fit.tiles});
            }
            for (let f = 0; f < fits.length; f++) {
                const tiles = fits[f].tiles;
                if (!tiles || tiles.length < want) continue;
                if (labOnCorridor(built, tiles) || labBlacklisted(room, cx, cy)
                    || (room.memory && room.memory.dynamicLayout && labTilesOnHubCollar(hub, tiles))) {
                    labDbgAdd(room, 'choke');
                    continue;
                }
                if (!labClusterFillable(built, tiles, want, hub)) {
                    labDbgAdd(room, 'noStand');
                    continue;
                }
                const cand = planLabs.candFromTiles(fits[f].kind || 'diamond', tiles, hub);
                if (!cand) continue;
                const sig = labCandSig(cand);
                if (seen[sig]) continue;
                seen[sig] = 1;
                cands.push(cand);
                labDbgAdd(room, 'ok');
                if (cands.length >= 8) {
                    stop = {done: true, cands: cands};
                    return;
                }
            }
            if (labSearchOver(started)) {
                stop = {more: true, cursor: {stampAt: my + 1, cands: cands}};
            }
        });
    }
    if (stop && stop.more) return stop;
    planLabs.sortCandidates(cands);
    return {chosen: chosenFromCand(cands[0]), cands: cands, cursor: {stampAt: index, cands: cands}};
}

function labCandSig(cand) {
    const tiles = cand && cand.tiles || [];
    const packed = tiles.slice();
    packed.sort(function (a, b) { return a - b; });
    return packed.join(',');
}

function chosenFromCand(cand) {
    if (!cand) return null;
    return {
        x: cand.x, y: cand.y, rot: 0, score: cand.score,
        tiles: planLabs.unpackCand(cand),
        partial: false, base: cand.base ? 1 : 0, kind: cand.kind,
    };
}

function stepBoostScan(room, hub, started, cursor, opts, built, free, cands) {
    let at = cursor && cursor.at != null ? cursor.at : 0;
    if (at < 0) at = 0;
    const seen = {};
    for (let i = 0; i < cands.length; i++) seen[labCandSig(cands[i])] = 1;
    const tileOk = (x, y) => !!(built.freeBit && x >= 0 && y >= 0 && x <= 49 && y <= 49 && built.freeBit[y * 50 + x]);
    const maxAt = Math.min(free.idx.length, 96);
    for (; at < maxAt; at++) {
        if ((at & 15) === 0 && labSearchOver(started)) {
            return {more: true, cursor: {at: at, cands: cands}};
        }
        const p = free.idx[at];
        const ox = p % 50;
        const oy = (p / 50) | 0;
        if (labBlacklisted(room, ox, oy)) continue;
        const variants = planLabs.variantsForBoost(ox, oy, tileOk);
        if (!variants.length) {
            labDbgAdd(room, 'short');
            continue;
        }
        let any = false;
        for (let v = 0; v < variants.length; v++) {
            const tiles = variants[v].tiles;
            growBoostTiles(built, tiles, hub, 9);
            if ((!(opts && opts.allowCorridor) && labOnCorridor(built, tiles))
                || (room.memory && room.memory.dynamicLayout && labTilesOnHubCollar(hub, tiles))) {
                labDbgAdd(room, 'choke');
                continue;
            }
            if (!labClusterFillable(built, tiles, tiles.length, hub)) {
                labDbgAdd(room, 'noStand');
                continue;
            }
            const cand = planLabs.candFromTiles(variants[v].kind, tiles, hub);
            if (!cand) continue;
            const sig = labCandSig(cand);
            if (seen[sig]) continue;
            seen[sig] = 1;
            cand.base = free.base ? 1 : 0;
            cands.push(cand);
            any = true;
        }
        if (any) labDbgAdd(room, 'ok');
        if (labSearchOver(started)) return {more: true, cursor: {at: at + 1, cands: cands}};
    }
    planLabs.sortCandidates(cands);
    if (!cands.length) return {chosen: null, cands: cands, cursor: {at: at}};
    return {
        chosen: chosenFromCand(cands[0]),
        cands: cands,
        cursor: {at: at, cands: cands},
    };
}

function stepLabScan(room, hub, started, cursor, opts) {
    const built = room._labBuilt;
    if (!built || !built.hasSeal) return {waiting: true};
    const want = (opts && opts.need != null) ? (opts.need | 0) : 10;
    const free = labFreeList(room, built, hub);
    const dbg = room._labDbg || (room._labDbg = {free: free.idx.length, pairs: 0, short: 0, noStand: 0, choke: 0, ok: 0});
    dbg.free = free.idx.length;
    const cands = (cursor && cursor.cands) ? cursor.cands.slice() : [];
    if (free.idx.length < want) return {chosen: null, cands: cands};
    if (want < 10) {
        return stepBoostScan(room, hub, started, cursor, opts, built, free, cands);
    }
    const pairs = labPairList(room, built, hub);
    dbg.pairList = pairs.length;
    if (!pairs.length) return {chosen: null, cands: cands};
    let at = cursor && cursor.at != null ? cursor.at : 0;
    if (at < 0) at = 0;
    const seen = {};
    for (let i = 0; i < cands.length; i++) seen[labCandSig(cands[i])] = 1;
    const tileOk = (x, y) => !!(built.freeBit && x >= 0 && y >= 0 && x <= 49 && y <= 49 && built.freeBit[y * 50 + x]);
    const extras = (ax, ay, bx, by) => labPickExtras(built, ax, ay, bx, by, hub);
    // A pack includes both inputs, so its max hub Chebyshev is at least pair.d.
    // Later pairs cannot beat a cand whose max-d is already smaller.
    let bestMax = 99;
    for (let i = 0; i < cands.length; i++) {
        const d = (cands[i].score / 10000) | 0;
        if (d < bestMax) bestMax = d;
    }
    let bounded = 0;
    for (; at < pairs.length; at++) {
        if (bestMax < 99 && pairs[at].d > bestMax) {
            bounded = 1;
            break;
        }
        if ((at & 15) === 0 && labSearchOver(started)) {
            return {more: true, cursor: {at: at, cands: cands}};
        }
        const pair = pairs[at];
        if (labBlacklisted(room, pair.bx, pair.by) || labBlacklisted(room, pair.ax, pair.ay)) continue;
        labDbgAdd(room, 'pairs');
        const variants = planLabs.variantsForPair(pair.ax, pair.ay, pair.bx, pair.by, tileOk, extras);
        if (!variants.length) {
            labDbgAdd(room, 'short');
            continue;
        }
        let any = false;
        for (let v = 0; v < variants.length; v++) {
            const tiles = variants[v].tiles;
            if ((!(opts && opts.allowCorridor) && labOnCorridor(built, tiles))
                || (room.memory && room.memory.dynamicLayout && labTilesOnHubCollar(hub, tiles))) {
                labDbgAdd(room, 'choke');
                continue;
            }
            if (!labClusterFillable(built, tiles, 10, hub)) {
                labDbgAdd(room, 'noStand');
                continue;
            }
            const cand = planLabs.candFromTiles(variants[v].kind, tiles, hub);
            if (!cand) continue;
            const sig = labCandSig(cand);
            if (seen[sig]) continue;
            seen[sig] = 1;
            cand.base = free.base ? 1 : 0;
            cands.push(cand);
            const d = (cand.score / 10000) | 0;
            if (d < bestMax) bestMax = d;
            any = true;
        }
        if (any) labDbgAdd(room, 'ok');
        else if (!dbg.choke && !dbg.noStand) labDbgAdd(room, 'short');
        if (labSearchOver(started)) return {more: true, cursor: {at: at + 1, cands: cands}};
    }
    planLabs.sortCandidates(cands);
    if (!cands.length) return {chosen: null, cands: cands, cursor: {at: at, bounded: bounded}};
    return {
        chosen: chosenFromCand(cands[0]),
        cands: cands,
        cursor: {at: at, cands: cands, bounded: bounded},
    };
}

/** Keep a committed hub while the plan revision it was chosen under still matches. */
function labStampStillUsable(room, hub) {
    if (!room || !hub || !room.memory) return false;
    const cache = room.memory.labClusterCache;
    if (!cache || cache.none || cache.key !== labPlanKey(room)) return false;
    return cache.x === hub.x && cache.y === hub.y;
}

/** A dynamic staged rebuild is replanning the room around a new hub. */
function dynamicRebuildOn(room) {
    const rb = room && room.memory && room.memory.rebuild;
    return !!(rb && rb.on && rb.mode === 'dynamic');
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
            if (s.structureType === STRUCTURE_EXTENSION) continue;
            return false;
        }
    }
    return true;
}

function labHubRangeFromBunker(room, chosen) {
    if (chosen && chosen.score != null) return chosen.score;
    const hub = resolveHub(room);
    if (!hub || !chosen) return '?';
    return Math.max(Math.abs(chosen.x - hub.x), Math.abs(chosen.y - hub.y));
}

function commitFoundLabHub(room, chosen, partial, extra) {
    const meta = extra || {};
    if (chosen && chosen.tiles && meta.cap == null) meta.cap = chosen.tiles.length;
    if (chosen && chosen.tiles && !meta.role) meta.role = labRoleFromTiles(chosen.tiles.length);
    // Announce a given hub once: a repeat commit of the same tile must not spam the log.
    const sig = chosen ? (chosen.x + ',' + chosen.y + ',' + (partial ? 1 : 0)) : '';
    const repeat = !!(room && room.memory && room.memory._labHubAnnounce === sig);
    commitLabHub(room, chosen, partial, meta);
    if (room && room.memory) room.memory._labHubAnnounce = sig;
    if (!repeat && typeof log !== 'undefined' && log.a) {
        const range = labHubRangeFromBunker(room, chosen);
        const role = meta.role || 'cook';
        const cap = meta.cap != null ? meta.cap : (partial ? 0 : 10);
        if (role === 'boost') {
            log.a('Lab hub (boost, ' + cap + ' labs) placed at (' + chosen.x + ',' + chosen.y + ') for ' + room.name
                + ', range ' + range + ' from bunker hub');
        } else if (partial) {
            const extraN = chosen.extraCount ? ', ' + chosen.extraCount + ' extra slot(s)' : '';
            log.a('Lab hub (partial) placed at (' + chosen.x + ',' + chosen.y + ') for ' + room.name
                + ', range ' + range + ' from bunker hub' + extraN);
        } else {
            log.a('Lab hub (full) placed at (' + chosen.x + ',' + chosen.y + ') for ' + room.name
                + ', range ' + range + ' from bunker hub');
        }
    }
    return true;
}

function labTilesOf(cache, hub, room) {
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
    const cap = room ? labCapFromRoom(room) : 10;
    if (cap < 10) return [];
    const out = [];
    for (let i = 0; i < labTemplate.length; i++) {
        out.push({x: hub.x + labTemplate[i].x, y: hub.y + labTemplate[i].y});
    }
    return out;
}

function labPlacementTiles(room, hub) {
    const cache = room && room.memory && room.memory.labClusterCache;
    return labTilesOf(cache, hub, room);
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
    const cap = labCapFromRoom(room);
    if (tiles.length < cap) return false;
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

function destroyLabsNotIn(room, tiles, force) {
    if (!room || isPlannerShadow(room)) return 0;
    const keep = new Set();
    for (let i = 0; i < tiles.length; i++) keep.add(tiles[i].x + ',' + tiles[i].y);
    let n = 0;
    eachLabObject(room, function (s, isSite) {
        if (keep.has(s.pos.x + ',' + s.pos.y)) return;
        // The planner never destroys a built lab. A dropped, moved or
        // re-fingerprinted stamp re-adopts the labs that stand (see
        // seedBuiltLabCluster / recoverLabHubFromLabs); only unbuilt lab
        // sites off the plan are cleared. `force` used to bypass
        // mayRemoveBuilt and wiped whole clusters live (#293).
        if (!isSite) return;
        try {
            if (!force && !require('planRoads').mayRemoveBuilt(room, s, 'lab-not-in-plan')) return;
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

/**
 * True when every lab tile touches a tile a creep can reach from the core
 * hub without crossing a lab, a wall or a fixed structure. A lab with no
 * reachable neighbour cannot be filled or emptied (boxed in).
 */
function labTilesReachable(room, tiles) {
    if (!room || !tiles || !tiles.length) return true;
    const hub = resolveHub(room);
    if (!hub || typeof Game === 'undefined' || !Game.map || !Game.map.getRoomTerrain) return true;
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = new Uint8Array(2500);
    for (let i = 0; i < tiles.length; i++) blocked[tiles[i].x + tiles[i].y * 50] = 1;
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const o = list[i];
            if (!o || !o.pos) continue;
            const t = o.structureType || o.type;
            if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_CONTAINER) continue;
            blocked[o.pos.x + o.pos.y * 50] = 1;
        }
    }
    const seen = new Uint8Array(2500);
    const queue = [];
    const start = hub.x + hub.y * 50;
    seen[start] = 1;
    queue.push(start);
    for (let q = 0; q < queue.length; q++) {
        const c = queue[q];
        const cx = c % 50;
        const cy = (c / 50) | 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                const x = cx + dx;
                const y = cy + dy;
                if (x < 1 || y < 1 || x > 48 || y > 48) continue;
                const n = x + y * 50;
                if (seen[n] || blocked[n]) continue;
                if (terrain.get(x, y) & TERRAIN_MASK_WALL) continue;
                seen[n] = 1;
                queue.push(n);
            }
        }
    }
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        let ok = false;
        for (let dy = -1; dy <= 1 && !ok; dy++) {
            for (let dx = -1; dx <= 1 && !ok; dx++) {
                if (!dx && !dy) continue;
                const x = t.x + dx;
                const y = t.y + dy;
                if (x < 0 || y < 0 || x > 49 || y > 49) continue;
                if (seen[x + y * 50] && (x !== hub.x || y !== hub.y)) ok = true;
            }
        }
        if (!ok) return false;
    }
    return true;
}

function seedBuiltLabCluster(room) {
    if (dynamicRebuildOn(room)) return false;
    const cache0 = room.memory && room.memory.labClusterCache;
    if (cache0 && cache0.skipSeed) return false;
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
    // If the haul plan moved after accept, fall through so the trial can drop it.
    if (cache && cache.accepted && cache.key === labPlanKey(room)) return true;
    if (cache && cache.accepted) return false;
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
    let seedPartial = false;
    for (let i = 0; i < labs.length; i++) {
        const key = labs[i].x + labs[i].y * 50;
        if (have.has(key)) continue;
        have.add(key);
        tiles.push(labs[i]);
    }
    if (tiles.length < 10 && bestN >= 0) {
        // Pad toward a 10-pack only when extras still form a cook cluster.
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
        // Pad only with tiles that keep every lab reachable from the core.
        // Packing the nearest free tiles boxed a lab in behind its
        // neighbours (gen-controller-against-wall 35,21; shard0-W9N9 23,20).
        for (let i = 0; i < extra.length && tiles.length < 10; i++) {
            tiles.push(extra[i]);
            if (!labTilesReachable(room, tiles)) tiles.pop();
        }
        // A pad that stops short of 10 keeps every reachable tile it found.
        // Below RCL8 the labs are still being built (RCL6: 3, RCL7: 6), so the
        // built count says nothing about what fits: stay a growing partial cook
        // stamp (labCap 10) and never demote a room from its built-so-far count.
        // At RCL8 the pad is final: a boost pack of the padded tiles.
        if (tiles.length < 10) {
            const lvl = (room.controller && room.controller.level) || 0;
            if (lvl < 8) seedPartial = true;
        }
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
        partial: seedPartial ? 1 : 0,
        phase: 'direct',
        labCap: seedPartial ? 10 : tiles.length,
        labRole: seedPartial ? 'cook' : labRoleFromTiles(tiles.length),
    };
    commitFoundLabHub(room, {x: bx, y: by}, seedPartial, {
        cap: seedPartial ? 10 : tiles.length,
        role: seedPartial ? 'cook' : labRoleFromTiles(tiles.length),
        tiles: packed,
    });
    return true;
}

function dropLabCandidate(room, cache) {
    const hub = resolveLabHub(room);
    if (hub && hub.hub) removeLabSitesOnHub(room, hub.hub);
    // Built labs stay. force=true bypassed mayRemoveBuilt and wiped working
    // clusters when verify or a pending trial dropped the candidate.
    if (!(room.labs && room.labs.length)) {
        destroyLabsNotIn(room, [], true);
    }
    clearLabHubAnchor(room);
    planLabs.labClearPre(room);
    if (cache) {
        cache.accepted = 0;
        cache.pending = 0;
        cache.built = 0;
    }
}

function labVerifyAccepted(room) {
    const held = room.memory && room.memory.labClusterCache;
    if (!held || !held.accepted || !held.tiles) return;
    const core = resolveHub(room);
    if (!core || !planLabs.labSnapshotReady(room)) return;
    const finger = planLabs.labLayersFinger(room);
    if (held.verifyFinger === finger) return;
    held.verifyFinger = finger;
    // Built labs are the plan. seedBuiltLabCluster pads a 3- or 6-lab cluster
    // to 10 tiles; treating that as a stalled stamp, or a later path trial as
    // "worse", used to force-destroy every lab in the room (live RCL6/7 and
    // dojo formup).
    if ((room.labs || []).length >= 3) return;
    let have = (room.labs || []).length;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && (s.structureType === STRUCTURE_LAB || s.type === 'lab')) have++;
    }
    const cap = labCapFromRoom(room);
    const want = (held.tiles || []).length;
    const withLabs = planLabs.trialPack(room, core, held.tiles);
    const bare = planLabs.trialPack(room, core, null);
    const pathWorse = planLabs.trialFails('path', withLabs) > planLabs.trialFails('path', bare);
    // Stall only a cook stamp (cap >= 10) that never finished. Boost packs
    // with cap 4..9 are complete by construction; #293: never treat a padded
    // stamp with finished labs as stalled.
    if (!pathWorse && !(cap >= 10 && want >= cap && have > 0 && have < cap)) return;
    const tiles = held.tiles || [];
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i] | 0;
        labBlacklistAdd(room, t % 50, (t / 50) | 0);
    }
    dropLabCandidate(room, held);
    held.candsReady = 0;
    held.cands = null;
    held.scored = 0;
    held.prepKey = '';
    held.skipSeed = 1;
}

function tryCommitProvisionalLabHub(room) {
    // A dynamic rebuild is still moving roads and the seal. Committing a
    // fallback stamp (often a stale _provLab from the old hub) just gets
    // abandoned when the tiles are blocked, then searched again next visit.
    if (dynamicRebuildOn(room)) return false;
    const prov = provisionalLabCenter(room);
    if (!prov) return false;
    const hub = resolveHub(room);
    // A provisional center far from the current hub is a stale stamp.
    if (hub) {
        const range = Math.max(Math.abs(prov.x - hub.x), Math.abs(prov.y - hub.y));
        if (range > 12) return false;
    }
    // Every template tile already blacklisted: this stamp was dropped before.
    const skip = room.memory && room.memory.labBlacklist;
    if (labTemplate && skip && skip.length) {
        const blocked = {};
        for (let i = 0; i < skip.length; i++) blocked[skip[i]] = 1;
        let n = 0;
        for (let i = 0; i < labTemplate.length; i++) {
            if (blocked[(prov.x + labTemplate[i].x) + ',' + (prov.y + labTemplate[i].y)]) n++;
        }
        if (n >= labTemplate.length) return false;
    }
    const built = hub ? (room._labBuilt || buildLabPlaceMask(room, hub)) : null;
    const tileOk = (x, y) => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return false;
        if (built) return labTilePlaceable(built, x, y);
        return true;
    };
    let packed = [];
    let role = 'cook';
    if (labTemplate) {
        let ok = true;
        for (let i = 0; i < labTemplate.length; i++) {
            const x = prov.x + labTemplate[i].x;
            const y = prov.y + labTemplate[i].y;
            if (!tileOk(x, y)) { ok = false; break; }
            packed.push(x + y * 50);
        }
        if (!ok) packed = [];
    }
    if (packed.length < 10) {
        const variants = planLabs.variantsForBoost(prov.x, prov.y, tileOk);
        if (!variants.length) return false;
        packed = [];
        const tiles = variants[0].tiles;
        for (let i = 0; i < tiles.length; i++) packed.push(tiles[i].x + tiles[i].y * 50);
        role = 'boost';
    }
    const key = labPlanKey(room);
    room.memory.labClusterCache = {
        key: key, x: prov.x, y: prov.y, rot: 0, tiles: packed,
        partial: false, phase: 'direct', accepted: 1, pending: 0, built: 1, loose: 1,
        labCap: packed.length, labRole: role,
    };
    return commitFoundLabHub(room, {x: prov.x, y: prov.y}, false, {
        cap: packed.length, role: role, tiles: packed,
    });
}

/**
 * A room that should have labs (RCL6+) but has none built, none as sites,
 * and a recorded miss for this plan key can be stuck behind its own
 * blocked-tile list: tiles blacklisted when an earlier cluster was dropped
 * (E44S23 after #293). Clear the list and allow one fresh search. The memo
 * (labRecoverKey) allows one attempt per plan key, so a search that still
 * misses does not repeat; a later plan change may try once more.
 * Returns true when it reset the search.
 */
function labEmptyRoomRetry(room, key) {
    if (!room || !room.memory || !key) return false;
    const ctrl = room.controller;
    if (!ctrl || !ctrl.my || (ctrl.level | 0) < 6) return false;
    if ((room.labs || []).length) return false;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && (s.structureType === STRUCTURE_LAB || s.type === 'lab')) return false;
    }
    const mem = room.memory;
    if (mem.labRecoverKey === key) return false;
    if (!(mem.labBlacklist && mem.labBlacklist.length)) return false;
    mem.labRecoverKey = key;
    mem.labRecoverAt = typeof Game !== 'undefined' ? Game.time : 0;
    const cleared = mem.labBlacklist.length;
    mem.labBlacklist = [];
    mem.labClusterCache = {key: key};
    delete mem.labHubSearchFailed;
    room._labJob = null;
    room._labMaskKey = null;
    room._labBuilt = null;
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' no labs and no lab spot: cleared ' + cleared + ' blocked lab tile(s), searching once more', 'PLANNER');
    }
    return true;
}

function findLabHub(room, opts) {
    if (!room.memory) room.memory = {};
    labVerifyAccepted(room);
    // A cluster that is already built is the plan. Do not score it away.
    if (seedBuiltLabCluster(room)) return true;
    const nowKey = resolveHub(room) ? labPlanKey(room) : '';
    const held = room.memory.labClusterCache;
    if (held && held.accepted && held.x != null && nowKey && held.key !== nowKey) {
        held.pending = 1;
        held.accepted = 0;
        held.scored = 0;
        held.holdStep = '';
        held.withHold = null;
        held.prepKey = '';
        held.key = nowKey;
    }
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
    if (cache && cache.none && cache.key === key) {
        if (tryCommitProvisionalLabHub(room)) return true;
        labEmptyRoomRetry(room, key);
        if (cache.loose) return false;
        return false;
    }
    // Towers are seated before labs. Searching while a tower is still a site
    // lets the lab stamp steal the tile and the tower plan moves.
    const towerHubs = resolveTowerHubs(room) || [];
    const builtTowers = (room.towers || []).length;
    // Do not wait for all six towers: skinny rooms used to skip labs forever
    // while three hubs stayed blocked. Three seated towers is enough to search.
    if (towerHubs.length && builtTowers < Math.min(towerHubs.length, 3)) return false;
    if (cache && cache.accepted && cache.x != null) {
        const n = (cache.tiles && cache.tiles.length) || labCapFromRoom(room);
        return commitFoundLabHub(room, cache, !!cache.partial, {
            cap: n, role: labRoleFromTiles(n), tiles: cache.tiles,
        });
    }

    // A finished cook 10 can be recovered. Boost rooms recover via seedBuilt
    // (3+ labs). Nine labs of a 10-stamp are stalled, not a hub.
    // A dynamic rebuild moves the base: live labs belong to the old layout.
    if (!(cache && cache.skipSeed) && !dynamicRebuildOn(room)
        && (room.labs || []).length >= 10 && recoverLabHubFromLabs(room)) return true;
    if (room._labScanTick === Game.time) return false;

    // Skinny rooms may never pack a haul net. Still search so reserved
    // stamp tiles become labs instead of waiting the whole run.
    let sealReady = true;
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name) || [];
        sealReady = spots.length > 0;
    } catch (e) {
        sealReady = false;
    }
    // The haul plan and the seal settle first. Searching before they exist
    // paid the lab budget on every heavy road tick in gen-controller-against-wall.
    if (!sealReady) return false;
    // Skinny rooms keep rewriting extras; waiting for two quiet visits left
    // 0 labs. The stamp tiles are already reserved from extra fill.
    if (!planLabs.labPlanQuiet(room)) {
        if ((room.labs || []).length || (cache && cache.accepted)) return false;
    }
    labPathTiles(room, hub);
    if (!planLabs.labBudgetAllow(room, key)) return false;
    if (cpuBudgetExhausted(LAB_HUB_SEARCH_CPU_RESERVE)) return false;
    labSearchBegin();
    const started = 0;
    room._labScanTick = Game.time;
    reserveCoreCorridor(room);
    const same = cache && cache.key === key;
    const need = (opts && opts.need) || (same && cache.need) || 10;
    const phase = same && cache.phase ? cache.phase : 'stamp';
    if (!same || room._labMaskKey !== key) {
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
    if (labSearchOver(started)) {
        room.memory.labClusterCache = {
            key: key, phase: phase, need: need,
            cursor: same && cache.cursor ? cache.cursor : 0,
            at: same && cache.at != null ? cache.at : 0,
            cands: same && cache.cands || [],
            candAt: same && cache.candAt || 0,
        };
        return false;
    }
    let scanned;
    if (phase === 'stamp') {
        scanned = stepLabStamp(room, hub, started, same && cache.cursor ? cache.cursor : {stampAt: 0, cands: same && cache.cands || []}, need);
        if (scanned.waiting) return false;
        if (scanned.more) {
            room.memory.labClusterCache = {
                key: key, phase: 'stamp', need: need, cursor: scanned.cursor,
                cands: scanned.cands || (scanned.cursor && scanned.cursor.cands) || [],
            };
            return false;
        }
        room.memory.labClusterCache = {
            key: key, phase: 'direct', need: need, at: 0,
            cands: scanned.cands || [],
        };
        scanned = stepLabScan(room, hub, started, {at: 0, cands: scanned.cands || []}, {need: need});
    } else if (cache && cache.candsReady) {
        if (!labPendingFromCand(cache, cache.candAt || 0)) {
            if (need >= 10) {
                room.memory.labClusterCache = {key: key, phase: 'stamp', need: 4, cands: [], at: 0};
                return false;
            }
            room.memory.labClusterCache = {key: key, none: 1, phase: 'direct', need: need};
            room.memory.labHubSearchFailed = Game.time + LAB_HUB_SEARCH_COOLDOWN;
        }
        return false;
    } else {
        scanned = stepLabScan(room, hub, started, {
            at: same && cache.at != null ? cache.at : 0,
            cands: same && cache.cands || [],
        }, {need: need, allowCorridor: !!(cache && cache.loose)});
    }
    if (!scanned || scanned.waiting) return false;
    if (scanned.more) {
        room.memory.labClusterCache = {
            key: key, phase: 'direct', need: need,
            loose: cache && cache.loose ? 1 : undefined,
            at: scanned.cursor && scanned.cursor.at != null ? scanned.cursor.at : 0,
            cands: scanned.cands || (scanned.cursor && scanned.cursor.cands) || [],
        };
        return false;
    }
    let cands = scanned.cands || [];
    if (!cands.length && !(cache && cache.loose)) {
        const loose = stepLabScan(room, hub, started, {at: 0, cands: []}, {need: need, allowCorridor: true});
        if (loose && loose.more) {
            room.memory.labClusterCache = {
                key: key, phase: 'direct', need: need, loose: 1,
                at: loose.cursor && loose.cursor.at != null ? loose.cursor.at : 0,
                cands: loose.cands || [],
            };
            return false;
        }
        cands = (loose && loose.cands) || [];
        if (cache) cache.loose = 1;
    }
    planLabs.sortCandidates(cands);
    // 10-pack miss: try a 4-lab boost pack on the next visit. Same-tick
    // stamp+scan doubled the lab budget and moved 10-pack selection.
    if (!cands.length && need >= 10) {
        room.memory.labClusterCache = {
            key: key, phase: 'stamp', need: 4, cands: [], at: 0,
        };
        return false;
    }
    if (!cands.length) {
        if (tryCommitProvisionalLabHub(room)) return true;
        labDbgFlush(room);
        const d = room.memory && room.memory.labDbg;
        if (d && typeof console !== 'undefined' && console.log) {
            console.log('[lab] ' + room.name + ' exhausted'
                + ' short=' + (d.short || 0) + ' noStand=' + (d.noStand || 0)
                + ' choke=' + (d.choke || 0) + ' ok=' + (d.ok || 0));
        }
        room._labJob = null;
        room.memory.labClusterCache = {key: key, none: 1, loose: 1, phase: 'direct'};
        // Same cooldown dev uses when no cluster fits, so the checker still
        // jumps to the lab retry instead of ending the run early.
        room.memory.labHubSearchFailed = Game.time + LAB_HUB_SEARCH_COOLDOWN;
        return false;
    }
    const candAt = 0;
    const chosen = chosenFromCand(cands[candAt]);
    labDbgFlush(room);
    const budget = planLabs.labBudgetNote(room, key);
    const packed = (cands[candAt] && cands[candAt].tiles) || [];
    const scanCur = scanned.cursor || {};
    room.memory.labClusterCache = {
        key: key,
        x: chosen.x,
        y: chosen.y,
        rot: chosen.rot || 0,
        tiles: packed,
        partial: false,
        labCap: packed.length,
        labRole: labRoleFromTiles(packed.length),
        score: chosen.score,
        base: chosen.base ? 1 : 0,
        phase: 'direct',
        need: packed.length < 10 ? 4 : 10,
        cands: cands,
        candAt: candAt,
        candsReady: 1,
        pending: 1,
        checkAt: 0,
        attempts: budget.attempts,
        scanAt: scanCur.at,
        bounded: scanCur.bounded || 0,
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

function labAccessPacked(room, hub, tileNums) {
    const roads = new Set();
    const plan = room.memory && room.memory.plan;
    const packed = plan && plan.layers && plan.layers.roads && plan.layers.roads.packed;
    if (packed) {
        for (let i = 0; i < packed.length; i++) roads.add(packed[i] | 0);
    }
    const parent = room._labParent;
    if (!parent) return [];
    const labs = new Set();
    for (let i = 0; i < tileNums.length; i++) labs.add(tileNums[i] | 0);
    let best = null;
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
                if (roads.has(ni)) return [];
                const path = [];
                let cur = ni;
                let guard = 0;
                let hit = false;
                while (cur >= 0 && guard++ < 80) {
                    if (roads.has(cur)) { hit = true; break; }
                    path.push(cur);
                    const prev = parent[cur];
                    if (prev === cur || prev < 0) break;
                    cur = prev;
                }
                if (hit && (!best || path.length < best.length)) best = path;
            }
        }
    }
    return best || [];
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

function labPathTiles(room, hub) {
    const listed = room.constructedWalls || room.walls || [];
    let walls = listed.length;
    if (!walls) {
        const structs = room.structures || [];
        for (let i = 0; i < structs.length; i++) {
            const s = structs[i];
            if (s && (s.structureType === STRUCTURE_WALL || s.type === 'constructedWall')) walls++;
        }
    }
    const trapsN = ((room.memory && room.memory.quadTrapWalls) || []).length;
    const key = labPlanKey(room) + '|' + walls + '|' + trapsN;
    if (room._labPathKey === key && room._labPath) return room._labPath;
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = new Uint8Array(2500);
    const roads = new Uint8Array(2500);
    const layers = room.memory && room.memory.plan && room.memory.plan.layers;
    const packed = layers && layers.roads && layers.roads.packed;
    if (packed) {
        for (let i = 0; i < packed.length; i++) roads[packed[i] | 0] = 1;
    }
    const extPacked = layers && layers.extensions && layers.extensions.packed;
    if (extPacked) {
        for (let i = 0; i < extPacked.length; i++) blocked[extPacked[i] | 0] = 1;
    }
    const lists = [
        room.structures,
        room.constructionSites,
        room.constructedWalls || room.walls,
        room.ramparts,
    ];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            const p = s && (s.pos && s.pos.x != null ? s.pos : (s.x != null ? s : null));
            if (!s || !p) continue;
            const t = s.structureType || s.type;
            if (t === 'road' || t === 'rampart' || t === 'container') {
                roads[p.y * 50 + p.x] = 1;
                continue;
            }
            blocked[p.y * 50 + p.x] = 1;
        }
    }
    const traps = (room.memory && room.memory.quadTrapWalls) || [];
    for (let i = 0; i < traps.length; i++) {
        const p = traps[i];
        if (p && p.x != null) blocked[p.y * 50 + p.x] = 1;
    }
    const towers = resolveTowerHubs(room) || [];
    for (let i = 0; i < towers.length; i++) {
        const t = towers[i];
        if (t) blocked[t.y * 50 + t.x] = 1;
    }
    const markPos = (p) => { if (p) blocked[p.y * 50 + p.x] = 1; };
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) markPos(sources[i] && sources[i].pos);
    if (room.controller) markPos(room.controller.pos);
    if (room.mineral) markPos(room.mineral.pos);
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
    const paths = [];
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
        const one = [];
        let cur = best;
        let guard = 0;
        while (cur >= 0 && guard++ < 80) {
            one.push(cur);
            path[cur] = 1;
            const prev = parent[cur];
            if (prev === cur || prev < 0) break;
            cur = prev;
        }
        one.reverse();
        if (one.length) paths.push(one);
    };
    for (let i = 0; i < sources.length; i++) {
        const p = sources[i] && sources[i].pos;
        if (p) paint(p.x, p.y);
    }
    if (room.controller && room.controller.pos) paint(room.controller.pos.x, room.controller.pos.y);
    room._labPath = path;
    room._labPathKey = key;
    room._labParent = parent;
    room._labWalkBlocked = blocked;
    room._labRoads = roads;
    room._labGoalPaths = paths;
    return path;
}

function labPendingFromCand(cache, candAt) {
    const cands = cache.cands || [];
    const cand = cands[candAt];
    if (!cand) return false;
    cache.x = cand.x;
    cache.y = cand.y;
    cache.tiles = cand.tiles;
    cache.score = cand.score;
    cache.base = cand.base ? 1 : 0;
    cache.candAt = candAt;
    cache.pending = 1;
    cache.accepted = 0;
    cache.scored = 0;
    cache.holdStep = '';
    cache.withHold = null;
    cache.prepKey = '';
    cache.access = null;
    cache.phase = 'direct';
    cache.candsReady = 1;
    return true;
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
    // Skinny rooms replan roads every tick; waiting here left 0 labs.
    const haveLabs = (room.labs || []).length;
    if (room._heavyPlan === Game.time && haveLabs) return false;
    if (!planLabs.labBudgetAllow(room, cache.key) && haveLabs) return false;
    if (!planLabs.labPlanQuiet(room) && haveLabs) return false;
    const packedRoads = room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads && room.memory.plan.layers.roads.packed;
    let worse = false;
    let whyName = 'path';
    if (packedRoads && packedRoads.length) {
        // Checker baseline is only needed once a pack exists. Paying it
        // before the scan was the empty-room max-tick (W4N1 freeze).
        labPathTiles(room, hub);
        if (!planLabs.labFreezePre(room, hub) && haveLabs) return false;
        if (cache.prepKey !== cache.key + ':' + cache.x + ':' + cache.y) {
            cache.access = labAccessPacked(room, hub, cache.tiles);
            cache.prepKey = cache.key + ':' + cache.x + ':' + cache.y;
            return false;
        }
        const overlay = planLabs.scoreFlood(room, hub, cache.tiles);
        const overlayPre = planLabs.labPreFails(room, 'overlayPath');
        const pathPre = planLabs.labPreFails(room, 'path');
        if (overlayPre <= pathPre && overlay.path > overlayPre) {
            worse = true;
            whyName = 'path';
        } else {
            const stepName = (cache.scored || 0) === 0 ? 'path' : 'traffic';
            const pack = planLabs.trialPack(room, hub, cache.tiles);
            const withFails = planLabs.trialFails(stepName, pack);
            if (withFails > planLabs.labPreFails(room, stepName)) {
                worse = true;
                whyName = stepName;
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
        const nextAt = (cache.candAt || 0) + 1;
        planLabs.labBudgetNote(room, cache.key);
        if ((room.labs || []).length || (room.memory && room.memory.labHub)
            || (room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.lab)) {
            dropLabCandidate(room, cache);
        }
        if (!labPendingFromCand(cache, nextAt)) {
            if (cache.bounded && cache.scanAt != null) {
                room.memory.labClusterCache = {
                    key: cache.key, phase: 'direct', at: cache.scanAt, cands: [],
                };
                return false;
            }
            console.log('[lab] ' + room.name + ' none ' + why.join('; '));
            room.memory.labClusterCache = {key: cache.key, none: 1, phase: 'direct'};
            room.memory.labHubSearchFailed = Game.time + LAB_HUB_SEARCH_COOLDOWN;
            return true;
        }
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
    cache.skipSeed = 0;
    cache.wallN = (room.constructedWalls || room.walls || []).length;
    cache.cands = null;
    cache.candsReady = 0;
    commitFoundLabHub(room, {x: cache.x, y: cache.y}, false, {
        cap: (cache.tiles && cache.tiles.length) || labCapFromRoom(room),
        role: labRoleFromTiles((cache.tiles && cache.tiles.length) || 10),
        tiles: cache.tiles,
    });
    try { require('planEconomy').placeLabs(room); } catch (e) { /* place on the next visit */ }
    if (cache.base) rampartBaseLabs(room);
    return true;
}

function planLabsAfterSeal(room) {
    if (!room) return {ok: false, reason: 'no_room'};
    // Roads and the min-cut already ran this tick. Doing the lab search or
    // the checker on top of them is the gen-controller-corner max-tick spike.
    if (room._heavyPlan === Game.time) {
        try { labVerifyAccepted(room); } catch (e) { /* keep the rest of the plan */ }
        const have = resolveLabHub(room);
        if (have && have.hub) return {ok: false, reason: 'defer'};
    }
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
    try { labVerifyAccepted(room); } catch (e) { /* keep the rest of the plan */ }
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
    const skipSeed = room.memory && room.memory.labClusterCache && room.memory.labClusterCache.skipSeed;
    if (!skipSeed && existing.hub && room.memory.labClusterCache && room.memory.labClusterCache.accepted) {
        return {
            ok: true,
            lab: existing.hub,
            partial: existing.partial,
            reason: 'accepted',
        };
    }
    if (!skipSeed && existing.hub) {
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
        cap: lab.cap,
        role: lab.role,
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
    const cap = lab.cap != null ? lab.cap | 0 : 10;
    if (cap < 10) return keys;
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
    // Fastfill stamp roads and filler seats stay walkable. A tower on
    // those tiles is an impassable cut next to the 0-MOVE stands.
    try {
        if (roomLayoutMode(room) === 'fastfill') {
            const geom = geomForRoom(room);
            const roads = geom.roads || FASTFILL_ROAD_OFFSETS || [];
            for (let i = 0; i < roads.length; i++) {
                blocked.add(towerTileKey(hubX + roads[i].x, hubY + roads[i].y));
            }
            const seats = geom.seats || FASTFILL_SEAT_OFFSETS || [];
            for (let i = 0; i < seats.length; i++) {
                blocked.add(towerTileKey(hubX + seats[i].x, hubY + seats[i].y));
            }
        }
    } catch (e) { /* optional */
    }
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
    // #100 reserved walk tiles (harvest / upgrade / exit corridors). Merge
    // into the local candidate block-list only — do not treat live towers
    // on these tiles as stampStuck or auto-destroy them.
    try {
        const plan = getPlan(room);
        const packed = plan && plan.layers && plan.layers.corridors && plan.layers.corridors.packed;
        const reserved = require('planAccess').reservedKeysFromPackedCorridors(packed);
        reserved.forEach(function (key) { blocked.add(key); });
    } catch (e) { /* access/plan optional */
    }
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
    if (picked.length < MAX_TOWER_HUBS) {
        const fillOnce = (blockSet) => planAccess.towerFillTiles(terrain, {
            blocked: blockSet,
            taken: picked,
            want: MAX_TOWER_HUBS,
            center: hubXY,
            maxRadius: 16,
            separation: TOWER_HUB_SEPARATION,
        });
        let extra = fillOnce(blocked);
        if (picked.length + extra.length < MAX_TOWER_HUBS) {
            extra = extra.concat(fillOnce(null));
        }
        const seen = new Set();
        for (let i = 0; i < picked.length; i++) seen.add(towerTileKey(picked[i].x, picked[i].y));
        for (let i = 0; i < extra.length && picked.length < MAX_TOWER_HUBS; i++) {
            const key = towerTileKey(extra[i].x, extra[i].y);
            if (seen.has(key)) continue;
            if (terrain.get(extra[i].x, extra[i].y) === TERRAIN_MASK_WALL) continue;
            seen.add(key);
            picked.push(extra[i]);
        }
    }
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

function towerLayoutStale(room) {
    if (!room || !room.memory) return true;
    if (room.memory.towerLayoutVersion !== TOWER_LAYOUT_VERSION) return true;
    const rev = perimeterRevForTowers();
    // Missing rev is "never stamped", not a geometry bump. Filling it must not
    // reseat hubs — that used to fire on the first planner turn after a reset.
    if (rev && room.memory.towerSealRev != null && room.memory.towerSealRev !== rev) return true;
    if (dynamicSealDrifted(room)) {
        if (room.memory.towerReseatTick && room.memory.towerReseatTick > Game.time) return false;
        return true;
    }
    // Bunker: freeze after the first seal pick. Dynamic rooms reseat when the
    // packed blob / seal centroid drifts (see dynamicSealDrifted).
    if (room.memory.towerSealLocked) return false;
    // First seal only: cache exists and we never recorded a real seal key.
    // Rebuilt cache after a global reset is not a reason to move hubs.
    if (!hasCachedSealSpots(room)) return false;
    return !room.memory.towerSealKey || room.memory.towerSealKey === 'none';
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

function relocateOffPlanTowers(room, hubs) {
    if (!hubs || !hubs.length) return {destroyed: 0, sitesRemoved: 0};
    const hubSet = new Set();
    for (let i = 0; i < hubs.length; i++) {
        hubSet.add(towerTileKey(hubs[i].x, hubs[i].y));
    }
    let destroyed = 0;
    let sitesRemoved = 0;
    const liveTowers = getLiveTowerStructures(room);
    for (let i = 0; i < liveTowers.length; i++) {
        const t = liveTowers[i];
        if (!t || !t.pos) continue;
        if (hubSet.has(towerTileKey(t.pos.x, t.pos.y))) continue;
        try {
            if (!require('planRoads').mayRemoveBuilt(room, t, 'tower-relocate')) continue;
            if (t.destroy() === OK) destroyed++;
        } catch (e) { /* ignore */
        }
    }
    const liveSites = getLiveTowerSites(room);
    for (let i = 0; i < liveSites.length; i++) {
        const s = liveSites[i];
        if (!s || !s.pos) continue;
        if (hubSet.has(towerTileKey(s.pos.x, s.pos.y))) continue;
        try {
            s.remove();
            sitesRemoved++;
        } catch (e) { /* ignore */
        }
    }
    if (destroyed || sitesRemoved) invalidateRoomCaches(room);
    return {destroyed, sitesRemoved};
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
    room.memory.towerLayoutVersion = TOWER_LAYOUT_VERSION;
    room.memory.towerSealRev = perimeterRevForTowers();
}

function stampTowerLayout(room) {
    stampTowerLayoutMeta(room);
    // Only freeze against a real min-cut cache. Writing the stamp-ring key
    // after a global reset made the next cache rebuild look like drift.
    if (hasCachedSealSpots(room)) {
        room.memory.towerSealKey = currentSealKey(room);
        room.memory.towerSealLocked = 1;
    }
    if (room.memory.dynamicLayout) {
        room.memory.towerReseatTick = Game.time + TOWER_RESEAT_COOLDOWN;
    }
}

/**
 * A staged rebuild ends with the towers it built on the plan. Record the seal
 * as it stands then, or the cooldown running out afterwards reads the
 * rebuild's own seal change as drift and reseats the towers without the gate.
 */
function restampTowerSealKey(room) {
    if (!room || !room.memory || !room.memory.towerSealLocked) return;
    if (hasCachedSealSpots(room)) room.memory.towerSealKey = currentSealKey(room);
}

function keepExistingTowerHubs(room, hubs, reason) {
    stampTowerLayoutMeta(room);
    if (hasCachedSealSpots(room) && !room.memory.towerSealLocked) {
        room.memory.towerSealKey = currentSealKey(room);
        room.memory.towerSealLocked = 1;
    }
    if (getTowerDeficit(room) > 0) placeTowerSites(room, Math.min(2, getTowerDeficit(room)));
    ensureTowerRamparts(room, hubs);
    return {ok: true, hubs: hubs.slice(), reason: reason || 'existing'};
}

function ensureTowerHubs(room, options) {
    const opts = options || {};
    if (!resolveHub(room)) {
        return {ok: false, hubs: [], reason: 'no_hub'};
    }
    if (roomLayoutMode(room) === 'fastfill' && !opts.forceSearch) {
        const hub = resolveHub(room);
        const geom = geomForRoom(room);
        const towers = [];
        for (let i = 0; i < geom.towers.length; i++) {
            towers.push({x: hub.x + geom.towers[i].x, y: hub.y + geom.towers[i].y});
        }
        if (towers.length) {
            commitTowerHubs(room, towers);
            if (!isPlannerShadow(room)) {
                placeTowerSites(room, Math.min(2, getTowerDeficit(room) || 2));
                ensureTowerRamparts(room, towers);
            }
            return {ok: true, hubs: towers, reason: 'fastfill-stamp'};
        }
    }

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
        const recovered = dynamicRebuildOn(room) ? [] : recoverTowerHubsFromWorld(room);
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
    // Built towers are the stamp. A lab cluster must not reseat them.
    // A dynamic rebuild replans the towers on the new seal; the gate moves them.
    if (!dynamicRebuildOn(room)) selected.hubs = withBuiltTowers(room, selected.hubs);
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
    const fastfillPinned = roomLayoutMode(room) === 'fastfill';
    if (!fastfillPinned && hubs && hubs.length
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
    if (coreHub && !fastfillPinned) {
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
    let towers = 0;
    let sites = 0;
    let failed = 0;

    const liveTowers = getLiveTowerStructures(room);
    for (let i = 0; i < liveTowers.length; i++) {
        try {
            if (!require('planRoads').mayRemoveBuilt(room, liveTowers[i], 'tower-wipe')) continue;
            if (liveTowers[i].destroy() === OK) towers++;
        } catch (e) {
            failed++;
        }
    }

    const liveSites = getLiveTowerSites(room);
    for (let i = 0; i < liveSites.length; i++) {
        try {
            liveSites[i].remove();
            sites++;
        } catch (e) {
            failed++;
        }
    }

    invalidateRoomCaches(room);
    return {towers, sites, failed};
}

function resetTowerLayoutForRoom(room) {
    if (!room || !room.controller || !room.controller.my) {
        return {roomName: room && room.name, skipped: true, reason: 'not owned'};
    }
    if (!resolveHub(room)) {
        return {roomName: room.name, skipped: true, reason: 'no hub'};
    }
    // Shadow canary: refuse destructive wipe (console must go live first).
    if (isPlannerShadow(room)) {
        return {
            roomName: room.name,
            skipped: true,
            reason: 'shadow',
            hint: "planner.enable(['" + room.name + "']) without shadow, or reset after disable shadow",
        };
    }

    const wiped = wipeTowersInRoom(room);
    const oldTowerHubs = resolveTowerHubs(room).length;
    delete room.memory.towerHubs;
    delete room.memory.towerSealLocked;
    delete room.memory.towerSealKey;
    const planDoc = getPlan(room);
    if (planDoc && planDoc.anchors) {
        planDoc.anchors.towers = [];
    }

    // Force-search against the real seal, not the stamp-ring fallback.
    try {
        if (!hasCachedSealSpots(room)) {
            require('planRamparts').recalculateRampartsForRoom(room, undefined, {destroyOffPlan: false});
        }
    } catch (e) { /* optional */
    }

    ensureTowerHubs(room, {forceSearch: true});
    const newTowerHubs = resolveTowerHubs(room).length;

    syncAnchorsToPlan(room);
    const res = placeTowerSites(room, getTowerDeficit(room));
    const towerSitesPlaced = (res && res.placed) || 0;

    let ramparts = null;
    try {
        ramparts = require('planRamparts').recalculateRampartsForRoom(room);
    } catch (e) {
        ramparts = {error: (e && e.message) || String(e)};
    }

    stampTowerLayout(room);
    ensureTowerRamparts(room, resolveTowerHubs(room));
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' tower layout reset: destroyed ' + wiped.towers + ' tower(s), '
            + wiped.sites + ' site(s), hubs ' + oldTowerHubs + '->' + newTowerHubs
            + ', placed ' + towerSitesPlaced + ' site(s) [budget], ramparts '
            + (ramparts && ramparts.spots != null ? ramparts.spots : '?') + ' spot(s)');
    }

    return {
        roomName: room.name,
        wiped,
        oldTowerHubs,
        newTowerHubs,
        towerHubs: room.memory.towerHubs,
        towerSitesPlaced,
        towerPlacePath: 'budget',
        ramparts,
        towerLayoutVersion: TOWER_LAYOUT_VERSION,
    };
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
    restampTowerSealKey,
    rememberLiveTowers,
    TOWER_LAYOUT_VERSION,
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
    convertRoomToFastfill,
    rebuildRoom,
    searchDynamicHub,
    hubCompactness,
    inferFastfillHubFromLive,
    // Lab
    findLabHub,
    commitFoundLabHub,
    ensureLabHub,
    planLabsAfterSeal,
    reserveCoreCorridor,
    isLabTemplateTileOpen,
    labPlacementTiles,
    abandonLabCluster,
    destroyLabsNotIn,
    labEmptyRoomRetry,
    labPlanKey,
    labTilesReachable,
    // Towers
    selectTowerHubs,
    recoverTowerHubsFromWorld,
    ensureTowerHubs,
    ensureAllAnchors,
    getTowerDeficit,
    placeTowerSites,
    placeTowerSitesUpToDeficit,
    auditTowerHubTiles,
    clearTowerHubBlockers,
    resetTowerLayoutForRoom,
    queueTowerLayoutReset,
    processTowerLayoutResetQueue,
    inspectAnchors,
};
