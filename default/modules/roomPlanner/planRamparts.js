/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Ramparts ACT (world mutate) + compat re-exports of planGeomRamparts (E4).
 *
 * Tick placement: placeRamparts / placePerimeter + siteBudget.
 */

const {ensurePlan, getPlan, packTiles, pushFailure, FailureCodes} = require('planDoc');
const siteBudget = require('planSiteBudget');
const {isPlannerShadow} = require('planFlag');
const {computeLayoutPending} = require('planLayout');
const {plannerShouldStop, canAffordMinCut} = require('planState');

const geom = require('planGeomRamparts');
const {
    PERIMETER_PLAN_REV,
    rampartCpuHigh,
    hasPerimeterSpots,
    getPerimeterSpots,
    perimeterHasMissingBuilt,
    perimeterHasPlaceableMissing,
    isPerimeterHolePlaceable,
    getBuiltBarrierKeySet,
    bunkerLevelAllowsPerimeter,
    shouldComputeBunkerRampartSpots,
    invalidateRampartSpots,
    perimeterCacheValid,
    perimeterFailIsCurrent,
    coreSealFingerprint,
    initializeRampartSpots,
    auditRampartRecalc,
    isRemovableStrayBarrier,
    buildOrphanContext,
    isOrphanedUncachedBarrier,
    hasBarrierUnderlay,
    isOnSourcePad,
    getBorderRampartTiles,
    shouldBuildPerimeterTile,
    choosePerimeterBarrierType,
    getRampartWalkCorridors,
    resolveTowerHubList,
    getWalkwaySpots,
    isWalkwayTile,
    nearPlannedSeal,
    minDistToRoomExit,
    roomAllowsRcl8DefenseLayer,
    roomSafeForSealConversion,
    roomControllerLevel,
    collectCombatFaceTraps,
    QUAD_TRAP_TRIPWIRE_HITS,
} = geom;

const {quadTraps} = require('planState');
const {protectedStructureTypes, stampForRoom} = require('planTemplates');
const {
    canPlaceConstructionSite, tryCreateConstructionSite, canPlaceConstructedWall,
    isValidRampartPosition, bridgePerimeterGaps, isPerimeterBarrierTile,
    invalidateRoomConstructionSiteCache, roomConstructionSiteBudget,
    listVisibleOwnedRooms,
    isPlannedConstructionSite,
    alreadyFreedSiteSlots,
    markFreedSiteSlots,
} = require('planUtils');

/** Ticks to skip automatic off-plan destroy after a no-destroy replan. */
const OFF_PLAN_CLEANUP_HOLD = 200;

// Churn guard for clearing foreign sites off seal tiles. Keep in sync with
// SEAL_SITE_CLEAR_MAX / SEAL_SITE_CLEAR_WINDOW in planGeomRamparts.js.
const SEAL_SITE_CLEAR_MAX = 3;
const SEAL_SITE_CLEAR_WINDOW = 1500;

/** True while this seal tile may still have a foreign site cleared. */
function sealSiteClearAllowed(room, x, y) {
    const clears = room.memory && room.memory._sealSiteClears;
    const entry = clears && clears[x + ',' + y];
    if (!entry) return true;
    if (Game.time - entry.tick >= SEAL_SITE_CLEAR_WINDOW) return true;
    return entry.n < SEAL_SITE_CLEAR_MAX;
}

function noteSealSiteClear(room, x, y) {
    if (!room.memory) return;
    if (!room.memory._sealSiteClears) room.memory._sealSiteClears = {};
    const key = x + ',' + y;
    let entry = room.memory._sealSiteClears[key];
    if (!entry || Game.time - entry.tick >= SEAL_SITE_CLEAR_WINDOW) entry = {n: 0, tick: Game.time};
    entry.n++;
    entry.tick = Game.time;
    room.memory._sealSiteClears[key] = entry;
}

/** Wall/rampart sites for a room — room cache can miss entries; Game.constructionSites is source of truth. */
function listRoomBarrierSites(room) {
    const out = [];
    const seen = new Set();
    const add = (s) => {
        if (!s || !s.id || seen.has(s.id)) return;
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) return;
        if (s.pos && s.pos.roomName !== room.name) return;
        seen.add(s.id);
        out.push(s);
    };
    const cached = room.constructionSites || [];
    for (let i = 0; i < cached.length; i++) add(cached[i]);
    if (typeof roomConstructionSitesFromGame === 'function') {
        const extra = roomConstructionSitesFromGame(room) || [];
        for (let i = 0; i < extra.length; i++) add(extra[i]);
    }
    if (Game.constructionSites) {
        for (const id in Game.constructionSites) add(Game.constructionSites[id]);
    }
    return out;
}

function removeBarrierSite(site) {
    try {
        return site.remove() === OK;
    } catch (e) {
        return false;
    }
}

function removeStrayPerimeterBarriers(room, perimeterSpotSet) {
    if (!perimeterSpotSet || !perimeterSpotSet.size) return 0;
    let removed = 0;

    for (const s of room.structures) {
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) continue;
        if (!isRemovableStrayBarrier(s.pos, room, perimeterSpotSet)) continue;
        try {
            if (require('planRoads').mayRemoveBuilt(room, s, 'barrier') && s.destroy() === OK) removed++;
        } catch (e) {
        }
    }

    const sites = listRoomBarrierSites(room);
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (!isRemovableStrayBarrier(site.pos, room, perimeterSpotSet)) continue;
        if (removeBarrierSite(site)) removed++;
    }
    if (removed) invalidateRoomConstructionSiteCache(room);

    if (removed && room.memory.quadTrapWalls && room.memory.quadTrapWalls.length) {
        const before = room.memory.quadTrapWalls.length;
        room.memory.quadTrapWalls = room.memory.quadTrapWalls.filter(p =>
            !isRemovableStrayBarrier(new RoomPosition(p.x, p.y, room.name), room, perimeterSpotSet));
        if (room.memory.quadTrapWalls.length < before) quadTraps[room.name] = undefined;
    }

    return removed;
}

/**
 * Opportunistic cleanup of bare off-plan walls/ramparts (no floodfill recompute).
 * Cap destroys per call so we don't open the base or thrash CPU in one tick.
 * @param {Room} room
 * @param {{maxDestroy?: number}} [options]
 * @returns {{removed: number, orphans: number, strays: number, stale: number, reason?: string}}
 */
function cleanupOffPlanBarriers(room, options) {
    const opts = options || {};
    const maxDestroy = opts.maxDestroy != null ? opts.maxDestroy : 8;

    // Hard stop when bucket is already bleeding — this scan is optional hygiene.
    const bucket = Game.cpu && Game.cpu.bucket != null ? Game.cpu.bucket : 10000;
    if (bucket < 2000 && !opts.force) {
        return {removed: 0, orphans: 0, strays: 0, stale: 0, reason: 'low_bucket'};
    }

    const spots = getPerimeterSpots(room.name);
    if (!spots.length) {
        return {removed: 0, orphans: 0, strays: 0, stale: 0, reason: 'no_plan'};
    }
    const planSet = new Set(spots.map(p => `${p.x},${p.y}`));
    const ctx = buildOrphanContext(room, planSet);
    const exteriorOnly = !!opts.exteriorOnly;
    let exterior = null;
    try {
        const terrain = Game.map.getRoomTerrain(room.name);
        exterior = geom.floodExteriorFromExits(terrain, planSet);
        if (room.hub && exterior.has(room.hub.x + ',' + room.hub.y)) {
            exterior = null;
        }
    } catch (e) { /* treat as full cleanup */
    }
    let orphans = 0;
    let strays = 0;
    let stale = 0;
    let removed = 0;

    const tryDestroy = (obj, kind) => {
        if (removed >= maxDestroy) return false;
        try {
            if (obj.destroy && !require('planRoads').mayRemoveBuilt(room, obj, 'barrier-' + kind)) return false;
            const result = obj.destroy ? obj.destroy() : obj.remove();
            if (result === OK) {
                removed++;
                if (kind === 'orphan') orphans++;
                else if (kind === 'stray') strays++;
                else stale++;
                return true;
            }
        } catch (e) { /* ignore */
        }
        return false;
    };

    const canRemove = (pos) => {
        if (!isRemovableStrayBarrier(pos, room, planSet)
            && !isOrphanedUncachedBarrier(pos, room, planSet, ctx)) {
            return false;
        }
        if (exteriorOnly) {
            return !!(exterior && exterior.has(pos.x + ',' + pos.y));
        }
        return true;
    };

    for (const s of room.structures || []) {
        if (removed >= maxDestroy) break;
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) continue;
        if (isOrphanedUncachedBarrier(s.pos, room, planSet, ctx)) {
            if (canRemove(s.pos)) tryDestroy(s, 'orphan');
            continue;
        }
        if (isRemovableStrayBarrier(s.pos, room, planSet) && canRemove(s.pos)) {
            tryDestroy(s, 'stray');
        }
    }
    const sites = listRoomBarrierSites(room);
    for (let i = 0; i < sites.length; i++) {
        if (removed >= maxDestroy) break;
        const site = sites[i];
        if (canRemove(site.pos)) {
            if (removeBarrierSite(site)) {
                removed++;
                strays++;
            }
        }
    }

    if (removed) {
        quadTraps[room.name] = undefined;
        room._barrierKeySet = undefined;
        room._barrierKeySetTick = undefined;
        invalidateRoomConstructionSiteCache(room);
    }
    return {removed, orphans, strays, stale};
}

