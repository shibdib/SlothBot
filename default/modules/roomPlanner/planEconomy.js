/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Planner V2 economy aux layer (PR8): sources, controller, links, labs, mineral.
 *
 * Economy placement (A4: V1 planSources/planLinks/planStructures removed).
 * Placement goes through planSiteBudget (layers: sources, controller, links,
 * labs, mineral).
 *
 * Chunk 5 parity notes (intentional V2 deltas vs V1):
 *   - All act paths use siteBudget (shadow-safe; soft priority).
 *   - Remote exit links only at RCL8 (V1 comment said RCL8; code had no gate).
 *   - RCL8 spends the 6-link cap: hub, one per source (up to 2), controller,
 *     then mineral and/or the shortest-haul exit-side / remote-intake tiles.
 *   - Second source link only at RCL7+ (matches V1 comment; V1 relied on link cap).
 *   - Controller-within-5-of-hub used to skip the dedicated controller link
 *     (V1 stalled later links; V2 stopped stalling but still skipped placement).
 *     The hub receiver is never bound as controllerLink, and upgrade range is 3,
 *     so a controller 4–5 from the hub cannot dual-use the bunker link. Always
 *     place a dedicated controller link when a slot exists.
 *   - In-progress higher-priority link site stops lower steps same tick (V1 return true).
 *   - Source within 2 of controller: one shared link (harvest dump + upgrade);
 *     controller container keeps off the shared-link tile.
 *   - Stray / duplicate links (wrong tile, extra per source/controller, dead
 *     remote-exit, ring fallback while stamp tile is free) are destroyed one
 *     per tick so the cap can be spent on hub / source / controller.
 *   - Source/controller/remote links prefer tiles off the owned road net.
 *     Links are obstacles; landing on a live or packed road punches a hole.
 *     Last-resort on-road placement drops the road fingerprint so GLOBAL_ROADS
 *     replans a bypass next tick.
 */

const {
    labTemplate,
    hubLinkOffset,
    coreTemplate,
    reservedHubTileKeys,
    fastfillBatteryPos,
} = require('planTemplates');
const {
    findBestContainerPos,
    preferredSourceContainerPos,
    isControllerContainerPos,
    resolveControllerContainer,
    hasControllerContainerSite,
    controllerContainersAdjacent,
    resolveSourceContainer,
    hasSourceContainerSite,
    isControllerLinkPos,
    isControllerAreaLink,
    CONTROLLER_LINK_MAX_RANGE,
    isControllerNeighborSource,
    getControllerNeighborSource,
    hasSharedSourceControllerLink,
    isSharedLinkReserveTile,
    shouldSkipControllerContainer,
    isPlannedConstructionSite,
    alreadyFreedSiteSlots,
    markFreedSiteSlots,
    invalidateRoomConstructionSiteCache,
    creditRemovedConstructionSites,
    setRoadsBuiltFlag,
} = require('planUtils');
const {invalidateRampartSpots} = require('planGeomRamparts');

const {ensurePlan, getPlan, pushFailure, FailureCodes, packTiles} = require('planDoc');
const siteBudget = require('planSiteBudget');
const {isPlannerShadow} = require('planFlag');

const MAX_SITES_PER_SUBPHASE = 1;

/** Failed lab/extractor reclaim: do not fight the road/rampart re-queue every tick. */
const LAB_RECLAIM_FAIL_COOLDOWN = 50;
const LAB_RECLAIM_LOG_COOLDOWN = 100;
const labReclaimFailUntil = Object.create(null);
const labReclaimLogTick = Object.create(null);

function labReclaimBlocked(room) {
    const until = room && labReclaimFailUntil[room.name];
    return until && Game.time < until;
}

function noteLabReclaimFailed(room) {
    if (room) labReclaimFailUntil[room.name] = Game.time + LAB_RECLAIM_FAIL_COOLDOWN;
}

function logLabReclaim(room, freed) {
    const last = labReclaimLogTick[room.name] || 0;
    if (Game.time - last < LAB_RECLAIM_LOG_COOLDOWN) return;
    labReclaimLogTick[room.name] = Game.time;
    if (typeof log !== 'undefined' && log.a) {
        log.a(`${room.name} removed ${freed} site(s) to free slots for labs/extractor`, 'PLANNER');
    }
}

/**
 * Drop idle low-priority sites so a source/controller container can place.
 * Mirrors freeSiteSlotsForExtensions but never touches layout stamps
 * (spawn/tower/extension/storage/terminal) or other container/link sites.
 * @param {Room} room
 * @param {number} want
 * @returns {number} sites removed
 */
function freeSiteSlotsForContainers(room, want) {
    if (want <= 0 || isPlannerShadow(room)) return 0;
    if (siteBudget.canPlaceConstructionSite(room)) return 0;
    if (alreadyFreedSiteSlots(room)) return 0;

    let freed = 0;
    const removeSites = (sites) => {
        for (let i = 0; i < sites.length; i++) {
            if (freed >= want) break;
            const site = sites[i];
            try {
                if (site.remove() === OK) freed++;
            } catch (e) { /* ignore */
            }
        }
    };

    const sites = room.constructionSites || [];
    const keep = (s) => isPlannedConstructionSite(room, s);
    // Stray idle roads / barriers only — planned tiles re-queue and starve the cap.
    const preferIdle = [STRUCTURE_ROAD, STRUCTURE_WALL, STRUCTURE_RAMPART];
    for (let t = 0; t < preferIdle.length; t++) {
        if (freed >= want) break;
        const type = preferIdle[t];
        removeSites(sites.filter(s => s.structureType === type && !s.progress && !keep(s)));
    }
    if (freed < want) {
        const barriers = sites
            .filter(s =>
                (s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART)
                && s.progress > 0
                && s.progress < Math.max(1, (s.progressTotal || 1) * 0.25)
                && !keep(s))
            .sort((a, b) => a.progress - b.progress);
        removeSites(barriers);
    }

    if (freed) {
        markFreedSiteSlots(room);
        invalidateRoomConstructionSiteCache(room);
        if (room._invalidateStructureCaches) room._invalidateStructureCaches();
        if (typeof log !== 'undefined' && log.a) {
            log.a(`${room.name} removed ${freed} site(s) to free slots for containers`, 'PLANNER');
        }
    }
    return freed;
}

/**
 * Labs/extractors lose to a full road/rampart queue: priority only covers
 * same-tick reserves, not sites already sitting in the room cap (5 on shardX).
 * Drop idle (then low-progress) roads/barriers, including planned ones —
 * they re-queue after the lab/extractor site is down.
 * @param {Room} room
 * @param {number} want
 * @param {RoomPosition} [avoidPos] do not remove a site on the tile we will place
 * @returns {number} sites removed
 */
function freeSiteSlotsForLabs(room, want, avoidPos) {
    if (want <= 0 || isPlannerShadow(room)) return 0;
    if (labReclaimBlocked(room)) return 0;
    if (siteBudget.canPlaceConstructionSite(room)) return 0;
    if (alreadyFreedSiteSlots(room)) return 0;

    const destKey = avoidPos ? avoidPos.x + ',' + avoidPos.y : null;
    const isDest = (s) => destKey && s.pos && (s.pos.x + ',' + s.pos.y) === destKey;

    let freed = 0;
    const removeSites = (list) => {
        for (let i = 0; i < list.length; i++) {
            if (freed >= want) break;
            const site = list[i];
            if (isDest(site)) continue;
            try {
                if (site.remove() === OK) freed++;
            } catch (e) { /* ignore */
            }
        }
    };

    const sites = room.constructionSites || [];
    const reclaim = [STRUCTURE_ROAD, STRUCTURE_WALL, STRUCTURE_RAMPART];
    // Strays first — planned tiles re-queue next tick and thrash the cap.
    for (let planned = 0; planned <= 1 && freed < want; planned++) {
        for (let t = 0; t < reclaim.length && freed < want; t++) {
            const type = reclaim[t];
            removeSites(sites.filter(s =>
                s.structureType === type && !s.progress && !isDest(s)
                && (planned || !isPlannedConstructionSite(room, s))));
        }
    }
    if (freed < want) {
        const low = sites
            .filter(s =>
                (s.structureType === STRUCTURE_ROAD
                    || s.structureType === STRUCTURE_WALL
                    || s.structureType === STRUCTURE_RAMPART)
                && s.progress > 0
                && s.progress < Math.max(1, (s.progressTotal || 1) * 0.25)
                && !isDest(s))
            .sort((a, b) => a.progress - b.progress);
        removeSites(low);
    }
    // Dynamic RCL6: 5 extension sites fill the cap; labs never land without this.
    if (freed < want) {
        const ext = sites
            .filter(s => s.structureType === STRUCTURE_EXTENSION && !isDest(s))
            .sort((a, b) => (a.progress || 0) - (b.progress || 0));
        removeSites(ext);
    }

    if (freed) {
        markFreedSiteSlots(room);
        creditRemovedConstructionSites(room, freed);
        if (room._invalidateStructureCaches) room._invalidateStructureCaches();
        logLabReclaim(room, freed);
    }
    return freed;
}

function tryPlace(room, layer, pos, structureType) {
    if (isPlannerShadow(room)) {
        return {ok: true, shadow: true, result: OK};
    }
    let req = siteBudget.request(room, layer, 1);
    let freed = 0;
    if (req.allowed < 1) {
        // One reclaim pass — layout must not starve economy / labs.
        // Roads are also evicted inside siteBudget.tryPlace (lowest site type).
        if (layer === 'controller' || layer === 'sources') {
            freed = freeSiteSlotsForContainers(room, 1);
        } else if (layer === 'labs' || layer === 'mineral') {
            freed = freeSiteSlotsForLabs(room, 1, pos);
        }
        if (freed > 0) {
            req = siteBudget.request(room, layer, 1);
        }
    }
    // Cooldown: do not let siteBudget.tryPlace silently delete another road
    // every tick while the lab/extractor still cannot land.
    if (req.allowed < 1 && !freed
        && (layer === 'labs' || layer === 'mineral')
        && labReclaimBlocked(room)) {
        return {
            ok: false,
            code: req.code || FailureCodes.SITE_BUDGET_ROOM,
            result: ERR_FULL,
        };
    }
    const res = siteBudget.tryPlace(room, layer, pos, structureType);
    if (freed > 0 && !res.ok && (layer === 'labs' || layer === 'mineral')) {
        noteLabReclaimFailed(room);
    }
    if (res.ok) return res;
    const plan = getPlan(room);
    if (plan && res.code) {
        pushFailure(plan, {
            code: res.code,
            layer,
            detail: {structureType, x: pos.x, y: pos.y},
            tick: Game.time,
            source: 'planEconomy',
        });
    }
    return {ok: false, code: res.code || FailureCodes.SITE_BUDGET_ROOM, result: res.result || ERR_FULL};
}

function noteLayerTile(room, layerName, pos) {
    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (!plan || !plan.layers || !plan.layers[layerName]) return;
    const layer = plan.layers[layerName];
    const packed = layer.packed && layer.packed.length ? layer.packed.slice() : [];
    const key = pos.x + pos.y * 50;
    if (packed.indexOf(key) === -1) packed.push(key);
    layer.packed = packed;
    layer.rev = (layer.rev || 0) + 1;
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

function placeSourceContainers(room) {
    // Site at RCL2 after extensions. Drones skip these pads until RCL3 so
    // harvest overflow still feeds the controller.
    if (!room.controller || room.controller.level < 2) {
        return {placed: 0, reason: 'rcl'};
    }
    // Auxiliary placeEconomy still runs while deferEconomyForExtensions is on.
    // Do not occupy a room slot with a source pad until this RCL's extensions
    // are sited — that is the RCL2–4 bottleneck.
    if (!room.storage && room.controller.level <= 4) {
        let extDeficit = 0;
        try {
            extDeficit = require('planGeomExtensions').getExtensionDeficit(room);
        } catch (e) {
            extDeficit = 0;
        }
        if (extDeficit > 0) return {placed: 0, reason: 'extensions'};
    }
    let placed = 0;
    const details = [];
    const sources = room.sources || [];

    for (let i = 0; i < sources.length; i++) {
        if (placed >= MAX_SITES_PER_SUBPHASE) break;
        const source = sources[i];
        const existing = resolveSourceContainer(source, room, true);
        if (existing) {
            // V1 always wrote distanceToHub when missing (assumes hub). Guard hub.
            if (!source.memory.distanceToHub && room.hub) {
                source.memory.distanceToHub = pathLengthToHub(source.pos, room.hub);
            }
            details.push({source: source.id, status: 'have'});
            continue;
        }
        // V1: site present → skip this source, try next (does not place another).
        // With MAX_SITES=1 and return-after-place, same: do not place a second site.
        if (hasSourceContainerSite(source)) {
            details.push({source: source.id, status: 'site', busy: true});
            // Stop: V1 would have returned false from this source and tried next
            // only if no site; if all have sites, nothing places. If one has site
            // and another needs place, V1 continues the loop — allow continue.
            continue;
        }
        const containerSite = preferredSourceContainerPos(source) || findBestContainerPos(source);
        if (!containerSite) {
            details.push({source: source.id, status: 'no-pos'});
            continue;
        }
        const existingSite = containerSite.checkForConstructionSites && containerSite.checkForConstructionSites();
        if (existingSite) {
            if (existingSite.structureType === STRUCTURE_CONTAINER) {
                details.push({source: source.id, status: 'site', busy: true});
                continue;
            }
            if (existingSite.structureType === STRUCTURE_ROAD && !isPlannerShadow(room)) {
                try {
                    existingSite.remove();
                } catch (e) { /* ignore */
                }
            } else {
                details.push({source: source.id, status: 'no-pos'});
                continue;
            }
        }
        const res = tryPlace(room, 'sources', containerSite, STRUCTURE_CONTAINER);
        if (res.ok) {
            placed++;
            noteLayerTile(room, 'sources', containerSite);
            details.push({
                source: source.id,
                status: res.shadow ? 'shadow' : 'placed',
                x: containerSite.x,
                y: containerSite.y
            });
            // V1 returns after first successful place
            break;
        }
        details.push({source: source.id, status: 'fail', code: res.code});
        break;
    }
    return {placed, details};
}

// ---------------------------------------------------------------------------
// Controller container
// ---------------------------------------------------------------------------

/**
 * Candidate tiles for a controller container.
 * Intentionally ignores creeps and soft blockers — roads/extensions are reclaimed
 * at pick time. Old logic used checkForImpassible() which excluded any tile with an
 * upgrader or road-adjacent path site, so containers never placed while roads built.
 * @param {Room} room
 * @returns {RoomPosition[]}
 */
function getControllerPlacementPositions(room) {
    const possibles = [];
    const seen = new Set();
    const add = (x, y) => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        const key = x + ',' + y;
        if (seen.has(key)) return;
        const pos = new RoomPosition(x, y, room.name);
        if (!isControllerContainerPos(pos, room)) return;
        if (pos.checkForWall && pos.checkForWall()) return;
        seen.add(key);
        possibles.push(pos);
    };

    const link = Game.getObjectById(room.memory.controllerLink);
    if (link) {
        for (let xOff = -1; xOff <= 1; xOff++) {
            for (let yOff = -1; yOff <= 1; yOff++) {
                if (!xOff && !yOff) continue;
                add(link.pos.x + xOff, link.pos.y + yOff);
            }
        }
    }
    if (!possibles.length && room.controller) {
        for (let xOff = -2; xOff <= 2; xOff++) {
            for (let yOff = -2; yOff <= 2; yOff++) {
                if (!xOff && !yOff) continue;
                add(room.controller.pos.x + xOff, room.controller.pos.y + yOff);
            }
        }
    }
    return possibles;
}

