/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Extensions ACT (world mutate) + compat re-exports of planGeomExtensions (E4).
 *
 * Tick placement: placeExtensions + siteBudget.
 * These helpers remain for console / wipe recovery.
 */

const {ensurePlan, getPlan, pushFailure, FailureCodes, packTiles, getPlanMode, rebuildActive, rebuildOffPlanSite, getLayerPacked, rebuildOnPlan} = require('planDoc');
const siteBudget = require('planSiteBudget');
const {isPlannerShadow} = require('planFlag');
const {hasSpawnOrSpawnSite} = require('planActors');

const geom = require('planGeomExtensions');
const {
    shouldDeferDynamicSpecials,
    specialsHeldForCore,
    getExtensionDeficit,
    DYNAMIC_SPECIAL_EXTENSION_DEFICIT_GATE,
    DYNAMIC_SPECIAL_STRUCTURES,
    DYNAMIC_ACCESS_REPAIR_INTERVAL,
    getDynamicSpecialAssignments,
    buildLayoutExcluded,
    getExtensionClearanceViolation,
    classifyExtensionTile,
    classifySourceAccessTile,
    EXTENSION_LAYOUT_VERSION,
    clearDynamicLayoutMemory,
    clearDynamicExtensionPlanOnly,
    pickDynamicAccessRepair,
    getExtensionPlacementLimit,
    getExtensionBatchMax,
    getExtensionPositions,
    getCorridorPositions,
    extensionTilesForBunker,
    topUpExtensionTiles,
    countPlaceableBunkerExtensions,
    findExtensionCandidatesNearHub,
    countOwnedOrSites,
    isHubRelativeExtensionParity,
} = geom;

const {bunkerTemplate, fastfillExtensionTiles, geomForRoom, stampForRoom} = require('planTemplates');
const {hopDistances, tileWithinHop} = require('planHopGuard');
const {invalidateRampartSpots} = require('planGeomRamparts');
const {recalculateRampartsForRoom} = require('planRamparts');
const {
    canPlaceConstructionSite,
    tryCreateConstructionSite,
    roomConstructionSiteBudget,
    invalidateRoomConstructionSiteCache,
    resolveSourceContainer,
    hasSourceContainerSite,
    sourceNeedsHarvestPad,
    resolveControllerContainer,
    hasControllerContainerSite,
    shouldSkipControllerContainer,
    isControllerNeighborSource,
    pickLinkUpgradeStand,
    isPlannedConstructionSite,
    alreadyFreedSiteSlots,
    markFreedSiteSlots,
} = require('planUtils');

const DYNAMIC_SPECIAL_SITE_TYPES = DYNAMIC_SPECIAL_STRUCTURES.map(d => d.structureType);

/**
 * Free construction-site slots so extensions can place after a wipe.
 * Prefer idle roads/barriers/links — never touch spawn/tower/terminal/extension sites.
 * If still blocked and deficit is large, also cancel low-progress barrier sites
 * and idle dynamic specials (factory/powerSpawn/nuker/observer).
 * @returns {number} sites removed
 */
function freeSiteSlotsForExtensions(room, want) {
    if (want <= 0 || canPlaceConstructionSite(room)) return 0;
    if (alreadyFreedSiteSlots(room)) return 0;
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
    // Pass 0: staged rebuild. Sites for structures the new plan does not hold
    // (the old layout's spawn, tower, extension, storage, terminal, lab and
    // special sites) are not planned any more; they were filling the cap.
    if (rebuildActive(room)) {
        const offPlan = room.constructionSites.filter(s => rebuildOffPlanSite(room, s));
        removeSites(offPlan);
    }
    // Pass 1: idle stray sites only. Planned roads/barriers/stamps re-queue
    // and steal the cap from the layer that just deleted them.
    const preferIdle = [STRUCTURE_ROAD, STRUCTURE_WALL, STRUCTURE_RAMPART];
    const keep = (s) => isPlannedConstructionSite(room, s);
    for (const type of preferIdle) {
        if (freed >= want) break;
        removeSites(room.constructionSites.filter(s =>
            s.structureType === type && !s.progress && !keep(s)));
    }
    // Pass 1b: large extension deficit — reclaim idle dynamic specials (factory etc.).
    if (freed < want && (shouldDeferDynamicSpecials(room) || specialsHeldForCore(room))) {
        for (const type of DYNAMIC_SPECIAL_SITE_TYPES) {
            if (freed >= want) break;
            removeSites(room.constructionSites.filter(s => s.structureType === type && !s.progress));
        }
    }
    // Pass 2: large extension deficit — reclaim off-plan barrier slots even if slightly progressed.
    if (freed < want && getExtensionDeficit(room) > DYNAMIC_SPECIAL_EXTENSION_DEFICIT_GATE) {
        const barriers = room.constructionSites
            .filter(s =>
                (s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART) &&
                s.progress < Math.max(1, (s.progressTotal || 1) * 0.25) &&
                !keep(s))
            .sort((a, b) => a.progress - b.progress);
        removeSites(barriers);
    }
    if (freed) {
        markFreedSiteSlots(room);
        invalidateRoomConstructionSiteCache(room);
        if (room._invalidateStructureCaches) room._invalidateStructureCaches();
        log.a(`${room.name} removed ${freed} site(s) to free slots for extensions`, 'PLANNER');
    }
    return freed;
}

function recordExtensionSkip(room, reason, extra) {
    room.memory.plannerExtensionSkip = {
        tick: Game.time,
        reason,
        deficit: getExtensionDeficit(room),
        budget: roomConstructionSiteBudget(room),
        ...(extra || {}),
    };
}

/**
 * Free a tile for a late-game special: remove extension / wrong sites; keep roads/ramparts.
 * @returns {boolean} true if the tile is clear enough to place
 */
function freeTileForDynamicSpecial(room, pos, structureType) {
    for (const site of pos.lookFor(LOOK_CONSTRUCTION_SITES)) {
        if (site.structureType === structureType) return true;
        try {
            site.remove();
        } catch (e) { /* ignore */
        }
    }
    for (const s of pos.lookFor(LOOK_STRUCTURES)) {
        if (s.structureType === structureType) return true;
        if (s.structureType === STRUCTURE_ROAD || s.structureType === STRUCTURE_RAMPART) continue;
        if (s.structureType === STRUCTURE_EXTENSION || s.structureType === STRUCTURE_CONTAINER) {
            try {
                if (!require('planRoads').mayRemoveBuilt(room, s, 'dynamic-special')) return false;
                if (s.destroy() !== OK) return false;
            } catch (e) {
                return false;
            }
            continue;
        }
        // Unexpected structure — cannot claim this tile.
        return false;
    }
    return true;
}

/**
 * Place power spawn / nuker / observer on reserved near-hub tiles for dynamic rooms.
 * Replaces the closest extensions when those slots are occupied.
 * @returns {{placed: number, destroyedExtensions: number, details: object[]}}
 */
/**
 * Place power spawn / nuker / observer on reserved near-hub tiles for dynamic rooms.
 * Replaces the closest extensions when those slots are occupied.
 * @returns {{placed: number, destroyedExtensions: number, details: object[]}}
 */
function ensureDynamicSpecialStructures(room) {
    if (!room.memory.dynamicLayout || !room.controller) {
        return {placed: 0, destroyedExtensions: 0, details: [], skipped: 'not-dynamic'};
    }
    const deferred = shouldDeferDynamicSpecials(room);
    const level = room.controller.level;
    const assignments = getDynamicSpecialAssignments(room);
    if (!assignments.length) {
        return {
            placed: 0, destroyedExtensions: 0, details: [], skipped: 'no-slots',
            deferred, deficit: deferred ? getExtensionDeficit(room) : undefined,
            gate: DYNAMIC_SPECIAL_EXTENSION_DEFICIT_GATE,
        };
    }
    if (deferred) {
        return {
            placed: 0, destroyedExtensions: 0, details: [], skipped: 'extension-deficit',
            deferred, deficit: getExtensionDeficit(room),
            gate: DYNAMIC_SPECIAL_EXTENSION_DEFICIT_GATE,
        };
    }
    if (specialsHeldForCore(room)) {
        return {placed: 0, destroyedExtensions: 0, details: [], skipped: 'core-first'};
    }

    let placed = 0;
    let destroyedExtensions = 0;
    const details = [];

    for (const a of assignments) {
        const allowed = CONTROLLER_STRUCTURES[a.structureType]
            ? (CONTROLLER_STRUCTURES[a.structureType][level] || 0)
            : 0;
        if (allowed <= 0 || level < a.minRcl) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'rcl'});
            continue;
        }
        if (countOwnedOrSites(room, a.structureType) >= allowed) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'have'});
            continue;
        }

        const pos = new RoomPosition(a.x, a.y, room.name);
        const beforeExt = pos.lookFor(LOOK_STRUCTURES).filter(s => s.structureType === STRUCTURE_EXTENSION).length;
        if (!freeTileForDynamicSpecial(room, pos, a.structureType)) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'blocked'});
            continue;
        }
        if (beforeExt) destroyedExtensions += beforeExt;

        // Already has correct site after free?
        if (pos.lookFor(LOOK_CONSTRUCTION_SITES).some(s => s.structureType === a.structureType) ||
            pos.lookFor(LOOK_STRUCTURES).some(s => s.structureType === a.structureType)) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'ready'});
            continue;
        }

        if (!canPlaceConstructionSite(room)) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'no-budget'});
            break;
        }

        const result = tryCreateConstructionSite(pos, a.structureType);
        if (result === OK) {
            placed++;
            invalidateRampartSpots(room, {soft: true});
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'placed'});
            log.a(`${room.name} dynamic special: ${a.structureType} at (${a.x},${a.y})`, 'PLANNER');
        } else {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'fail', result});
        }
    }

    return {placed, destroyedExtensions, details};
}

