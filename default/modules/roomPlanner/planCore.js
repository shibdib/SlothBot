/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Planner V2 core stamps + dynamic specials (PR7).
 *
 * Plan: bunker/core template world tiles + dynamic special assignments (from planExtensions).
 * Act: siteBudget under layers `core` and `specials`.
 */

const {
    hubLinkOffset,
    reservedHubTileKeys,
    stampForRoom,
    roomLayoutMode,
    FASTFILL_BUFFER_OFFSETS,
    FASTFILL_CORE_OFFSETS,
    fastfillBatteryLinkAllowed,
    fastfillSquareLinkAllowed,
    isOnFastfillStamp,
    hubLinkOffsetForRoom,
    geomForRoom,
    fastfillRotationOf,
    fastfillVariantOf,
} = require('planTemplates');
const {
    isAttackRecoveryMode,
    shouldSkipStructure,
    safeStructureMy,
    invalidateRoomConstructionSiteCache,
} = require('planUtils');
const {
    getDynamicSpecialAssignments,
    shouldDeferDynamicSpecials,
    specialsHeldForCore,
    getExtensionDeficit,
    DYNAMIC_SPECIAL_EXTENSION_DEFICIT_GATE,
    DYNAMIC_SPECIAL_SITE_TYPES,
    isHubRelativeExtensionParity,
} = require('planGeomExtensions');

const {ensurePlan, getPlan, pushFailure, FailureCodes, packTiles, getPlanMode, rebuildActive, rebuildOnPlan, finishRebuildIfDone, rebuildPhaseHold, rebuildExtensionsDone} = require('planDoc');
const siteBudget = require('planSiteBudget');
const {isPlannerShadow} = require('planFlag');
const {hasSpawnOrSpawnSite} = require('planActors');

const LAYOUT_SKIP_TYPES = [STRUCTURE_CONTAINER, STRUCTURE_RAMPART, STRUCTURE_WALL, STRUCTURE_ROAD];
/** Types owned by other V2 layers — never placed by core stamps. */
const LAYER_OWNED_TYPES = [STRUCTURE_EXTENSION, STRUCTURE_TOWER];
/** Prefer economy unlock stamps before observer/factory/etc. in the same tick. */
const CORE_PLACE_PRIORITY = {
    [STRUCTURE_STORAGE]: 100,
    [STRUCTURE_TERMINAL]: 90,
    [STRUCTURE_SPAWN]: 80,
    [STRUCTURE_LINK]: 70,
};
const MAX_CORE_SITES_PER_TICK = 3;
const MAX_SPECIAL_SITES_PER_TICK = 2;
const STAMP_SPECIAL_FALLBACK = {
    [STRUCTURE_FACTORY]: 1,
    [STRUCTURE_OBSERVER]: 1,
    [STRUCTURE_NUKER]: 1,
    [STRUCTURE_POWER_SPAWN]: 1,
};

/**
 * specialsHeldForCore with a bounded rebuild release: once the phase hold
 * lifts (extensions done, on-plan core built), specials must place or the
 * rebuild waits forever on replacing the off-plan special it forbids.
 */
function specialsHeld(room) {
    if (!specialsHeldForCore(room)) return false;
    if (!rebuildActive(room)) return true;
    if (!room.storage || !room.terminal) return true;
    if (rebuildOnPlan(room, STRUCTURE_STORAGE, room.storage.pos) === false) return true;
    if (rebuildOnPlan(room, STRUCTURE_TERMINAL, room.terminal.pos) === false) return true;
    // The 'storage' phase hold lifts once extensions are done and the
    // on-plan terminal stands, which is the release point for specials.
    return rebuildPhaseHold(room, 'storage') !== null;
}

function stampSpecialTileOpen(room, x, y, type) {
    if (x < 2 || x > 47 || y < 2 || y > 47) return false;
    const terrain = Game.map.getRoomTerrain(room.name);
    const wallBit = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    if ((terrain.get(x, y) & wallBit) !== 0) return false;
    const pos = new RoomPosition(x, y, room.name);
    const structs = pos.lookFor(LOOK_STRUCTURES) || [];
    for (let i = 0; i < structs.length; i++) {
        const t = structs[i].structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART) continue;
        if (t === STRUCTURE_EXTENSION) continue;
        return false;
    }
    const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_EXTENSION) continue;
        if (t === type) return false;
        return false;
    }
    return true;
}

/** When the stamp tile is a wall, take the next hub-ring extension-color tile. */
function findStampSpecialFallback(room, hub, type, need) {
    const out = [];
    if (!hub || !need) return out;
    const reserved = reservedHubTileKeys(hub);
    const take = (wantParity) => {
        for (let r = 1; r <= 8 && out.length < need; r++) {
            for (let dy = -r; dy <= r && out.length < need; dy++) {
                for (let dx = -r; dx <= r && out.length < need; dx++) {
                    if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                    const x = hub.x + dx;
                    const y = hub.y + dy;
                    if (reserved.has(`${x},${y}`)) continue;
                    if (!!isHubRelativeExtensionParity(hub, x, y) !== wantParity) continue;
                    if (!stampSpecialTileOpen(room, x, y, type)) continue;
                    out.push({x, y});
                }
            }
        }
    };
    take(true);
    if (out.length < need) take(false);
    return out;
}

function getStructureCounts(room) {
    const counts = {};
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const t = structs[i].structureType;
        counts[t] = (counts[t] || 0) + 1;
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        counts[t] = (counts[t] || 0) + 1;
    }
    return counts;
}

function getTemplate(room) {
    return stampForRoom(room);
}

/**
 * Stamp entries that still need sites for this RCL (plan side).
 * @param {Room} room
 * @returns {{structureType: string, tiles: {x:number,y:number}[], needed: number, have: number}[]}
 */