function removeUncachedPerimeterBarriers(room, newSpotSet) {
    if (!newSpotSet || !newSpotSet.size) return 0;
    let removed = 0;
    const ctx = buildOrphanContext(room, newSpotSet);

    for (const s of room.structures) {
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) continue;
        if (!isOrphanedUncachedBarrier(s.pos, room, newSpotSet, ctx)) continue;
        try {
            if (require('planRoads').mayRemoveBuilt(room, s, 'barrier') && s.destroy() === OK) removed++;
        } catch (e) {
        }
    }

    const sites = listRoomBarrierSites(room);
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (!isOrphanedUncachedBarrier(site.pos, room, newSpotSet, ctx)) continue;
        if (removeBarrierSite(site)) removed++;
    }
    if (removed) invalidateRoomConstructionSiteCache(room);

    if (removed && room.memory.quadTrapWalls && room.memory.quadTrapWalls.length) {
        const before = room.memory.quadTrapWalls.length;
        room.memory.quadTrapWalls = room.memory.quadTrapWalls.filter(p =>
            !isOrphanedUncachedBarrier(new RoomPosition(p.x, p.y, room.name), room, newSpotSet, ctx));
        if (room.memory.quadTrapWalls.length < before) quadTraps[room.name] = undefined;
    }

    return removed;
}

function removeStalePerimeterBarriers(room, oldSpotSet, newSpotSet) {
    if (!oldSpotSet || !oldSpotSet.size) return 0;
    const isStale = (x, y) => oldSpotSet.has(`${x},${y}`) && !newSpotSet.has(`${x},${y}`);
    let removed = 0;

    for (const s of room.structures) {
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) continue;
        if (!isStale(s.pos.x, s.pos.y)) continue;
        // Don't strip structure covers when the plan ring moves off a building tile.
        if (hasBarrierUnderlay(s.pos)) continue;
        try {
            if (require('planRoads').mayRemoveBuilt(room, s, 'barrier') && s.destroy() === OK) removed++;
        } catch (e) {
        }
    }

    const sites = listRoomBarrierSites(room);
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (!isStale(site.pos.x, site.pos.y)) continue;
        if (removeBarrierSite(site)) removed++;
    }
    if (removed) invalidateRoomConstructionSiteCache(room);

    if (room.memory.quadTrapWalls && room.memory.quadTrapWalls.length) {
        const before = room.memory.quadTrapWalls.length;
        room.memory.quadTrapWalls = room.memory.quadTrapWalls.filter(p => !isStale(p.x, p.y));
        if (room.memory.quadTrapWalls.length < before) quadTraps[room.name] = undefined;
    }

    return removed;
}


function purgeOrphanBarriers(room) {
    if (!ROOM_RAMPART_SPOTS || !ROOM_RAMPART_SPOTS[room.name]) {
        return recalculateRampartsForRoom(room);
    }
    let spots;
    try {
        spots = JSON.parse(ROOM_RAMPART_SPOTS[room.name]);
    } catch (e) {
        return recalculateRampartsForRoom(room);
    }
    if (!spots || !spots.length) return recalculateRampartsForRoom(room);

    const perimeterSpotSet = new Set(spots.map(p => `${p.x},${p.y}`));
    // Always run both — old code bailed when stray audit was empty and never cleared orphans.
    const removedOrphans = removeUncachedPerimeterBarriers(room, perimeterSpotSet);
    const removedStrays = removeStrayPerimeterBarriers(room, perimeterSpotSet);
    const removed = removedOrphans + removedStrays;
    if (removed) quadTraps[room.name] = undefined;
    return {
        removed,
        removedOrphans,
        removedStrays,
        ...auditStrayBarriers(room, spots),
        orphansLeft: auditOrphanBarriers(room).count,
    };
}

function consumePerimeterDirty(room) {
    if (!room || !room.memory || !room.memory._perimeterDirty) return false;
    markPerimeterIncomplete(room.name);
    if (!shouldComputeBunkerRampartSpots(room) || perimeterCacheValid(room)
        || perimeterFailIsCurrent(room)) {
        delete room.memory._perimeterDirty;
        return false;
    }
    delete room.memory._perimeterDirty;
    recalculateRampartsForRoom(room, undefined, {destroyOffPlan: false, holdCleanup: false});
    return true;
}

/**
 * Recompute perimeter plan for a room.
 * @param {Room} room
 * @param {*} [layout]
 * @param {{destroyOffPlan?: boolean, holdCleanup?: boolean}} [options]
 *   destroyOffPlan (default true): remove walls/ramparts not on the new plan.
 *   Pass false from extension clearance — that only changes extension packing and must
 *   NOT mass-delete a full constructed wall ring when the flood contour shifts.
 *   holdCleanup: when destroyOffPlan is false, delay off-plan cleanup (default true).
 */
function recalculateRampartsForRoom(room, layout, options = {}) {
    if (!(options && options.force) && perimeterCacheValid(room, layout)) {
        if (room && room.memory) delete room.memory._perimeterDirty;
        return {spots: getPerimeterSpots(room.name).length, skipped: 'cache'};
    }
    if (!(options && options.force) && perimeterFailIsCurrent(room, layout)) {
        return {spots: 0, skipped: 'fail_fp'};
    }
    // Hot tick: the seal recompute (min-cut + leak plug + audit) can exceed the
    // tickLimit abort. Defer to a later tick; the dirty flag re-runs it.
    // The hard tickLimit gate applies to forced passes too; force only skips soft plan gates.
    // cpuBudgetExhausted is always false under construction-direct.
    const state = require('planState');
    const forced = !!(options && options.force);
    if (state.cpuBudgetExhausted(state.CPU_RESERVE_MINCUT)
        || (!forced && (plannerShouldStop() || !canAffordMinCut() || rampartCpuHigh()))) {
        if (room && room.memory) room.memory._perimeterDirty = 1;
        state.noteDeferred();
        const cached = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name]
            ? JSON.parse(ROOM_RAMPART_SPOTS[room.name])
            : [];
        return {spots: cached.length, deferred: true, reason: 'cpu'};
    }
    const destroyOffPlan = options.destroyOffPlan !== false;
    const tmpl = layout || stampForRoom(room);
    const oldSpots = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name]
        ? JSON.parse(ROOM_RAMPART_SPOTS[room.name])
        : [];
    const oldSpotSet = new Set(oldSpots.map(p => `${p.x},${p.y}`));

    invalidateRampartSpots(room);

    if (room.memory.dynamicLayout) {
        require('planGeomExtensions').getExtensionPositions(room);
    }

    if (shouldComputeBunkerRampartSpots(room)) {
        initializeRampartSpots(room, tmpl, false);
    }

    // Budget ran out mid-seal (min-cut or leak plug). Keep the last complete ring,
    // mark the room dirty, and retry on a later tick. Never cache the partial ring.
    if (room._sealDeferred === Game.time) {
        ROOM_RAMPART_SPOTS[room.name] = oldSpots.length ? JSON.stringify(oldSpots) : undefined;
        room._perimeterComputeOk = false;
        if (room.memory) room.memory._perimeterDirty = 1;
        state.noteDeferred();
        return {spots: oldSpots.length, deferred: true, reason: 'cpu_budget', removedBarriers: 0};
    }

    const computedOk = !!room._perimeterComputeOk;
    const interiorSize = room._perimeterInteriorSize || 0;
    let newSpots = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name]
        ? JSON.parse(ROOM_RAMPART_SPOTS[room.name])
        : [];
    let restoredFromOld = false;
    let restoreReason;
    // Restore the old ring only when compute failed. A successful 0-spot plan
    // (terrain-sealed pocket) must not pin the old unreachable layout.
    if (!computedOk && !newSpots.length && oldSpots.length) {
        ROOM_RAMPART_SPOTS[room.name] = JSON.stringify(oldSpots);
        newSpots = oldSpots;
        restoredFromOld = true;
        restoreReason = 'empty_regen';
        log.w(`${room.name} rampart regen failed; restored ${oldSpots.length} cached spots`);
    }

    const newSpotSet = new Set(newSpots.map(p => `${p.x},${p.y}`));
    let removedBarriers = 0;
    let removedOrphans = 0;
    let removedStrays = 0;
    let removedStale = 0;

    // Strip barriers that are not on the new plan whenever compute succeeded.
    // 0 spots + real interior = terrain already seals the hub; old rings go.
    // Callers like extension clearance must pass destroyOffPlan:false.
    const canDestroyOffPlan = destroyOffPlan
        && !restoredFromOld
        && computedOk
        && !(room.memory && room.memory.keepLiveLayout)
        && (newSpotSet.size > 0 || interiorSize >= 3)
        && shouldComputeBunkerRampartSpots(room);

    if (canDestroyOffPlan) {
        // Off-plan bare walls/ramparts always go (old rings, exterior junk).
        removedOrphans = removeUncachedPerimeterBarriers(room, newSpotSet);
        removedStrays = removeStrayPerimeterBarriers(room, newSpotSet);
        // Stale plan tiles: removeStale already skips structure covers (hasBarrierUnderlay).
        // Always clean bare walls when the plan moves — waiting on energyState left multi-ring
        // waste for entire energy-poor periods.
        removedStale = removeStalePerimeterBarriers(room, oldSpotSet, newSpotSet);
        removedBarriers = removedOrphans + removedStrays + removedStale;
    }

    if (removedBarriers) {
        const detail = [];
        if (removedOrphans) detail.push(`${removedOrphans} orphan(s)`);
        if (removedStrays) detail.push(`${removedStrays} stray(s)`);
        if (removedStale) detail.push(`${removedStale} stale plan(s)`);
        const detailText = detail.length ? ` (${detail.join(', ')})` : '';
        log.a(`${room.name} removed ${removedBarriers} off-plan perimeter barrier(s)${detailText}`);
        quadTraps[room.name] = undefined;
    } else if (!destroyOffPlan && newSpotSet.size > 0 && oldSpotSet.size > 0) {
        // Plan updated without destroy — wallers keep existing walls until rebuildBarriers/purge.
        if (Game.time % 50 === 0) {
            log.a(`${room.name} rampart plan refreshed (${newSpots.length} spots) without destroying barriers`, 'PLANNER');
        }
    }

    if (!destroyOffPlan && options.holdCleanup !== false && room.memory) {
        room.memory._offPlanCleanupHoldUntil = Game.time + OFF_PLAN_CLEANUP_HOLD;
    }

    return {
        spots: newSpots.length,
        removedBarriers,
        removedOrphans,
        removedStrays,
        removedStale,
        restoredFromOld,
        restoreReason,
        computedOk,
        interiorSize,
        destroyOffPlan: !!canDestroyOffPlan,
        audit: auditRampartRecalc(room, tmpl),
    };
}