function removeInvalidExtensions(room, options = {}) {
    const {skipRampartRecalc = false} = options;
    const excluded = buildLayoutExcluded(room);
    const reasons = {};
    let structures = 0;
    let sites = 0;

    for (const ext of room.extensions) {
        const violation = getExtensionClearanceViolation(room, ext.pos, excluded);
        if (!violation) continue;
        try {
            if (!require('planRoads').mayRemoveBuilt(room, ext, 'clearance-' + violation)) continue;
            ext.destroy();
            structures++;
            reasons[violation] = (reasons[violation] || 0) + 1;
        } catch (e) {
        }
    }

    for (const site of room.constructionSites) {
        if (site.structureType !== STRUCTURE_EXTENSION) continue;
        const violation = getExtensionClearanceViolation(room, site.pos, excluded);
        if (!violation) continue;
        try {
            site.remove();
            sites++;
            reasons[violation] = (reasons[violation] || 0) + 1;
        } catch (e) {
        }
    }

    const removed = structures + sites;
    let ramparts;
    if (!skipRampartRecalc && removed) {
        // Recompute perimeter plan only — do not mass-delete walls when extensions move.
        ramparts = recalculateRampartsForRoom(room, undefined, {destroyOffPlan: false});
    }
    if (removed) {
        log.a(`${room.name} removed ${removed} invalid extension(s) (${structures} built, ${sites} sites): ${JSON.stringify(reasons)}`);
    }
    return {removed, structures, sites, reasons, ramparts};
}

function ensureExtensionClearance(room, options = {}) {
    const {force = false} = options;
    if (!force && room.memory.extensionClearanceVersion === EXTENSION_LAYOUT_VERSION) {
        return {removed: 0, skipped: true};
    }
    const result = removeInvalidExtensions(room, {skipRampartRecalc: true});
    clearDynamicLayoutMemory(room);
    room.memory.extensionClearanceVersion = EXTENSION_LAYOUT_VERSION;
    // Refresh rampart *plan* for new extension footprint, but never strip constructed
    // walls/ramparts here — that was wiping full perimeters on layout version bumps.
    // Explicit rebuildBarriers / purgeOrphanBarriers still destroy off-plan barriers.
    result.ramparts = recalculateRampartsForRoom(room, undefined, {destroyOffPlan: false});
    return result;
}

function placeExtensionsFromCandidates(room, positions, maxPlacements = 1) {
    const excluded = buildLayoutExcluded(room);
    let placed = 0;
    for (const {x, y} of positions) {
        if (placed >= maxPlacements || getExtensionDeficit(room) <= 0) break;
        if (!canPlaceConstructionSite(room)) break;
        const pos = new RoomPosition(x, y, room.name);
        if (classifyExtensionTile(room, pos, excluded) !== 'ok') continue;
        const result = tryCreateConstructionSite(pos, STRUCTURE_EXTENSION);
        if (result === OK) {
            placed++;
        } else if (result === ERR_FULL || result === ERR_RCL_NOT_ENOUGH) {
            break;
        }
    }
    // One footprint invalidation after the batch — not per site (each wipe left
    // ensureAllIncompletePerimeters with no spots until a lucky aux layout turn).
    if (placed) invalidateRampartSpots(room, {soft: true});
    return placed;
}

function placeBunkerExtensions(room, maxPlacements = 1) {
    const hub = room.hub;
    const entry = bunkerTemplate.find(s => s.structureType === STRUCTURE_EXTENSION);
    if (!entry || !hub || getExtensionDeficit(room) <= 0) return 0;
    const excluded = buildLayoutExcluded(room);
    let placed = 0;
    for (const buildPos of entry.pos) {
        if (placed >= maxPlacements) break;
        const pos = new RoomPosition(hub.x + buildPos.x, hub.y + buildPos.y, room.name);
        if (classifyExtensionTile(room, pos, excluded) !== 'ok') continue;
        if (!canPlaceConstructionSite(room)) break;
        if (tryCreateConstructionSite(pos, STRUCTURE_EXTENSION) === OK) {
            placed++;
        }
    }
    if (placed) invalidateRampartSpots(room, {soft: true});
    return placed;
}

function placeExtensionsFallback(room, maxPlacements = 1) {
    const positions = findExtensionCandidatesNearHub(room);
    if (!positions.length) return 0;
    const placed = placeExtensionsFromCandidates(room, positions, maxPlacements);
    if (placed) log.a(`${room.name} placed ${placed} fallback extension(s) near hub`);
    return placed;
}

function placeRoomExtensions(room) {
    const deficit = getExtensionDeficit(room);
    if (deficit <= 0) {
        delete room.memory.plannerExtensionSkip;
        return 0;
    }

    // If barriers/roads filled the room cap, free slots before giving up.
    let limit = getExtensionPlacementLimit(room);
    if (limit <= 0) {
        const want = Math.min(deficit, getExtensionBatchMax(room));
        const freed = freeSiteSlotsForExtensions(room, want);
        limit = getExtensionPlacementLimit(room);
        if (limit <= 0) {
            recordExtensionSkip(room, 'no-site-budget', {freed});
            if (Game.time % 50 === 0) {
                log.w(`${room.name} extension place skipped: limit=0 deficit=${deficit} budget=${roomConstructionSiteBudget(room)} freed=${freed}`);
            }
            return 0;
        }
    }

    let placed;
    if (room.memory.dynamicLayout) {
        placed = placeExtensionsDynamically(room, limit);
    } else {
        placed = placeBunkerExtensions(room, limit);
        if (placed < limit && getExtensionDeficit(room) > 0) {
            placed += placeExtensionsFallback(room, limit - placed);
        }
    }

    if (placed > 0) {
        delete room.memory.plannerExtensionSkip;
        room.memory.plannerExtensionLast = {tick: Game.time, placed, limit, deficit};
    } else {
        recordExtensionSkip(room, 'place-failed', {
            limit,
            planTiles: room.memory.dynamicLayout ? (getExtensionPositions(room).length) : undefined,
            bunkerPlaceable: room.memory.dynamicLayout ? undefined : countPlaceableBunkerExtensions(room).placeable,
            fallbackCandidates: findExtensionCandidatesNearHub(room).length,
        });
    }
    return placed;
}

function tryPlaceRoomExtensions(room) {
    const clearance = ensureExtensionClearance(room);
    if (getExtensionDeficit(room) <= 0) return {placed: false, reason: 'none needed', clearance};

    let limit = getExtensionPlacementLimit(room);
    let freed = 0;
    if (limit <= 0) {
        freed = freeSiteSlotsForExtensions(room, Math.min(getExtensionDeficit(room), getExtensionBatchMax(room)));
        limit = getExtensionPlacementLimit(room);
    }
    if (limit <= 0) {
        recordExtensionSkip(room, 'no-site-budget', {freed});
        return {
            placed: false,
            reason: 'no site budget',
            siteBudget: roomConstructionSiteBudget(room),
            freed,
            clearance
        };
    }
    if (room.memory.dynamicLayout) {
        const count = placeExtensionsDynamically(room, limit);
        if (count > 0) delete room.memory.plannerExtensionSkip;
        else recordExtensionSkip(room, 'dynamic-failed', {limit, planTiles: getExtensionPositions(room).length});
        return {placed: count > 0, count, method: count ? 'dynamic' : 'dynamic-failed', limit, freed};
    }
    const bunkerSlots = countPlaceableBunkerExtensions(room);
    let count = placeBunkerExtensions(room, limit);
    let method;
    if (count) method = 'bunker';
    if (count < limit && getExtensionDeficit(room) > 0) {
        const fallbackCount = placeExtensionsFallback(room, limit - count);
        if (fallbackCount) {
            count += fallbackCount;
            method = method ? 'bunker+fallback' : 'fallback';
        }
    }
    if (count) {
        delete room.memory.plannerExtensionSkip;
        return {placed: true, count, method, limit, bunkerSlots, freed};
    }
    recordExtensionSkip(room, 'place-failed', {
        limit,
        bunkerPlaceable: bunkerSlots.placeable,
        fallbackCandidates: findExtensionCandidatesNearHub(room).length,
    });
    return {
        placed: false,
        method: 'failed',
        limit,
        bunkerSlots,
        fallbackCandidates: findExtensionCandidatesNearHub(room).length,
        freed,
    };
}