function computeCoreStampPlan(room) {
    if (!room.controller) return [];
    const level = room.controller.level;
    // C4: room.hub is plan-first; getHub fallback if prototype not ready.
    const hub = room.hub || (() => {
        try {
            return require('planDoc').getHub(room);
        } catch (e) {
            return room.memory.bunkerHub;
        }
    })();
    if (!hub) return [];

    const counts = getStructureCounts(room);
    const tmpl = getTemplate(room);
    const skipTypes = room.memory.dynamicLayout
        ? LAYOUT_SKIP_TYPES.concat(LAYER_OWNED_TYPES)
        : (level < 5
            ? LAYOUT_SKIP_TYPES.concat(LAYER_OWNED_TYPES, [STRUCTURE_LINK])
            : LAYOUT_SKIP_TYPES.concat(LAYER_OWNED_TYPES));

    // Attack recovery: only critical stamps.
    let entries = tmpl.filter(s => !skipTypes.includes(s.structureType));
    if (level >= 5 && isAttackRecoveryMode(room)) {
        const keep = [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_TERMINAL];
        entries = tmpl.filter(s => keep.includes(s.structureType) && !LAYER_OWNED_TYPES.includes(s.structureType));
    }

    const plan = [];
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const type = entry.structureType;
        if (shouldSkipStructure(room, entry)) continue;
        const allowed = CONTROLLER_STRUCTURES[type] ? (CONTROLLER_STRUCTURES[type][level] || 0) : 0;
        if (allowed <= 0) continue;
        const have = counts[type] || 0;

        const tiles = [];
        if (type === STRUCTURE_LINK) {
            // Hub receiver is one specific tile. Other links must not satisfy the stamp.
            const off = hubLinkOffsetForRoom(room);
            const lx = hub.x + off.x;
            const ly = hub.y + off.y;
            if (lx < 1 || lx > 48 || ly < 1 || ly > 48) continue;
            const hubPos = new RoomPosition(lx, ly, room.name);
            const onTileStructs = hubPos.lookFor(LOOK_STRUCTURES) || [];
            let existingLink = null;
            for (let s = 0; s < onTileStructs.length; s++) {
                if (onTileStructs[s].structureType === STRUCTURE_LINK) {
                    existingLink = onTileStructs[s];
                    break;
                }
            }
            if (existingLink) {
                if (room.memory.hubLink !== existingLink.id) room.memory.hubLink = existingLink.id;
                continue;
            }
            const onTileSite = (hubPos.lookFor(LOOK_CONSTRUCTION_SITES) || [])
                .some(s => s.structureType === STRUCTURE_LINK);
            if (onTileSite) continue;
            if (have >= allowed) continue;
            tiles.push({x: lx, y: ly});
        } else {
            // Room-wide cap still applies (cannot place a second storage). Empty
            // stamp tiles still fill when cap remains — an off-stamp spawn at
            // RCL7 must not block the hub-adjacent stamp.
            const remaining = allowed - have;
            if (remaining <= 0) continue;
            for (let p = 0; p < entry.pos.length && tiles.length < remaining; p++) {
                const off = entry.pos[p];
                const x = hub.x + off.x;
                const y = hub.y + off.y;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const tileMask = Game.map.getRoomTerrain(room.name).get(x, y) | 0;
                const wallBit = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
                if ((tileMask & wallBit) !== 0) continue;
                const pos = new RoomPosition(x, y, room.name);
                const onTile = (pos.lookFor(LOOK_STRUCTURES) || [])
                    .some(s => s.structureType === type);
                if (onTile) continue;
                const onSite = (pos.lookFor(LOOK_CONSTRUCTION_SITES) || [])
                    .some(s => s.structureType === type);
                if (onSite) continue;
                // A link/spawn already on the stamp observer tile is not a
                // wall, so pushing it here skipped fallback and left 0/1.
                if (STAMP_SPECIAL_FALLBACK[type] && !stampSpecialTileOpen(room, x, y, type)) continue;
                tiles.push({x, y});
            }
            if (!tiles.length && remaining > 0 && STAMP_SPECIAL_FALLBACK[type]) {
                const alt = findStampSpecialFallback(room, hub, type, remaining);
                for (let a = 0; a < alt.length; a++) tiles.push(alt[a]);
            }
        }
        if (!tiles.length) continue;
        plan.push({
            structureType: type,
            tiles,
            needed: allowed,
            have,
            deficit: allowed - have,
        });
    }
    // Storage/terminal first so a single MAX_CORE_SITES_PER_TICK batch does not
    // spend the whole tick on observer/factory while economy stays blocked.
    plan.sort((a, b) => {
        const pa = CORE_PLACE_PRIORITY[a.structureType] || 0;
        const pb = CORE_PLACE_PRIORITY[b.structureType] || 0;
        return pb - pa;
    });
    return plan;
}

/**
 * Dynamic special assignments ready for placement (plan side).
 * @param {Room} room
 */
function computeSpecialsPlan(room) {
    const mode = roomLayoutMode(room);
    if (mode !== 'dynamic' || !room.controller) {
        return {assignments: [], deferred: false, reason: 'not-dynamic'};
    }
    const assignments = getDynamicSpecialAssignments(room) || [];
    const deferred = shouldDeferDynamicSpecials(room);
    return {
        assignments,
        deferred,
        reason: assignments.length ? (deferred ? 'extension-deficit' : null) : 'no-slots',
        deficit: deferred ? getExtensionDeficit(room) : undefined,
        gate: DYNAMIC_SPECIAL_EXTENSION_DEFICIT_GATE,
    };
}

function syncCorePlanToDoc(room, stampPlan, specialsPlan) {
    const plan = ensurePlan(room, {resync: false}) || getPlan(room);
    if (!plan || !plan.layers) return null;

    const coreTiles = [];
    for (let i = 0; i < stampPlan.length; i++) {
        const e = stampPlan[i];
        for (let t = 0; t < e.tiles.length; t++) {
            coreTiles.push(e.tiles[t]);
        }
    }
    plan.layers.core.packed = coreTiles.length ? packTiles(coreTiles) : [];
    plan.layers.core.rev = (plan.layers.core.rev || 0) + 1;
    plan.layers.core.extra = stampPlan.map(e => ({
        type: e.structureType,
        deficit: e.deficit,
        tiles: e.tiles.length,
    }));

    const specialTiles = (specialsPlan.assignments || []).map(a => ({x: a.x, y: a.y}));
    plan.layers.specials.packed = specialTiles.length ? packTiles(specialTiles) : [];
    plan.layers.specials.rev = (plan.layers.specials.rev || 0) + 1;
    plan.layers.specials.extra = {
        deferred: specialsPlan.deferred,
        reason: specialsPlan.reason,
        assignments: specialsPlan.assignments,
    };
    plan.meta.lastSyncTick = Game.time;
    return plan;
}

function tileIsFreeFor(pos, structureType) {
    if (pos.checkForWall && pos.checkForWall()) return false;
    const site = pos.checkForConstructionSites && pos.checkForConstructionSites();
    if (site) return site.structureType === structureType;
    const struct = pos.checkForAllStructure && pos.checkForAllStructure();
    // checkForAllStructure may return one structure; use look when available
    if (pos.lookFor) {
        const structs = pos.lookFor(LOOK_STRUCTURES) || [];
        for (let i = 0; i < structs.length; i++) {
            const s = structs[i];
            if (s.structureType === structureType) return false; // already built
            if (s.structureType === STRUCTURE_ROAD || s.structureType === STRUCTURE_RAMPART) continue;
            return false;
        }
        const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];
        for (let i = 0; i < sites.length; i++) {
            if (sites[i].structureType === structureType) return false; // site exists
            return false; // wrong site blocks
        }
        return true;
    }
    if (struct) return false;
    return true;
}