/**
 * Destroy every constructed wall / rampart / barrier site in a room and
 * drop the cached perimeter plan. Used for algorithm version bumps.
 */
function wipeRoomBarriers(room) {
    if (!room) return 0;
    let destroyed = 0;
    // room.structures / roomStructuresFromGame can omit walls on safe-find
    // rooms; collectRoomBarriers is the thorough scan used by clearOwnedBarriers.
    const barriers = (typeof collectRoomBarriers === 'function'
        ? collectRoomBarriers(room)
        : (room.barriers || []));
    for (let i = 0; i < barriers.length; i++) {
        const s = barriers[i];
        if (!s || (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL)) continue;
        try {
            if (require('planRoads').mayRemoveBuilt(room, s, 'barrier-wipe') && s.destroy() === OK) destroyed++;
        } catch (e) { /* ignore */
        }
    }
    const sites = listRoomBarrierSites(room);
    for (let i = 0; i < sites.length; i++) {
        if (removeBarrierSite(sites[i])) destroyed++;
    }
    if (ROOM_RAMPART_SPOTS) ROOM_RAMPART_SPOTS[room.name] = undefined;
    quadTraps[room.name] = undefined;
    invalidateRampartSpots(room);
    if (room.memory) {
        room.memory.quadTrapWalls = undefined;
        room.memory.quadTrapCombatFaces = undefined;
        room.memory._barrierKeySet = undefined;
        room.memory._perimeterPlaceFails = undefined;
    }
    room._barrierKeySet = undefined;
    room._barrierKeySetTick = undefined;
    if (room._invalidateStructureCaches) room._invalidateStructureCaches();
    invalidateRoomConstructionSiteCache(room);
    return destroyed;
}

/**
 * One-shot empire wipe when RAMPART_VERSION changes.
 * Tears down old min-cut rings (walls + ramparts + sites) and seeds the
 * hub-floodfill plan for every visible owned room.
 */
function migrateRampartVersion() {
    if (typeof RAMPART_VERSION === 'undefined') return false;
    if (Memory.rampartVersion === RAMPART_VERSION) return false;
    Memory.rampartVersion = RAMPART_VERSION;
    const rooms = listVisibleOwnedRooms();
    let wiped = 0;
    for (let i = 0; i < rooms.length; i++) {
        const room = rooms[i];
        wiped += wipeRoomBarriers(room);
        if (room.memory) room.memory.perimeterPlanRev = PERIMETER_PLAN_REV;
        if (shouldComputeBunkerRampartSpots(room)) {
            try {
                initializeRampartSpots(room, stampForRoom(room), false);
            } catch (e) {
                if (typeof log !== 'undefined' && log.e) {
                    log.e(`${room.name} perimeter migrate init failed: ${e && e.stack ? e.stack : e}`, 'PLANNER');
                }
            }
        }
    }
    if (typeof invalidateStructureRoomCaches === 'function') invalidateStructureRoomCaches();
    if (typeof log !== 'undefined' && log.a) {
        log.a(`Rampart v${RAMPART_VERSION}: wiped ${wiped} barrier(s) in ${rooms.length} room(s)`, 'PLANNER');
    }
    return true;
}

/**
 * @param {Room} room
 * @param {*} [layout]
 * @param {boolean} [count]
 * @param {{
 *   skipPerimeter?: boolean,
 *   skipProtective?: boolean,
 *   skipWalkway?: boolean,
 *   skipConvert?: boolean,
 *   skipQuad?: boolean,
 *   placeSite?: (pos: RoomPosition, structureType: string) => number,
 *   maxPerimeterPlace?: number,
 *   layoutPending?: boolean,
 *   placementLimit?: (room: Room, layoutPending: boolean) => number,
 *   report?: object,
 * }} [options]
 *   placeSite injects siteBudget for perimeter + protective + quad.
 *   skipPerimeter: V2 already placed the seal via placePerimeter.
 */