/**
 * Single console call that walks every gate blocking extension placement.
 * Usage: diagnoseExtensionBlockers('E1N1') or diagnoseExtensionBlockers() for all rooms.
 */
/**
 * Place one source-pad extension (link+container present, outside hub ring).
 * @param {Room} room
 * @param {{
 *   placeSite?: (pos: RoomPosition, structureType: string) => number,
 *   canPlace?: (room: Room) => boolean,
 * }} [options]
 *   placeSite / canPlace let planner V2 inject siteBudget.
 * @returns {boolean} true if a site was placed
 */
/** True when another walkable harvest tile remains besides skipPos and the container. */
function hasOtherSourceHarvestTile(room, source, skipPos) {
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = source.pos.x + dx;
            const y = source.pos.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (skipPos && skipPos.x === x && skipPos.y === y) continue;
            const pos = new RoomPosition(x, y, room.name);
            if (pos.checkForWall()) continue;
            if (pos.checkForImpassible(true, true)) continue;
            if (pos.checkForContainer()) continue;
            const site = pos.checkForConstructionSites();
            if (site && site.structureType !== STRUCTURE_ROAD && site.structureType !== STRUCTURE_RAMPART) continue;
            return true;
        }
    }
    return false;
}

function buildSourceExtensions(room, options) {
    const opts = options || {};
    const placeFn = typeof opts.placeSite === 'function'
        ? opts.placeSite
        : tryCreateConstructionSite;
    const canPlaceFn = typeof opts.canPlace === 'function'
        ? opts.canPlace
        : canPlaceConstructionSite;

    const hub = room.hub;
    const excluded = buildLayoutExcluded(room);

    for (const source of room.sources) {
        const container = Game.getObjectById(source.memory.container);
        if (!container) continue;

        const link = source.memory.link ? Game.getObjectById(source.memory.link) : null;
        if (!link) {
            const linkSite = container.pos.findInRange(FIND_CONSTRUCTION_SITES, 1)
                .find(s => s.structureType === STRUCTURE_LINK);
            if (linkSite) continue;
            continue;
        }

        const accessCandidates = [];
        const extensionCandidates = [];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                const x = container.pos.x + dx, y = container.pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const pos = new RoomPosition(x, y, room.name);
                if (pos.isEqualTo(link.pos)) continue;
                if (classifySourceAccessTile(room, pos)) accessCandidates.push(pos);
                if (hub && room.memory && room.memory.dynamicLayout
                    && !isHubRelativeExtensionParity(hub, x, y)) continue;
                if (classifyExtensionTile(room, pos, excluded) !== 'ok') continue;
                if (hub && pos.getRangeTo(hub) <= 5) continue;
                extensionCandidates.push(pos);
            }
        }

        if (hub && accessCandidates.length > 0) {
            const reserved = _.min(accessCandidates, p => p.getRangeTo(hub));
            source.memory.accessReserved = {x: reserved.x, y: reserved.y};
        } else {
            delete source.memory.accessReserved;
        }

        // Shared controller/source link: keep an upgrader stand that is not the
        // hub-access tile. If the only stand is that access tile, leave the
        // harvest ring open so the parked upgrader does not seal the source.
        let upgraderStand = null;
        let standBlocksAccess = false;
        const sharedLink = isControllerNeighborSource(source, room)
            && room.memory.controllerLink && link.id === room.memory.controllerLink;
        if (sharedLink) {
            upgraderStand = pickLinkUpgradeStand(room, link);
            if (upgraderStand) {
                source.memory.upgraderStand = {x: upgraderStand.x, y: upgraderStand.y};
                const reserved = source.memory.accessReserved;
                standBlocksAccess = !!(reserved
                    && upgraderStand.x === reserved.x && upgraderStand.y === reserved.y);
            } else {
                delete source.memory.upgraderStand;
            }
        }

        // Fill the back of the container first so harvest-adjacent roads stay open.
        extensionCandidates.sort((a, b) => {
            const as = a.inRangeTo(source, 1) ? 1 : 0;
            const bs = b.inRangeTo(source, 1) ? 1 : 0;
            if (as !== bs) return as - bs;
            if (hub) return a.getRangeTo(hub) - b.getRangeTo(hub);
            return 0;
        });

        for (const pos of extensionCandidates) {
            if (source.memory.accessReserved
                && pos.x === source.memory.accessReserved.x
                && pos.y === source.memory.accessReserved.y) continue;
            if (upgraderStand && pos.x === upgraderStand.x && pos.y === upgraderStand.y) continue;
            if (standBlocksAccess && pos.inRangeTo(source, 1)) continue;
            // Keep one harvest tile so the owned road net can still reach the source.
            if (pos.inRangeTo(source, 1) && !hasOtherSourceHarvestTile(room, source, pos)) continue;
            if (!canPlaceFn(room)) return false;
            const result = placeFn(pos, STRUCTURE_EXTENSION);
            if (result === OK) {
                invalidateRampartSpots(room, {soft: true});
                return true;
            }
            // Soft budget exhausted (V2 signals via ERR_NOT_OWNER)
            if (result === ERR_NOT_OWNER || result === ERR_FULL) return false;
        }
    }
    return false;
}

function placeExtensionsDynamically(room, maxPlacements = 1) {
    if (getExtensionDeficit(room) <= 0) return 0;
    let positions = getExtensionPositions(room);
    if (!positions.length) {
        // Stale/empty plan — wipe cache and regenerate once this call.
        clearDynamicLayoutMemory(room);
        positions = getExtensionPositions(room);
    }
    let placed = positions.length
        ? placeExtensionsFromCandidates(room, positions, maxPlacements)
        : 0;
    // Dynamic fallback used to wrap around terrain walls. Only use it when the
    // connectivity plan is empty; occupied plan tiles wait for the next batch.
    if (!placed && getExtensionDeficit(room) > 0 && !positions.length) {
        placed = placeExtensionsFallback(room, maxPlacements);
        if (!placed && Game.time % 20 === 0) {
            log.w(`${room.name} dynamic extensions: 0 placed (plan=${positions.length} deficit=${getExtensionDeficit(room)} budget=${roomConstructionSiteBudget(room)})`);
        }
    }
    return placed;
}

function economySiteReserve(room) {
    if (!room || !room.controller) return 0;
    const level = room.controller.level;
    if (level < 2) return 0;
    // Incomplete extension cap is the RCL 2–4 bottleneck. Do not hold a site
    // slot for a container while drones still need every extension tile.
    if (!room.storage && level <= 4 && getExtensionDeficit(room) > 0) return 0;

    let need = 0;
    if (level >= 2 && level < 8) {
        if (!shouldSkipControllerContainer(room)
            && !resolveControllerContainer(room, false) && !hasControllerContainerSite(room)) {
            need++;
        }
    }
    if (level >= 2) {
        const sources = room.sources || [];
        for (let i = 0; i < sources.length; i++) {
            const s = sources[i];
            if (!sourceNeedsHarvestPad(s, room)) continue;
            if (!resolveSourceContainer(s, room, false) && !hasSourceContainerSite(s)) {
                need++;
                // One shared hold is enough to break monopoly; avoid starving
                // extensions for multiple source containers in one tick.
                break;
            }
        }
    }
    // Cap at 1: placeEconomy only sites one container per tick anyway.
    return need > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/**
 * Bunker stamp extension tiles (world coords), unfiltered.
 * @param {Room} room
 * @returns {{x:number,y:number}[]}
 */
function getBunkerExtensionTiles(room) {
    // C4: room.hub is plan-first; getHub fallback.
    const hub = room.hub || (() => {
        try {
            return require('planDoc').getHub(room);
        } catch (e) {
            return room.memory.bunkerHub;
        }
    })();
    if (!hub) return [];
    const entry = bunkerTemplate.find(s => s.structureType === STRUCTURE_EXTENSION);
    if (!entry || !entry.pos) return [];
    const tiles = [];
    for (let i = 0; i < entry.pos.length; i++) {
        const off = entry.pos[i];
        tiles.push({x: hub.x + off.x, y: hub.y + off.y});
    }
    return tiles;
}

/**
 * Live placeable plan tiles for the room mode.
 * Dynamic: connectivity-safe plan from planExtensions.
 * Bunker: stamp tiles that classify as ok, then a swamp-legal fill to 60.
 * @param {Room} room
 * @returns {{
 *   mode: 'dynamic'|'bunker',
 *   extensions: {x:number,y:number}[],
 *   corridors: {x:number,y:number}[],
 *   fallback: {x:number,y:number}[],
 *   deficit: number,
 *   access: *|null
 * }}
 */
function fastfillTileOpen(room, x, y) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    const terrain = Game.map.getRoomTerrain(room.name);
    if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
    try {
        if (geom.fastfillPlannedExtension(room, x, y)) return true;
    } catch (e) { /* optional */
    }
    try {
        const roads = geom.extensionRoadAvoid(room);
        if (roads && roads.has(x + ',' + y)) return false;
    } catch (e) { /* roads optional */
    }
    try {
        if (require('planGeomRamparts').getExitOwnerCorridorKeys(room).has(x + ',' + y)) return false;
    } catch (e) { /* optional during hub search */ }
    return true;
}