const BUNKER_OBSERVER_CORNERS = [
    {x: 5, y: 5}, {x: 5, y: -5}, {x: -5, y: 5}, {x: -5, y: -5},
];

function isReservedHubTile(hub, x, y) {
    return !!(hub && reservedHubTileKeys(hub).has(`${x},${y}`));
}

function scoreObserverDest(room, pos, hub) {
    if (!pos || isReservedHubTile(hub, pos.x, pos.y)) return -1;
    if (pos.x < 1 || pos.x > 48 || pos.y < 1 || pos.y > 48) return -1;
    if (pos.checkForWall && pos.checkForWall()) return -1;
    const structs = pos.lookFor(LOOK_STRUCTURES) || [];
    let reclaimable = false;
    for (let i = 0; i < structs.length; i++) {
        const type = structs[i].structureType;
        if (type === STRUCTURE_OBSERVER) return 100;
        if (type === STRUCTURE_ROAD || type === STRUCTURE_RAMPART) continue;
        if (type === STRUCTURE_EXTENSION || type === STRUCTURE_CONTAINER) {
            reclaimable = true;
            continue;
        }
        return -1;
    }
    const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === STRUCTURE_OBSERVER) return 90;
        if (sites[i].structureType === STRUCTURE_ROAD || sites[i].structureType === STRUCTURE_RAMPART) continue;
        if (sites[i].structureType === STRUCTURE_EXTENSION || sites[i].structureType === STRUCTURE_CONTAINER) {
            reclaimable = true;
            continue;
        }
        return -1;
    }
    return reclaimable ? 1 : 2;
}

function nearbyDynamicObserverTiles(room, hub) {
    const tiles = [];
    const seen = reservedHubTileKeys(hub);
    const assignments = getDynamicSpecialAssignments(room) || [];
    for (let i = 0; i < assignments.length; i++) {
        const a = assignments[i];
        if (a.structureType !== STRUCTURE_OBSERVER) {
            seen.add(a.x + ',' + a.y);
            continue;
        }
        seen.add(a.x + ',' + a.y);
        tiles.push(new RoomPosition(a.x, a.y, room.name));
    }
    for (let r = 1; r <= 4; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                const x = hub.x + dx;
                const y = hub.y + dy;
                const key = x + ',' + y;
                if (seen.has(key)) continue;
                seen.add(key);
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                if (!isHubRelativeExtensionParity(hub, x, y)) continue;
                tiles.push(new RoomPosition(x, y, room.name));
            }
        }
    }
    return tiles;
}

function findObserverSite(room) {
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === STRUCTURE_OBSERVER) return sites[i];
    }
    return null;
}

function isHubPos(hub, pos) {
    return !!(hub && pos && pos.x === hub.x && pos.y === hub.y);
}

function plannedObserverPos(room) {
    const hub = room.hub;
    if (!hub) return null;
    // Dynamic specials already picked the observer tile. An empty nearby
    // extension-parity tile scores higher than a reclaimable assignment, which
    // placed a second observer site and fought the specials layer.
    if (room.memory.dynamicLayout) {
        const assignments = getDynamicSpecialAssignments(room) || [];
        for (let i = 0; i < assignments.length; i++) {
            const a = assignments[i];
            if (a.structureType !== STRUCTURE_OBSERVER) continue;
            const pos = new RoomPosition(a.x, a.y, room.name);
            if (scoreObserverDest(room, pos, hub) > 0) return pos;
        }
    }
    const candidates = room.memory.dynamicLayout
        ? nearbyDynamicObserverTiles(room, hub)
        : BUNKER_OBSERVER_CORNERS.map(off => new RoomPosition(hub.x + off.x, hub.y + off.y, room.name));
    let best = null;
    let bestScore = 0;
    for (let i = 0; i < candidates.length; i++) {
        const score = scoreObserverDest(room, candidates[i], hub);
        if (score > bestScore) {
            bestScore = score;
            best = candidates[i];
        }
    }
    return best;
}

/**
 * Move the RCL8 observer off bunker (0,0) so a 0-MOVE hub manager can spawn there.
 * Finished rooms never show an observer deficit (they already have one), so the
 * normal core stamp pass will not do this on its own.
 *
 * This is only a hub-clear. Placement belongs to placeSpecials (dynamic) or
 * core stamps (bunker). RCL does not block extra observer *sites*, so placing
 * here re-queued a second tile every tick while extensions deleted the idle one.
 */
function relocateHubObserver(room) {
    if (!room || !room.controller || !room.controller.my || room.controller.level < 8) {
        return {ok: false, reason: 'rcl'};
    }
    if (isPlannerShadow(room)) return {ok: false, reason: 'shadow'};
    const hub = room.hub;
    if (!hub) return {ok: false, reason: 'no-hub'};

    const observer = room.observer;
    const site = findObserverSite(room);
    // Job is to free bunker (0,0) for the 0-MOVE hub manager. Scoring every
    // candidate with lookFor on each essential tick was 10–40 CPU in dynamic rooms.
    if (observer && !isHubPos(hub, observer.pos)) {
        return {ok: true, reason: 'already'};
    }

    if (observer && isHubPos(hub, observer.pos)) {
        const dest = plannedObserverPos(room);
        if (!dest) return {ok: false, reason: 'no-dest'};
        if (dest.x === hub.x && dest.y === hub.y) return {ok: false, reason: 'dest-hub'};

        const linkOff = hubLinkOffsetForRoom(room);
        reclaimHubCollarTile(room, new RoomPosition(hub.x + linkOff.x, hub.y + linkOff.y, room.name), STRUCTURE_LINK);

        const freed = freeTileForSpecial(room, dest, STRUCTURE_OBSERVER);
        const destReady = freed === true || (freed && freed.already);
        if (!destReady && (!freed || freed.ok === false)) {
            return {ok: false, reason: 'dest-blocked'};
        }

        try {
            if (!require('planRoads').mayRemoveBuilt(room, observer, 'observer')) return {ok: false, reason: 'built'};
            if (observer.destroy() !== OK) return {ok: false, reason: 'destroy-fail'};
            if (room._invalidateStructureCaches) room._invalidateStructureCaches();
        } catch (e) {
            return {ok: false, reason: 'destroy-fail'};
        }
        if (destReady || (site && !isHubPos(hub, site.pos))) {
            return {ok: true, reason: 'ready'};
        }
        if (shouldDeferDynamicSpecials(room) || specialsHeld(room)) return {ok: true, reason: 'defer'};

        const placed = dest.createConstructionSite(STRUCTURE_OBSERVER);
        if (placed === OK) {
            invalidateRoomConstructionSiteCache(room);
            if (typeof log !== 'undefined' && log.a) {
                log.a(`${room.name} relocated observer off hub to (${dest.x},${dest.y})`, 'PLANNER');
            }
            return {ok: true, reason: 'placed', x: dest.x, y: dest.y};
        }
        return {ok: false, reason: 'place-fail', result: placed, x: dest.x, y: dest.y};
    }

    if (site && isHubPos(hub, site.pos)) {
        try {
            site.remove();
        } catch (e) { /* ignore */
        }
        invalidateRoomConstructionSiteCache(room);
        if (room._invalidateStructureCaches) room._invalidateStructureCaches();
        return {ok: true, reason: 'cleared-hub-site'};
    }

    return {ok: true, reason: site ? 'already' : 'none'};
}