function rampartBuilder(room, layout = undefined, count = false, options = {}) {
    const opts = options || {};
    const placeFn = typeof opts.placeSite === 'function'
        ? opts.placeSite
        : tryCreateConstructionSite;

    migrateRampartVersion();

    // Bunker perimeter: always plan/place when RCL allows — do not wait on energyState
    // (energy-poor rooms otherwise keep permanent holes after a redo/recalc).
    // Protective extras (on structures / sources) still require energyState.
    // Use controller.level (not energy-tier room.level) so incomplete extensions never stall seals.
    if (bunkerLevelAllowsPerimeter(room)) {
        if (!opts.skipPerimeter && handleBunkerRamparts(room, layout, count)) return true;
        if (!opts.skipProtective && buildProtectiveRamparts(room, layout)) return true;
    }

    // RCL8 fighting layer: walkable seal, inner walkway, then outer teeth.
    if (!opts.skipConvert && roomAllowsRcl8DefenseLayer(room) && convertSealWallsToRamparts(room)) {
        return true;
    }
    if (!opts.skipWalkway && roomAllowsRcl8DefenseLayer(room) && buildWalkwayRamparts(room)) {
        return true;
    }

    // Quad-trap teeth — RCL8 only. Tripwire HP except combat faces (full waller cap).
    if (!opts.skipQuad && roomAllowsRcl8DefenseLayer(room) && buildQuadTraps(room)) {
        return true;
    }

    function convertSealWallsToRamparts(room) {
        if (!hasPerimeterSpots(room.name)) return false;
        if (perimeterHasMissingBuilt(room)) return false;
        if (!roomSafeForSealConversion(room)) return false;
        const spots = getPerimeterSpots(room.name);
        for (let i = 0; i < spots.length; i++) {
            const p = spots[i];
            const pos = new RoomPosition(p.x, p.y, room.name);
            const wall = pos.checkForBuiltWall && pos.checkForBuiltWall();
            if (!wall) continue;
            const hasRampart = !!pos.checkForRampart();
            const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES);
            const hasRampartSite = sites.some(s => s.structureType === STRUCTURE_RAMPART);
            if (!hasRampart && !hasRampartSite && sites.length) continue;
            if (!hasRampart && !hasRampartSite && !canPlaceConstructionSite(room)) return false;
            try {
                if (!require('planRoads').mayRemoveBuilt(room, wall, 'seal-wall')) continue;
                if (wall.destroy() !== OK) continue;
            } catch (e) {
                continue;
            }
            room._barrierKeySet = undefined;
            room._barrierKeySetTick = undefined;
            if (hasRampart || hasRampartSite) return true;
            const result = placeFn(pos, STRUCTURE_RAMPART);
            if (result === OK) return true;
            return result === ERR_NOT_OWNER || result === ERR_FULL;
        }
        return false;
    }

    function buildWalkwayRamparts(room) {
        const tiles = getWalkwaySpots(room);
        if (!tiles.length) return false;
        let counter = 0;
        for (let i = 0; i < tiles.length; i++) {
            if (counter >= 3) return true;
            const pos = new RoomPosition(tiles[i].x, tiles[i].y, room.name);
            const buildOk = shouldBuildPerimeterTile(pos, room);
            if (buildOk !== true) continue;
            if (!canPlaceConstructionSite(room)) return true;
            const result = placeFn(pos, STRUCTURE_RAMPART);
            if (result === OK) counter++;
            else if (result === ERR_NOT_OWNER || result === ERR_FULL) return true;
        }
        return counter > 0;
    }

    function handleBunkerRamparts(room, layout, count) {
        // Undefined cache → compute. Cached [] is a real plan (terrain-sealed).
        if (!hasPerimeterSpots(room.name)) {
            // Hard CPU gate: cold init runs min-cut. Retry on a later tick.
            const state = require('planState');
            if (state.cpuBudgetExhausted(state.CPU_RESERVE_MINCUT)) {
                state.noteDeferred();
                return false;
            }
            return initializeRampartSpots(room, layout, count);
        }
        // Layout path: place a few sites; bridging already done at init/recalc.
        const placeOpts = {
            maxPlace: opts.maxPerimeterPlace != null ? opts.maxPerimeterPlace : 3,
            bridge: false,
            allowInit: false,
            recordStatus: false,
            layoutPending: opts.layoutPending,
            report: opts.report,
            placeSite: placeFn,
        };
        if (typeof opts.placementLimit === 'function') placeOpts.placementLimit = opts.placementLimit;
        return ensurePerimeterSites(room, placeOpts) > 0;
    }

    function buildProtectiveRamparts(room, layout) {
        const ramparts = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name] ? JSON.parse(ROOM_RAMPART_SPOTS[room.name]) : [];
        let counter = 0;
        if (buildBorderStructureRamparts(room, layout)) return true;
        const vulnerableStructures = room.structures.filter((s) =>
            (protectedStructureTypes.includes(s.structureType) ||
                s.structureType === STRUCTURE_LINK ||
                s.structureType === STRUCTURE_CONTAINER ||
                s.structureType === STRUCTURE_EXTRACTOR) &&
            !s.pos.checkForRampart() &&
            !s.pos.checkForConstructionSites());
        for (const structure of vulnerableStructures) {
            if (counter >= 3) return true;
            if (!canPlaceConstructionSite(room)) return true;
            const result = placeFn(structure.pos, STRUCTURE_RAMPART);
            if (result === OK) counter++;
            else if (result === ERR_NOT_OWNER || result === ERR_FULL) return true;
        }
        const rcl = roomControllerLevel(room);
        if (rcl >= SPECIAL_RAMPARTS && room.energyState) {
            if (PROTECT_SOURCES) {
                for (let source of room.sources) {
                    if (counter >= 3) return true;
                    if (buildRampartAround(source.pos)) counter++;
                }
            }
            if (PROTECT_MINERAL && room.mineral) {
                if (counter >= 3) return true;
                if (buildRampartAround(room.mineral.pos)) counter++;
            }
            if (PROTECT_CONTROLLER && room.controller) {
                const cp = room.controller.pos;
                if (nearPlannedSeal(room, cp.x, cp.y, 3) || minDistToRoomExit(room, cp.x, cp.y) <= 5) {
                    if (counter >= 3) return true;
                    if (buildRampartAround(cp)) counter++;
                }
            }
            if (PROTECT_STRUCTURES && rcl >= 8) {
                for (let structure of room.structures) {
                    if (counter >= 3) return true;
                    if (protectedStructureTypes.includes(structure.structureType)) {
                        if (!structure.pos.checkForRampart() && !structure.pos.checkForConstructionSites()) {
                            if (!canPlaceConstructionSite(room)) return true;
                            const result = placeFn(structure.pos, STRUCTURE_RAMPART);
                            if (result === OK) counter++;
                            else if (result === ERR_NOT_OWNER || result === ERR_FULL) return true;
                        }
                    }
                }
            }
        }
        return false;
    }

    function buildBorderStructureRamparts(room, layout) {
        const tiles = getBorderRampartTiles(room, layout);
        let counter = 0;
        for (const {x, y} of tiles) {
            if (counter >= 3) return true;
            const pos = new RoomPosition(x, y, room.name);
            if (pos.checkForRampart()) continue;
            if (pos.lookFor(LOOK_CONSTRUCTION_SITES).some((s) => s.structureType === STRUCTURE_RAMPART)) continue;
            const hasStructure = pos.lookFor(LOOK_STRUCTURES).some((s) =>
                s.structureType !== STRUCTURE_ROAD &&
                s.structureType !== STRUCTURE_RAMPART &&
                s.structureType !== STRUCTURE_WALL);
            const hasSite = pos.lookFor(LOOK_CONSTRUCTION_SITES).some((s) =>
                s.structureType !== STRUCTURE_RAMPART &&
                s.structureType !== STRUCTURE_WALL);
            if (!hasStructure && !hasSite) continue;
            if (!canPlaceConstructionSite(room)) return true;
            const result = placeFn(pos, STRUCTURE_RAMPART);
            if (result === OK) counter++;
            else if (result === ERR_NOT_OWNER || result === ERR_FULL) return true;
        }
        return counter > 0;
    }

    function trapTouchesLab(room, pos) {
        const lists = [room.labs || [], room.constructionSites || []];
        for (let L = 0; L < lists.length; L++) {
            const list = lists[L];
            for (let i = 0; i < list.length; i++) {
                const s = list[i];
                if (!s || !s.pos || (s.structureType || s.type) !== STRUCTURE_LAB) continue;
                if (Math.max(Math.abs(s.pos.x - pos.x), Math.abs(s.pos.y - pos.y)) <= 1) return true;
            }
        }
        return false;
    }

    function buildQuadTraps(room) {
        if (perimeterHasMissingBuilt(room)) return false;
        if (!quadTraps[room.name]) setQuadTraps(room);
        if (!quadTraps[room.name] || !quadTraps[room.name].length) return false;

        const QUAD_WALL_CAP = QUAD_TRAP_TRIPWIRE_HITS;
        let counter = 0;
        const newWallPositions = room.memory.quadTrapWalls ? new Set(room.memory.quadTrapWalls.map(p => `${p.x},${p.y}`)) : new Set();
        const sealSet = new Set(getPerimeterSpots(room.name).map(p => p.x + ',' + p.y));
        const corridors = getRampartWalkCorridors(room);

        for (const trap of quadTraps[room.name]) {
            if (counter >= 3) return true;
            const pos = new RoomPosition(trap.x, trap.y, room.name);
            if (sealSet.has(trap.x + ',' + trap.y)) continue;
            if (corridors.has(trap.x + ',' + trap.y)) continue;
            if (isWalkwayTile(pos, room)) continue;
            if (pos.isInBunker && pos.isInBunker()) continue;
            if (pos.checkForWall()) continue;
            if (pos.isNearTo(room.controller) || pos.isNearTo(room.mineral) ||
                room.sources.some(s => pos.isNearTo(s))) continue;
            if (room.towers.some(t => pos.getRangeTo(t) <= 2)) continue;
            if (resolveTowerHubList(room).some(h => Math.max(Math.abs(pos.x - h.x), Math.abs(pos.y - h.y)) <= 2)) continue;
            if (room.extensions.some(e => pos.getRangeTo(e) <= 1 && room.sources.some(s => e.pos.getRangeTo(s) <= 2))) continue;
            if (isOnSourcePad(pos, room)) continue;
            // A trap wall next to a lab can take that lab's last open tile and
            // box it in (gen-controller-against-wall 36,20 sealed lab 35,21).
            if (trapTouchesLab(room, pos)) continue;

            const isWallTile = (pos.x + pos.y) % 2 === 0;
            if (isWallTile) {
                // Skip if wall already exists at or above the cap
                const existing = pos.lookFor(LOOK_STRUCTURES).find(s => s.structureType === STRUCTURE_WALL);
                if (existing && existing.hits >= QUAD_WALL_CAP) continue;
                if (existing || pos.checkForConstructionSites()) continue;
                if (!canPlaceConstructionSite(room)) return true;
                if (!canPlaceConstructedWall(pos)) continue;
                const result = placeFn(pos, STRUCTURE_WALL);
                if (result === OK) {
                    counter++;
                    if (!newWallPositions.has(`${pos.x},${pos.y}`)) {
                        newWallPositions.add(`${pos.x},${pos.y}`);
                        if (!room.memory.quadTrapWalls) room.memory.quadTrapWalls = [];
                        room.memory.quadTrapWalls.push({x: pos.x, y: pos.y});
                    }
                } else if (result === ERR_NOT_OWNER || result === ERR_FULL) {
                    return true;
                }
            }
        }
        return counter > 0;
    }

    function setQuadTraps(room) {
        const spots = getPerimeterSpots(room.name);
        const hub = room.hub;
        if (!spots.length || !hub) {
            quadTraps[room.name] = [];
            return false;
        }
        const terrain = Game.map.getRoomTerrain(room.name);
        const sealSet = new Set();
        for (let i = 0; i < spots.length; i++) sealSet.add(spots[i].x + ',' + spots[i].y);
        const corridors = getRampartWalkCorridors(room);
        const dirs = [[0, -1], [0, 1], [-1, 0], [1, 0], [-1, -1], [-1, 1], [1, -1], [1, 1]];
        const trapLocations = [];
        const used = new Set();

        for (let i = 0; i < spots.length; i++) {
            const x = spots[i].x;
            const y = spots[i].y;
            const sealDist = Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y));
            let best = null;
            let bestDist = -1;
            for (let d = 0; d < dirs.length; d++) {
                const nx = x + dirs[d][0];
                const ny = y + dirs[d][1];
                if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
                const key = nx + ',' + ny;
                if (used.has(key) || sealSet.has(key) || corridors.has(key)) continue;
                if (terrain.get(nx, ny) & TERRAIN_MASK_WALL) continue;
                const pos = new RoomPosition(nx, ny, room.name);
                if (isWalkwayTile(pos, room)) continue;
                if (pos.isInBunker && pos.isInBunker()) continue;
                if (pos.lookFor(LOOK_STRUCTURES).some(s =>
                    s.structureType !== STRUCTURE_ROAD &&
                    s.structureType !== STRUCTURE_RAMPART &&
                    OBSTACLE_OBJECT_TYPES.includes(s.structureType))) continue;
                const dist = Math.max(Math.abs(nx - hub.x), Math.abs(ny - hub.y));
                if (dist < sealDist) continue;
                if (dist > bestDist) {
                    bestDist = dist;
                    best = {x: nx, y: ny};
                }
            }
            if (best) {
                used.add(best.x + ',' + best.y);
                trapLocations.push(best);
            }
        }
        quadTraps[room.name] = trapLocations;
        const liveKeys = new Set();
        for (let i = 0; i < trapLocations.length; i++) {
            liveKeys.add(trapLocations[i].x + ',' + trapLocations[i].y);
        }
        if (room.memory.quadTrapWalls && room.memory.quadTrapWalls.length) {
            room.memory.quadTrapWalls = room.memory.quadTrapWalls.filter(p =>
                p && liveKeys.has(p.x + ',' + p.y));
        }
        try {
            room.memory.quadTrapCombatFaces = collectCombatFaceTraps(room, trapLocations);
        } catch (e) {
            room.memory.quadTrapCombatFaces = [];
        }
    }

    function buildRampartAround(position) {
        for (let xOff = -1; xOff <= 1; xOff++) {
            for (let yOff = -1; yOff <= 1; yOff++) {
                if (xOff === 0 && yOff === 0) continue;
                const x = position.x + xOff;
                const y = position.y + yOff;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const targetPos = new RoomPosition(x, y, position.roomName);
                if (targetPos.lookFor(LOOK_STRUCTURES).some(s => s.structureType === STRUCTURE_WALL)) continue;
                if (!isValidRampartPosition(targetPos)) continue;
                if (!canPlaceConstructionSite(Game.rooms[targetPos.roomName])) return false;
                const result = placeFn(targetPos, STRUCTURE_RAMPART);
                if (result === OK) return true;
                if (result === ERR_NOT_OWNER || result === ERR_FULL) return false;
            }
        }
        return false;
    }
}