function dropLabCollarExtensions(room, tiles) {
    const cache = room && room.memory && room.memory.labClusterCache;
    const labs = (cache && cache.tiles) || [];
    if (!labs.length || !tiles || !tiles.length) return tiles;
    const block = new Set();
    for (let i = 0; i < labs.length; i++) {
        const t = labs[i] | 0;
        const lx = t % 50;
        const ly = (t / 50) | 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                block.add((lx + dx) + ',' + (ly + dy));
            }
        }
    }
    const out = [];
    for (let i = 0; i < tiles.length; i++) {
        if (block.has(tiles[i].x + ',' + tiles[i].y)) continue;
        out.push(tiles[i]);
    }
    return out;
}

/**
 * Planned storage tile for the room's current mode/hub, or null when no
 * hub/stamp is committed yet.
 */
function plannedStoragePos(room) {
    if (!room) return null;
    const hub = room.hub || require('planDoc').getHub(room);
    if (!hub) return null;
    if (getPlanMode(room) === 'fastfill') {
        const core = geomForRoom(room).core || [];
        for (let i = 0; i < core.length; i++) {
            if (core[i].structureType === STRUCTURE_STORAGE) {
                return {x: hub.x + core[i].x, y: hub.y + core[i].y};
            }
        }
        return null;
    }
    const tpl = stampForRoom(room) || [];
    for (let i = 0; i < tpl.length; i++) {
        const entry = tpl[i];
        if (entry && entry.structureType === STRUCTURE_STORAGE && entry.pos && entry.pos.length) {
            return {x: hub.x + entry.pos[0].x, y: hub.y + entry.pos[0].y};
        }
    }
    return null;
}

/**
 * Storage position the hauler walk is measured from. During a staged
 * rebuild this is the planned (new-plan) storage until the on-plan storage
 * is built: measuring from the off-plan storage being replaced strands
 * every new-plan extension tile beyond hop range of the old base, so the
 * extension deficit can never close and storage/terminal/seal/specials
 * (all gated on extensions) never proceed. Before any storage exists the
 * planned tile is likewise the relevant position.
 */
function hopStorageOf(room) {
    if (!room) return null;
    const planned = plannedStoragePos(room);
    if (planned && rebuildActive(room)) {
        if (!room.storage) return planned;
        if (rebuildOnPlan(room, STRUCTURE_STORAGE, room.storage.pos) === false) return planned;
    }
    if (room.storage && room.storage.pos) return {x: room.storage.pos.x, y: room.storage.pos.y};
    return planned;
}

function extensionCapFor(room) {
    if (!room || !room.controller) return 0;
    const table = CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION];
    const level = room.controller.level || 0;
    return table ? (table[level] || 0) : 0;
}

/**
 * The single extension-tile validity predicate used for candidates, for
 * packed-layer commits, and for placement: in-bounds, not terrain wall,
 * no source/controller/mineral clearance violation, and classify ok.
 * A tile with a built extension counts as a plan member when clearance
 * passes (classify reports occupied for built tiles); built tiles are
 * grandfathered here so validation does not churn live capacity, while
 * clearance violations still drop out for removeInvalidExtensions.
 */
function extensionTilePlaceable(room, x, y, excluded, builtKeys) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    const pos = new RoomPosition(x, y, room.name);
    if (getExtensionClearanceViolation(room, pos, excluded)) return false;
    if (builtKeys && builtKeys.has(x + ',' + y)) return true;
    const terrain = Game.map.getRoomTerrain(room.name);
    if ((terrain.get(x, y) & TERRAIN_MASK_WALL) !== 0) return false;
    return classifyExtensionTile(room, pos, excluded) === 'ok';
}

/**
 * Validated extension set: deduped placeable tiles, then the hop guard
 * (measured from hopStorageOf). This is the only set computeExtensionPlan
 * returns, syncExtensionPlanToDoc commits, and placement consumes.
 */
function validatedExtensionTiles(room, tiles, stampKeys) {
    if (!room || !tiles || !tiles.length) return [];
    const excluded = buildLayoutExcluded(room);
    // "Occupied by our own extension" is one notion: a built extension or an
    // own extension site. Both stay plan members (subject to clearance).
    const builtKeys = new Set();
    const exts = room.extensions || [];
    for (let i = 0; i < exts.length; i++) {
        if (exts[i] && exts[i].pos) builtKeys.add(exts[i].pos.x + ',' + exts[i].pos.y);
    }
    const extSites = room.constructionSites || [];
    for (let i = 0; i < extSites.length; i++) {
        const s = extSites[i];
        if (s && s.pos && s.structureType === STRUCTURE_EXTENSION) builtKeys.add(s.pos.x + ',' + s.pos.y);
    }
    const seen = new Set();
    const placeable = [];
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (!t || t.x == null || t.y == null) continue;
        const key = t.x + ',' + t.y;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!extensionTilePlaceable(room, t.x, t.y, excluded, builtKeys)) continue;
        placeable.push({x: t.x, y: t.y});
    }
    return hopGuardTiles(room, placeable, stampKeys);
}

function topUpValidatedExtensions(room, validated, poolTiles, cap) {
    const want = cap || extensionCapFor(room);
    if (!want || !validated || validated.length >= want) return validated || [];
    const seen = new Set(validated.map(t => t.x + ',' + t.y));
    const out = validated.slice();
    for (let i = 0; i < (poolTiles || []).length && out.length < want; i++) {
        const t = poolTiles[i];
        if (!t || t.x == null || t.y == null) continue;
        const key = t.x + ',' + t.y;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({x: t.x, y: t.y});
    }
    return out;
}

function validatedWithTopUp(room, tiles, stampKeys) {
    let validated = validatedExtensionTiles(room, tiles, stampKeys);
    const cap = extensionCapFor(room);
    if (cap && validated.length < cap) {
        validated = topUpValidatedExtensions(room, validated, findFallbackCandidates(room), cap);
    }
    return validated;
}

function fastfillValidatedExtensions(room, filled, stampKeys) {
    let validated = validatedExtensionTiles(room, filled.tiles || filled, stampKeys);
    const cap = extensionCapFor(room);
    if (cap && validated.length < cap) {
        const topped = topUpExtensionTiles(room, validated);
        validated = validatedExtensionTiles(room, topped.tiles || topped, stampKeys);
    }
    return validated;
}

function extensionStampKeys(room) {
    const mode = getPlanMode(room);
    if (mode === 'dynamic') return null;
    const hub = room.hub || require('planDoc').getHub(room);
    if (!hub) return null;
    if (mode === 'fastfill') {
        const rot = require('planTemplates').fastfillRotationOf(room);
        const variant = require('planTemplates').fastfillVariantOf(room);
        const terrain = Game.map.getRoomTerrain(room.name);
        const tiles = fastfillExtensionTiles(hub.x, hub.y, null, rot, terrain, variant) || [];
        const set = new Set();
        for (let i = 0; i < tiles.length; i++) set.add(tiles[i].x + ',' + tiles[i].y);
        return set;
    }
    const tiles = getBunkerExtensionTiles(room);
    if (!tiles.length) return null;
    const set = new Set();
    for (let i = 0; i < tiles.length; i++) set.add(tiles[i].x + ',' + tiles[i].y);
    return set;
}

/**
 * Last hop-12 filter for backfill tiles. Stamp tiles (stampKeys) pass through
 * unchanged; any other tile must pass tileWithinHop (shared with planValidate).
 * With no storage to measure from, the list passes through.
 */