const HUB_COLLAR_RECLAIM = [STRUCTURE_EXTENSION, STRUCTURE_CONTAINER, STRUCTURE_TOWER, STRUCTURE_WALL]
    .concat(DYNAMIC_SPECIAL_SITE_TYPES);

function reclaimHubCollarTile(room, pos, keepType) {
    if (!room || !pos || !pos.lookFor || isPlannerShadow(room)) return {ok: false, reason: 'skip'};
    const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];
    for (let i = 0; i < sites.length; i++) {
        if (keepType && sites[i].structureType === keepType) continue;
        try {
            sites[i].remove();
        } catch (e) { /* ignore */
        }
    }
    let destroyed = 0;
    const structs = pos.lookFor(LOOK_STRUCTURES) || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (keepType && s.structureType === keepType) continue;
        if (s.structureType === STRUCTURE_ROAD || s.structureType === STRUCTURE_RAMPART) continue;
        if (!HUB_COLLAR_RECLAIM.includes(s.structureType)) continue;
        try {
            if (!require('planRoads').mayRemoveBuilt(room, s, 'hub-collar')) continue;
            if (s.destroy() !== OK) return {ok: false, destroyed, reason: 'destroy-fail', type: s.structureType};
            destroyed++;
            if (typeof log !== 'undefined' && log.a) {
                log.a(`${room.name} cleared ${s.structureType} off hub collar (${pos.x},${pos.y})`, 'PLANNER');
            }
        } catch (e) {
            return {ok: false, destroyed, reason: 'destroy-fail'};
        }
    }
    if (room._invalidateStructureCaches) room._invalidateStructureCaches();
    return {ok: true, destroyed};
}

function findOwnedSpecial(room, structureType) {
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        if (structs[i].structureType === structureType) return structs[i];
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === structureType) return sites[i];
    }
    return null;
}

function relocateOwnedSpecial(room, existing) {
    if (!existing || !existing.pos) return false;
    try {
        if (typeof existing.hits === 'number' && existing.destroy) {
            if (!require('planRoads').mayRemoveBuilt(room, existing, 'relocate-special')) return false;
            if (existing.destroy() !== OK) return false;
        } else if (existing.remove) {
            if (existing.remove() !== OK) return false;
            invalidateRoomConstructionSiteCache(room);
        } else {
            return false;
        }
        if (room._invalidateStructureCaches) room._invalidateStructureCaches();
        return true;
    } catch (e) {
        return false;
    }
}

function freeTileForSpecial(room, pos, structureType) {
    if (!pos.lookFor) return tileIsFreeFor(pos, structureType);

    const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === structureType) return true;
        try {
            sites[i].remove();
        } catch (e) { /* ignore */
        }
    }

    let destroyed = 0;
    const structs = pos.lookFor(LOOK_STRUCTURES) || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s.structureType === structureType) return {ok: true, destroyed: 0, already: true};
        if (s.structureType === STRUCTURE_ROAD || s.structureType === STRUCTURE_RAMPART) continue;
        if (s.structureType === STRUCTURE_EXTENSION || s.structureType === STRUCTURE_CONTAINER
            || (isReservedHubTile(room.hub, pos.x, pos.y)
                && (DYNAMIC_SPECIAL_SITE_TYPES.includes(s.structureType)
                    || s.structureType === STRUCTURE_TOWER
                    || s.structureType === STRUCTURE_WALL))) {
            try {
                if (!require('planRoads').mayRemoveBuilt(room, s, 'free-special')) return {ok: false, destroyed};
                if (s.destroy() !== OK) return {ok: false, destroyed};
                destroyed++;
            } catch (e) {
                return {ok: false, destroyed};
            }
            continue;
        }
        return {ok: false, destroyed};
    }
    return {ok: true, destroyed};
}

function tileAlreadyHas(pos, structureType) {
    const structs = (pos.lookFor && pos.lookFor(LOOK_STRUCTURES)) || [];
    for (let i = 0; i < structs.length; i++) {
        if (structs[i].structureType === structureType) return true;
    }
    const sites = (pos.lookFor && pos.lookFor(LOOK_CONSTRUCTION_SITES)) || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === structureType) return true;
    }
    return false;
}

/**
 * Retire one container that is not a source pad, controller pad, mineral pad,
 * or buffer tile, so the container cap can be spent on planned fastfill buffers.
 * Runs only in fastfill mode, when the cap is full, and while a planned buffer
 * container tile is still unplaced. Prefers the emptiest orphan.
 * @param {Room} room
 * @param {RoomPosition|{x:number,y:number}} hub
 * @returns {{removed: number, reason?: string, x?: number, y?: number}}
 */
function retireOrphanContainers(room, hub) {
    if (!room || !hub || !room.memory) return {removed: 0, reason: 'skip'};
    if (getPlanMode(room) !== 'fastfill') return {removed: 0, reason: 'mode'};
    if (isPlannerShadow(room)) return {removed: 0, reason: 'shadow'};
    if (room.memory.keepLiveLayout) return {removed: 0, reason: 'keep-live'};

    const level = (room.controller && room.controller.level) | 0;
    const containerCap = (typeof CONTROLLER_STRUCTURES !== 'undefined' && CONTROLLER_STRUCTURES[STRUCTURE_CONTAINER]
        && CONTROLLER_STRUCTURES[STRUCTURE_CONTAINER][level]) | 0;
    if (!containerCap) return {removed: 0, reason: 'cap'};

    const containers = (room.structures || []).filter(s => s && s.structureType === STRUCTURE_CONTAINER);
    const containerSites = (room.constructionSites || []).filter(s => s && s.structureType === STRUCTURE_CONTAINER);
    if (containers.length + containerSites.length < containerCap) return {removed: 0, reason: 'under-cap'};

    const buffers = geomForRoom(room).buffers || FASTFILL_BUFFER_OFFSETS;
    const bufferKeys = Object.create(null);
    let unplaced = false;
    for (let i = 0; i < buffers.length; i++) {
        const off = buffers[i];
        if (off.structureType !== STRUCTURE_CONTAINER) continue;
        const x = hub.x + off.x;
        const y = hub.y + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        const key = x + ',' + y;
        bufferKeys[key] = true;
        const built = containers.some(c => c.pos.x === x && c.pos.y === y);
        const sited = containerSites.some(s => s.pos.x === x && s.pos.y === y);
        if (!built && !sited) unplaced = true;
    }
    if (!unplaced) return {removed: 0, reason: 'buffers-done'};

    let keep = Object.create(null);
    try {
        keep = require('planEconomy').keptContainerIds(room) || keep;
    } catch (e) {
        return {removed: 0, reason: 'keep-unavailable'};
    }

    const orphans = containers.filter(c => !keep[c.id] && !bufferKeys[c.pos.x + ',' + c.pos.y]);
    if (!orphans.length) return {removed: 0, reason: 'none'};

    const usedEnergy = (c) => (c.store && c.store.getUsedCapacity) ? c.store.getUsedCapacity() : 0;
    orphans.sort((a, b) => usedEnergy(a) - usedEnergy(b));
    const victim = orphans[0];
    try {
        if (!require('planRoads').mayRemoveBuilt(room, victim, 'orphan-container')) {
            return {removed: 0, reason: 'guarded'};
        }
        if (victim.destroy() === OK) {
            if (room._invalidateStructureCaches) room._invalidateStructureCaches();
            if (typeof log !== 'undefined' && log.a) {
                log.a(`${room.name} retired orphan container at (${victim.pos.x},${victim.pos.y}) for fastfill buffers`, 'PLANNER');
            }
            return {removed: 1, x: victim.pos.x, y: victim.pos.y};
        }
    } catch (e) { /* ignore */ }
    return {removed: 0, reason: 'fail'};
}