function freeSiteSlotsForPerimeter(room, want, options) {
    if (want <= 0) return 0;
    if (alreadyFreedSiteSlots(room)) return 0;
    // Incomplete seals use skipReserve for the last raw slot. Do not delete
    // on-plan work just because STEADY_SITE_RESERVE zeroed rampartLimit.
    if ((!options || !options.force) && canPlaceConstructionSite(room)) return 0;
    let freed = 0;
    const removeSites = (sites) => {
        for (const site of sites) {
            if (freed >= want) break;
            try {
                if (site.remove() === OK) freed++;
            } catch (e) { /* ignore */
            }
        }
    };
    // Stray idle roads only. Planned roads/extensions/stamps re-queue next tick.
    const idleRoads = (room.constructionSites || []).filter(s =>
        s.structureType === STRUCTURE_ROAD && !s.progress && !isPlannedConstructionSite(room, s));
    removeSites(idleRoads);
    if (freed) {
        markFreedSiteSlots(room);
        invalidateRoomConstructionSiteCache(room);
        log.a(`${room.name} removed ${freed} site(s) to free slots for perimeter barriers`, 'PLANNER');
    }
    return freed;
}

function recordPerimeterPlaceStatus(room, status) {
    room.memory._perimeterPlaceFails = {
        tick: Game.time,
        ...status,
    };
}

const LEAK_OCTALS = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];

/**
 * Place tiles on a live hub→exit leak first, then isolated gaps.
 * Blocked set is built+sites only — missing plan tiles are the holes we want.
 */
function sortPerimeterBuildPositions(room, buildPositions, built, barrierSiteKeys) {
    const hub = room.hub;
    if (!hub || !buildPositions.length) return;
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = new Set();
    if (built) {
        for (const k of built) blocked.add(k);
    }
    if (barrierSiteKeys) {
        for (const k of barrierSiteKeys) blocked.add(k);
    }

    const walkable = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) return false;
        if (blocked.has(x + ',' + y)) return false;
        return true;
    };

    const q = [hub.x, hub.y];
    const seen = new Set([hub.x + ',' + hub.y]);
    const parent = Object.create(null);
    let leakKey = null;
    let qi = 0;
    while (qi < q.length && !leakKey) {
        const x = q[qi++];
        const y = q[qi++];
        if (x === 0 || y === 0 || x === 49 || y === 49) {
            leakKey = x + ',' + y;
            break;
        }
        for (let i = 0; i < 8; i++) {
            const nx = x + LEAK_OCTALS[i][0];
            const ny = y + LEAK_OCTALS[i][1];
            const k = nx + ',' + ny;
            if (seen.has(k) || !walkable(nx, ny)) continue;
            seen.add(k);
            parent[k] = x + ',' + y;
            if (nx === 0 || ny === 0 || nx === 49 || ny === 49) {
                leakKey = k;
                break;
            }
            q.push(nx, ny);
        }
    }

    const leakSet = new Set();
    const leakNear = new Set();
    if (leakKey) {
        let cur = leakKey;
        let guard = 0;
        while (cur && guard++ < 2500) {
            leakSet.add(cur);
            const comma = cur.indexOf(',');
            const cx = Number(cur.slice(0, comma));
            const cy = Number(cur.slice(comma + 1));
            for (let i = 0; i < 8; i++) {
                leakNear.add((cx + LEAK_OCTALS[i][0]) + ',' + (cy + LEAK_OCTALS[i][1]));
            }
            if (cur === hub.x + ',' + hub.y) break;
            cur = parent[cur];
        }
    }

    const score = (pos) => {
        const k = pos.x + ',' + pos.y;
        if (leakSet.has(k)) return 0;
        if (leakNear.has(k)) return 1;
        let sealedNeighbors = 0;
        for (let i = 0; i < 8; i++) {
            const nk = (pos.x + LEAK_OCTALS[i][0]) + ',' + (pos.y + LEAK_OCTALS[i][1]);
            if (blocked.has(nk)) sealedNeighbors++;
        }
        return 2 + sealedNeighbors;
    };

    buildPositions.sort((a, b) => score(a) - score(b));
}

/**
 * Place barrier construction sites for missing perimeter tiles.
 * Keep this lean: no floodfill recompute, no pathfinding unless wall fallback needs corridors.
 *
 * @param {Room} room
 * @param {{
 *   maxPlace?: number,
 *   bridge?: boolean,
 *   allowInit?: boolean,
 *   recordStatus?: boolean,
 *   layoutPending?: boolean,
 *   placementLimit?: (room: Room, layoutPending: boolean) => number,
 *   placeSite?: (pos: RoomPosition, structureType: string) => number,
 *   report?: object,
 * }} [options]
 *   placementLimit / placeSite hooks let planner V2 inject siteBudget without
 *   forking floodfill / checkerboard logic.
 * @returns {number} sites placed this call
 */
/**
 * Place barrier construction sites for missing perimeter tiles.
 * Keep this lean: no floodfill recompute, no pathfinding unless wall fallback needs corridors.
 *
 * @param {Room} room
 * @param {{
 *   maxPlace?: number,
 *   bridge?: boolean,
 *   allowInit?: boolean,
 *   recordStatus?: boolean,
 *   layoutPending?: boolean,
 *   placementLimit?: (room: Room, layoutPending: boolean) => number,
 *   placeSite?: (pos: RoomPosition, structureType: string) => number,
 *   report?: object,
 * }} [options]
 *   placementLimit / placeSite hooks let planner V2 inject siteBudget without
 *   forking floodfill / checkerboard logic.
 * @returns {number} sites placed this call
 */