function hopGuardTiles(room, tiles, stampKeys) {
    if (!room || !tiles || !tiles.length) return tiles || [];
    const storage = hopStorageOf(room);
    if (!storage) return tiles;
    const objects = [];
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s && s.pos && s.structureType !== STRUCTURE_ROAD) {
            objects.push({x: s.pos.x, y: s.pos.y, type: s.structureType});
        }
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && s.pos && s.structureType !== STRUCTURE_ROAD) {
            objects.push({x: s.pos.x, y: s.pos.y, type: s.structureType});
        }
    }
    for (let i = 0; i < tiles.length; i++) {
        objects.push({x: tiles[i].x, y: tiles[i].y, type: STRUCTURE_EXTENSION});
    }
    const terrain = Game.map.getRoomTerrain(room.name);
    const dist = hopDistances(terrain, objects, storage);
    const builtKeys = new Set();
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s && s.pos && s.structureType === STRUCTURE_EXTENSION) builtKeys.add(s.pos.x + ',' + s.pos.y);
    }
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && s.pos && s.structureType === STRUCTURE_EXTENSION) builtKeys.add(s.pos.x + ',' + s.pos.y);
    }
    const ownExts = room.extensions || [];
    for (let i = 0; i < ownExts.length; i++) {
        const s = ownExts[i];
        if (s && s.pos) builtKeys.add(s.pos.x + ',' + s.pos.y);
    }
    const out = [];
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (stampKeys && stampKeys.has(t.x + ',' + t.y)) {
            out.push(t);
            continue;
        }
        if (builtKeys.has(t.x + ',' + t.y)) {
            out.push(t);
            continue;
        }
        if (tileWithinHop(dist, t.x, t.y)) out.push(t);
    }
    return out;
}

function computeExtensionPlan(room) {
    const deficit = getExtensionDeficit(room);
    const mode = getPlanMode(room);

    if (mode === 'fastfill') {
        const hub = room.hub || (() => {
            try {
                return require('planDoc').getHub(room);
            } catch (e) {
                return null;
            }
        })();
        const rot = hub ? require('planTemplates').fastfillRotationOf(room) : 0;
        const variant = hub ? require('planTemplates').fastfillVariantOf(room) : 0;
        const terrain = hub ? Game.map.getRoomTerrain(room.name) : null;
        let planned = hub ? fastfillExtensionTiles(hub.x, hub.y, null, rot, terrain, variant) : [];
        // Stamp extras stay even when a lab pack overlaps. Dropping them
        // punched a 1-wide hub-ring hole that followed whichever lab
        // cluster the CPU slice committed.
        const filled = topUpExtensionTiles(room, planned);
        const stamp = new Set();
        for (let i = 0; i < planned.length; i++) stamp.add(planned[i].x + ',' + planned[i].y);
        return {
            mode,
            extensions: fastfillValidatedExtensions(room, filled, stamp),
            corridors: [],
            fallback: [],
            deficit,
            access: null,
            shortfall: filled.shortfall || null,
            added: filled.added || [],
        };
    }

    if (mode === 'dynamic') {
        const extensions = getExtensionPositions(room) || [];
        const corridors = getCorridorPositions(room) || [];
        return {
            mode,
            extensions: validatedWithTopUp(room, extensions.map(p => ({x: p.x, y: p.y})), null),
            corridors: corridors.map(p => ({x: p.x, y: p.y})),
            fallback: [],
            deficit,
            access: {
                ok: room.memory.dynamicAccessOk,
                failed: room.memory.dynamicAccessFailed,
                skipped: room.memory.dynamicAccessSkipped,
            },
            shortfall: null,
            added: [],
        };
    }

    // Bunker keeps its own stamp fill. The seal backfill is fastfill-only so
    // a bunker room does not pay for a second walk.
    const extensions = extensionTilesForBunker(room);
    const bunkerStamp = new Set();
    const bunkerStampTiles = getBunkerExtensionTiles(room);
    for (let i = 0; i < bunkerStampTiles.length; i++) {
        bunkerStamp.add(bunkerStampTiles[i].x + ',' + bunkerStampTiles[i].y);
    }

    // Fallback candidates (near-hub flood) only if stamps exhausted and deficit remains
    let fallback = [];
    if (deficit > 0 && extensions.length === 0) {
        // Lazy require to avoid expanding surface — reuse V1 near-hub flood via try path
        // by reading placeable count and letting placeRoomExtensions' candidates...
        // Instead: use bunker placeable audit + empty fallback filled at act time.
        fallback = [];
    }

    return {
        mode,
        extensions: validatedWithTopUp(room, extensions, bunkerStamp),
        corridors: [],
        fallback,
        deficit,
        access: null,
        bunkerPlaceable: countPlaceableBunkerExtensions(room),
        shortfall: null,
        added: [],
    };
}

/**
 * Write extension plan into room.memory.plan layers (and keep rev in sync).
 * @param {Room} room
 * @param {object} [planResult] from computeExtensionPlan
 */
function retireStaleBackfill(room, result) {
    const extensions = (result && result.extensions) || [];
    const keep = new Set();
    for (let i = 0; i < extensions.length; i++) {
        keep.add(extensions[i].x + ',' + extensions[i].y);
    }
    const prev = (room.memory && room.memory.extensionBackfillKeys) || room._backfillKeys || [];
    const exts = room.extensions || [];
    for (let i = 0; i < exts.length; i++) {
        const ext = exts[i];
        if (!ext || !ext.pos) continue;
        const key = ext.pos.x + ',' + ext.pos.y;
        if (keep.has(key) || prev.indexOf(key) < 0) continue;
        try {
            if (!require('planRoads').mayRemoveBuilt(room, ext, 'backfill')) continue;
            ext.destroy();
        } catch (e) { /* already gone */ }
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (!site || !site.pos || site.structureType !== STRUCTURE_EXTENSION) continue;
        const key = site.pos.x + ',' + site.pos.y;
        if (keep.has(key) || prev.indexOf(key) < 0) continue;
        try { site.remove(); } catch (e) { /* already gone */ }
    }
    const added = result && result.added ? result.added.slice() : [];
    room._backfillKeys = added;
    if (room.memory) room.memory.extensionBackfillKeys = added;
}

function syncExtensionPlanToDoc(room, planResult) {
    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (!plan || !plan.layers) return null;
    const result = planResult || computeExtensionPlan(room);
    const stampKeys = extensionStampKeys(room);
    let validated = validatedExtensionTiles(room, result.extensions || [], stampKeys);
    const cap = extensionCapFor(room);
    if (cap && validated.length < cap) {
        validated = topUpValidatedExtensions(room, validated, findFallbackCandidates(room), cap);
    }
    const committed = Object.assign({}, result, {
        extensions: validated,
        added: getPlanMode(room) === 'fastfill'
            ? validated.filter(t => !(stampKeys && stampKeys.has(t.x + ',' + t.y)))
            : (result.added || []),
    });

    plan.layers.extensions.packed = committed.extensions.length
        ? packTiles(committed.extensions)
        : [];
    plan.layers.extensions.rev = EXTENSION_LAYOUT_VERSION;
    plan.layers.extensions.access = result.access;

    if (result.corridors && result.corridors.length) {
        plan.layers.corridors.packed = packTiles(result.corridors);
        plan.layers.corridors.rev = EXTENSION_LAYOUT_VERSION;
    }

    plan.meta.layoutVersions = plan.meta.layoutVersions || {};
    plan.meta.layoutVersions.extensions = EXTENSION_LAYOUT_VERSION;
    writeExtensionShortfall(room, plan);
    retireStaleBackfill(room, committed);
    plan.meta.lastSyncTick = Game.time;
    return plan;
}

// ---------------------------------------------------------------------------
// Act
// ---------------------------------------------------------------------------

function recordSkip(room, reason, extra) {
    room.memory.plannerExtensionSkip = Object.assign({
        tick: Game.time,
        reason,
        deficit: getExtensionDeficit(room),
        v2: true,
    }, extra || {});

    const plan = getPlan(room);
    if (!plan) return;

    let code = FailureCodes.PLAN_EMPTY;
    if (reason === 'no-site-budget') {
        code = FailureCodes.SITE_BUDGET_ROOM;
    } else if (reason === 'no-spawn-or-site') {
        code = FailureCodes.NO_SPAWN_ANCHOR;
    } else if (reason === 'rcl') {
        code = FailureCodes.RCL_GATE;
    } else if (reason === 'access-failed') {
        code = FailureCodes.ACCESS_FAILED;
    }

    pushFailure(plan, {
        code,
        layer: 'extensions',
        detail: room.memory.plannerExtensionSkip,
        tick: Game.time,
        source: 'planExtensions.placeExtensions',
    });
}