/**
 * Containers as soon as the core is up. Square-center links only when the
 * room still has a link slot after hub, sources, and the controller.
 */
function placeFastfillBuffers(room, hub, placed, max, details, shadow) {
    const level = room.controller.level || 0;
    const linkTable = typeof CONTROLLER_STRUCTURES !== 'undefined'
        ? CONTROLLER_STRUCTURES[STRUCTURE_LINK] : null;
    const linkCap = linkTable ? (linkTable[level] || 0) : 0;
    const counts = getStructureCounts(room);
    let links = counts[STRUCTURE_LINK] || 0;
    const buffers = geomForRoom(room).buffers || FASTFILL_BUFFER_OFFSETS;
    let squareLinkIndex = 0;
    for (let i = 0; i < buffers.length; i++) {
        if (placed >= max) break;
        const off = buffers[i];
        const type = off.structureType;
        if (type === STRUCTURE_LINK) {
            const idx = squareLinkIndex++;
            if (!fastfillSquareLinkAllowed(room, idx)) continue;
            if (links >= linkCap) continue;
        }
        const x = hub.x + off.x;
        const y = hub.y + off.y;
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        const pos = new RoomPosition(x, y, room.name);
        if (tileAlreadyHas(pos, type)) continue;
        if (!tileIsFreeFor(pos, type)) {
            details.push({type, x, y, status: 'occupied'});
            continue;
        }
        const req = siteBudget.request(room, 'core', 1);
        if (req.allowed < 1) {
            details.push({type, x, y, status: 'no-budget', code: req.code});
            break;
        }
        if (shadow) {
            placed++;
            if (type === STRUCTURE_LINK) links++;
            details.push({type, x, y, status: 'shadow'});
            continue;
        }
        const res = siteBudget.tryPlace(room, 'core', pos, type);
        if (res.ok) {
            placed++;
            if (type === STRUCTURE_LINK) links++;
            details.push({type, x, y, status: 'placed'});
        } else {
            details.push({type, x, y, status: 'fail', result: res.result, code: res.code});
            if (res.result === ERR_RCL_NOT_ENOUGH) {
                const failPlan = getPlan(room);
                if (failPlan) {
                    pushFailure(failPlan, {
                        code: 'RCL_NOT_ENOUGH',
                        layer: 'core',
                        detail: {type, x, y},
                        tick: Game.time,
                        source: 'planCore.placeFastfillBuffers',
                    });
                }
                break;
            }
            if (res.code === FailureCodes.SITE_BUDGET_GLOBAL
                || res.code === FailureCodes.SITE_BUDGET_ROOM
                || res.result === ERR_FULL) {
                break;
            }
        }
    }
    return placed;
}

function coreOffsetOf(structureType, room) {
    const core = (room ? geomForRoom(room).core : null) || FASTFILL_CORE_OFFSETS;
    for (let i = 0; i < core.length; i++) {
        if (core[i].structureType === structureType) return core[i];
    }
    return null;
}

/**
 * During force-fastfill, swap off-plan storage/terminal once the stamp tile is
 * free, and drop extra off-plan spawns after an on-plan spawn exists.
 */
function stampCoreOffsetOf(structureType, room) {
    const tpl = require('planTemplates').stampForRoom(room) || [];
    for (let i = 0; i < tpl.length; i++) {
        const entry = tpl[i];
        if (entry && entry.structureType === structureType && entry.pos && entry.pos.length) return entry.pos[0];
    }
    return null;
}

function retireOffPlanExtension(room, hub) {
    const exts = room.extensions || [];
    if (!exts.length) return false;
    const level = (room.controller && room.controller.level) | 0;
    const cap = (typeof CONTROLLER_STRUCTURES !== 'undefined' && CONTROLLER_STRUCTURES.extension
        && CONTROLLER_STRUCTURES.extension[level]) | 0;
    const sites = (room.constructionSites || []).filter((c) => c && c.structureType === STRUCTURE_EXTENSION).length;
    const off = [];
    let blocking = null;
    for (let i = 0; i < exts.length; i++) {
        const e = exts[i];
        if (!e || !e.pos || rebuildOnPlan(room, 'extension', e.pos) !== false) continue;
        off.push(e);
        if (!blocking && (rebuildOnPlan(room, 'spawn', e.pos) === true || rebuildOnPlan(room, 'tower', e.pos) === true
            || rebuildOnPlan(room, 'storage', e.pos) === true || rebuildOnPlan(room, 'terminal', e.pos) === true
            || rebuildOnPlan(room, 'lab', e.pos) === true || rebuildOnPlan(room, 'factory', e.pos) === true
            || rebuildOnPlan(room, 'powerSpawn', e.pos) === true || rebuildOnPlan(room, 'nuker', e.pos) === true
            || rebuildOnPlan(room, 'observer', e.pos) === true)) {
            blocking = e;
        }
    }
    if (!off.length) return false;
    let pick = blocking;
    if (!pick) {
        if (!cap || exts.length + sites < cap) return false;
        let best = -1;
        for (let i = 0; i < off.length; i++) {
            const d = Math.max(Math.abs(off[i].pos.x - hub.x), Math.abs(off[i].pos.y - hub.y));
            if (d > best) {
                best = d;
                pick = off[i];
            }
        }
    }
    if (!pick || !require('planRoads').mayRemoveBuilt(room, pick, 'rebuild-retire')) return false;
    return pick.destroy() === OK;
}