function ensurePerimeterSites(room, options = {}) {
    const maxPlace = options.maxPlace != null ? options.maxPlace : 8;
    const placeFn = typeof options.placeSite === 'function'
        ? options.placeSite
        : tryCreateConstructionSite;
    const layoutPending = !!options.layoutPending;

    if (!room) {
        if (options.report) {
            options.report.placed = 0;
            options.report.reason = 'no_room';
        }
        return 0;
    }
    if (!bunkerLevelAllowsPerimeter(room)) {
        if (options.recordStatus) {
            recordPerimeterPlaceStatus(room, {
                reason: 'rcl_too_low',
                rcl: room.controller && room.controller.level,
                roomLevel: room.level,
                allowsPerimeter: false,
                placed: 0,
            });
        }
        if (options.report) {
            options.report.placed = 0;
            options.report.reason = 'rcl_too_low';
        }
        return 0;
    }

    migrateRampartVersion();
    // Geometry tweaks replan and strip off-plan tiles. Full wipe is RAMPART_VERSION only.
    if (room.memory.perimeterPlanRev !== PERIMETER_PLAN_REV) {
        if (plannerShouldStop() || !canAffordMinCut()) {
            if (options.report) {
                options.report.placed = 0;
                options.report.reason = 'cpu';
            }
            return 0;
        }
        let replanOk = false;
        try {
            const replan = recalculateRampartsForRoom(room, undefined, {destroyOffPlan: true});
            // A deferred replan must not stamp the new revision.
            replanOk = !replan.deferred && !!room._perimeterComputeOk;
        } catch (e) {
            if (typeof log !== 'undefined' && log.e) {
                log.e(`${room.name} perimeter rev replan failed: ${e && e.stack ? e.stack : e}`, 'PLANNER');
            }
        }
        if (replanOk) room.memory.perimeterPlanRev = PERIMETER_PLAN_REV;
    }

    let spots = getPerimeterSpots(room.name);
    if (!spots.length) {
        if (hasPerimeterSpots(room.name)) {
            if (options.recordStatus) recordPerimeterPlaceStatus(room, {
                reason: 'terrain_sealed',
                placed: 0,
                planned: 0
            });
            if (options.report) {
                options.report.placed = 0;
                options.report.missing = 0;
                options.report.planned = 0;
                options.report.complete = true;
                options.report.reason = 'terrain_sealed';
            }
            return 0;
        }
        // Only recompute floodfill when explicitly requested — never on the every-tick path.
        if (!options.allowInit) {
            if (options.recordStatus) recordPerimeterPlaceStatus(room, {reason: 'no_spots', placed: 0});
            if (options.report) {
                options.report.placed = 0;
                options.report.reason = 'no_spots';
            }
            return 0;
        }
        ROOM_RAMPART_SPOTS[room.name] = undefined;
        initializeRampartSpots(room, stampForRoom(room), false);
        spots = getPerimeterSpots(room.name);
        if (!spots.length) {
            const sealed = hasPerimeterSpots(room.name);
            if (options.recordStatus) recordPerimeterPlaceStatus(room, {
                reason: sealed ? 'terrain_sealed' : 'no_spots',
                placed: 0
            });
            if (options.report) {
                options.report.placed = 0;
                options.report.missing = 0;
                options.report.planned = 0;
                options.report.complete = sealed;
                options.report.reason = sealed ? 'terrain_sealed' : 'no_spots';
            }
            return 0;
        }
    }

    // Bridging is O(room) flood-fill — only during init/recalc, never every placement tick.
    if (options.bridge) {
        const bridged = bridgePerimeterGaps(room, spots.slice());
        if (bridged.length !== spots.length) {
            ROOM_RAMPART_SPOTS[room.name] = JSON.stringify(bridged);
            spots = bridged;
        }
    }

    room._barrierKeySet = undefined;
    room._barrierKeySetTick = undefined;
    const built = getBuiltBarrierKeySet(room);
    const barrierSiteKeys = new Set();
    const sites = listRoomBarrierSites(room);
    let inBuild = 0;
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos || !Game.constructionSites[s.id]) continue;
        inBuild++;
        barrierSiteKeys.add(s.pos.x + ',' + s.pos.y);
    }

    const buildPositions = [];
    let missingBuilt = 0;
    for (let i = 0; i < spots.length; i++) {
        const p = spots[i];
        const key = p.x + ',' + p.y;
        if (!built.has(key)) missingBuilt++;
        if (built.has(key) || barrierSiteKeys.has(key)) continue;
        buildPositions.push(new RoomPosition(p.x, p.y, room.name));
    }
    let wallerN = 0;
    const creeps = room.creeps || [];
    for (let i = 0; i < creeps.length; i++) {
        if (creeps[i] && creeps[i].memory && creeps[i].memory.role === 'waller') wallerN++;
    }
    const maxInBuild = wallerN >= 2 ? 8 : 5;
    if (buildPositions.length > 1) {
        sortPerimeterBuildPositions(room, buildPositions, built, barrierSiteKeys);
    }
    if (!buildPositions.length) {
        const complete = missingBuilt === 0;
        if (options.recordStatus) {
            recordPerimeterPlaceStatus(room, {
                reason: complete ? 'nothing_to_build' : 'sites_pending',
                placed: 0,
                planned: spots.length,
            });
        }
        if (options.report) {
            options.report.placed = 0;
            options.report.missing = missingBuilt;
            options.report.planned = spots.length;
            options.report.inBuild = inBuild;
            options.report.complete = complete;
            options.report.reason = complete ? 'nothing_to_build' : 'sites_pending';
        }
        return 0;
    }

    // Perimeter integrity outranks a stalled foreign site on a seal tile (e.g. a link
    // site that never progressed). Clear idle non-barrier sites now; the rampart goes
    // in on a later tick because the tile stays occupied until end of tick.
    // Only real, buildable seal holes qualify (a rampart can follow), and each tile
    // has a bounded clear budget so a planner re-queuing the same site cannot loop.
    for (let i = 0; i < buildPositions.length; i++) {
        const holePos = buildPositions[i];
        if (shouldBuildPerimeterTile(holePos, room) !== true) continue;
        // A tile holds at most one construction site, so clear at most one per pass.
        const blockers = holePos.lookFor(LOOK_CONSTRUCTION_SITES);
        for (let j = 0; j < blockers.length; j++) {
            const s = blockers[j];
            if (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL) continue;
            if (s.progress) continue;
            if (!sealSiteClearAllowed(room, holePos.x, holePos.y)) break;
            if (s.remove() === OK) {
                noteSealSiteClear(room, holePos.x, holePos.y);
                invalidateRoomConstructionSiteCache(room);
            }
            break;
        }
    }

    // Do not cannibalize other plan layers when no hole can take a site this tick
    // (unbuildable, denylisted, or a non-removable construction site already on the tile).
    const placeable = [];
    for (let i = 0; i < buildPositions.length; i++) {
        if (isPerimeterHolePlaceable(room, buildPositions[i])) placeable.push(buildPositions[i]);
    }
    if (!placeable.length) {
        if (options.recordStatus) {
            recordPerimeterPlaceStatus(room, {
                reason: 'blocked',
                placed: 0,
                planned: spots.length,
                missing: buildPositions.length,
            });
        }
        if (options.report) {
            options.report.placed = 0;
            options.report.missing = buildPositions.length;
            options.report.planned = spots.length;
            options.report.inBuild = inBuild;
            options.report.complete = false;
            options.report.reason = 'blocked';
        }
        return 0;
    }

    // V2: placementLimit replaces energy/extReserve siteCap (siteBudget owns reserves).
    let siteCap;
    if (typeof options.placementLimit === 'function') {
        const allowedNew = options.placementLimit(room, layoutPending);
        siteCap = inBuild + Math.max(0, allowedNew | 0);
    } else {
        // Incomplete perimeters always get a real site budget even at energyState 0.
        siteCap = Math.min(maxPlace, room.energyState >= 2 ? 10 : room.energyState ? 6 : 5);
        if (placeable.length > 0) {
            siteCap = Math.max(siteCap, Math.min(maxPlace, 5));
        }

        // Reserve site slots for extensions only while capacity is still badly incomplete.
        // deficit>0 used to zero barrier placement at roomCap 5 whenever any extension was missing.
        let extReserve = 0;
        try {
            const deficit = require('planGeomExtensions').getExtensionDeficit(room);
            if (deficit > 5) extReserve = Math.min(deficit, 3);
        } catch (e) { /* ignore circular load */
        }
        if (extReserve > 0) {
            const roomCap = (typeof MAX_CONSTRUCTION_SITES_PER_ROOM !== 'undefined'
                ? MAX_CONSTRUCTION_SITES_PER_ROOM : 10);
            const nonBarrierSites = (room.constructionSites || []).filter(s =>
                s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL).length;
            // Leave room for reserved extension slots among non-barrier + new barriers.
            const barrierBudget = Math.max(0, roomCap - nonBarrierSites - extReserve);
            siteCap = Math.min(siteCap, barrierBudget + inBuild);
        }
    }

    let want = Math.max(0, siteCap - inBuild);
    if (inBuild >= maxInBuild) {
        siteCap = inBuild;
        want = 0;
    } else {
        siteCap = Math.min(siteCap, maxInBuild);
        want = Math.max(0, siteCap - inBuild);
    }
    // Raw cap full + a real hole: reclaim stray idle roads once. Never force-delete
    // when a raw slot still exists (STEADY_SITE_RESERVE is skipReserve on this path).
    if (!canPlaceConstructionSite(room) && placeable.length && inBuild < maxInBuild) {
        const freed = freeSiteSlotsForPerimeter(room, Math.min(5, maxPlace + 1));
        if (freed > 0) {
            if (typeof options.placementLimit === 'function') {
                const allowedNew = options.placementLimit(room, layoutPending);
                siteCap = inBuild + Math.max(1, allowedNew | 0);
            } else {
                siteCap = inBuild + Math.min(maxPlace, 5);
            }
            want = Math.max(0, siteCap - inBuild);
        }
    }
    if (want <= 0) {
        if (options.report) {
            options.report.placed = 0;
            options.report.missing = buildPositions.length;
            options.report.siteCap = siteCap;
            options.report.inBuild = inBuild;
            options.report.limit = 0;
            options.report.layoutPending = layoutPending;
            options.report.reason = 'limit-zero';
        }
        return 0;
    }

    let cycles = 0;
    const fails = [];
    let budgetBlocked = false;
    let corridors = null; // lazy — only if wall fallback is needed

    for (let i = 0; i < buildPositions.length; i++) {
        const pos = buildPositions[i];
        if (cycles + inBuild >= siteCap) break;

        const buildOk = shouldBuildPerimeterTile(pos, room);
        if (buildOk !== true) {
            if (fails.length < 8) fails.push({x: pos.x, y: pos.y, result: 'shouldBuild=' + buildOk});
            continue;
        }

        // Any construction site occupies the tile until end of tick. Removing then
        // placing the same tick is ERR_INVALID_TARGET, and on-plan roads/extensions
        // re-queue next tick — that was the slot-stealing loop. Wait instead.
        const otherSite = pos.lookFor(LOOK_CONSTRUCTION_SITES).find(s =>
            s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL);
        if (otherSite) {
            if (!otherSite.progress && otherSite.structureType === STRUCTURE_ROAD
                && !isPlannedConstructionSite(room, otherSite)) {
                try {
                    otherSite.remove();
                    invalidateRoomConstructionSiteCache(room);
                } catch (e) { /* ignore */
                }
            }
            if (fails.length < 8) fails.push({x: pos.x, y: pos.y, result: 'otherSite:' + otherSite.structureType});
            continue;
        }

        if (!canPlaceConstructionSite(room)) {
            budgetBlocked = true;
            if (fails.length < 8) {
                fails.push({
                    x: pos.x, y: pos.y,
                    result: 'no_budget',
                    siteBudget: roomConstructionSiteBudget(room),
                });
            }
            break;
        }

        // RCL5–7 checkerboard: (x+y) even → wall when open/non-corridor; odd → rampart.
        // RCL8: always rampart so the fighting line is walkable (walls live on outer teeth).
        // Wall tiles that can't take a wall (road, corridor, blocked) fall back to rampart
        // so the seal never leaves a hole.
        if (!corridors) corridors = getRampartWalkCorridors(room);
        const wantType = choosePerimeterBarrierType(pos, corridors, room);
        let lastResult = placeFn(pos, wantType);
        let placed = lastResult === OK;
        if (!placed && wantType === STRUCTURE_WALL) {
            lastResult = placeFn(pos, STRUCTURE_RAMPART);
            placed = lastResult === OK;
        }
        if (placed) {
            cycles++;
        } else {
            if (fails.length < 8) {
                fails.push({
                    x: pos.x, y: pos.y,
                    result: lastResult === undefined ? 'no_attempt' : lastResult,
                    want: wantType,
                });
            }
            // ERR_FULL = room/global site cap; ERR_NOT_OWNER = V2 soft-budget exhausted.
            if (lastResult === ERR_FULL || lastResult === ERR_NOT_OWNER) {
                budgetBlocked = true;
                break;
            }
        }
    }

    const reason = cycles > 0 ? 'placed'
        : budgetBlocked ? 'budget'
            : fails.length ? 'fails'
                : 'none';

    // Status only when forced (console) or something changed / periodic — avoid Memory spam.
    if (options.recordStatus || cycles > 0 || (fails.length && Game.time % 50 === 0)) {
        recordPerimeterPlaceStatus(room, {
            reason,
            missing: buildPositions.length,
            placed: cycles,
            siteCap,
            inBuild,
            siteBudget: roomConstructionSiteBudget(room),
            canPlace: canPlaceConstructionSite(room),
            fails: fails.slice(0, 10),
        });
    }
    if (cycles && Game.time % 50 === 0) {
        log.a(`${room.name} perimeter place: missing=${buildPositions.length} placed=${cycles}`, 'PLANNER');
    }

    if (options.report) {
        options.report.placed = cycles;
        options.report.missing = buildPositions.length;
        options.report.planned = spots.length;
        options.report.siteCap = siteCap;
        options.report.inBuild = inBuild;
        options.report.limit = Math.max(0, siteCap - inBuild);
        options.report.layoutPending = layoutPending;
        options.report.complete = false;
        options.report.reason = reason;
        options.report.fails = fails.slice(0, 10);
    }

    return cycles;
}