/**
 * Walk length to hub, once per tile per tick. Sorting used to call findPathTo
 * on every compare (~n log n pathfinds) and billed 150 CPU as planner:economy.
 */
function pathLengthToHub(pos, hub) {
    if (!pos || !hub) return 0;
    const room = Game.rooms[pos.roomName];
    if (room) {
        if (room._hubPathTick !== Game.time) {
            room._hubPathTick = Game.time;
            room._hubPathLen = Object.create(null);
        }
        const key = pos.x + '_' + pos.y;
        if (room._hubPathLen[key] !== undefined) return room._hubPathLen[key];
        let len;
        try {
            const path = pos.findPathTo(hub, {ignoreCreeps: true, maxRooms: 1});
            len = path && path.length ? path.length : pos.getRangeTo(hub);
        } catch (e) {
            len = pos.getRangeTo(hub);
        }
        room._hubPathLen[key] = len;
        return len;
    }
    try {
        const path = pos.findPathTo(hub, {ignoreCreeps: true, maxRooms: 1});
        return path && path.length ? path.length : pos.getRangeTo(hub);
    } catch (e) {
        return pos.getRangeTo(hub);
    }
}

/**
 * Sort candidates: closer to hub first (path length), prefer range-1 to controller.
 * @param {Room} room
 * @param {RoomPosition[]} positions
 * @returns {RoomPosition[]}
 */
function sortControllerContainerPositions(room, positions) {
    const hub = room.hub;
    const controller = room.controller;
    const scored = [];
    for (let i = 0; i < positions.length; i++) {
        const p = positions[i];
        scored.push({
            p,
            rc: controller ? p.getRangeTo(controller) : 0,
            ph: hub ? pathLengthToHub(p, hub) : 0,
        });
    }
    scored.sort((a, b) => (a.rc - b.rc) || (a.ph - b.ph));
    const out = [];
    for (let i = 0; i < scored.length; i++) out.push(scored[i].p);
    return out;
}

/**
 * Classify a tile for controller-container placement.
 * @returns {{
 *   status: 'ready'|'have'|'hard'|'soft',
 *   freeRoadSite?: boolean,
 *   freeExtension?: boolean,
 *   freeRoad?: boolean,
 *   hardType?: string
 * }}
 */
function classifyControllerContainerTile(pos) {
    const structures = pos.lookFor(LOOK_STRUCTURES) || [];
    const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];

    for (let i = 0; i < structures.length; i++) {
        const t = structures[i].structureType;
        if (t === STRUCTURE_CONTAINER) return {status: 'have'};
        if (t === STRUCTURE_RAMPART) continue;
        if (t === STRUCTURE_ROAD) continue; // soft — prefer other tiles first
        if (t === STRUCTURE_EXTENSION) continue; // soft — reclaim
        return {status: 'hard', hardType: t};
    }
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t === STRUCTURE_CONTAINER) return {status: 'have'};
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_EXTENSION) continue;
        return {status: 'hard', hardType: 'site:' + t};
    }

    const hasRoadSite = sites.some(s => s.structureType === STRUCTURE_ROAD);
    const hasExtSite = sites.some(s => s.structureType === STRUCTURE_EXTENSION);
    const hasRoad = structures.some(s => s.structureType === STRUCTURE_ROAD);
    const hasExt = structures.some(s => s.structureType === STRUCTURE_EXTENSION);

    if (!hasRoadSite && !hasExtSite && !hasRoad && !hasExt) {
        return {status: 'ready'};
    }
    return {
        status: 'soft',
        freeRoadSite: hasRoadSite,
        freeExtension: hasExt || hasExtSite,
        freeRoad: hasRoad,
    };
}

/**
 * Clear reclaimable blockers so a container site can be created.
 * @param {Room} room
 * @param {RoomPosition} pos
 * @param {{allowDestroyRoad?: boolean}} opts
 * @returns {{ok: boolean, already?: boolean, destroyed?: number, removedSites?: number}}
 */
function freeTileForControllerContainer(room, pos, opts) {
    const allowDestroyRoad = !!(opts && opts.allowDestroyRoad);
    let destroyed = 0;
    let removedSites = 0;

    const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (site.structureType === STRUCTURE_CONTAINER) {
            return {ok: true, already: true, destroyed, removedSites};
        }
        if (site.structureType === STRUCTURE_ROAD
            || site.structureType === STRUCTURE_EXTENSION
            || site.structureType === STRUCTURE_RAMPART) {
            if (!isPlannerShadow(room)) {
                try {
                    if (site.remove() === OK) removedSites++;
                } catch (e) { /* ignore */
                }
            }
            continue;
        }
        return {ok: false, destroyed, removedSites};
    }

    const structures = pos.lookFor(LOOK_STRUCTURES) || [];
    for (let i = 0; i < structures.length; i++) {
        const s = structures[i];
        if (s.structureType === STRUCTURE_CONTAINER) {
            return {ok: true, already: true, destroyed, removedSites};
        }
        if (s.structureType === STRUCTURE_RAMPART) continue;
        if (s.structureType === STRUCTURE_EXTENSION) {
            if (!isPlannerShadow(room)) {
                try {
                    if (!require('planRoads').mayRemoveBuilt(room, s, 'container-pad')) {
                        return {ok: false, destroyed, removedSites};
                    }
                    if (s.destroy() === OK) destroyed++;
                } catch (e) {
                    return {ok: false, destroyed, removedSites};
                }
            }
            continue;
        }
        if (s.structureType === STRUCTURE_ROAD) {
            if (!allowDestroyRoad) return {ok: false, destroyed, removedSites, needRoadDestroy: true};
            if (!isPlannerShadow(room)) {
                try {
                    if (!require('planRoads').mayRemoveBuilt(room, s, 'container-pad')) {
                        return {ok: false, destroyed, removedSites};
                    }
                    if (s.destroy() === OK) destroyed++;
                } catch (e) {
                    return {ok: false, destroyed, removedSites};
                }
            }
            continue;
        }
        return {ok: false, destroyed, removedSites};
    }
    return {ok: true, destroyed, removedSites};
}

/**
 * Pick a build tile, reclaiming road sites / stray extensions as needed.
 * Built roads are only destroyed if no non-road tile exists.
 * @param {Room} room
 * @param {RoomPosition[]} positions
 * @returns {{pos: RoomPosition, reclaimed?: object}|null}
 */
function pickFromGroup(room, positions, allowDestroyRoad) {
    if (!allowDestroyRoad) {
        for (let i = 0; i < positions.length; i++) {
            const pos = positions[i];
            const cls = classifyControllerContainerTile(pos);
            if (cls.status === 'have') return {pos, already: true};
            if (cls.status === 'ready') return {pos};
        }
        for (let i = 0; i < positions.length; i++) {
            const pos = positions[i];
            const cls = classifyControllerContainerTile(pos);
            if (cls.status !== 'soft') continue;
            if (cls.freeRoad && !cls.freeRoadSite && !cls.freeExtension) continue;
            const freed = freeTileForControllerContainer(room, pos, {allowDestroyRoad: false});
            if (freed.already) return {pos, already: true, reclaimed: freed};
            if (freed.ok) return {pos, reclaimed: freed};
        }
        return null;
    }
    for (let i = 0; i < positions.length; i++) {
        const pos = positions[i];
        const cls = classifyControllerContainerTile(pos);
        if (cls.status === 'hard') continue;
        if (cls.status === 'have') return {pos, already: true};
        const freed = freeTileForControllerContainer(room, pos, {allowDestroyRoad: true});
        if (freed.already) return {pos, already: true, reclaimed: freed};
        if (freed.ok) return {pos, reclaimed: freed};
    }
    return null;
}

function pickContainerBuildPos(room, positions) {
    const sorted = sortControllerContainerPositions(room, positions);
    if (!sorted.length) return null;

    const preferred = [];
    const reserved = [];
    for (let i = 0; i < sorted.length; i++) {
        if (isSharedLinkReserveTile(sorted[i], room)) reserved.push(sorted[i]);
        else preferred.push(sorted[i]);
    }

    // Keep the shared-link tile free unless it is the only remaining candidate.
    const groups = preferred.length ? [preferred, reserved] : [reserved];
    for (let g = 0; g < groups.length; g++) {
        const picked = pickFromGroup(room, groups[g], false);
        if (picked) return picked;
    }
    for (let g = 0; g < groups.length; g++) {
        const picked = pickFromGroup(room, groups[g], true);
        if (picked) return picked;
    }
    return null;
}