/**
 * Place up to `limit` extensions from candidate tiles via siteBudget.
 * @returns {number} placed count
 */
function placeFromCandidates(room, positions, limit) {
    let placed = 0;
    const shadow = isPlannerShadow(room);
    const excluded = buildLayoutExcluded(room);

    for (let i = 0; i < positions.length; i++) {
        if (placed >= limit || getExtensionDeficit(room) <= 0) break;

        const {x, y} = positions[i];
        const pos = new RoomPosition(x, y, room.name);
        if (!extensionTilePlaceable(room, x, y, excluded, null)) continue;

        const req = siteBudget.request(room, 'extensions', 1);
        if (req.allowed < 1) {
            if (!placed) {
                recordSkip(room, 'no-site-budget', {
                    code: req.code,
                    reservedHigher: req.reservedHigher,
                    rawBudget: req.rawBudget,
                });
            }
            break;
        }

        if (shadow) {
            placed++;
            continue;
        }

        const res = siteBudget.tryPlace(room, 'extensions', pos, STRUCTURE_EXTENSION);
        if (res.ok) {
            placed++;
        } else if (res.code === FailureCodes.SITE_BUDGET_GLOBAL
            || res.code === FailureCodes.SITE_BUDGET_ROOM
            || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER
            || res.result === ERR_FULL
            || res.result === ERR_RCL_NOT_ENOUGH) {
            if (!placed) {
                recordSkip(room, 'no-site-budget', {code: res.code, result: res.result});
            }
            break;
        }
    }

    if (placed && !shadow) {
        try {
            require('planGeomRamparts').invalidateRampartSpots(room, {soft: true});
        } catch (e) { /* optional */
        }
    }
    return placed;
}

/** Walkable tiles kept free of spawn-adjacent extensions so the spawn keeps exits. */
const SPAWN_EXIT_RESERVE = 2;

/**
 * Usable exit tiles next to a spawn: not terrain wall, not occupied by a
 * non-road/non-rampart structure or site. Returns up to SPAWN_EXIT_RESERVE tiles.
 * @param {Room} room
 * @param {RoomPosition} origin spawn position
 * @returns {{x:number,y:number}[]}
 */
function spawnExitTiles(room, origin) {
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = new Set();
    const markBlocked = (list) => {
        const items = list || [];
        for (let i = 0; i < items.length; i++) {
            const o = items[i];
            if (!o || !o.pos) continue;
            if (o.structureType === STRUCTURE_ROAD || o.structureType === STRUCTURE_RAMPART) continue;
            blocked.add(o.pos.x + ',' + o.pos.y);
        }
    };
    markBlocked(room.structures);
    markBlocked(room.constructionSites);

    const exits = [];
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = origin.x + dx;
            const y = origin.y + dy;
            if (x < 2 || x > 47 || y < 2 || y > 47) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (blocked.has(x + ',' + y)) continue;
            exits.push({x, y});
        }
    }
    return exits.slice(0, SPAWN_EXIT_RESERVE);
}

/**
 * Fallback near-hub flood (same idea as planExtensions.findExtensionCandidatesNearHub).
 * Kept local so we do not depend on a non-exported helper.
 * Reserved spawn exits are never returned as extension candidates.
 */
function findSpawnAdjacentExtensionCandidates(room) {
    const spawn = (room.spawns && room.spawns[0])
        || (room.constructionSites || []).find(s => s.structureType === STRUCTURE_SPAWN);
    if (!spawn) return [];
    const origin = spawn.pos;
    const hub = room.hub;
    const dynamic = !!(room.memory && room.memory.dynamicLayout);
    const terrain = Game.map.getRoomTerrain(room.name);
    const extensions = [];
    const visited = new Set([`${origin.x},${origin.y}`]);
    const queue = [{x: origin.x, y: origin.y}];
    const reserved = new Set(spawnExitTiles(room, origin).map(t => t.x + ',' + t.y));
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
    while (queue.length && extensions.length < 20) {
        const cur = queue.shift();
        for (let d = 0; d < dirs.length; d++) {
            const nx = cur.x + dirs[d][0];
            const ny = cur.y + dirs[d][1];
            const key = `${nx},${ny}`;
            if (visited.has(key) || nx < 2 || nx > 47 || ny < 2 || ny > 47) continue;
            visited.add(key);
            if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
            queue.push({x: nx, y: ny});
            const pos = new RoomPosition(nx, ny, room.name);
            if (reserved.has(key)) continue;
            if (pos.getRangeTo(origin) > 6) continue;
            if (dynamic && hub && !isHubRelativeExtensionParity(hub, nx, ny)) continue;
            if (classifyExtensionTile(room, pos) !== 'ok') continue;
            extensions.push({x: nx, y: ny});
        }
    }
    return extensions;
}

function findFallbackCandidates(room) {
    // C4: room.hub is plan-first; getHub fallback.
    const hub = room.hub || (() => {
        try {
            return require('planDoc').getHub(room);
        } catch (e) {
            return room.memory.bunkerHub;
        }
    })();
    if (!hub) return [];
    const dynamic = !!(room.memory && room.memory.dynamicLayout);
    const terrain = Game.map.getRoomTerrain(room.name);
    const extensions = [];
    const visited = new Set([`${hub.x},${hub.y}`]);
    const queue = [{x: hub.x, y: hub.y}];
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];

    while (queue.length && extensions.length < 100) {
        const cur = queue.shift();
        for (let d = 0; d < dirs.length; d++) {
            const nx = cur.x + dirs[d][0];
            const ny = cur.y + dirs[d][1];
            const key = `${nx},${ny}`;
            if (visited.has(key) || nx < 2 || nx > 47 || ny < 2 || ny > 47) continue;
            visited.add(key);
            if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
            queue.push({x: nx, y: ny});
            // Bunker fill is not a checkerboard. Parity here used to leave
            // swamp rooms short of 60 even when open tiles remained.
            if (dynamic && hub && !isHubRelativeExtensionParity(hub, nx, ny)) continue;
            const pos = new RoomPosition(nx, ny, room.name);
            if (classifyExtensionTile(room, pos) !== 'ok') continue;
            extensions.push({x: nx, y: ny});
        }
    }
    return validatedExtensionTiles(room, extensions, null);
}

/**
 * Full extension placement pass for a V2 room.
 * @param {Room} room
 * @param {{max?: number}} [options]
 * @returns {{
 *   placed: number,
 *   method?: string,
 *   limit: number,
 *   deficit: number,
 *   planTiles: number,
 *   freed: number,
 *   shadow?: boolean,
 *   reason?: string,
 *   clearance?: *
 * }}
 */
/**
 * When labs/towers/links land on a checkerboard corridor they can seal access.
 * Destroy 1–2 extensions that reopen a walk, then regen so replacements avoid
 * the new obstacle. Throttled; no-ops when access is already OK.
 * @param {Room} room
 * @returns {{ok: boolean, repaired: number, skipped?: string, tiles?: object[], failed?: string[]}}
 */
function liveAccessFingerprint(room) {
    const exts = room.extensions ? room.extensions.length : 0;
    const sites = room.constructionSites ? room.constructionSites.length : 0;
    const structs = room.structures ? room.structures.length : 0;
    const lab = room.memory && room.memory.labHub
        ? (room.memory.labHub.x + ',' + room.memory.labHub.y) : '';
    return exts + ':' + sites + ':' + structs + ':' + lab;
}

function paveAroundBuiltExtension(room, pos) {
    const terrain = Game.map.getRoomTerrain(room.name);
    let labTiles = null;
    try {
        const cache = room.memory && room.memory.labClusterCache;
        if (cache && cache.tiles) {
            labTiles = {};
            for (let i = 0; i < cache.tiles.length; i++) labTiles[cache.tiles[i]] = 1;
        }
    } catch (e) { /* no cache */ }
    const dirs = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]];
    let open = null;
    for (let i = 0; i < dirs.length; i++) {
        const x = pos.x + dirs[i][0];
        const y = pos.y + dirs[i][1];
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        if (labTiles && labTiles[x + y * 50]) continue;
        const p = new RoomPosition(x, y, room.name);
        const structs = p.lookFor(LOOK_STRUCTURES) || [];
        let blocked = false;
        let road = false;
        for (let s = 0; s < structs.length; s++) {
            const type = structs[s].structureType;
            if (type === STRUCTURE_ROAD) road = true;
            else if (type !== STRUCTURE_RAMPART) blocked = true;
        }
        if (blocked) continue;
        if (road) return;
        if (!open) open = p;
    }
    if (!open) return;
    try {
        if (open.createConstructionSite(STRUCTURE_ROAD) === OK && typeof log !== 'undefined' && log.a) {
            log.a(room.name + ' road ' + open.x + ',' + open.y
                + ' restores access around built extension ' + pos.x + ',' + pos.y, 'PLANNER');
        }
    } catch (e) { /* the extension stays either way */ }
}