function replaceOffPlanFastfillCore(room, hub) {
    if (!room || !room.memory) return {destroyed: 0};
    if (room.memory.keepLiveLayout) return {destroyed: 0};
    if (isPlannerShadow(room) || !hub) return {destroyed: 0};
    const fastfill = getPlanMode(room) === 'fastfill';
    const rb = rebuildActive(room);
    // Force-fastfill conversion, or any staged rebuild (fastfill or dynamic).
    if (!rb && !(fastfill && room.memory.forceFastfill)) return {destroyed: 0};
    let destroyed = 0;
    const rot = fastfill ? fastfillRotationOf(room) : 0;
    const variant = fastfill ? fastfillVariantOf(room) : null;
    const onPlan = (pos, type) => (fastfill
        ? isOnFastfillStamp(hub, pos, type, rot, variant)
        : rebuildOnPlan(room, type, pos) !== false);
    const swap = (existing, type) => {
        if (!existing || !existing.pos || !existing.destroy) return;
        if (onPlan(existing.pos, type)) return;
        const off = fastfill ? coreOffsetOf(type, room) : stampCoreOffsetOf(type, room);
        if (!off) return;
        const dest = new RoomPosition(hub.x + off.x, hub.y + off.y, room.name);
        if (tileAlreadyHas(dest, type)) return;
        const freed = freeTileForSpecial(room, dest, type);
        if (freed && freed.already) return;
        if (!freed || freed.ok === false) return;
        try {
            if (!require('planRoads').mayRemoveBuilt(room, existing, 'fastfill-replace')) return;
            if (existing.destroy() === OK) destroyed++;
        } catch (e) { /* ignore */ }
    };
    if (room.storage) swap(room.storage, STRUCTURE_STORAGE);
    if (room.terminal) swap(room.terminal, STRUCTURE_TERMINAL);

    const spawns = room.spawns || [];
    let onPlanSpawn = false;
    const offPlan = [];
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!s || !s.pos) continue;
        if (onPlan(s.pos, STRUCTURE_SPAWN)) onPlanSpawn = true;
        else offPlan.push(s);
    }
    // During a rebuild rebuildGate decides (replacement, or a cap swap).
    if ((onPlanSpawn || rb) && offPlan.length) {
        offPlan.sort((a, b) => (a.spawning ? 1 : 0) - (b.spawning ? 1 : 0));
        const extra = offPlan[0];
        try {
            if (require('planRoads').mayRemoveBuilt(room, extra, 'fastfill-replace')
                && extra.destroy && extra.destroy() === OK) destroyed++;
        } catch (e) { /* ignore */ }
    }
    // Staged rebuild only: an off-plan tower goes once a built on-plan tower
    // exists (rebuildGate holds the floor). One per call.
    if (rebuildActive(room)) {
        const towers = room.towers || [];
        for (let i = 0; i < towers.length; i++) {
            const t = towers[i];
            if (!t || !t.pos || rebuildOnPlan(room, 'tower', t.pos)) continue;
            try {
                if (require('planRoads').mayRemoveBuilt(room, t, 'fastfill-replace')
                    && t.destroy && t.destroy() === OK) {
                    destroyed++;
                    break;
                }
            } catch (e) { /* ignore */ }
        }
        // Factory / power spawn off the specials plan (rebuildGate checks stock).
        const specials = fastfill ? [] : (room.structures || []).filter((s) => s && s.pos
            && (s.structureType === STRUCTURE_FACTORY || s.structureType === STRUCTURE_POWER_SPAWN));
        for (let i = 0; i < specials.length; i++) {
            const sp = specials[i];
            if (rebuildOnPlan(room, sp.structureType, sp.pos) !== false) continue;
            try {
                if (require('planRoads').mayRemoveBuilt(room, sp, 'fastfill-replace')
                    && sp.destroy && sp.destroy() === OK) destroyed++;
            } catch (e) { /* ignore */ }
        }
        // Dynamic rebuild: old extensions only came down when something else
        // wanted their tile, so a moved base sat at the cap with the new tiles
        // unbuilt. Retire one off-plan extension per beat (rebuildGate paces
        // and floors it): first any on a planned core/tower tile, then, at the
        // cap, the one farthest from the new hub.
        if (!fastfill) {
            try {
                retireOffPlanExtension(room, hub);
            } catch (e) { /* ignore */ }
        }
        // Labs: an off-plan lab goes once the gate says the new pack is on
        // its way (seal built, drained, no duty, paced).
        if (!fastfill) {
            try {
                const labs = room.labs || [];
                for (let i = 0; i < labs.length; i++) {
                    const l = labs[i];
                    if (!l || !l.pos || rebuildOnPlan(room, 'lab', l.pos) !== false) continue;
                    if (require('planRoads').mayRemoveBuilt(room, l, 'rebuild-retire') && l.destroy() === OK) {
                        destroyed++;
                        break;
                    }
                }
            } catch (e) { /* ignore */ }
        }
        // Old seal: strays of the replanned seal retire at the start, a few per
        // beat. Never while the seal set is empty (rebuildGate and
        // isRemovableStrayBarrier both refuse that).
        if (!fastfill) {
            try {
                const st = require('planGeomRamparts').rebuildSealState(room);
                if (st.spots) {
                    const r = require('planRamparts').cleanupOffPlanBarriers(room, {maxDestroy: 3, force: true});
                    if (r && r.removed) destroyed += r.removed;
                }
            } catch (e) { /* ignore */ }
        }
        try {
            finishRebuildIfDone(room);
        } catch (e) { /* ignore */ }
    }
    return {destroyed};
}

/**
 * Place missing core stamp structures.
 * @param {Room} room
 * @param {{max?: number}} [options]
 */