function placeControllerContainer(room) {
    // Use controller RCL — room.level is energy-capacity tier and is wrong for gates.
    const level = room.controller ? room.controller.level
        : (room.level != null ? room.level : 0);
    const controllerLink = Game.getObjectById(room.memory.controllerLink);

    const sharedLink = hasSharedSourceControllerLink(room);
    if ((level === 8 && controllerLink) || (sharedLink && level >= 5)) {
        const legacy = resolveControllerContainer(room);
        if (legacy && legacy.store && legacy.store.getUsedCapacity() === 0
            && !isPlannerShadow(room)) {
            try {
                if (require('planRoads').mayRemoveBuilt(room, legacy, 'controller-container')) legacy.destroy();
            } catch (e) { /* ignore */
            }
            room.memory.controllerContainer = undefined;
        }
        return {placed: 0, reason: sharedLink ? 'shared-source-link' : 'rcl8-link'};
    }

    if (level < 2 || level >= 8) return {placed: 0, reason: 'rcl', level};

    if (room.memory.controllerLink && !controllerLink) {
        room.memory.controllerLink = undefined;
    }

    if (resolveControllerContainer(room, true)) return {placed: 0, reason: 'have'};
    if (hasControllerContainerSite(room)) return {placed: 0, reason: 'site'};
    // Adjacent container that failed resolve (e.g. no .store) — still treat as present.
    if (controllerContainersAdjacent(room).length) return {placed: 0, reason: 'adjacent'};

    const candidates = getControllerPlacementPositions(room);
    if (!candidates.length) {
        return {placed: 0, reason: 'no-candidates', level};
    }

    const picked = pickContainerBuildPos(room, candidates);
    if (!picked || !picked.pos) {
        return {
            placed: 0,
            reason: 'no-pos',
            candidates: candidates.length,
            sample: candidates.slice(0, 5).map(p => ({
                x: p.x,
                y: p.y,
                cls: classifyControllerContainerTile(p),
            })),
        };
    }
    if (picked.already) {
        return {placed: 0, reason: 'have', x: picked.pos.x, y: picked.pos.y};
    }

    const buildPos = picked.pos;
    const res = tryPlace(room, 'controller', buildPos, STRUCTURE_CONTAINER);
    if (res.ok) {
        noteLayerTile(room, 'controller', buildPos);
        return {
            placed: 1,
            x: buildPos.x,
            y: buildPos.y,
            shadow: res.shadow,
            reclaimed: picked.reclaimed,
        };
    }
    return {
        placed: 0,
        reason: 'fail',
        code: res.code,
        result: res.result,
        x: buildPos.x,
        y: buildPos.y,
        reclaimed: picked.reclaimed,
    };
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

function adjacentPositions(pos) {
    const out = [];
    if (!pos) return out;
    for (let xOff = -1; xOff <= 1; xOff++) {
        for (let yOff = -1; yOff <= 1; yOff++) {
            if (!xOff && !yOff) continue;
            const x = pos.x + xOff;
            const y = pos.y + yOff;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            out.push(new RoomPosition(x, y, pos.roomName));
        }
    }
    return out;
}

/**
 * Larger than open-terrain (8) and range-2 vs range-3 (15) so an off-road
 * range-3 tile beats an on-road range-2 tile. Shared-container (+80) still wins.
 */
const LINK_ON_ROAD_PENALTY = 25;

function isPackedOwnedRoadTile(room, x, y) {
    if (!room) return false;
    const packed = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads && room.memory.plan.layers.roads.packed;
    if (!packed || !packed.length) return false;
    const n = x + y * 50;
    for (let i = 0; i < packed.length; i++) {
        if (packed[i] === n) return true;
    }
    return false;
}

function lookHasStructureType(objects, type) {
    if (!objects) return false;
    for (let i = 0; i < objects.length; i++) {
        if (objects[i].structureType === type) return true;
    }
    return false;
}

/** Live road, road site, or packed desired tile — a link here splits the haul net. */
function linkTileOnRoadNet(pos, room) {
    if (!pos) return false;
    if (lookHasStructureType(pos.lookFor(LOOK_STRUCTURES), STRUCTURE_ROAD)) return true;
    if (lookHasStructureType(pos.lookFor(LOOK_CONSTRUCTION_SITES), STRUCTURE_ROAD)) return true;
    const r = room || Game.rooms[pos.roomName];
    return !!(r && isPackedOwnedRoadTile(r, pos.x, pos.y));
}

function noteLinkBrokeRoad(room, pos) {
    if (!room) return;
    room._needsRoadWorkTick = undefined;
    room._roadFpTick = undefined;
    room._roadKeepTick = undefined;
    try {
        const extra = room.memory && room.memory.plan && room.memory.plan.layers
            && room.memory.plan.layers.roads && room.memory.plan.layers.roads.extra;
        if (extra) extra.fingerprint = undefined;
        setRoadsBuiltFlag(room, undefined);
    } catch (e) { /* ignore */
    }
    try {
        const geom = require('planGeomRoads');
        geom.clearRoomMatrixCache(room.name, 'owned');
        geom.clearRoomPlanCache(room.name);
    } catch (e) { /* ignore */
    }
    if (typeof log !== 'undefined' && log.a) {
        log.a(`${room.name} link on road net ${pos.x},${pos.y}; roads will replan`, 'PLANNER');
    }
}

function tryPlaceLink(room, pos) {
    const onRoad = linkTileOnRoadNet(pos, room);
    const res = tryPlace(room, 'links', pos, STRUCTURE_LINK);
    if (res.ok && onRoad) noteLinkBrokeRoad(room, pos);
    return res;
}

function scoreControllerLinkCandidate(pos, room, sourceContainer) {
    let score = 0;
    const range = pos.getRangeTo(room.controller);
    if (range === 2) score += 30;
    else if (range === 3) score += 15;
    else if (range === 1) score += 8;
    if (sourceContainer && pos.isNearTo(sourceContainer)) score += 80;
    if (pos.countOpenTerrainAround) score += pos.countOpenTerrainAround(true, true) || 0;
    if (pos.isNearTo(room.controller)) score -= 4;
    if (linkTileOnRoadNet(pos, room)) score -= LINK_ON_ROAD_PENALTY;
    return score;
}

function bindNeighborSourceToLink(room, link) {
    const source = getControllerNeighborSource(room);
    if (!source || !link || !link.pos) return false;
    const container = resolveSourceContainer(source, room, false)
        || Game.getObjectById(source.memory && source.memory.container);
    if (container && link.pos.isNearTo(container)) {
        source.memory.link = link.id;
        return true;
    }
    return false;
}

function linkTileBlocked(pos) {
    return !!(pos.checkForWall && pos.checkForWall())
        || !!(pos.checkForAllStructure && pos.checkForAllStructure());
}

function collectControllerLinkCandidates(room, sourceContainer, allowNearController) {
    const seen = new Set();
    const list = [];
    const add = (pos) => {
        if (!pos) return;
        const key = pos.x + ',' + pos.y;
        if (seen.has(key)) return;
        if (linkTileBlocked(pos)) return;
        if (!isControllerLinkPos(pos, room)) return;
        if (pos.isNearTo(room.controller) && !allowNearController) return;
        seen.add(key);
        list.push(pos);
    };

    if (sourceContainer) {
        const around = adjacentPositions(sourceContainer.pos || sourceContainer);
        for (let i = 0; i < around.length; i++) add(around[i]);
    }
    const controllerContainer = resolveControllerContainer(room);
    const base = controllerContainer || room.controller;
    const range = controllerContainer ? 1 : 2;
    if (base && base.pos) {
        for (let xOff = -range; xOff <= range; xOff++) {
            for (let yOff = -range; yOff <= range; yOff++) {
                if (!xOff && !yOff) continue;
                const x = base.pos.x + xOff;
                const y = base.pos.y + yOff;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                add(new RoomPosition(x, y, room.name));
            }
        }
    }
    list.sort((a, b) => scoreControllerLinkCandidate(b, room, sourceContainer)
        - scoreControllerLinkCandidate(a, room, sourceContainer));
    return list;
}

function neighborSourceContainer(room) {
    const source = getControllerNeighborSource(room);
    if (!source) return null;
    return resolveSourceContainer(source, room, false)
        || Game.getObjectById(source.memory && source.memory.container)
        || null;
}

function buildSourceLink(room, source) {
    // Prefer resolve (syncs memory) — V1 only used source.memory.container and
    // skipped links after wipe/stale memory even when a container existed.
    const sourceContainer = resolveSourceContainer(source, room, true)
        || Game.getObjectById(source.memory && source.memory.container);
    if (!sourceContainer) return {ok: false, reason: 'no-container'};

    if (source.memory.link && source.memory.link === room.memory.hubLink) {
        source.memory.link = undefined;
    }
    const existingLinks = sourceContainer.pos.findInRange(room.links, 1)
        .filter(l => l.id !== room.memory.hubLink);
    const shared = isControllerNeighborSource(source, room);
    if (existingLinks.length) {
        existingLinks.sort((a, b) => {
            if (shared) {
                const sa = isControllerLinkPos(a.pos, room) ? 0 : 1;
                const sb = isControllerLinkPos(b.pos, room) ? 0 : 1;
                if (sa !== sb) return sa - sb;
            }
            return a.pos.getRangeTo(sourceContainer) - b.pos.getRangeTo(sourceContainer);
        });
        const existingLink = existingLinks[0];
        source.memory.link = existingLink.id;
        if (shared && isControllerLinkPos(existingLink.pos, room)) {
            room.memory.controllerLink = existingLink.id;
            return {ok: false, reason: 'shared-controller'};
        }
        return {ok: false, reason: 'have'};
    }
    const ctrlLink = Game.getObjectById(room.memory.controllerLink);
    if (shared && ctrlLink && ctrlLink.pos.isNearTo(sourceContainer)) {
        source.memory.link = ctrlLink.id;
        return {ok: false, reason: 'shared-controller'};
    }

    const site = _.find(
        sourceContainer.pos.findInRange(FIND_CONSTRUCTION_SITES, 1),
        s => s.structureType === STRUCTURE_LINK
    );
    // Neighbor source: pull a site that cannot serve as the controller link so
    // the shared tile can be sited instead.
    if (site && shared && !isControllerLinkPos(site.pos, room) && !isPlannerShadow(room)) {
        try {
            site.remove();
        } catch (e) { /* ignore */
        }
    } else if (site) {
        // V1 returns true on in-progress site → stop lower-priority link steps.
        return {ok: false, reason: 'site', busy: true};
    }

    // A source link has to sit within range 2 of the source. Skipping a short
    // walk left the source with no link at all.
    const around = [];
    const seen = new Set();
    const pushAround = (pos) => {
        if (!pos || pos.x == null) return;
        const key = pos.x + ',' + pos.y;
        if (seen.has(key)) return;
        if (pos.getRangeTo && pos.getRangeTo(source) > 2) return;
        seen.add(key);
        around.push(pos);
    };
    const nearContainer = adjacentPositions(sourceContainer.pos);
    for (let i = 0; i < nearContainer.length; i++) pushAround(nearContainer[i]);
    const origin = source.pos || source;
    for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
            if (!dx && !dy) continue;
            if (Math.max(Math.abs(dx), Math.abs(dy)) > 2) continue;
            const x = origin.x + dx;
            const y = origin.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            pushAround(new RoomPosition(x, y, room.name));
        }
    }
    const scored = [];
    for (let i = 0; i < around.length; i++) {
        const position = around[i];
        if (linkTileBlocked(position)) continue;
        if (!shared && room.controller && position.isNearTo(room.controller)) continue;
        let score = position.countOpenTerrainAround ? (position.countOpenTerrainAround(true, true) || 0) : 0;
        if (sourceContainer && position.isNearTo(sourceContainer)) score += 50;
        if (shared && isControllerLinkPos(position, room)) {
            score += 100 + scoreControllerLinkCandidate(position, room, sourceContainer);
        } else if (linkTileOnRoadNet(position, room)) {
            score -= LINK_ON_ROAD_PENALTY;
        }
        scored.push({position, score});
    }
    scored.sort((a, b) => b.score - a.score);

    for (let i = 0; i < scored.length; i++) {
        const position = scored[i].position;
        const res = tryPlaceLink(room, position);
        if (res.ok) {
            try {
                invalidateRampartSpots(room, {soft: true});
            } catch (e) { /* optional */
            }
            noteLayerTile(room, 'links', position);
            const kind = shared && isControllerLinkPos(position, room) ? 'shared' : 'source';
            return {ok: true, x: position.x, y: position.y, shadow: res.shadow, kind};
        }
        if (res.code === FailureCodes.SITE_BUDGET_ROOM
            || res.code === FailureCodes.SITE_BUDGET_GLOBAL
            || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
            return {ok: false, reason: 'no-budget', code: res.code};
        }
    }
    return {ok: false, reason: 'no-pos'};
}

function hubLinkPosForControllerRange(room) {
    const existing = room.memory && room.memory.hubLink && Game.getObjectById(room.memory.hubLink);
    if (existing && existing.pos) return existing.pos;
    return hubLinkPreferredPos(room);
}

function hubLinkRangeToController(room) {
    if (!room || !room.controller) return undefined;
    const pos = hubLinkPosForControllerRange(room);
    if (!pos) return undefined;
    return pos.getRangeTo(room.controller);
}

/**
 * Dedicated controller-link skip. V1 used controller/container Chebyshev ≤ 5
 * from the hub tile and never placed; V2 kept that skip so later links could
 * proceed. The hub receiver is never bound as controllerLink
 * (`isControllerAreaLink` excludes it) and upgraders need the link within
 * CONTROLLER_LINK_MAX_RANGE (3), so a controller 4–5 from the hub cannot
 * dual-use the bunker link. Always place a dedicated controller link when a
 * slot exists.
 * @param {Room} room
 * @param {number} [_level]
 */
function isControllerLinkSkippedNearHub(_room, _level) {
    return false;
}

function controllerRcl(room) {
    return (room.controller && room.controller.level) || 0;
}

function countLinksAndSites(room) {
    return (room.links ? room.links.length : 0)
        + (room.constructionSites || []).filter(s => s.structureType === STRUCTURE_LINK).length;
}

function hubLinkPreferredPos(room) {
    if (!room || !room.hub) return null;
    const x = room.hub.x + hubLinkOffset.x;
    const y = room.hub.y + hubLinkOffset.y;
    if (x < 0 || x > 49 || y < 0 || y > 49) return null;
    return new RoomPosition(x, y, room.name);
}

function hubLinkCandidatePositions(room) {
    const hub = room.hub;
    const list = [];
    if (!hub) return list;
    const preferred = hubLinkPreferredPos(room);
    if (preferred) list.push(preferred);
    const blocked = reservedHubTileKeys(hub);
    for (const entry of coreTemplate) {
        if (entry.structureType === STRUCTURE_LINK) continue;
        for (let i = 0; i < entry.pos.length; i++) {
            blocked.add(`${hub.x + entry.pos[i].x},${hub.y + entry.pos[i].y}`);
        }
    }
    const ring = [[1, 1], [-1, 1], [1, -1], [-1, -1]];
    for (let i = 0; i < ring.length; i++) {
        const x = hub.x + ring[i][0];
        const y = hub.y + ring[i][1];
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        if (blocked.has(`${x},${y}`)) continue;
        list.push(new RoomPosition(x, y, room.name));
    }
    return list;
}

function linkOnTile(pos, room) {
    if (!pos) return null;
    if (pos.lookFor) {
        const structs = pos.lookFor(LOOK_STRUCTURES) || [];
        for (let i = 0; i < structs.length; i++) {
            if (structs[i].structureType === STRUCTURE_LINK) return structs[i];
        }
    }
    const links = (room && room.links) || [];
    for (let i = 0; i < links.length; i++) {
        const l = links[i];
        if (l && l.structureType === STRUCTURE_LINK && l.pos
            && l.pos.x === pos.x && l.pos.y === pos.y) {
            return l;
        }
    }
    return null;
}

function preferredHubLinkBlockedByTerrain(room) {
    const pos = hubLinkPreferredPos(room);
    if (!pos) return true;
    return !!(pos.checkForWall && pos.checkForWall());
}

function linkMatchesPos(link, pos) {
    return !!(link && pos && link.pos && link.pos.x === pos.x && link.pos.y === pos.y);
}

function linkOnCandidate(linkOrPos, candidates) {
    if (!linkOrPos || !candidates || !candidates.length) return false;
    const x = linkOrPos.x != null ? linkOrPos.x : (linkOrPos.pos && linkOrPos.pos.x);
    const y = linkOrPos.y != null ? linkOrPos.y : (linkOrPos.pos && linkOrPos.pos.y);
    if (x == null || y == null) return false;
    for (let i = 0; i < candidates.length; i++) {
        if (candidates[i].x === x && candidates[i].y === y) return true;
    }
    return false;
}

/**
 * Record the hub receiver in room.memory.hubLink when the structure exists.
 * Core stamps place that tile for bunker and dynamic rooms but never wrote the
 * id; hubManager spawning and link routing both key off this memory.
 *
 * The stamp tile (hub + 0,1) always wins when it is not a terrain wall. A ring
 * fallback is only bound when that stamp tile is unusable — otherwise a leftover
 * diagonal link would block placing the real receiver.
 * @param {Room} room
 * @returns {StructureLink|null}
 */
function bindHubLinkMemory(room) {
    if (!room || !room.memory) return null;
    if (!room.hub) {
        if (room.memory.hubLink) room.memory.hubLink = undefined;
        return null;
    }

    const preferred = hubLinkPreferredPos(room);
    const preferredLink = preferred && linkOnTile(preferred, room);
    if (preferredLink && preferredLink.store) {
        if (room.memory.hubLink !== preferredLink.id) room.memory.hubLink = preferredLink.id;
        return preferredLink;
    }

    const remembered = Game.getObjectById(room.memory.hubLink);
    const validRemembered = remembered
        && remembered.structureType === STRUCTURE_LINK
        && remembered.store;

    // Stamp tile is free: do not treat a ring leftover as the hub receiver.
    if (!preferredHubLinkBlockedByTerrain(room)) {
        if (validRemembered && preferred && !linkMatchesPos(remembered, preferred)) {
            room.memory.hubLink = undefined;
            return null;
        }
        if (room.memory.hubLink && !validRemembered) room.memory.hubLink = undefined;
        return null;
    }

    const candidates = hubLinkCandidatePositions(room);
    if (validRemembered && linkOnCandidate(remembered, candidates)) return remembered;
    if (room.memory.hubLink) room.memory.hubLink = undefined;
    for (let i = 0; i < candidates.length; i++) {
        const existing = linkOnTile(candidates[i], room);
        if (existing && existing.store) {
            room.memory.hubLink = existing.id;
            return existing;
        }
    }
    return null;
}