function repairDynamicExtensionAccess(room) {
    if (!room || !room.memory || !room.memory.dynamicLayout) {
        return {ok: true, repaired: 0, skipped: 'not-dynamic'};
    }
    if (isPlannerShadow(room)) return {ok: true, repaired: 0, skipped: 'shadow'};
    const last = room.memory.dynamicAccessRepairTick || 0;
    if (last && last + DYNAMIC_ACCESS_REPAIR_INTERVAL > Game.time) {
        return {ok: true, repaired: 0, skipped: 'throttle'};
    }
    const fp = liveAccessFingerprint(room);
    if (room.memory.dynamicAccessFp === fp && last && last + 1500 > Game.time) {
        room.memory.dynamicAccessRepairTick = Game.time;
        return {ok: true, repaired: 0, skipped: 'fp'};
    }
    room.memory.dynamicAccessRepairTick = Game.time;

    const pick = pickDynamicAccessRepair(room);
    if (pick.ok) {
        room.memory.dynamicAccessFp = fp;
        return {ok: true, repaired: 0};
    }
    delete room.memory.dynamicAccessFp;
    if (!pick.tiles || !pick.tiles.length) {
        if (pick.failed && pick.failed.indexOf('lab-stamp-seal') !== -1) {
            const lastLog = room.memory.dynamicAccessLabSealLog || 0;
            if (lastLog + 500 <= Game.time) {
                room.memory.dynamicAccessLabSealLog = Game.time;
                log.a(`${room.name} lab stamp seals room access ${JSON.stringify(pick.failed)}`, 'PLANNER');
            }
        }
        return {ok: false, repaired: 0, failed: pick.failed};
    }

    let repaired = 0;
    for (let i = 0; i < pick.tiles.length; i++) {
        const t = pick.tiles[i];
        const pos = new RoomPosition(t.x, t.y, room.name);
        const structs = pos.lookFor(LOOK_STRUCTURES) || [];
        for (let s = 0; s < structs.length; s++) {
            if (structs[s].structureType !== STRUCTURE_EXTENSION) continue;
            try {
                if (!require('planRoads').mayRemoveBuilt(room, structs[s], 'dynamic-access')) {
                    paveAroundBuiltExtension(room, pos);
                    continue;
                }
                if (structs[s].destroy() === OK) repaired++;
            } catch (e) { /* ignore */
            }
        }
        const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];
        for (let s = 0; s < sites.length; s++) {
            if (sites[s].structureType !== STRUCTURE_EXTENSION) continue;
            try {
                if (sites[s].remove() === OK) repaired++;
            } catch (e) { /* ignore */
            }
        }
    }
    if (repaired) {
        if (room._invalidateStructureCaches) room._invalidateStructureCaches();
        invalidateRoomConstructionSiteCache(room);
        clearDynamicExtensionPlanOnly(room);
        try {
            invalidateRampartSpots(room, {soft: true});
        } catch (e) { /* optional */
        }
        log.a(`${room.name} relocated ${repaired} extension(s) to restore dynamic access`
            + ` (${pick.tiles.map(t => t.x + ',' + t.y).join('; ')})`, 'PLANNER');
    }
    return {
        ok: repaired > 0,
        repaired,
        tiles: pick.tiles,
        failed: pick.failed,
    };
}

function retireOffPlanFastfillExtensions(room) {
    if (!room || !room.memory) return {destroyed: 0};
    if (room.memory.keepLiveLayout) return {destroyed: 0};
    const fastfill = getPlanMode(room) === 'fastfill';
    const rb = rebuildActive(room);
    if (!rb && !(fastfill && room.memory.forceFastfill)) return {destroyed: 0};
    const hub = room.hub;
    if (!hub || hub.x == null) return {destroyed: 0};
    const keep = Object.create(null);
    if (fastfill) {
        const rot = require('planTemplates').fastfillRotationOf(room);
        const variant = require('planTemplates').fastfillVariantOf(room);
        const terrain = Game.map.getRoomTerrain(room.name);
        const tiles = fastfillExtensionTiles(hub.x, hub.y, null, rot, terrain, variant);
        for (let i = 0; i < tiles.length; i++) {
            keep[tiles[i].x + ',' + tiles[i].y] = 1;
        }
    } else {
        // Dynamic/bunker rebuild: the committed extension layer is the plan.
        // Nothing retires until it has been computed.
        const packed = getLayerPacked(room, 'extensions');
        if (!packed || !packed.length) return {destroyed: 0, reason: 'plan-pending'};
        for (let i = 0; i < packed.length; i++) {
            keep[(packed[i] % 50) + ',' + Math.floor(packed[i] / 50)] = 1;
        }
    }
    let destroyed = 0;
    const MAX = 2;
    const exts = room.extensions || [];
    for (let i = 0; i < exts.length && destroyed < MAX; i++) {
        const ext = exts[i];
        if (!ext || !ext.pos) continue;
        if (keep[ext.pos.x + ',' + ext.pos.y]) continue;
        try {
            if (!require('planRoads').mayRemoveBuilt(room, ext, 'fastfill-replace')) continue;
            if (ext.destroy() === OK) destroyed++;
        } catch (e) { /* ignore */ }
    }
    if (destroyed && room._invalidateStructureCaches) room._invalidateStructureCaches();
    return {destroyed};
}