function placeCoreStamps(room, options) {
    const opts = options || {};
    const max = opts.max != null ? opts.max : MAX_CORE_SITES_PER_TICK;
    const details = [];
    let placed = 0;

    if (!room.controller || !room.controller.my) {
        return {placed: 0, details, reason: 'not-owned'};
    }
    if (!hasSpawnOrSpawnSite(room) && !(room.spawns && room.spawns.length)) {
        // Allow RCL1 bootstrap stamp path only when no empire spawn exists at all
        const anySpawn = _.find(Game.structures, s => s.structureType === STRUCTURE_SPAWN && safeStructureMy(s));
        if (!anySpawn && room.controller.level === 1) {
            // fall through — may place first spawn via stamp if actor missed
        } else if (!hasSpawnOrSpawnSite(room)) {
            return {placed: 0, details, reason: 'no-spawn-or-site'};
        }
    }

    // Source-adjacent extensions: planExtensions.placeSourceExtensions (siteBudget).

    if (!isPlannerShadow(room)) relocateHubObserver(room);
    // Core stamps place the hub receiver then skip the tile once it exists.
    // Bind memory here so a finished core (especially dynamic) still records it.
    try {
        require('planEconomy').cleanupMisplacedLinks(room);
        require('planEconomy').bindHubLinkMemory(room);
    } catch (e) { /* ignore */
    }

    const stampPlan = computeCoreStampPlan(room);
    const specialsPlan = computeSpecialsPlan(room);
    syncCorePlanToDoc(room, stampPlan, specialsPlan);

    const attackRecovery = room.controller.level >= 5 && isAttackRecoveryMode(room);
    const shadow = isPlannerShadow(room);

    // Attack recovery: only critical stamps are placed (see computeCoreStampPlan).
    // Do not wipe idle roads/links/containers/extensions — later phases and the
    // global road queue immediately put the same tiles back.
    // Shadow: skip all world mutates (site.remove / perimeter place).
    if (attackRecovery && !shadow) {
        // V1 called rampartBuilder during recovery layout; recompute plan + place seal via V2.
        try {
            require('planRamparts').recalculateRampartsForRoom(room, undefined, {destroyOffPlan: false});
        } catch (e) { /* optional */
        }
        try {
            const peri = require('planRamparts').placePerimeter(room, {
                maxPlace: 3,
                allowInit: true,
                bridge: false,
            });
            if (peri && peri.placed) {
                details.push({type: 'perimeter', status: 'recovery', placed: peri.placed});
            }
        } catch (e) { /* optional */
        }
    }

    // C4: room.hub is plan-first; getHub fallback if prototype not ready.
    const hub = room.hub || (() => {
        try {
            return require('planDoc').getHub(room);
        } catch (e) {
            return room.memory.bunkerHub;
        }
    })();

    if (!stampPlan.length) {
        let bufPlaced = 0;
        if (getPlanMode(room) === 'fastfill' && hub) {
            retireOrphanContainers(room, hub);
            bufPlaced = placeFastfillBuffers(room, hub, 0, max, details, shadow);
        }
        return {
            placed: bufPlaced,
            details,
            reason: bufPlaced ? 'fastfill-buffers' : 'none-needed',
            stampPlan,
            attackRecovery: attackRecovery || undefined,
        };
    }

    if (!hub) return {placed: 0, details, reason: 'no-hub'};

    if (!shadow) replaceOffPlanFastfillCore(room, hub);

    outer:
        for (let i = 0; i < stampPlan.length; i++) {
            const entry = stampPlan[i];
            const type = entry.structureType;
            let typePlaced = 0;
            const typeHave = entry.have;

            // Rebuild phase order: terminal, then storage, each after the layer
            // before it; stamped specials wait for the core.
            if (!shadow && entry.have < entry.needed) {
                const phase = (type === STRUCTURE_TERMINAL || type === STRUCTURE_STORAGE)
                    ? require('planDoc').rebuildPhaseHold(room, type) : null;
                // During a rebuild, storage/terminal wait for the extension deficit
                // to close so spawns get full-size bodies first.
                const extFirst = (type === STRUCTURE_TERMINAL || type === STRUCTURE_STORAGE)
                    && rebuildActive(room) && !rebuildExtensionsDone(room) ? 'extensions-first' : null;
                const held = phase || extFirst || ((type === STRUCTURE_FACTORY || type === STRUCTURE_POWER_SPAWN
                    || type === STRUCTURE_NUKER || type === STRUCTURE_OBSERVER) && specialsHeld(room)
                    ? 'core-first' : null);
                if (held) {
                    details.push({type, status: 'phase-hold', why: held});
                    continue;
                }
            }

            for (let t = 0; t < entry.tiles.length; t++) {
                if (placed >= max) break outer;
                if (typeHave + typePlaced >= entry.needed) break;

                const {x, y} = entry.tiles[t];
                const pos = new RoomPosition(x, y, room.name);

                // Storage/terminal unlock roads + economy — clear extension/container
                // blockers the way dynamic specials do (live only).
                const isCriticalStamp = type === STRUCTURE_STORAGE || type === STRUCTURE_TERMINAL
                    || type === STRUCTURE_OBSERVER || type === STRUCTURE_LINK
                    || type === STRUCTURE_FACTORY || type === STRUCTURE_NUKER
                    || type === STRUCTURE_POWER_SPAWN;
                if (isCriticalStamp && !shadow) {
                    const freed = freeTileForSpecial(room, pos, type);
                    if (freed && freed.already) {
                        details.push({type, x, y, status: 'ready'});
                        typePlaced++;
                        continue;
                    }
                    if (!freed || freed.ok === false) {
                        details.push({type, x, y, status: 'occupied'});
                        continue;
                    }
                } else if (!tileIsFreeFor(pos, type)) {
                    details.push({type, x, y, status: 'occupied'});
                    continue;
                }

                const req = siteBudget.request(room, 'core', 1);
                if (req.allowed < 1) {
                    details.push({type, x, y, status: 'no-budget', code: req.code});
                    const plan = getPlan(room);
                    if (plan && req.code) {
                        pushFailure(plan, {
                            code: req.code,
                            layer: 'core',
                            detail: {type, x, y},
                            tick: Game.time,
                            source: 'planCore.placeCoreStamps',
                        });
                    }
                    break outer;
                }

                if (shadow) {
                    placed++;
                    typePlaced++;
                    details.push({type, x, y, status: 'shadow'});
                    continue;
                }

                const res = siteBudget.tryPlace(room, 'core', pos, type);
                if (res.ok) {
                    placed++;
                    typePlaced++;
                    details.push({type, x, y, status: 'placed'});
                } else {
                    details.push({type, x, y, status: 'fail', result: res.result, code: res.code});
                    if (res.code === FailureCodes.SITE_BUDGET_GLOBAL
                        || res.code === FailureCodes.SITE_BUDGET_ROOM
                        || res.result === ERR_FULL) {
                        break outer;
                    }
                }
            }
        }

    if (placed < max && getPlanMode(room) === 'fastfill' && hub) {
        retireOrphanContainers(room, hub);
        placed = placeFastfillBuffers(room, hub, placed, max, details, shadow);
    }

    // protoStorage cleanup when real storage is allowed (live only)
    if (!shadow && room.memory.protoStorage && room.controller.level >= 4) {
        const protoStorage = Game.getObjectById(room.memory.protoStorage);
        if (protoStorage) {
            try {
                if (require('planRoads').mayRemoveBuilt(room, protoStorage, 'proto-storage')) protoStorage.destroy();
            } catch (e) { /* ignore */
            }
        }
        room.memory.protoStorage = undefined;
    }

    return {
        placed,
        details,
        shadow: shadow || undefined,
        stampPlan,
        attackRecovery: attackRecovery || undefined,
    };
}

/**
 * Place dynamic specials (factory / powerSpawn / nuker / observer) via siteBudget.
 * @param {Room} room
 * @param {{max?: number}} [options]
 */