function sourceDumpContainer(source, room) {
    return resolveSourceContainer(source, room, false)
        || Game.getObjectById(source.memory && source.memory.container)
        || null;
}

function isSourceDumpAt(link, source, room) {
    if (!link || !link.pos || !source) return false;
    const container = sourceDumpContainer(source, room);
    if (container) return link.pos.isNearTo(container);
    return link.pos.getRangeTo(source) <= 2;
}

function linkStoreEnergy(link) {
    return (link.store && link.store.getUsedCapacity
        && link.store.getUsedCapacity(RESOURCE_ENERGY)) || 0;
}

function forgetLinkId(room, id) {
    if (!id || !room || !room.memory) return;
    if (room.memory.hubLink === id) room.memory.hubLink = undefined;
    if (room.memory.controllerLink === id) room.memory.controllerLink = undefined;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const mem = sources[i].memory;
        if (mem && mem.link === id) mem.link = undefined;
    }
}

function pickBestLink(list, scoreFn) {
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < list.length; i++) {
        const score = scoreFn(list[i]);
        if (score > bestScore) {
            bestScore = score;
            best = list[i];
        }
    }
    return best;
}

function listHasId(list, obj) {
    if (!obj) return false;
    for (let i = 0; i < list.length; i++) {
        if (list[i].id === obj.id) return true;
    }
    return false;
}

function neighborHasVisibleRemoteHarvester(roomName) {
    const nRoom = Game.rooms[roomName];
    if (!nRoom || !nRoom.myCreeps) return false;
    const creeps = nRoom.myCreeps;
    for (let c = 0; c < creeps.length; c++) {
        if (creeps[c].memory && creeps[c].memory.role === 'remoteHarvester') return true;
    }
    return false;
}

function neighborIsActiveRemote(roomName) {
    if (neighborHasVisibleRemoteHarvester(roomName)) return true;
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (!intel || !intel.activeRemote) return false;
    const window = typeof CREEP_LIFE_TIME === 'number' ? CREEP_LIFE_TIME : 1500;
    return intel.activeRemote + window > Game.time;
}

/**
 * Mid-exit tiles facing remote neighbors.
 * `requireHarvester` (placement): only while a remote harvester is in vision.
 * Cleanup uses INTEL.activeRemote so a dark tick does not wipe a live exit link.
 * @param {Room} room
 * @param {{requireHarvester?: boolean}} [opts]
 * @returns {{pos: RoomPosition, neighbor: string}[]}
 */
function activeRemoteExitAnchors(room, opts) {
    const requireHarvester = !!(opts && opts.requireHarvester);
    const cacheKey = requireHarvester ? '_remoteExitAnchorsHarvest' : '_remoteExitAnchorsKeep';
    const tickKey = cacheKey + 'Tick';
    if (room[tickKey] === Game.time && room[cacheKey]) return room[cacheKey];
    const out = [];
    if (controllerRcl(room) >= 8) {
        const neighboring = Object.values(Game.map.describeExits(room.name) || {});
        for (let n = 0; n < neighboring.length; n++) {
            const neighbor = neighboring[n];
            if (requireHarvester) {
                if (!neighborHasVisibleRemoteHarvester(neighbor)) continue;
            } else if (!neighborIsActiveRemote(neighbor)) {
                continue;
            }
            const exit = Game.map.findExit(room.name, neighbor);
            if (!(exit > 0)) continue;
            const exitTiles = room.find(exit);
            if (!exitTiles || !exitTiles.length) continue;
            out.push({
                pos: exitTiles[Math.floor(exitTiles.length / 2)],
                neighbor,
            });
        }
    }
    room[cacheKey] = out;
    room[tickKey] = Game.time;
    return out;
}

function haulAnchorPos(room) {
    if (room && room.storage && room.storage.pos) return room.storage.pos;
    if (room && room.hub) return room.hub;
    return null;
}

function haulRange(pos, room) {
    const a = haulAnchorPos(room);
    if (!a || !pos) return 99;
    if (pos.getRangeTo) return pos.getRangeTo(a);
    return Math.max(Math.abs(pos.x - a.x), Math.abs(pos.y - a.y));
}

function mineralDumpContainer(room) {
    const mineral = room && room.mineral;
    if (!mineral || !mineral.pos) return null;
    if (mineral.pos.findInRange) {
        const near = mineral.pos.findInRange(FIND_STRUCTURES, 1) || [];
        for (let i = 0; i < near.length; i++) {
            if (near[i].structureType === STRUCTURE_CONTAINER) return near[i];
        }
    }
    return null;
}

function isMineralLinkAt(pos, room) {
    const mineral = room && room.mineral;
    if (!mineral || !pos) return false;
    const container = mineralDumpContainer(room);
    if (container && pos.isNearTo && pos.isNearTo(container)) return true;
    if (pos.getRangeTo) return pos.getRangeTo(mineral) <= 2;
    const mp = mineral.pos || mineral;
    return Math.max(Math.abs(pos.x - mp.x), Math.abs(pos.y - mp.y)) <= 2;
}

function allExitAnchors(room) {
    if (room && room._allExitAnchorsTick === Game.time && room._allExitAnchors) {
        return room._allExitAnchors;
    }
    const out = [];
    if (!room || typeof room.find !== 'function') {
        if (room) {
            room._allExitAnchors = out;
            room._allExitAnchorsTick = Game.time;
        }
        return out;
    }
    // Terrain exits, not Game.map.describeExits: the direct engine and some
    // sims stub describeExits as {} even when the room has open edges, and
    // RCL8 still needs those mid-edge tiles for the remaining link slots.
    const sides = [
        [typeof FIND_EXIT_TOP === 'number' ? FIND_EXIT_TOP : 1, 'N'],
        [typeof FIND_EXIT_RIGHT === 'number' ? FIND_EXIT_RIGHT : 3, 'E'],
        [typeof FIND_EXIT_BOTTOM === 'number' ? FIND_EXIT_BOTTOM : 5, 'S'],
        [typeof FIND_EXIT_LEFT === 'number' ? FIND_EXIT_LEFT : 7, 'W'],
    ];
    const seen = new Set();
    for (let s = 0; s < sides.length; s++) {
        let tiles = [];
        try {
            tiles = room.find(sides[s][0]) || [];
        } catch (e) { continue; }
        if (!tiles.length) continue;
        const pos = tiles[Math.floor(tiles.length / 2)];
        if (!pos || pos.x == null) continue;
        const k = pos.x + ',' + pos.y;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({pos, neighbor: sides[s][1]});
    }
    room._allExitAnchors = out;
    room._allExitAnchorsTick = Game.time;
    return out;
}

function exitAnchorCoveredBy(pos, anchors) {
    if (!pos || !anchors) return false;
    for (let i = 0; i < anchors.length; i++) {
        if (pos.getRangeTo(anchors[i].pos) <= 4) return true;
    }
    return false;
}

function extraHasLink(extras, link) {
    for (let i = 0; i < extras.length; i++) {
        if (extras[i].link.id === link.id) return true;
    }
    return false;
}

/**
 * Keep at most: 1 hub (stamp tile, or a ring fallback only if the stamp is a
 * wall), 1 dump per source, 1 controller-area (hub receiver is never this slot),
 * 1 mineral dump, then remaining RCL8 slots on shortest-haul exit/intake
 * (including a remote per active exit). Everything else is extra.
 * @param {Room} room
 */
function classifyRoomLinks(room) {
    const rcl = controllerRcl(room);
    const cap = CONTROLLER_STRUCTURES[STRUCTURE_LINK][rcl] || 0;
    const skipControllerNearHub = isControllerLinkSkippedNearHub(room, rcl);
    const neighborSource = getControllerNeighborSource(room);
    const shareWithNeighbor = !!(neighborSource && !skipControllerNearHub);
    const sources = room.sources || [];
    const links = (room.links || []).filter(l => l && l.pos);
    const keep = Object.create(null);
    const extras = [];

    const preferred = hubLinkPreferredPos(room);
    const preferredBlocked = preferredHubLinkBlockedByTerrain(room);
    const candidates = hubLinkCandidatePositions(room);

    let hubKeep = null;
    if (preferred) hubKeep = linkOnTile(preferred, room);
    if (!hubKeep && preferredBlocked) {
        const remembered = Game.getObjectById(room.memory.hubLink);
        if (remembered && remembered.pos && linkOnCandidate(remembered, candidates)) {
            hubKeep = remembered;
        } else {
            for (let i = 0; i < candidates.length; i++) {
                const existing = linkOnTile(candidates[i], room);
                if (existing) {
                    hubKeep = existing;
                    break;
                }
            }
        }
    }
    if (hubKeep) keep[hubKeep.id] = 'hub';

    const batteryPos = fastfillBatteryPos(room);
    if (batteryPos) {
        const battery = linkOnTile(new RoomPosition(batteryPos.x, batteryPos.y, room.name), room);
        if (battery && !keep[battery.id]) keep[battery.id] = 'battery';
    }

    for (let s = 0; s < sources.length; s++) {
        const source = sources[s];
        const adjacent = [];
        for (let i = 0; i < links.length; i++) {
            const l = links[i];
            if (keep[l.id] === 'hub') continue;
            if (isSourceDumpAt(l, source, room)) adjacent.push(l);
        }
        if (!adjacent.length) continue;

        let chosen = null;
        const bound = source.memory && source.memory.link && Game.getObjectById(source.memory.link);
        const wantShared = shareWithNeighbor && neighborSource && source.id === neighborSource.id;
        if (wantShared) {
            const shared = adjacent.filter(l => isControllerLinkPos(l.pos, room));
            if (shared.length) {
                chosen = pickBestLink(shared, (l) => {
                    let score = 20 - l.pos.getRangeTo(room.controller);
                    if (room.memory.controllerLink === l.id) score += 5;
                    if (bound && l.id === bound.id) score += 3;
                    return score;
                });
            }
        }
        if (!chosen && bound && listHasId(adjacent, bound)) chosen = bound;
        if (!chosen) {
            const container = sourceDumpContainer(source, room);
            chosen = pickBestLink(adjacent, (l) => {
                let score = 0;
                if (container) score += (2 - l.pos.getRangeTo(container)) * 10;
                if (source.memory && source.memory.link === l.id) score += 3;
                return score;
            });
        }
        if (chosen && !keep[chosen.id]) keep[chosen.id] = 'source';
        for (let i = 0; i < adjacent.length; i++) {
            if (!keep[adjacent[i].id] && !extraHasLink(extras, adjacent[i])) {
                extras.push({link: adjacent[i], reason: 'duplicate-source'});
            }
        }
    }

    if (!skipControllerNearHub && room.controller) {
        const area = [];
        for (let i = 0; i < links.length; i++) {
            const l = links[i];
            if (keep[l.id] === 'hub') continue;
            if (isControllerLinkPos(l.pos, room)) area.push(l);
        }
        if (area.length) {
            let chosen = null;
            for (let i = 0; i < area.length; i++) {
                if (keep[area[i].id]) {
                    chosen = area[i];
                    break;
                }
            }
            if (!chosen && shareWithNeighbor) {
                const srcCont = neighborSourceContainer(room);
                if (srcCont) {
                    const shared = area.filter(l => l.pos.isNearTo(srcCont));
                    if (shared.length) {
                        chosen = pickBestLink(shared, l => 10 - l.pos.getRangeTo(room.controller));
                    }
                }
            }
            if (!chosen) {
                const remembered = Game.getObjectById(room.memory.controllerLink);
                if (remembered && listHasId(area, remembered)) chosen = remembered;
            }
            if (!chosen) {
                chosen = pickBestLink(area, (l) => {
                    const range = l.pos.getRangeTo(room.controller);
                    if (range === 2) return 30;
                    if (range === 3) return 15;
                    if (range === 1) return 8;
                    return 0;
                });
            }
            if (chosen && !keep[chosen.id]) keep[chosen.id] = 'controller';
            for (let i = 0; i < area.length; i++) {
                if (!keep[area[i].id] && !extraHasLink(extras, area[i])) {
                    extras.push({link: area[i], reason: 'duplicate-controller'});
                }
            }
        }
    }

    if (room.mineral) {
        const area = [];
        for (let i = 0; i < links.length; i++) {
            const l = links[i];
            if (keep[l.id]) continue;
            if (isMineralLinkAt(l.pos, room)) area.push(l);
        }
        if (area.length) {
            const chosen = pickBestLink(area, (l) => {
                let score = 20 - l.pos.getRangeTo(room.mineral);
                const container = mineralDumpContainer(room);
                if (container && l.pos.isNearTo(container)) score += 10;
                return score;
            });
            if (chosen && !keep[chosen.id]) keep[chosen.id] = 'mineral';
            for (let i = 0; i < area.length; i++) {
                if (!keep[area[i].id] && !extraHasLink(extras, area[i])) {
                    extras.push({link: area[i], reason: 'duplicate-mineral'});
                }
            }
        }
    }

    if (rcl >= 8) {
        const anchors = activeRemoteExitAnchors(room);
        for (let a = 0; a < anchors.length; a++) {
            const pos = anchors[a].pos;
            let covered = false;
            const nearby = [];
            for (let i = 0; i < links.length; i++) {
                const l = links[i];
                if (l.pos.getRangeTo(pos) > 4) continue;
                if (keep[l.id]) covered = true;
                else nearby.push(l);
            }
            if (covered) {
                // Leave unmarked neighbors for the remaining-slot intake fill
                // so a mineral/controller link near an exit does not eat the
                // last RCL8 slot and leave the room at 5/6.
                continue;
            }
            if (!nearby.length) continue;
            const chosen = pickBestLink(nearby, l => 10 - l.pos.getRangeTo(pos));
            if (chosen) keep[chosen.id] = 'remote';
            for (let i = 0; i < nearby.length; i++) {
                if (!keep[nearby[i].id] && !extraHasLink(extras, nearby[i])) {
                    extras.push({link: nearby[i], reason: 'duplicate-remote'});
                }
            }
        }

        const keptN = Object.keys(keep).length;
        let slots = cap - keptN;
        if (slots > 0) {
            const intakeAnchors = allExitAnchors(room);
            const ranked = [];
            for (let i = 0; i < links.length; i++) {
                const l = links[i];
                if (keep[l.id] || extraHasLink(extras, l)) continue;
                if (!exitAnchorCoveredBy(l.pos, intakeAnchors)) continue;
                ranked.push({link: l, haul: haulRange(l.pos, room)});
            }
            ranked.sort((a, b) => a.haul - b.haul);
            for (let i = 0; i < ranked.length && slots > 0; i++) {
                keep[ranked[i].link.id] = 'intake';
                slots--;
            }
            for (let i = 0; i < ranked.length; i++) {
                if (!keep[ranked[i].link.id] && !extraHasLink(extras, ranked[i].link)) {
                    extras.push({link: ranked[i].link, reason: 'duplicate-intake'});
                }
            }
        }
    }

    for (let i = 0; i < links.length; i++) {
        const l = links[i];
        if (keep[l.id] || extraHasLink(extras, l)) continue;
        extras.push({link: l, reason: 'stray'});
    }

    if (!hubKeep && cap > 0 && links.length >= cap && !extras.length) {
        const demote = [];
        for (let i = 0; i < links.length; i++) {
            const role = keep[links[i].id];
            if (!role || role === 'hub') continue;
            let rank = 2;
            if (role === 'remote') rank = 0;
            else if (role === 'controller') rank = 1;
            demote.push({
                link: links[i],
                rank,
                energy: linkStoreEnergy(links[i]),
            });
        }
        demote.sort((a, b) => a.rank - b.rank || a.energy - b.energy);
        if (demote.length) {
            delete keep[demote[0].link.id];
            extras.push({link: demote[0].link, reason: 'slot-for-hub'});
        }
    }

    return {
        keep,
        extras,
        hubKeep,
        hubMissing: !hubKeep,
        skipControllerNearHub,
        shareWithNeighbor,
        cap,
        preferredBlocked,
    };
}