/** True when this room still needs a perimeterPlanRev replan (new geometry). */
function perimeterRevStale(room) {
    return !room.memory || room.memory.perimeterPlanRev !== PERIMETER_PLAN_REV;
}

// Round-robin index for incomplete perimeter rooms (heap — fine if reset).
/**
 * Throttled pass: at most 1 incomplete room places barriers per call.
 * Full multi-room ensure every tick (bridge + pathfind + lookFor) nuked bucket.
 *
 * Important: rooms with no ROOM_RAMPART_SPOTS cache used to be skipped forever.
 * Extension placement calls invalidateRampartSpots, so wipe/rebuild could leave
 * incomplete seals with zero sites until a lucky auxiliary layout turn re-inited.
 */

function countBarrierConstructionSites(room) {
    const sites = room.constructionSites || [];
    let n = 0;
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t === STRUCTURE_RAMPART || t === STRUCTURE_WALL) n++;
    }
    return n;
}

/**
 * Sync perimeter plan summary into room.memory.plan.layers.ramparts.
 * @param {Room} room
 * @param {{placed?: number, missing?: number, complete?: boolean, layoutPending?: boolean}} [meta]
 */
function syncRampartPlanToDoc(room, meta) {
    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (!plan || !plan.layers || !plan.layers.ramparts) return null;

    let samplePacked = null;
    let planned = 0;
    let missing = 0;
    try {
        const spots = getPerimeterSpots(room.name);
        planned = spots.length;
        const built = getBuiltBarrierKeySet(room);
        const missingTiles = [];
        for (let i = 0; i < spots.length; i++) {
            const p = spots[i];
            if (built.has(p.x + ',' + p.y)) continue;
            const pos = new RoomPosition(p.x, p.y, room.name);
            const why = shouldBuildPerimeterTile(pos, room);
            if (why === 'unbuildable' || why === 'denylist' || why === 'terrainWall' || why === 'towerHub') continue;
            if (why === 'hasRampart' || why === 'hasBarrier' || why === 'hasBarrierSite') continue;
            missing++;
            if (missingTiles.length < 40) missingTiles.push({x: p.x, y: p.y});
        }
        samplePacked = missingTiles.length ? packTiles(missingTiles) : [];
        plan.layers.ramparts.extra = {
            planned,
            missing,
            complete: planned > 0 && missing === 0,
            barrierSites: countBarrierConstructionSites(room),
        };
    } catch (e) {
        plan.layers.ramparts.extra = {error: (e && e.message) || String(e)};
    }

    plan.layers.ramparts.packed = samplePacked;
    plan.layers.ramparts.rev = (plan.layers.ramparts.rev || 0) + 1;
    if (meta) {
        plan.layers.ramparts.extra = Object.assign({}, plan.layers.ramparts.extra || {}, meta);
    }
    plan.meta.lastSyncTick = Game.time;
    return plan;
}

/**
 * placeSite adapter: walls + ramparts both use the `ramparts` budget layer.
 * Returns ERR_NOT_OWNER when soft budget is exhausted so the placer stops the batch.
 */
function makePlaceSite(room, layoutPending) {
    return (pos, structureType) => {
        if (structureType !== STRUCTURE_RAMPART && structureType !== STRUCTURE_WALL) {
            return require('planUtils').tryCreateConstructionSite(pos, structureType);
        }
        const res = siteBudget.tryPlace(room, 'ramparts', pos, structureType, {layoutPending});
        if (res.ok) return OK;
        if (res.result === ERR_NOT_OWNER) return ERR_NOT_OWNER;
        if (res.code === FailureCodes.SITE_BUDGET_GLOBAL
            || res.code === FailureCodes.SITE_BUDGET_ROOM
            || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
            const plan = getPlan(room);
            if (plan && res.code) {
                pushFailure(plan, {
                    code: res.code,
                    layer: 'ramparts',
                    detail: {x: pos.x, y: pos.y, structureType},
                    tick: Game.time,
                    source: 'planRamparts.placePerimeter',
                });
            }
            return ERR_NOT_OWNER;
        }
        return res.result != null ? res.result : ERR_FULL;
    };
}

/**
 * Place bunker perimeter barriers via siteBudget.
 * @param {Room} room
 * @param {{
 *   layoutPending?: boolean,
 *   maxPlace?: number,
 *   allowInit?: boolean,
 *   bridge?: boolean,
 *   recordStatus?: boolean,
 * }} [options]
 * @returns {{ok: boolean, placed: number, missing?: number, complete?: boolean, reason?: string, shadow?: boolean, limit?: number}}
 */
function placePerimeter(room, options) {
    const opts = options || {};
    const layoutPending = opts.layoutPending != null
        ? !!opts.layoutPending
        : computeLayoutPending(room);

    siteBudget.setRoomPolicy(room, {layoutPending});

    const shadow = isPlannerShadow(room);
    if (shadow) {
        let missing = 0;
        let planned = 0;
        try {
            const spots = getPerimeterSpots(room.name);
            planned = spots.length;
            if (perimeterHasMissingBuilt(room)) {
                const built = getBuiltBarrierKeySet(room);
                for (let i = 0; i < spots.length; i++) {
                    if (!built.has(spots[i].x + ',' + spots[i].y)) missing++;
                }
            }
        } catch (e) { /* ignore */
        }
        const limit = siteBudget.rampartLimit(room, {
            layoutPending,
            maxPerTick: opts.maxPlace != null ? opts.maxPlace : 3,
        });
        syncRampartPlanToDoc(room, {
            placed: 0,
            missing,
            planned,
            complete: planned > 0 && missing === 0,
            layoutPending,
            limit,
            v2: true,
            shadow: true,
        });
        return {
            ok: true,
            placed: 0,
            missing,
            planned,
            limit,
            layoutPending,
            complete: planned > 0 && missing === 0,
            shadow: true,
            reason: 'shadow',
        };
    }

    const maxPlace = opts.maxPlace != null ? opts.maxPlace : 3;
    const report = {};
    const placed = ensurePerimeterSites(room, {
        maxPlace,
        bridge: !!opts.bridge,
        allowInit: !!opts.allowInit,
        recordStatus: !!opts.recordStatus,
        layoutPending,
        report,
        placementLimit: (r, lp) => siteBudget.rampartLimit(r, {
            layoutPending: lp,
            maxPerTick: maxPlace,
            incompleteSeal: true,
        }),
        placeSite: makePlaceSite(room, layoutPending),
    });

    syncRampartPlanToDoc(room, {
        placed: report.placed != null ? report.placed : placed,
        missing: report.missing,
        planned: report.planned,
        complete: report.complete,
        layoutPending,
        limit: report.limit,
        reason: report.reason,
        v2: true,
    });

    return {
        ok: true,
        placed: report.placed != null ? report.placed : placed,
        missing: report.missing,
        planned: report.planned,
        complete: report.complete,
        limit: report.limit,
        layoutPending,
        reason: report.reason,
        inBuild: report.inBuild,
    };
}

/**
 * Full rampart pass for a V2 room: perimeter + protective + quad via siteBudget.
 * @param {Room} room
 * @param {{layoutPending?: boolean, maxPlace?: number}} [options]
 */