function placeSpecials(room, options) {
    const opts = options || {};
    const max = opts.max != null ? opts.max : MAX_SPECIAL_SITES_PER_TICK;
    const specialsPlan = computeSpecialsPlan(room);

    if (specialsPlan.reason === 'not-dynamic' || !specialsPlan.assignments.length) {
        return {
            placed: 0,
            destroyedExtensions: 0,
            details: [],
            skipped: specialsPlan.reason || 'none',
            deficit: specialsPlan.deficit,
            gate: specialsPlan.gate,
        };
    }

    if (!room.controller || room.controller.level < 7) {
        return {placed: 0, destroyedExtensions: 0, details: [], skipped: 'rcl'};
    }

    // A staged rebuild, or a room with no storage or terminal, places no
    // specials: the new core and seal come first. The hold is bounded:
    // once extensions and the on-plan core are done it lifts (specialsHeld).
    if (specialsHeld(room)) {
        return {
            placed: 0,
            destroyedExtensions: 0,
            details: [],
            skipped: 'core-first',
            deficit: specialsPlan.deficit,
            gate: specialsPlan.gate,
        };
    }

    // Idle special sites are cancelled to free the room cap while extensions
    // recover. Placing them again on empty assignment tiles re-queues the
    // same observer/factory and fights freeSiteSlotsForExtensions.
    if (specialsPlan.deferred) {
        return {
            placed: 0,
            destroyedExtensions: 0,
            details: [],
            skipped: 'extension-deficit',
            deficit: specialsPlan.deficit,
            gate: specialsPlan.gate,
        };
    }

    const level = room.controller.level;
    const shadow = isPlannerShadow(room);
    let placed = 0;
    let destroyedExtensions = 0;
    const details = [];

    for (let i = 0; i < specialsPlan.assignments.length; i++) {
        if (placed >= max) break;
        const a = specialsPlan.assignments[i];
        const allowed = CONTROLLER_STRUCTURES[a.structureType]
            ? (CONTROLLER_STRUCTURES[a.structureType][level] || 0)
            : 0;
        if (allowed <= 0 || level < a.minRcl) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'rcl'});
            continue;
        }

        const existing = findOwnedSpecial(room, a.structureType);
        if (existing && (existing.pos.x !== a.x || existing.pos.y !== a.y)) {
            if (shadow) {
                details.push({
                    type: a.structureType, x: a.x, y: a.y, status: 'misplaced',
                    from: {x: existing.pos.x, y: existing.pos.y},
                });
                continue;
            }
            const moved = relocateOwnedSpecial(room, existing);
            if (!moved) {
                details.push({
                    type: a.structureType, x: a.x, y: a.y, status: 'relocate-fail',
                    from: {x: existing.pos.x, y: existing.pos.y},
                });
                continue;
            }
            if (typeof log !== 'undefined' && log.a) {
                log.a(`${room.name} relocated ${a.structureType} off (${existing.pos.x},${existing.pos.y}) toward (${a.x},${a.y})`, 'PLANNER');
            }
        } else if (existing) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'have'});
            continue;
        }

        const pos = new RoomPosition(a.x, a.y, room.name);

        // Shadow: never remove/destroy blockers — only report readiness.
        if (shadow) {
            if (!tileIsFreeFor(pos, a.structureType)) {
                details.push({type: a.structureType, x: a.x, y: a.y, status: 'blocked'});
                continue;
            }
            const req = siteBudget.request(room, 'specials', 1);
            if (req.allowed < 1) {
                details.push({type: a.structureType, x: a.x, y: a.y, status: 'no-budget', code: req.code});
                break;
            }
            placed++;
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'shadow'});
            continue;
        }

        const freed = freeTileForSpecial(room, pos, a.structureType);
        if (!freed || freed.ok === false) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'blocked'});
            continue;
        }
        if (freed.already) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'ready'});
            continue;
        }
        if (freed.destroyed) destroyedExtensions += freed.destroyed;

        // Correct site may already exist after free
        if (pos.lookFor) {
            const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES) || [];
            if (sites.some(s => s.structureType === a.structureType)) {
                details.push({type: a.structureType, x: a.x, y: a.y, status: 'ready'});
                continue;
            }
            const structs = pos.lookFor(LOOK_STRUCTURES) || [];
            if (structs.some(s => s.structureType === a.structureType)) {
                details.push({type: a.structureType, x: a.x, y: a.y, status: 'ready'});
                continue;
            }
        }

        const req = siteBudget.request(room, 'specials', 1);
        if (req.allowed < 1) {
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'no-budget', code: req.code});
            break;
        }

        const res = siteBudget.tryPlace(room, 'specials', pos, a.structureType);
        if (res.ok) {
            placed++;
            details.push({type: a.structureType, x: a.x, y: a.y, status: 'placed'});
            try {
                require('planGeomRamparts').invalidateRampartSpots(room, {soft: true});
            } catch (e) { /* optional */
            }
            if (typeof log !== 'undefined' && log.a) {
                log.a(`${room.name} dynamic special: ${a.structureType} at (${a.x},${a.y}) [v2]`, 'PLANNER');
            }
        } else {
            details.push({
                type: a.structureType,
                x: a.x,
                y: a.y,
                status: 'fail',
                result: res.result,
                code: res.code,
            });
            if (res.result === ERR_FULL || res.code === FailureCodes.SITE_BUDGET_ROOM
                || res.code === FailureCodes.SITE_BUDGET_GLOBAL) {
                break;
            }
        }
    }

    return {
        placed,
        destroyedExtensions,
        details,
        shadow: shadow || undefined,
    };
}

/**
 * @param {Room} room
 */
function inspectCore(room) {
    const stampPlan = computeCoreStampPlan(room);
    const specialsPlan = computeSpecialsPlan(room);
    return {
        room: room.name,
        dynamicLayout: !!room.memory.dynamicLayout,
        pendingStamps: stampPlan.map(e => ({
            type: e.structureType,
            deficit: e.deficit,
            tiles: e.tiles.length,
        })),
        specials: {
            deferred: specialsPlan.deferred,
            reason: specialsPlan.reason,
            assignments: specialsPlan.assignments,
            deficit: specialsPlan.deficit,
        },
        availableCore: siteBudget.available(room, 'core'),
        availableSpecials: siteBudget.available(room, 'specials'),
        counts: getStructureCounts(room),
    };
}

module.exports = {
    computeCoreStampPlan,
    computeSpecialsPlan,
    syncCorePlanToDoc,
    placeCoreStamps,
    placeSpecials,
    replaceOffPlanFastfillCore,
    relocateHubObserver,
    inspectCore,
    MAX_CORE_SITES_PER_TICK,
    MAX_SPECIAL_SITES_PER_TICK,
};