function sourceHasKeptDump(classified, source, room) {
    const links = room.links || [];
    for (let i = 0; i < links.length; i++) {
        const l = links[i];
        if (!classified.keep[l.id] || classified.keep[l.id] === 'hub' || classified.keep[l.id] === 'battery') continue;
        if (isSourceDumpAt(l, source, room)) return true;
    }
    return false;
}

function hasKeptControllerLink(classified, room) {
    if (classified.skipControllerNearHub) return true;
    const links = room.links || [];
    for (let i = 0; i < links.length; i++) {
        const l = links[i];
        if (!classified.keep[l.id] || classified.keep[l.id] === 'hub' || classified.keep[l.id] === 'battery') continue;
        if (isControllerLinkPos(l.pos, room)) return true;
    }
    return false;
}

function remoteExitCovered(room, anchor, classified) {
    const links = room.links || [];
    for (let i = 0; i < links.length; i++) {
        const l = links[i];
        if (!classified.keep[l.id]) continue;
        if (l.pos.getRangeTo(anchor.pos) <= 4) return true;
    }
    return false;
}

function hasKeptMineralLink(classified, room) {
    if (!room || !room.mineral) return true;
    const links = room.links || [];
    for (let i = 0; i < links.length; i++) {
        const l = links[i];
        if (!classified.keep[l.id] || classified.keep[l.id] === 'hub' || classified.keep[l.id] === 'battery') continue;
        if (isMineralLinkAt(l.pos, room)) return true;
    }
    return false;
}

function isWantedLinkSite(pos, room, classified) {
    if (!pos) return false;
    const batteryPos = fastfillBatteryPos(room);
    if (batteryPos && pos.x === batteryPos.x && pos.y === batteryPos.y) return true;
    const preferred = hubLinkPreferredPos(room);
    if (classified.hubMissing && preferred && pos.x === preferred.x && pos.y === preferred.y) {
        return true;
    }
    if (classified.hubMissing && classified.preferredBlocked
        && linkOnCandidate(pos, hubLinkCandidatePositions(room))) {
        return true;
    }

    const sources = room.sources || [];
    let atNeedyDump = false;
    for (let s = 0; s < sources.length; s++) {
        const source = sources[s];
        const container = sourceDumpContainer(source, room);
        const atDump = container ? pos.isNearTo(container) : pos.getRangeTo(source) <= 2;
        if (!atDump) continue;
        if (!sourceHasKeptDump(classified, source, room)) atNeedyDump = true;
    }
    if (atNeedyDump) return true;

    if (!classified.skipControllerNearHub && isControllerLinkPos(pos, room)
        && !hasKeptControllerLink(classified, room)) {
        return true;
    }

    if (controllerRcl(room) >= 8) {
        const anchors = activeRemoteExitAnchors(room);
        for (let a = 0; a < anchors.length; a++) {
            if (pos.getRangeTo(anchors[a].pos) > 4) continue;
            if (remoteExitCovered(room, anchors[a], classified)) continue;
            return true;
        }
        if (isMineralLinkAt(pos, room) && !hasKeptMineralLink(classified, room)) {
            return true;
        }
        const intake = allExitAnchors(room);
        const kept = Object.keys(classified.keep || {}).length;
        if (kept < classified.cap && exitAnchorCoveredBy(pos, intake)) {
            let covered = false;
            for (let a = 0; a < intake.length; a++) {
                if (pos.getRangeTo(intake[a].pos) > 4) continue;
                if (remoteExitCovered(room, intake[a], classified)) {
                    covered = true;
                    break;
                }
            }
            if (!covered) return true;
        }
    }
    return false;
}

function destroyLinkStructure(room, link) {
    if (!link || isPlannerShadow(room)) return false;
    const id = link.id;
    const x = link.pos && link.pos.x;
    const y = link.pos && link.pos.y;
    try {
        if (!require('planRoads').mayRemoveBuilt(room, link, 'link')) return false;
        if (link.destroy() === OK) {
            forgetLinkId(room, id);
            // Keep this tick's room.links / structure counts in sync so hub
            // can stamp the freed slot immediately (global structure cache is
            // built once per tick and would still include the wreck).
            try {
                const live = room.find(FIND_STRUCTURES) || [];
                room._structures = live;
                room._structures_ts = Game.time;
                room._structuresByType = undefined;
                room._structuresByType_ts = undefined;
            } catch (e) {
                if (room._invalidateStructureCaches) room._invalidateStructureCaches();
            }
            try {
                invalidateRampartSpots(room, {soft: true});
            } catch (e) { /* optional */
            }
            return {id, x, y};
        }
    } catch (e) { /* ignore */
    }
    return false;
}

/**
 * Pull stray / duplicate links (and their sites) so the cap can be spent on
 * hub / source / controller. One built link per call; invalid sites all go.
 * @param {Room} room
 */
function cleanupMisplacedLinks(room) {
    if (room && room._linkCleanupTick === Game.time && room._linkCleanupResult) {
        return room._linkCleanupResult;
    }
    if (!room || !room.controller || controllerRcl(room) < 5) {
        const early = {removed: 0, sites: 0, reason: 'rcl'};
        if (room) {
            room._linkCleanupTick = Game.time;
            room._linkCleanupResult = early;
        }
        return early;
    }
    if (isPlannerShadow(room)) return {removed: 0, sites: 0, reason: 'shadow'};
    bindHubLinkMemory(room);

    const classified = classifyRoomLinks(room);
    let sitesRemoved = 0;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (site.structureType !== STRUCTURE_LINK) continue;
        if (isWantedLinkSite(site.pos, room, classified)) continue;
        try {
            if (site.remove() === OK) sitesRemoved++;
        } catch (e) { /* ignore */
        }
    }
    if (sitesRemoved) {
        try {
            const {invalidateRoomConstructionSiteCache} = require('planUtils');
            invalidateRoomConstructionSiteCache(room);
        } catch (e) { /* ignore */
        }
    }

    const extras = classified.extras.slice();
    extras.sort((a, b) => {
        const stray = (a.reason === 'stray' ? 0 : 1) - (b.reason === 'stray' ? 0 : 1);
        if (stray) return stray;
        return linkStoreEnergy(a.link) - linkStoreEnergy(b.link);
    });

    let destroyed = 0;
    let destroyedAt = null;
    let destroyedReason = null;
    if (extras.length) {
        const res = destroyLinkStructure(room, extras[0].link);
        if (res) {
            destroyed = 1;
            destroyedAt = {x: res.x, y: res.y};
            destroyedReason = extras[0].reason;
        }
    }

    if ((destroyed || sitesRemoved) && typeof log !== 'undefined' && log.a) {
        const bits = [];
        if (destroyed) bits.push(`destroyed ${destroyed} ${destroyedReason} at (${destroyedAt.x},${destroyedAt.y})`);
        if (sitesRemoved) bits.push(`removed ${sitesRemoved} site(s)`);
        log.a(`${room.name} link cleanup: ${bits.join(', ')}`, 'PLANNER');
    }

    const result = {
        removed: destroyed,
        sites: sitesRemoved,
        reason: destroyedReason,
        extras: classified.extras.length,
        keep: classified.keep,
        hubMissing: classified.hubMissing,
    };
    room._linkCleanupTick = Game.time;
    room._linkCleanupResult = result;
    return result;
}

const HUB_LINK_RECLAIM = [
    STRUCTURE_EXTENSION, STRUCTURE_CONTAINER, STRUCTURE_TOWER, STRUCTURE_WALL,
    STRUCTURE_FACTORY, STRUCTURE_POWER_SPAWN, STRUCTURE_NUKER, STRUCTURE_OBSERVER,
];

function ensureHubLink(room) {
    if (!room.hub) return {ok: false, reason: 'no-hub'};
    if (controllerRcl(room) < 5) return {ok: false, reason: 'rcl'};
    const found = bindHubLinkMemory(room);
    if (found) return {ok: false, reason: 'have', x: found.pos.x, y: found.pos.y};

    const preferred = hubLinkPreferredPos(room);
    let candidates = hubLinkCandidatePositions(room);
    // Stamp tile is usable: do not reclaim nuker/power-spawn/factory on a
    // diagonal fallback just because tryPlace failed on (0,1).
    if (preferred && !preferredHubLinkBlockedByTerrain(room)) {
        candidates = [preferred];
    }
    const cap = CONTROLLER_STRUCTURES[STRUCTURE_LINK][controllerRcl(room)] || 0;
    if (countLinksAndSites(room) >= cap) return {ok: false, reason: 'cap'};

    for (let i = 0; i < candidates.length; i++) {
        const pos = candidates[i];
        if (pos.checkForWall && pos.checkForWall()) continue;
        const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];
        let linkSite = false;
        for (let s = 0; s < sites.length; s++) {
            if (sites[s].structureType === STRUCTURE_LINK) {
                linkSite = true;
                continue;
            }
            if (!isPlannerShadow(room)) {
                try {
                    sites[s].remove();
                } catch (e) { /* ignore */
                }
            }
        }
        if (linkSite) return {ok: false, reason: 'site', busy: true, x: pos.x, y: pos.y};

        if (!isPlannerShadow(room)) {
            const structs = pos.lookFor(LOOK_STRUCTURES) || [];
            for (let b = 0; b < structs.length; b++) {
                if (HUB_LINK_RECLAIM.indexOf(structs[b].structureType) === -1) continue;
                try {
                    if (!require('planRoads').mayRemoveBuilt(room, structs[b], 'hub-link')) continue;
                    structs[b].destroy();
                } catch (e) { /* ignore */
                }
            }
            if (room._invalidateStructureCaches) room._invalidateStructureCaches();
        }

        const res = tryPlace(room, 'links', pos, STRUCTURE_LINK);
        if (res.ok) {
            noteLayerTile(room, 'links', pos);
            try {
                invalidateRampartSpots(room, {soft: true});
            } catch (e) { /* optional */
            }
            return {ok: true, x: pos.x, y: pos.y, shadow: res.shadow};
        }
        if (res.code === FailureCodes.SITE_BUDGET_ROOM
            || res.code === FailureCodes.SITE_BUDGET_GLOBAL
            || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
            return {ok: false, reason: 'no-budget', code: res.code};
        }
    }
    return {ok: false, reason: 'fail'};
}

function fillLinkOccupied(pos, room) {
    if (!pos) return true;
    if (linkTileBlocked(pos)) return true;
    const preferred = hubLinkPreferredPos(room);
    if (preferred && pos.x === preferred.x && pos.y === preferred.y) return true;
    return false;
}

function collectMineralLinkCandidates(room) {
    const mineral = room && room.mineral;
    const list = [];
    if (!mineral) return list;
    const seen = new Set();
    const add = (pos) => {
        if (!pos || fillLinkOccupied(pos, room)) return;
        try {
            if (require('planAccess').isHarvestWidthTile(room, pos.x, pos.y)) return;
        } catch (e) { /* optional */ }
        if (pos.getRangeTo && pos.getRangeTo(mineral) > 2) return;
        const k = pos.x + ',' + pos.y;
        if (seen.has(k)) return;
        seen.add(k);
        list.push(pos);
    };
    const container = mineralDumpContainer(room);
    if (container) {
        const around = adjacentPositions(container.pos || container);
        for (let i = 0; i < around.length; i++) add(around[i]);
    }
    const origin = mineral.pos || mineral;
    for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
            if (!dx && !dy) continue;
            if (Math.max(Math.abs(dx), Math.abs(dy)) > 2) continue;
            const x = origin.x + dx;
            const y = origin.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            add(new RoomPosition(x, y, room.name));
        }
    }
    list.sort((a, b) => {
        const ra = linkTileOnRoadNet(a, room) ? 1 : 0;
        const rb = linkTileOnRoadNet(b, room) ? 1 : 0;
        if (ra !== rb) return ra - rb;
        return haulRange(a, room) - haulRange(b, room);
    });
    return list;
}