function placeRamparts(room, options) {
    const opts = options || {};
    const layoutPending = opts.layoutPending != null
        ? !!opts.layoutPending
        : computeLayoutPending(room);

    siteBudget.setRoomPolicy(room, {layoutPending});

    // Full shadow short-circuit: placePerimeter already no-ops placement, but
    // rampartBuilder can still free barrier sites / run side effects — skip entirely.
    if (isPlannerShadow(room)) {
        const perimeter = placePerimeter(room, {
            layoutPending,
            maxPlace: opts.maxPlace != null ? opts.maxPlace : 3,
            allowInit: false,
            bridge: false,
        });
        return {
            ok: true,
            placed: 0,
            perimeter,
            protective: false,
            layoutPending,
            shadow: true,
            reason: 'shadow',
        };
    }

    // Staged rebuild: the new seal goes up after terminal and storage stand
    // (hostiles lift the hold). Nothing here is lost: the ring is re-cut then.
    const phaseHold = require('planDoc').rebuildPhaseHold(room, 'ramparts');
    if (phaseHold) {
        return {ok: true, placed: 0, layoutPending, reason: 'rebuild-' + phaseHold};
    }

    consumePerimeterDirty(room);

    // The stored ring was cut against an earlier core. Recut once the spawn,
    // storage and terminal are in their final tiles, on a tick that has not
    // already spent its cut.
    if (hasPerimeterSpots(room.name) && room.memory
        && room.memory.perimeterCoreFp !== coreSealFingerprint(room)
        && !plannerShouldStop() && canAffordMinCut()) {
        recalculateRampartsForRoom(room, undefined, {destroyOffPlan: false, holdCleanup: false});
    }

    const perimeter = placePerimeter(room, {
        layoutPending,
        maxPlace: opts.maxPlace != null ? opts.maxPlace : 3,
        allowInit: false,
        bridge: false,
    });

    // Off-plan multi-ring cleanup. Only when the *built* plan is a closed seal —
    // sites do not block hostiles, and staggered destroy opened the old ring
    // after destroyOffPlan:false replans (extensions / towers / core recovery).
    let cleanup = null;
    const sealComplete = perimeter.complete || (perimeter.missing === 0 && perimeter.planned > 0);
    const builtSeal = hasPerimeterSpots(room.name) && !perimeterHasMissingBuilt(room);
    const bucket = Game.cpu && Game.cpu.bucket != null ? Game.cpu.bucket : 10000;
    const lastClean = room.memory._offPlanCleanupTick || 0;
    const holdUntil = room.memory._offPlanCleanupHoldUntil || 0;
    const holdActive = Game.time < holdUntil;
    if (!holdActive && room.memory._offPlanCleanupHoldUntil) {
        room.memory._offPlanCleanupHoldUntil = undefined;
    }
    // Healthy: every ~50 ticks. Soft: ~100. Below 3k: never (cleanupOffPlan also guards).
    const cleanInterval = bucket < 5000 ? 100 : 50;
    const cleanupDue = bucket >= 3000
        && hasPerimeterSpots(room.name)
        && !holdActive
        && (Game.time - lastClean) >= cleanInterval;
    if (cleanupDue) {
        try {
            cleanup = cleanupOffPlanBarriers(room, {
                maxDestroy: 8,
                exteriorOnly: !builtSeal,
            });
            room.memory._offPlanCleanupTick = Game.time;
        } catch (e) {
            cleanup = {error: (e && e.message) || String(e)};
            room.memory._offPlanCleanupTick = Game.time;
        }
    }

    // Protective covers + quad traps — same placeSite adapter as perimeter.
    // Rate-limit when seal is complete: buildProtectiveRamparts scans all
    // structures and used findClosestByRange per tile (expensive on mature rooms).
    const layout = stampForRoom(room);
    let protective = false;
    let protectiveSkipped = false;
    const lastProtective = room.memory._protectiveRampartTick || 0;
    let extraLayerPending = false;
    if (sealComplete && roomAllowsRcl8DefenseLayer(room)) {
        try {
            const walkway = getWalkwaySpots(room);
            for (let i = 0; i < walkway.length; i++) {
                const pos = new RoomPosition(walkway[i].x, walkway[i].y, room.name);
                if (!pos.checkForRampart()) {
                    extraLayerPending = true;
                    break;
                }
            }
        } catch (e) { /* ignore */
        }
    }
    const protectiveInterval = extraLayerPending ? 2
        : sealComplete ? (bucket < 5000 ? 40 : 20)
            : 1;
    const protectiveDue = extraLayerPending
        || !sealComplete
        || (Game.time - lastProtective) >= protectiveInterval
        || (perimeter.placed || 0) > 0;
    if (protectiveDue && bucket >= 2000) {
        const placeSite = makePlaceSite(room, layoutPending);
        try {
            protective = !!rampartBuilder(room, layout, false, {
                skipPerimeter: true,
                layoutPending,
                placeSite,
            });
            room.memory._protectiveRampartTick = Game.time;
        } catch (e) {
            if (typeof log !== 'undefined' && log.e) {
                log.e(`${room.name} V2 protective ramparts failed: ${e && e.stack ? e.stack : e}`, 'PLANNER');
            }
        }
    } else {
        protectiveSkipped = true;
    }

    return {
        ok: true,
        placed: perimeter.placed || 0,
        perimeter,
        protective,
        protectiveSkipped,
        cleanup,
        layoutPending,
        shadow: false,
    };
}

// Round-robin cursor (heap)
let perimeterEnsureCursor = 0;
const perimeterComplete = Object.create(null);

function markPerimeterIncomplete(roomName) {
    delete perimeterComplete[roomName];
}

/**
 * Global progress for incomplete perimeters — always siteBudget (Phase 2).
 * Mirrors planRamparts.ensureAllIncompletePerimeters cadence.
 * @returns {number} sites placed (approx)
 */
function ensureAllIncompletePerimeters() {
    const bucket = Game.cpu && Game.cpu.bucket != null ? Game.cpu.bucket : 10000;
    if (bucket < 2000 && Game.time % 5 !== 0) return 0;
    if (bucket < 5000 && Game.time % 3 !== 0) return 0;
    if (bucket >= 5000 && Game.time % 2 !== 0) return 0;

    const owned = listVisibleOwnedRooms();
    const rooms = [];
    for (let i = 0; i < owned.length; i++) rooms.push(owned[i].name);
    if (!rooms.length) return 0;

    const start = perimeterEnsureCursor % rooms.length;
    perimeterEnsureCursor = start + 1;
    let initedThisCall = false;

    for (let offset = 0; offset < rooms.length; offset++) {
        if (plannerShouldStop() || require('planState').cpuBudgetExhausted(require('planState').CPU_RESERVE_MINCUT)) return 0;
        const name = rooms[(start + offset) % rooms.length];
        const room = Game.rooms[name];
        if (!room || !bunkerLevelAllowsPerimeter(room) || !room.hub) continue;
        if (perimeterComplete[name]
            && Game.time - perimeterComplete[name] < 50
            && !perimeterRevStale(room)) continue;

        // Re-init missing cache (at most one floodfill per ensure call).
        if (!hasPerimeterSpots(room.name)) {
            if (initedThisCall) continue;
            if (plannerShouldStop() || !canAffordMinCut()) continue;
            try {
                // allowInit runs initializeRampartSpots; maxPlace 0 avoids placing during init.
                ensurePerimeterSites(room, {
                    maxPlace: 0,
                    allowInit: true,
                    bridge: false,
                    recordStatus: false,
                });
                initedThisCall = true;
            } catch (e) {
                if (Game.time % 100 === 0 && typeof log !== 'undefined' && log.e) {
                    log.e(`${room.name} perimeter init threw: ${e && e.stack ? e.stack : e}`, 'PLANNER');
                }
                continue;
            }
            if (!hasPerimeterSpots(room.name)) {
                if (Game.time % 50 === 0) {
                    room.memory._perimeterPlaceFails = {
                        tick: Game.time,
                        reason: 'init_zero_spots',
                        placed: 0,
                    };
                }
                continue;
            }
        }

        // Finished old rings look complete and would starve a geometry rev bump.
        if (!perimeterRevStale(room) && !perimeterHasPlaceableMissing(room)) {
            perimeterComplete[name] = Game.time;
            continue;
        }
        delete perimeterComplete[name];
        if (plannerShouldStop()) return 0;

        let placed = 0;
        try {
            const res = placePerimeter(room, {
                layoutPending: computeLayoutPending(room),
                maxPlace: 3,
                allowInit: false,
                bridge: false,
            });
            placed = res.placed || 0;
        } catch (e) {
            if (Game.time % 100 === 0 && typeof log !== 'undefined' && log.e) {
                log.e(`${room.name} ensurePerimeterSites threw: ${e && e.stack ? e.stack : e}`, 'PLANNER');
            }
        }
        return placed;
    }
    return 0;
}

/**
 * @param {Room} room
 */
function inspectRamparts(room) {
    const spots = getPerimeterSpots(room.name);
    let missing = 0;
    try {
        if (spots.length) {
            const built = getBuiltBarrierKeySet(room);
            for (let i = 0; i < spots.length; i++) {
                if (!built.has(spots[i].x + ',' + spots[i].y)) missing++;
            }
        }
    } catch (e) { /* ignore */
    }

    const layoutPending = computeLayoutPending(room);
    let walkwayPlanned = 0;
    let walkwayMissing = 0;
    try {
        const walkway = getWalkwaySpots(room);
        walkwayPlanned = walkway.length;
        for (let i = 0; i < walkway.length; i++) {
            const pos = new RoomPosition(walkway[i].x, walkway[i].y, room.name);
            if (!pos.checkForRampart()) walkwayMissing++;
        }
    } catch (e) { /* ignore */
    }
    return {
        room: room.name,
        rclOk: bunkerLevelAllowsPerimeter(room),
        hasSpots: hasPerimeterSpots(room.name),
        planned: spots.length,
        missing,
        walkwayPlanned,
        walkwayMissing,
        complete: spots.length > 0 && missing === 0,
        needsWork: perimeterHasPlaceableMissing(room),
        sealIncomplete: perimeterHasMissingBuilt(room),
        barrierSites: countBarrierConstructionSites(room),
        layoutPending,
        availableBudget: siteBudget.available(room, 'ramparts', {layoutPending}),
        rampartLimit: siteBudget.rampartLimit(room, {layoutPending}),
        /** V1-style budget-reserve limit vs V2 rampartLimit (+ soft holds). */
        limitParity: siteBudget.compareRampartLimit(room, {layoutPending}),
        planLayer: room.memory.plan && room.memory.plan.layers && room.memory.plan.layers.ramparts
            ? room.memory.plan.layers.ramparts.extra
            : null,
        placeFails: room.memory._perimeterPlaceFails || null,
    };
}

module.exports = Object.assign({}, geom, {
    placePerimeter,
    placeRamparts,
    syncRampartPlanToDoc,
    inspectRamparts,
    countBarrierConstructionSites,
    rampartBuilder,
    recalculateRampartsForRoom,
    consumePerimeterDirty,
    purgeOrphanBarriers,
    cleanupOffPlanBarriers,
    ensurePerimeterSites,
    ensureAllIncompletePerimeters,
    markPerimeterIncomplete,
    wipeRoomBarriers,
    migrateRampartVersion,
});