function placeExtensions(room, options) {
    const opts = options || {};

    if (!room.controller || room.controller.level < 2) {
        return {placed: 0, limit: 0, deficit: 0, planTiles: 0, freed: 0, reason: 'rcl'};
    }

    if (!hasSpawnOrSpawnSite(room)) {
        recordSkip(room, 'no-spawn-or-site');
        return {
            placed: 0,
            limit: 0,
            deficit: getExtensionDeficit(room),
            planTiles: 0,
            freed: 0,
            reason: 'no-spawn-or-site'
        };
    }

    const shadow = isPlannerShadow(room);
    const convertRetire = (!shadow && room.memory && (room.memory.forceFastfill || rebuildActive(room)))
        ? retireOffPlanFastfillExtensions(room)
        : undefined;
    // Clearance can destroy wrong-type sites/structures — skip in shadow.
    const clearance = shadow ? {skipped: 'shadow'} : ensureExtensionClearance(room);
    const accessRepair = (!shadow && room.memory.dynamicLayout)
        ? repairDynamicExtensionAccess(room)
        : undefined;
    const deficit = getExtensionDeficit(room);
    if (deficit <= 0) {
        delete room.memory.plannerExtensionSkip;
        const plan = computeExtensionPlan(room);
        syncExtensionPlanToDoc(room, plan);
        return {
            placed: 0,
            limit: 0,
            deficit: 0,
            planTiles: plan.extensions.length,
            freed: 0,
            reason: 'none-needed',
            clearance,
            accessRepair,
            convertRetire,
            shadow: shadow || undefined,
        };
    }

    // Soft reserve already done by orchestrator; request still enforces it.
    // Hold one slot for containers until storage exists (see economySiteReserve).
    const ecoReserve = economySiteReserve(room);
    const extAvailable = Math.max(0, siteBudget.available(room, 'extensions') - ecoReserve);
    let limit = Math.min(
        deficit,
        getExtensionBatchMax(room),
        extAvailable,
        opts.max != null ? opts.max : Infinity
    );

    let freed = 0;
    if (limit <= 0 && !shadow) {
        const want = Math.min(deficit, getExtensionBatchMax(room));
        freed = freeSiteSlotsForExtensions(room, want);
        const availAfter = Math.max(0, siteBudget.available(room, 'extensions') - ecoReserve);
        limit = Math.min(
            deficit,
            getExtensionBatchMax(room),
            availAfter,
            opts.max != null ? opts.max : Infinity
        );
        if (limit <= 0) {
            recordSkip(room, 'no-site-budget', {freed});
            return {
                placed: 0,
                limit: 0,
                deficit,
                planTiles: 0,
                freed,
                reason: 'no-site-budget',
                clearance,
                shadow: shadow || undefined,
            };
        }
    } else if (limit <= 0 && shadow) {
        // Shadow: do not free sites; still compute plan for diagnostics.
        recordSkip(room, 'no-site-budget', {shadow: true});
        const plan = computeExtensionPlan(room);
        syncExtensionPlanToDoc(room, plan);
        return {
            placed: 0,
            limit: 0,
            deficit,
            planTiles: plan.extensions.length,
            freed: 0,
            reason: 'no-site-budget',
            clearance,
            shadow: true,
        };
    }

    const plan = computeExtensionPlan(room);
    syncExtensionPlanToDoc(room, plan);

    let placed = 0;
    let method;

    if (plan.mode === 'fastfill') {
        placed = placeFromCandidates(room, plan.extensions, limit);
        method = placed ? 'fastfill' : undefined;
    } else if (plan.mode === 'dynamic') {
        placed = placeFromCandidates(room, plan.extensions, limit);
        method = placed ? 'dynamic' : undefined;
        // Only flood when the connectivity plan is empty. Occupied plan tiles
        // wait for the next batch — an unguarded flood sits on corridor chokes.
        if (!placed && deficit > 0 && !plan.extensions.length
            && !(accessRepair && accessRepair.repaired)) {
            const fallback = findFallbackCandidates(room);
            placed = placeFromCandidates(room, fallback, limit);
            if (placed) method = 'dynamic-fallback';
        }
    } else {
        placed = placeFromCandidates(room, plan.extensions, limit);
        method = placed ? 'bunker' : undefined;
        if (placed < limit && getExtensionDeficit(room) > 0) {
            const fallback = findFallbackCandidates(room);
            const more = placeFromCandidates(room, fallback, limit - placed);
            if (more) {
                placed += more;
                method = method ? 'bunker+fallback' : 'fallback';
            }
        }
    }

    if (!placed && deficit > 0 && placed < limit && plan.mode !== 'fastfill') {
        if (!(plan.mode === 'dynamic' && plan.extensions.length)) {
            const spawnFallback = findSpawnAdjacentExtensionCandidates(room);
            const more = placeFromCandidates(room, spawnFallback, limit);
            if (more) {
                placed += more;
                method = 'spawn-adjacent';
            }
        }
    }

    // Source-pad extensions (link+container) — budgeted; V1 used raw planUtils from layout/core.
    let sourcePlaced = 0;
    if (getExtensionDeficit(room) > 0 && placed < limit) {
        const src = placeSourceExtensions(room, {max: Math.min(1, limit - placed)});
        sourcePlaced = src.placed || 0;
        if (sourcePlaced) {
            placed += sourcePlaced;
            method = method ? method + '+source' : 'source';
        }
    }

    if (placed > 0) {
        delete room.memory.plannerExtensionSkip;
        room.memory.plannerExtensionLast = {
            tick: Game.time,
            placed,
            limit,
            deficit,
            method,
            sourcePlaced: sourcePlaced || undefined,
            v2: true,
            shadow: shadow || undefined,
        };
    } else {
        recordSkip(room, 'place-failed', {
            limit,
            planTiles: plan.extensions.length,
            mode: plan.mode,
            access: plan.access,
            bunkerPlaceable: plan.bunkerPlaceable,
        });
        // Diagnostic: the capacity bootstrap (first 5 extensions) placed nothing.
        if ((room.energyCapacityAvailable || 0) < 550 && Game.time % 10 === 0
            && typeof log !== 'undefined' && log.w) {
            log.w(`${room.name} capacity bootstrap: 0 extensions placed `
                + `(limit=${limit} plan=${plan.extensions.length} mode=${plan.mode} `
                + `deficit=${deficit} avail=${extAvailable})`, 'PLANNER');
        }
    }

    publishExtensionShortfall(room);
    return {
        placed,
        method,
        limit,
        deficit,
        planTiles: plan.extensions.length,
        freed,
        sourcePlaced,
        shadow: shadow || undefined,
        reason: placed ? undefined : 'place-failed',
        clearance,
        accessRepair,
    };
}

function extensionPlaceCount(room) {
    let n = (room.extensions || []).length;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i] && sites[i].structureType === STRUCTURE_EXTENSION) n++;
    }
    return n;
}

function writeExtensionShortfall(room, plan) {
    const doc = plan || getPlan(room);
    if (!doc) return;
    doc.meta = doc.meta || {};
    // Want follows the RCL extension cap, so a room at its cap reports no shortfall.
    const want = room.controller
        ? (CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][room.controller.level] || 0)
        : 0;
    const have = extensionPlaceCount(room);
    const prev = doc.meta.extensionBackfillShort;
    if (have >= want) {
        if (prev) delete doc.meta.extensionBackfillShort;
        return;
    }
    if (prev && prev.have === have && prev.want === want) return;
    doc.meta.extensionBackfillShort = {have, want};
}

function publishExtensionShortfall(room) {
    writeExtensionShortfall(room, getPlan(room));
}

/**
 * Place source-adjacent extensions via siteBudget (parity with planExtensions.buildSourceExtensions).
 * @param {Room} room
 * @param {{max?: number}} [options]
 * @returns {{placed: number, shadow?: boolean, reason?: string}}
 */
function placeSourceExtensions(room, options) {
    const opts = options || {};
    const max = opts.max != null ? opts.max : 1;
    if (max <= 0) return {placed: 0, reason: 'max-zero'};
    if (!room.controller || room.controller.level < 2) {
        return {placed: 0, reason: 'rcl'};
    }
    if (getExtensionDeficit(room) <= 0) {
        return {placed: 0, reason: 'none-needed'};
    }

    const shadow = isPlannerShadow(room);
    let placed = 0;

    for (let n = 0; n < max; n++) {
        if (getExtensionDeficit(room) <= 0) break;

        const ok = buildSourceExtensions(room, {
            canPlace: (r) => siteBudget.available(r, 'extensions') > 0
                || isPlannerShadow(r),
            placeSite: (pos, structureType) => {
                if (structureType !== STRUCTURE_EXTENSION) {
                    return require('planUtils').tryCreateConstructionSite(pos, structureType);
                }
                if (shadow) return OK;
                const res = siteBudget.tryPlace(room, 'extensions', pos, STRUCTURE_EXTENSION);
                if (res.ok) return OK;
                if (res.code === FailureCodes.SITE_BUDGET_GLOBAL
                    || res.code === FailureCodes.SITE_BUDGET_ROOM
                    || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
                    const plan = getPlan(room);
                    if (plan && res.code) {
                        pushFailure(plan, {
                            code: res.code,
                            layer: 'extensions',
                            detail: {x: pos.x, y: pos.y, kind: 'source-pad'},
                            tick: Game.time,
                            source: 'planExtensions.placeSourceExtensions',
                        });
                    }
                    return ERR_NOT_OWNER;
                }
                return res.result != null ? res.result : ERR_FULL;
            },
        });

        if (ok) {
            placed++;
            if (shadow) break; // one shadow attempt is enough for diagnostics
        } else {
            break;
        }
    }

    return {placed, shadow: shadow || undefined};
}

/**
 * Diagnostics for console.
 * @param {Room} room
 */
function inspectExtensions(room) {
    const plan = computeExtensionPlan(room);
    const doc = getPlan(room);
    return {
        room: room.name,
        mode: plan.mode,
        deficit: plan.deficit,
        planTiles: plan.extensions.length,
        corridorTiles: plan.corridors.length,
        sample: plan.extensions.slice(0, 8).map(p => `${p.x},${p.y}`),
        access: plan.access,
        bunkerPlaceable: plan.bunkerPlaceable,
        batchMax: getExtensionBatchMax(room),
        availableBudget: siteBudget.available(room, 'extensions'),
        hasSpawnOrSite: hasSpawnOrSpawnSite(room),
        lastSkip: room.memory.plannerExtensionSkip || null,
        lastPlace: room.memory.plannerExtensionLast || null,
        accessRepairTick: room.memory.dynamicAccessRepairTick || undefined,
        liveAccess: room.memory.dynamicLayout ? pickDynamicAccessRepair(room) : undefined,
        docLayer: doc && doc.layers && doc.layers.extensions
            ? {
                tiles: doc.layers.extensions.packed ? doc.layers.extensions.packed.length : 0,
                rev: doc.layers.extensions.rev
            }
            : null,
        layoutVersion: EXTENSION_LAYOUT_VERSION,
    };
}

module.exports = Object.assign({}, geom, {
    computeExtensionPlan,
    syncExtensionPlanToDoc,
    getBunkerExtensionTiles,
    placeExtensions,
    placeSourceExtensions,
    placeFromCandidates,
    inspectExtensions,
    repairDynamicExtensionAccess,
    buildSourceExtensions,
    placeExtensionsDynamically,
    placeBunkerExtensions,
    placeExtensionsFallback,
    placeRoomExtensions,
    tryPlaceRoomExtensions,
    removeInvalidExtensions,
    ensureExtensionClearance,
    ensureDynamicSpecialStructures,
    freeSiteSlotsForExtensions,
    retireOffPlanFastfillExtensions,
    spawnExitTiles,
    findSpawnAdjacentExtensionCandidates,
});