function collectIntakeLinkCandidates(room) {
    const anchors = allExitAnchors(room);
    const existing = room.links || [];
    const sites = room.constructionSites || [];
    const out = [];
    const seen = new Set();
    for (let n = 0; n < anchors.length; n++) {
        const startPos = anchors[n].pos;
        let covered = 0;
        for (let i = 0; i < existing.length; i++) {
            if (existing[i].pos.getRangeTo(startPos) <= 4) {
                covered = 1;
                break;
            }
        }
        if (!covered) {
            for (let i = 0; i < sites.length; i++) {
                if (sites[i].structureType !== STRUCTURE_LINK) continue;
                if (sites[i].pos.getRangeTo(startPos) <= 4) {
                    covered = 1;
                    break;
                }
            }
        }
        for (let xOff = -3; xOff <= 3; xOff++) {
            for (let yOff = -3; yOff <= 3; yOff++) {
                if (!xOff && !yOff) continue;
                const x = startPos.x + xOff;
                const y = startPos.y + yOff;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const k = x + ',' + y;
                if (seen.has(k)) continue;
                const pos = new RoomPosition(x, y, room.name);
                if (fillLinkOccupied(pos, room)) continue;
                try {
                    if (require('planAccess').isHarvestWidthTile(room, x, y)) continue;
                } catch (e) { /* optional */ }
                seen.add(k);
                out.push({
                    pos,
                    covered,
                    haul: haulRange(pos, room) + (linkTileOnRoadNet(pos, room) ? LINK_ON_ROAD_PENALTY : 0),
                });
            }
        }
    }
    out.sort((a, b) => a.covered - b.covered || a.haul - b.haul || a.pos.x - b.pos.x || a.pos.y - b.pos.y);
    const tiles = [];
    for (let i = 0; i < out.length; i++) tiles.push(out[i].pos);
    return tiles;
}

function tryFillLinkCandidates(room, candidates) {
    for (let i = 0; i < candidates.length; i++) {
        const pos = candidates[i];
        const res = tryPlaceLink(room, pos);
        if (res.ok) {
            noteLayerTile(room, 'links', pos);
            try {
                invalidateRampartSpots(room, {soft: true});
            } catch (e) { /* optional */
            }
            return {ok: true, x: pos.x, y: pos.y, shadow: res.shadow};
        }
        if (res.code === FailureCodes.SITE_BUDGET_ROOM
            || res.code === FailureCodes.SITE_BUDGET_GLOBAL
            || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
            return {ok: false, reason: 'no-budget', code: res.code};
        }
    }
    return {ok: false, reason: 'no-pos'};
}

function placeFillLink(room) {
    const mineral = room.mineral;
    let hasMineral = false;
    if (mineral) {
        const links = room.links || [];
        for (let i = 0; i < links.length; i++) {
            if (links[i].id === room.memory.hubLink) continue;
            if (isMineralLinkAt(links[i].pos, room)) {
                hasMineral = true;
                break;
            }
        }
    }
    if (mineral && !hasMineral) {
        const r = tryFillLinkCandidates(room, collectMineralLinkCandidates(room));
        if (r.ok) return Object.assign({kind: 'mineral'}, r);
        if (r.reason === 'no-budget') return r;
    }
    const r = tryFillLinkCandidates(room, collectIntakeLinkCandidates(room));
    if (r.ok) return Object.assign({kind: 'intake'}, r);
    return r;
}

function placeLinks(room) {
    const rcl = controllerRcl(room);
    if (rcl < 5) return {placed: 0, reason: 'rcl'};
    if (!room.hub) return {placed: 0, reason: 'no-hub'};

    const cleanup = cleanupMisplacedLinks(room);

    const linkLimit = CONTROLLER_STRUCTURES[STRUCTURE_LINK][rcl] || 0;
    const currentLinks = countLinksAndSites(room);
    const details = [];
    let placed = 0;
    const skipControllerNearHub = isControllerLinkSkippedNearHub(room, rcl);

    const sortedSources = _.sortBy(room.sources || [], s => -(room.hub ? s.pos.getRangeTo(room.hub) : 0));
    const neighborSource = getControllerNeighborSource(room);
    const shareWithNeighbor = !!(neighborSource && !skipControllerNearHub);

    function deferNeighborSourceLink(source) {
        return shareWithNeighbor && source && neighborSource && source.id === neighborSource.id;
    }

    const hubMissing = () => !room.memory.hubLink || !Game.getObjectById(room.memory.hubLink);
    const slotsLeft = () => linkLimit - currentLinks - placed;
    const canPlaceNonHub = () => !hubMissing() || slotsLeft() > 1;

    // 1. Hub receiver first. Source+controller already filled many RCL7 bunkers
    // because this used to run after them and skip (0,1) when a wall sat on it.
    if (placed < MAX_SITES_PER_SUBPHASE && hubMissing()) {
        const r = ensureHubLink(room);
        details.push(Object.assign({step: 'hub'}, r));
        if (r.ok) placed++;
    }

    // 2. Farthest source link (defer the controller-adjacent source so one shared
    // link can sit next to both instead of two links on opposite sides).
    if (placed < MAX_SITES_PER_SUBPHASE && canPlaceNonHub()
        && currentLinks + placed < linkLimit && sortedSources.length > 0) {
        if (deferNeighborSourceLink(sortedSources[0])) {
            details.push({step: 'source0', reason: 'defer-shared'});
        } else {
            const r = buildSourceLink(room, sortedSources[0]);
            details.push(Object.assign({step: 'source0'}, r));
            if (r.ok) placed++;
        }
    }

    // 3. Controller link
    if (placed < MAX_SITES_PER_SUBPHASE && canPlaceNonHub()) {
        const rememberedControllerLink = Game.getObjectById(room.memory.controllerLink);
        if (!rememberedControllerLink || !isControllerAreaLink(rememberedControllerLink, room)) {
            if (room.memory.controllerLink) room.memory.controllerLink = undefined;
            const existingLink = room.controller
                ? room.controller.pos.findInRange(room.links, 3)
                    .filter(l => isControllerAreaLink(l, room) && l.id !== room.memory.hubLink)
                    .sort((a, b) => {
                        const srcCont = neighborSourceContainer(room);
                        const sa = srcCont && a.pos.isNearTo(srcCont) ? 0 : 1;
                        const sb = srcCont && b.pos.isNearTo(srcCont) ? 0 : 1;
                        if (sa !== sb) return sa - sb;
                        return a.pos.getRangeTo(room.controller) - b.pos.getRangeTo(room.controller);
                    })[0]
                : null;
            if (existingLink) {
                room.memory.controllerLink = existingLink.id;
                bindNeighborSourceToLink(room, existingLink);
                details.push({step: 'controller', reason: 'found'});
            } else {
                room.memory.controllerLink = undefined;
                const srcCont = neighborSourceContainer(room);
                let site = null;
                if (srcCont) {
                    site = _.find(
                        srcCont.pos.findInRange(FIND_CONSTRUCTION_SITES, 1),
                        s => s.structureType === STRUCTURE_LINK && isControllerLinkPos(s.pos, room)
                    );
                }
                if (!site) {
                    const controllerContainer = resolveControllerContainer(room);
                    const base = rcl === 8 ? room.controller : controllerContainer || room.controller;
                    const range = room.controller && base && base.id === room.controller.id ? 2 : 1;
                    if (base && base.pos) {
                        site = _.find(
                            base.pos.findInRange(FIND_CONSTRUCTION_SITES, range),
                            s => s.structureType === STRUCTURE_LINK && isControllerLinkPos(s.pos, room)
                        );
                    }
                }
                if (site) {
                    details.push({step: 'controller', reason: 'site', busy: true});
                    return {placed, details, reason: 'controller-site'};
                }

                let candidates = collectControllerLinkCandidates(room, srcCont, false);
                if (!candidates.length && shareWithNeighbor) {
                    candidates = collectControllerLinkCandidates(room, srcCont, true);
                }
                for (let i = 0; i < candidates.length; i++) {
                    if (placed >= MAX_SITES_PER_SUBPHASE) break;
                    const position = candidates[i];
                    const res = tryPlaceLink(room, position);
                    if (res.ok) {
                        placed++;
                        noteLayerTile(room, 'links', position);
                        if (shareWithNeighbor && srcCont && position.isNearTo(srcCont)) {
                            details.push({
                                step: 'controller',
                                status: 'placed',
                                x: position.x,
                                y: position.y,
                                shadow: res.shadow,
                                kind: 'shared',
                            });
                        } else {
                            details.push({
                                step: 'controller',
                                status: 'placed',
                                x: position.x,
                                y: position.y,
                                shadow: res.shadow,
                            });
                        }
                        break;
                    }
                    if (res.code === FailureCodes.SITE_BUDGET_ROOM
                        || res.code === FailureCodes.SITE_BUDGET_GLOBAL
                        || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
                        details.push({step: 'controller', reason: 'no-budget'});
                        break;
                    }
                }
            }
        } else {
            const srcCont = neighborSourceContainer(room);
            if (shareWithNeighbor && srcCont && !rememberedControllerLink.pos.isNearTo(srcCont)) {
                const better = room.controller.pos.findInRange(room.links, 3)
                    .filter(l => isControllerAreaLink(l, room) && l.id !== room.memory.hubLink
                        && l.pos.isNearTo(srcCont))[0];
                if (better) {
                    room.memory.controllerLink = better.id;
                    bindNeighborSourceToLink(room, better);
                    details.push({step: 'controller', reason: 'retarget-shared'});
                } else {
                    bindNeighborSourceToLink(room, rememberedControllerLink);
                }
            } else {
                bindNeighborSourceToLink(room, rememberedControllerLink);
            }
        }
    }

    // Neighbor source uses the controller link when it is adjacent to the
    // harvest pad; otherwise place a dedicated source link.
    if (shareWithNeighbor && neighborSource && placed < MAX_SITES_PER_SUBPHASE
        && canPlaceNonHub() && currentLinks + placed < linkLimit) {
        const bound = neighborSource.memory.link && Game.getObjectById(neighborSource.memory.link);
        if (!bound) {
            const r = buildSourceLink(room, neighborSource);
            details.push(Object.assign({step: 'source-neighbor'}, r));
            if (r.ok) placed++;
            if (r.busy) {
                return {placed, details, reason: 'source-neighbor-site'};
            }
        }
    }

    // 4. Second source link whenever a slot remains. RCL6 is 3 links: a shared
    // controller/source link leaves room for the other source.
    if (placed < MAX_SITES_PER_SUBPHASE && canPlaceNonHub() && currentLinks + placed < linkLimit
        && sortedSources.length > 1) {
        if (deferNeighborSourceLink(sortedSources[1])) {
            details.push({step: 'source1', reason: 'defer-shared'});
        } else {
            const r = buildSourceLink(room, sortedSources[1]);
            details.push(Object.assign({step: 'source1'}, r));
            if (r.ok) placed++;
            if (r.busy) {
                return {placed, details, reason: 'source1-site'};
            }
        }
    }

    // 5. Remote exit links (RCL 8 only — V1 comment; V1 code had no RCL gate)
    if (placed < MAX_SITES_PER_SUBPHASE && canPlaceNonHub() && currentLinks + placed < linkLimit && rcl >= 8) {
        const anchors = activeRemoteExitAnchors(room, {requireHarvester: true});
        const existingLinks = room.links || [];
        const siteList = room.constructionSites || [];
        for (let n = 0; n < anchors.length && placed < MAX_SITES_PER_SUBPHASE; n++) {
            const startPos = anchors[n].pos;
            const neighbor = anchors[n].neighbor;
            let covered = false;
            for (let i = 0; i < existingLinks.length; i++) {
                if (existingLinks[i].pos.getRangeTo(startPos) <= 4) {
                    covered = true;
                    break;
                }
            }
            if (covered) continue;
            for (let i = 0; i < siteList.length; i++) {
                if (siteList[i].structureType !== STRUCTURE_LINK) continue;
                if (siteList[i].pos.getRangeTo(startPos) <= 4) {
                    covered = true;
                    break;
                }
            }
            if (covered) continue;

            const remotePos = [];
            for (let xOff = -3; xOff <= 3; xOff++) {
                for (let yOff = -3; yOff <= 3; yOff++) {
                    if (xOff === 0 && yOff === 0) continue;
                    const x = startPos.x + xOff;
                    const y = startPos.y + yOff;
                    if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                    const pos = new RoomPosition(x, y, room.name);
                    if (pos.checkForWall && pos.checkForWall()) continue;
                    if (pos.checkForAllStructure && pos.checkForAllStructure()) continue;
                    try {
                        if (require('planAccess').isHarvestWidthTile(room, x, y)) continue;
                    } catch (e) { /* optional */ }
                    remotePos.push(pos);
                }
            }
            remotePos.sort((a, b) => {
                const ra = linkTileOnRoadNet(a, room) ? 1 : 0;
                const rb = linkTileOnRoadNet(b, room) ? 1 : 0;
                return ra - rb;
            });
            for (let i = 0; i < remotePos.length; i++) {
                const pos = remotePos[i];
                const res = tryPlaceLink(room, pos);
                if (res.ok) {
                    placed++;
                    noteLayerTile(room, 'links', pos);
                    details.push({step: 'remote', status: 'placed', x: pos.x, y: pos.y, neighbor});
                    break;
                }
                if (res.code === FailureCodes.SITE_BUDGET_ROOM
                    || res.code === FailureCodes.SITE_BUDGET_GLOBAL
                    || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
                    break;
                }
            }
        }
    }

    // 6. Remaining RCL8 cap: mineral dump, then shortest-haul exit/intake.
    if (placed < MAX_SITES_PER_SUBPHASE && canPlaceNonHub()
        && currentLinks + placed < linkLimit && rcl >= 8) {
        const r = placeFillLink(room);
        details.push(Object.assign({step: 'fill'}, r));
        if (r.ok) placed++;
    }

    return {
        placed,
        details,
        cleanup,
        skipControllerNearHub: skipControllerNearHub || undefined,
    };
}

// ---------------------------------------------------------------------------
// Labs
// ---------------------------------------------------------------------------

function placeLabs(room) {
    // Controller RCL, not energy-tier room.level — incomplete extensions at
    // RCL7 otherwise report as <6 and never unlock labs.
    const level = controllerRcl(room);
    if (level < 6) return {placed: 0, reason: 'rcl'};
    // C4: plan.anchors.lab first.
    let labXY = null;
    let partial = false;
    try {
        const res = require('planDoc').getLabHub(room);
        labXY = res && res.hub;
        partial = !!(res && res.partial);
    } catch (e) {
        labXY = room.memory.labHub;
        partial = !!room.memory.labHubPartial;
    }
    if (!labXY) return {placed: 0, reason: 'no-lab-hub'};

    const builtLabs = room.labs ? room.labs.length : 0;
    const allowed = CONTROLLER_STRUCTURES[STRUCTURE_LAB][level] || 0;
    if (allowed <= builtLabs) return {placed: 0, reason: 'have'};

    const labInBuild = (room.constructionSites || []).some(s => s.structureType === STRUCTURE_LAB);
    if (labInBuild) return {placed: 0, reason: 'site', busy: true};

    const labHub = new RoomPosition(labXY.x, labXY.y, room.name);
    const details = [];
    let clearedBlocker = false;
    let hardBlocked = 0;
    let already = 0;
    let planned = null;
    try {
        planned = require('planAnchors').labPlacementTiles(room, {x: labXY.x, y: labXY.y});
    } catch (e) {
        planned = null;
    }
    if (!planned || !planned.length) {
        planned = [];
        for (let i = 0; i < labTemplate.length; i++) {
            planned.push({x: labHub.x + labTemplate[i].x, y: labHub.y + labTemplate[i].y});
        }
    }

    for (let i = 0; i < planned.length; i++) {
        const pos = new RoomPosition(planned[i].x, planned[i].y, room.name);
        if (pos.x < 1 || pos.x > 48 || pos.y < 1 || pos.y > 48) continue;
        // Only tiles the lab search left free. Never clear a road, tower,
        // link, factory, observer, or upgrader stand to make room.
        try {
            if (!require('planAnchors').isLabTemplateTileOpen(room, pos.x, pos.y)) {
                hardBlocked++;
                continue;
            }
        } catch (e) {
            hardBlocked++;
            continue;
        }
        const wall = pos.checkForBuiltWall && pos.checkForBuiltWall();
        if (wall && !isPlannerShadow(room)) {
            try {
                if (require('planRoads').mayRemoveBuilt(room, wall, 'lab-tile')) wall.destroy();
            } catch (e) { /* ignore */
            }
        }
        const site = pos.checkForConstructionSites && pos.checkForConstructionSites();
        if (site) {
            // Rampart/wall/road sites occupy the tile (one site per tile) and
            // starve labs forever on a 5-site cap. Lab first; rampart re-sites
            // on the finished lab. Do not createConstructionSite this tick —
            // same-tick place is ERR_INVALID_TARGET and the removed site
            // re-queues, which spammed "removed 1 site(s) for labs/extractor".
            if (site.structureType === STRUCTURE_LAB) {
                return {placed: 0, reason: 'site', busy: true};
            }
            if (!clearedBlocker
                && (site.structureType === STRUCTURE_RAMPART
                    || site.structureType === STRUCTURE_WALL
                    || site.structureType === STRUCTURE_EXTENSION
                    || site.structureType === STRUCTURE_ROAD)) {
                if (!isPlannerShadow(room)) {
                    try {
                        if (site.remove() === OK) {
                            creditRemovedConstructionSites(room, 1);
                            clearedBlocker = true;
                        }
                    } catch (e) { /* ignore */
                    }
                }
            }
            continue;
        }
        // lookFor is live; checkForAllStructure can still see a wall we just destroyed.
        const structs = pos.lookFor(LOOK_STRUCTURES);
        let blocked = false;
        let haveLab = false;
        for (let s = 0; s < structs.length; s++) {
            const t = structs[s].structureType;
            if (t === STRUCTURE_LAB) {
                haveLab = true;
                continue;
            }
            if (t === STRUCTURE_ROAD) {
                if (!isPlannerShadow(room)) {
                    try {
                        if (require('planRoads').mayRemoveBuilt(room, structs[s], 'lab-tile')) structs[s].destroy();
                    } catch (e) { /* the road moves off this lab */
                    }
                }
                continue;
            }
            if (t === STRUCTURE_RAMPART) continue;
            if ((t === STRUCTURE_WALL || t === STRUCTURE_EXTENSION) && !isPlannerShadow(room)) {
                try {
                    if (!require('planRoads').mayRemoveBuilt(room, structs[s], 'lab-tile')) {
                        blocked = true;
                        break;
                    }
                    structs[s].destroy();
                } catch (e) { /* ignore */
                }
                continue;
            }
            blocked = true;
            break;
        }
        if (haveLab) {
            already++;
            continue;
        }
        if (blocked) {
            hardBlocked++;
            continue;
        }
        const after = pos.lookFor(LOOK_STRUCTURES);
        for (let s = 0; s < after.length; s++) {
            const t = after[s].structureType;
            if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART) continue;
            blocked = true;
            break;
        }
        if (blocked) {
            hardBlocked++;
            continue;
        }
        // Terrain only — checkForImpassible caches a just-destroyed extension
        // for up to 10 ticks and would skip the tile we just freed.
        if (partial && pos.checkForWall && pos.checkForWall()) continue;

        const res = tryPlace(room, 'labs', pos, STRUCTURE_LAB);
        if (res.ok) {
            noteLayerTile(room, 'labs', pos);
            details.push({x: pos.x, y: pos.y, status: res.shadow ? 'shadow' : 'placed'});
            // Place the whole cluster this tick. A later road phase will
            // otherwise pave the tiles we have not sited yet.
            continue;
        }
        details.push({x: pos.x, y: pos.y, status: 'fail', code: res.code});
        if (res.code === FailureCodes.SITE_BUDGET_ROOM
            || res.code === FailureCodes.SITE_BUDGET_GLOBAL
            || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
            break;
        }
    }
    let placed = 0;
    for (let i = 0; i < details.length; i++) {
        if (details[i].status === 'placed' || details[i].status === 'shadow') placed++;
    }
    // A road on one stamp tile used to freeze nine labs. Drop that anchor and
    // let the search continue from its cursor. A site-budget pause is not a miss.
    if (hardBlocked && already + placed < planned.length) {
        let budgetFail = false;
        for (let i = 0; i < details.length; i++) {
            const code = details[i].code;
            if (code === FailureCodes.SITE_BUDGET_ROOM
                || code === FailureCodes.SITE_BUDGET_GLOBAL
                || code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
                budgetFail = true;
                break;
            }
        }
        if (!budgetFail) {
            const held = room.memory && room.memory.labClusterCache && room.memory.labClusterCache.base;
            if (held) return {placed: placed, details, reason: 'base'};
            try {
                require('planAnchors').abandonLabCluster(room);
            } catch (e) { /* keep the partial cluster if the helper is missing */
            }
            return {placed: placed, details, reason: 'incomplete'};
        }
    }
    if (placed) return {placed: placed, details};
    if (already >= planned.length) return {placed: 0, details, reason: 'have'};

    let budgetFail = false;
    for (let i = 0; i < details.length; i++) {
        const code = details[i].code;
        if (code === FailureCodes.SITE_BUDGET_ROOM
            || code === FailureCodes.SITE_BUDGET_GLOBAL
            || code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
            budgetFail = true;
            break;
        }
    }
    // Unclaim/reclaim leaves a committed hub whose stamp is hard-blocked.
    // Do not drop after a same-tick site reclaim — that tile is free next visit.
    if (!budgetFail && !clearedBlocker) {
        const held = room.memory && room.memory.labClusterCache && room.memory.labClusterCache.base;
        if (held) return {placed: placed, details, reason: 'base'};
        try {
            require('planAnchors').abandonLabCluster(room);
        } catch (e) {
            if (room.memory) {
                delete room.memory.labHub;
                delete room.memory.labHubPartial;
                delete room.memory.labHubSearchFailed;
            }
        }
        if (typeof log !== 'undefined' && log.a) {
            log.a(room.name + ' lab hub has no placeable tiles; will re-search', 'PLANNER');
        }
    }
    return {placed: 0, details, reason: 'no-tile'};
}

// ---------------------------------------------------------------------------
// Mineral
// ---------------------------------------------------------------------------

function extractorOn(pos) {
    if (!pos) return null;
    const structs = pos.lookFor(LOOK_STRUCTURES);
    for (let i = 0; i < structs.length; i++) {
        if (structs[i].structureType === STRUCTURE_EXTRACTOR) return structs[i];
    }
    return null;
}

function extractorSiteOn(pos) {
    if (!pos || !pos.checkForConstructionSites) return null;
    const site = pos.checkForConstructionSites();
    return site && site.structureType === STRUCTURE_EXTRACTOR ? site : null;
}

function tileBlocksExtractor(pos) {
    if (!pos) return true;
    const structs = pos.lookFor(LOOK_STRUCTURES);
    for (let i = 0; i < structs.length; i++) {
        const t = structs[i].structureType;
        if (t === STRUCTURE_RAMPART || t === STRUCTURE_ROAD || t === STRUCTURE_EXTRACTOR) continue;
        return true;
    }
    return false;
}

function isSourceOrControllerPad(room, pos) {
    if (!room || !pos) return false;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        if (pos.isNearTo(sources[i])) return true;
    }
    return !!(room.controller && pos.isNearTo(room.controller));
}

function rememberedThoriumPos(room) {
    const mem = room.memory && room.memory.thoriumPos;
    if (!mem || mem.x == null || mem.y == null) return null;
    return new RoomPosition(mem.x, mem.y, mem.roomName || room.name);
}

function posKey(pos) {
    return pos ? (pos.x + 'x' + pos.y) : '';
}

/** Remove an extractor (and leftover site) plus its pad container at `pos`. */
function vacateExtractorPad(room, pos) {
    if (!pos || isPlannerShadow(room)) return false;
    let changed = false;
    const site = extractorSiteOn(pos);
    if (site) {
        try {
            if (site.remove() === OK) {
                creditRemovedConstructionSites(room, 1);
                changed = true;
            }
        } catch (e) { /* ignore */
        }
    }
    const extractor = extractorOn(pos);
    if (extractor) {
        try {
            if (require('planRoads').mayRemoveBuilt(room, extractor, 'extractor') && extractor.destroy() === OK) {
                changed = true;
                if (typeof log !== 'undefined' && log.a) {
                    log.a(`${room.name} removing extractor at ${pos.x},${pos.y} (thorium depleted)`, 'PLANNER');
                }
            }
        } catch (e) { /* ignore */
        }
    }
    const containers = room.containers || [];
    for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        if (!c || !c.pos || c.pos.getRangeTo(pos) !== 1) continue;
        if (isSourceOrControllerPad(room, c.pos)) continue;
        try {
            if (require('planRoads').mayRemoveBuilt(room, c, 'extractor-pad') && c.destroy() === OK) {
                changed = true;
                if (room.memory.extractorContainer === c.id) room.memory.extractorContainer = undefined;
            }
        } catch (e) { /* ignore */
        }
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || s.structureType !== STRUCTURE_CONTAINER) continue;
        if (s.pos.getRangeTo(pos) !== 1) continue;
        if (isSourceOrControllerPad(room, s.pos)) continue;
        try {
            if (s.remove() === OK) {
                creditRemovedConstructionSites(room, 1);
                changed = true;
            }
        } catch (e) { /* ignore */
        }
    }
    if (changed && room._invalidateStructureCaches) room._invalidateStructureCaches();
    return changed;
}

function thoriumDepositGone(thorium) {
    return !thorium || !(thorium.mineralAmount > 0);
}

/** Extractor / pad leftover after Thorium vanishes (FIND_MINERALS may drop it). */
function vacateLeftoverThoriumPads(room, mineral) {
    const keep = mineral && mineral.pos;
    const seen = {};
    const queue = [];
    const add = (pos) => {
        if (!pos) return;
        const key = posKey(pos);
        if (seen[key]) return;
        if (keep && pos.isEqualTo(keep)) return;
        seen[key] = true;
        queue.push(pos);
    };

    add(room.thorium && room.thorium.pos);
    add(rememberedThoriumPos(room));

    const extractors = (room._structuresOfType && room._structuresOfType(STRUCTURE_EXTRACTOR))
        || (room.extractor ? [room.extractor] : []);
    for (let i = 0; i < extractors.length; i++) {
        add(extractors[i] && extractors[i].pos);
    }

    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i] && sites[i].structureType === STRUCTURE_EXTRACTOR) add(sites[i].pos);
    }

    const rememberedPad = Game.getObjectById(room.memory.extractorContainer);
    if (rememberedPad && rememberedPad.pos && !(keep && rememberedPad.pos.getRangeTo(keep) === 1)
        && !isPlannerShadow(room) && !isSourceOrControllerPad(room, rememberedPad.pos)) {
        try {
            if (require('planRoads').mayRemoveBuilt(room, rememberedPad, 'extractor-pad') && rememberedPad.destroy() === OK) {
                room.memory.extractorContainer = undefined;
                if (room._invalidateStructureCaches) room._invalidateStructureCaches();
            }
        } catch (e) { /* ignore */
        }
    }

    let changed = false;
    for (let i = 0; i < queue.length; i++) {
        if (vacateExtractorPad(room, queue[i])) changed = true;
    }
    if (changed) delete room.memory.thoriumPos;
    return changed;
}

function isBudgetFail(res) {
    return res && (res.code === FailureCodes.SITE_BUDGET_ROOM
        || res.code === FailureCodes.SITE_BUDGET_GLOBAL
        || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER);
}

function tryPlaceExtractor(room, pos, kind) {
    if (!pos || extractorOn(pos)) return null;
    const site = pos.checkForConstructionSites && pos.checkForConstructionSites();
    if (site) {
        if (site.structureType === STRUCTURE_EXTRACTOR) {
            return {placed: 0, kind, reason: 'site'};
        }
        if (!isPlannerShadow(room)
            && (site.structureType === STRUCTURE_ROAD
                || site.structureType === STRUCTURE_WALL
                || site.structureType === STRUCTURE_RAMPART)) {
            try {
                if (site.remove() === OK) creditRemovedConstructionSites(room, 1);
            } catch (e) { /* ignore */
            }
            return {placed: 0, kind, reason: 'cleared-site'};
        }
        return {placed: 0, kind, reason: 'site'};
    }
    if (tileBlocksExtractor(pos)) return {placed: 0, kind, reason: 'extractor-blocked'};
    const res = tryPlace(room, 'mineral', pos, STRUCTURE_EXTRACTOR);
    if (res.ok) {
        noteLayerTile(room, 'mineral', pos);
        return {placed: 1, kind, shadow: res.shadow};
    }
    return {placed: 0, kind, reason: 'fail', code: res.code};
}

function placeMineral(room) {
    const level = controllerRcl(room);
    // Extractors unlock at RCL 6. Do not wait for storage — season Thorium
    // miners spawn at 6 and recycle if this site never lands.
    if (level < 6) return {placed: 0, reason: 'rcl'};

    const mineral = room.mineral;
    const thorium = room.thorium;
    if (!mineral && !thorium) return {placed: 0, reason: 'no-mineral'};

    // One extractor per room. Thorium is non-renewable: sit it first (with a
    // container so harvest does not drop and decay), then destroy and move
    // onto the regular mineral once the deposit is gone.
    if (thorium && thorium.mineralAmount > 0) {
        room.memory.thoriumPos = {x: thorium.pos.x, y: thorium.pos.y, roomName: room.name};
        if (!(extractorOn(thorium.pos) || extractorSiteOn(thorium.pos))) {
            const r = tryPlaceExtractor(room, thorium.pos, 'thorium-extractor');
            if (r) return r;
            return {placed: 0, reason: 'thorium-blocked'};
        }
        const thoriumExtractor = extractorOn(thorium.pos);
        if (!thoriumExtractor) return {placed: 0, reason: 'site', kind: 'thorium-extractor'};
        return placeExtractorContainer(room, thoriumExtractor);
    }

    if (thoriumDepositGone(thorium)) {
        vacateLeftoverThoriumPads(room, mineral);
    }

    if (!mineral) return {placed: 0, reason: 'no-mineral'};

    const placed = tryPlaceExtractor(room, mineral.pos, 'extractor');
    if (placed && (placed.placed || isBudgetFail(placed) || placed.reason === 'site')) return placed;

    const extractor = extractorOn(mineral.pos);
    if (!extractor) return {placed: 0, reason: 'extractor-blocked'};

    return placeExtractorContainer(room, extractor);
}

function placeExtractorContainer(room, extractor) {
    if (!extractor) return {placed: 0, reason: 'extractor-blocked'};
    let extractorContainer = Game.getObjectById(room.memory.extractorContainer);
    if (extractorContainer && extractorContainer.pos.getRangeTo(extractor) !== 1) {
        room.memory.extractorContainer = undefined;
        extractorContainer = undefined;
    }
    if (extractorContainer) return {placed: 0, reason: 'have-container'};

    const near = (global.posStructuresInRange
            ? global.posStructuresInRange(extractor.pos, 1, {filter: {structureType: STRUCTURE_CONTAINER}})
            : extractor.pos.findInRange(FIND_STRUCTURES, 1)
    ).find(s => s.structureType === STRUCTURE_CONTAINER);
    if (near) {
        room.memory.extractorContainer = near.id;
        return {placed: 0, reason: 'have-container'};
    }
    room.memory.extractorContainer = undefined;
    const extractorSites = global.posConstructionSitesInRange
        ? global.posConstructionSitesInRange(extractor.pos, 1, {filter: {structureType: STRUCTURE_CONTAINER}})
        : extractor.pos.findInRange(FIND_CONSTRUCTION_SITES, 1);
    if (extractorSites.find(s => s.structureType === STRUCTURE_CONTAINER)) {
        return {placed: 0, reason: 'container-site'};
    }

    const spots = room.lookForAtArea(
        LOOK_TERRAIN,
        extractor.pos.y - 1, extractor.pos.x - 1,
        extractor.pos.y + 1, extractor.pos.x + 1,
        true
    );
    let lastFail = null;
    for (const key in spots) {
        const position = new RoomPosition(spots[key].x, spots[key].y, room.name);
        if (position.getRangeTo(extractor) !== 1 || position.checkForImpassible()) continue;
        if (position.checkForConstructionSites && position.checkForConstructionSites()) continue;
        if (position.checkForAllStructure && position.checkForAllStructure()) continue;
        const res = tryPlace(room, 'mineral', position, STRUCTURE_CONTAINER);
        if (res.ok) {
            noteLayerTile(room, 'mineral', position);
            return {placed: 1, kind: 'container', x: position.x, y: position.y, shadow: res.shadow};
        }
        lastFail = res;
        if (res.code === FailureCodes.SITE_BUDGET_ROOM
            || res.code === FailureCodes.SITE_BUDGET_GLOBAL
            || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
            return {placed: 0, kind: 'container', reason: 'fail', code: res.code};
        }
    }
    return {
        placed: 0,
        reason: lastFail ? 'fail' : 'no-container-pos',
        code: lastFail && lastFail.code,
    };
}

// ---------------------------------------------------------------------------
// Combined aux economy pass
// ---------------------------------------------------------------------------

/**
 * Full economy aux for a V2 room.
 * Controller container is placed before source containers when missing: RCL climb
 * (especially RCL4 upgrade) is gated harder by controller energy than by source pads,
 * and a single room site slot must not be spent on a second source while upgrade starves.
 * Source pads may site at RCL2 after extensions; drones leave those sites alone until
 * RCL3 so harvesters finish them from regen overflow.
 * @param {Room} room
 */
function placeEconomy(room) {
    if (room.memory.controllerLink && !Game.getObjectById(room.memory.controllerLink)) {
        room.memory.controllerLink = undefined;
    }
    if (room.memory.hubLink && !Game.getObjectById(room.memory.hubLink)) {
        room.memory.hubLink = undefined;
    }
    // Core stamps place the hub receiver; bind the id even when storage (and
    // therefore placeLinks) is not up yet.
    bindHubLinkMemory(room);
    // Free cap of stray/duplicate links before the hub stamp / placeLinks run.
    let linkCleanup = {removed: 0, sites: 0, reason: 'rcl'};
    if (controllerRcl(room) >= 5) {
        linkCleanup = cleanupMisplacedLinks(room);
    }

    // Prefer controller when both are missing (one site/tick).
    const controller = placeControllerContainer(room);
    const sources = placeSourceContainers(room);

    const rcl = controllerRcl(room);
    let mineral = {placed: 0, reason: 'rcl'};
    let labs = {placed: 0, reason: 'no-storage'};
    let links = {placed: 0, reason: 'no-storage'};

    if (rcl >= 6) mineral = placeMineral(room);

    if (room.storage) {
        // RCL6 unlocks 3 labs. Skipping them until 8 left GH/GH2O in store
        // while upgraders waited on boosts that could never land.
        if (rcl >= 6) labs = placeLabs(room);
        links = placeLinks(room);
    }

    const placed = (sources.placed || 0)
        + (controller.placed || 0)
        + (mineral.placed || 0)
        + (labs.placed || 0)
        + (links.placed || 0);

    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (plan) {
        plan.meta.lastEconomy = {
            tick: Game.time,
            sources: sources.placed,
            controller: controller.placed,
            controllerReason: controller.reason,
            controllerXY: controller.x != null ? {x: controller.x, y: controller.y} : undefined,
            mineral: mineral.placed,
            labs: labs.placed,
            labsReason: labs.reason,
            links: links.placed,
            linkCleanup: linkCleanup.removed || linkCleanup.sites
                ? {removed: linkCleanup.removed, sites: linkCleanup.sites, reason: linkCleanup.reason}
                : undefined,
            placed,
        };
    }

    return {
        placed,
        sources,
        controller,
        mineral,
        labs,
        links,
        linkCleanup,
    };
}

/**
 * Closed set of intentional V2 vs V1 economy deltas (Chunk 5 exit checklist).
 */
const ECONOMY_PARITY_NOTES = [
    'siteBudget + shadow for all places (not planUtils.tryCreate)',
    'always place a dedicated controller link; hub receiver is never the upgrade pad',
    'second source link whenever a slot remains (shared/skipped controller frees RCL6)',
    'remote exit links RCL>=8 explicit (V1 comment only)',
    'source link uses resolveSourceContainer (V1 memory-only could miss after wipe)',
    'mineral container tries next free tile on non-budget fail (V1 first tile only)',
    'order: controller → sources → mineral (RCL6, no storage gate) → [storage] labs → links',
    'missing containers: early phase before core/extensions + site-slot reclaim of idle roads/barriers',
    'source pads site at RCL2 after extensions; drones skip them until RCL3 (harvester regen build)',
    'source within 2 of controller: shared controller/source link; controller container avoids that tile',
    'stray/duplicate links destroyed (one/tick) so hub/source/controller can use the cap',
    'hub stamp tile (0,1) wins over ring fallbacks; fallbacks only when that tile is a wall',
    'links prefer tiles off the owned road net; on-road placement invalidates the road fingerprint',
];

/**
 * Dry diagnosis of controller-container readiness (no world mutates except none).
 * @param {Room} room
 */
function diagnoseControllerContainer(room) {
    if (!room || !room.controller) return {reason: 'no-controller'};
    const rcl = room.controller.level;
    if (rcl < 2 || rcl >= 8) return {reason: 'rcl', rcl};
    if (shouldSkipControllerContainer(room)) return {reason: 'shared-source-link', rcl};
    if (resolveControllerContainer(room, false)) return {reason: 'have'};
    if (hasControllerContainerSite(room)) return {reason: 'site'};
    if (controllerContainersAdjacent(room).length) return {reason: 'adjacent'};
    const candidates = getControllerPlacementPositions(room);
    const sample = candidates.slice(0, 8).map(p => ({
        x: p.x,
        y: p.y,
        range: p.getRangeTo(room.controller),
        cls: classifyControllerContainerTile(p),
    }));
    const ready = sample.filter(s => s.cls.status === 'ready').length;
    const soft = sample.filter(s => s.cls.status === 'soft').length;
    return {
        reason: candidates.length ? (ready ? 'can-place' : (soft ? 'needs-reclaim' : 'blocked')) : 'no-candidates',
        rcl,
        candidates: candidates.length,
        ready,
        soft,
        sample,
    };
}

function inspectEconomy(room) {
    const energyLevel = room.level != null ? room.level : undefined;
    const level = room.controller ? room.controller.level : energyLevel;
    const skipControllerNearHub = isControllerLinkSkippedNearHub(room, level);
    return {
        room: room.name,
        level,
        energyLevel,
        hasStorage: !!room.storage,
        skipControllerNearHub,
        controllerRangeToHub: (room.hub && room.controller) ? room.controller.pos.getRangeTo(room.hub) : undefined,
        hubLinkRangeToController: hubLinkRangeToController(room),
        controllerLinkMaxRange: CONTROLLER_LINK_MAX_RANGE,
        neighborSource: (getControllerNeighborSource(room) || {}).id,
        sharedSourceControllerLink: hasSharedSourceControllerLink(room) || undefined,
        sources: (room.sources || []).map(s => ({
            id: s.id,
            container: s.memory && s.memory.container,
            link: s.memory && s.memory.link,
            resolvedContainer: !!(resolveSourceContainer(s, room, false)),
        })),
        controllerContainer: room.memory.controllerContainer,
        controllerLink: room.memory.controllerLink,
        hubLink: room.memory.hubLink,
        controllerContainerDiag: diagnoseControllerContainer(room),
        labHub: (() => {
            try {
                const res = require('planDoc').getLabHub(room);
                return res && res.hub;
            } catch (e) {
                return room.memory.labHub;
            }
        })(),
        labHubPartial: (() => {
            try {
                const res = require('planDoc').getLabHub(room);
                return !!(res && res.partial);
            } catch (e) {
                return !!room.memory.labHubPartial;
            }
        })(),
        labs: room.labs ? room.labs.length : 0,
        labAllowed: CONTROLLER_STRUCTURES[STRUCTURE_LAB][level] || 0,
        extractor: !!(room.extractor),
        extractorContainer: room.memory.extractorContainer,
        links: room.links ? room.links.length : 0,
        linkLimit: CONTROLLER_STRUCTURES[STRUCTURE_LINK][level] || 0,
        linkRoles: (() => {
            if (level < 5) return undefined;
            const c = classifyRoomLinks(room);
            return {
                hubMissing: c.hubMissing,
                skipControllerNearHub: c.skipControllerNearHub || undefined,
                keep: (room.links || []).filter(l => c.keep[l.id]).map(l => ({
                    id: l.id,
                    x: l.pos.x,
                    y: l.pos.y,
                    role: c.keep[l.id],
                })),
                extras: c.extras.map(e => ({
                    id: e.link.id,
                    x: e.link.pos.x,
                    y: e.link.pos.y,
                    reason: e.reason,
                })),
            };
        })(),
        gates: {
            sourceContainers: level >= 2,
            controllerContainer: level >= 2 && level < 8 && !shouldSkipControllerContainer(room),
            links: level >= 5 && !!room.storage,
            mineral: level >= 6,
            mineralLabs: level >= 6 && !!room.storage,
            secondSourceLink: level >= 6 && !!room.storage,
            remoteLinks: level >= 8,
        },
        budget: {
            sources: siteBudget.available(room, 'sources'),
            controller: siteBudget.available(room, 'controller'),
            links: siteBudget.available(room, 'links'),
            labs: siteBudget.available(room, 'labs'),
            mineral: siteBudget.available(room, 'mineral'),
        },
        last: room.memory.plan && room.memory.plan.meta && room.memory.plan.meta.lastEconomy,
        parityNotes: ECONOMY_PARITY_NOTES,
    };
}

module.exports = {
    placeSourceContainers,
    placeControllerContainer,
    placeLinks,
    placeLabs,
    placeMineral,
    placeEconomy,
    inspectEconomy,
    diagnoseControllerContainer,
    isControllerLinkSkippedNearHub,
    bindHubLinkMemory,
    cleanupMisplacedLinks,
    classifyRoomLinks,
    ECONOMY_PARITY_NOTES,
};
