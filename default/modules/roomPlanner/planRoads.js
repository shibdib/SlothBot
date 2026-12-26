/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Roads ACT (world mutate) + compat re-exports of planGeomRoads (E4).
 *
 * Owned placement: placeOwnedRoads + siteBudget. Desired tiles live on
 * plan.layers.roads.packed; PathFinder only reruns when the fingerprint changes.
 */

const {getPlan, pushFailure, FailureCodes, shouldKeepEconomyAnchor, rebuildActive, rebuildGate, rebuildChargeTower} = require('planDoc');
const siteBudget = require('planSiteBudget');
const {isPlannerShadow} = require('planFlag');
const {computeLayoutPending} = require('planLayout');

const geom = require('planGeomRoads');
const {
    getRoadPlan,
    evaluateRoadPlan,
    persistOwnedRoadPlan,
    ownedRoadFingerprint,
    refreshRoadPlanMissing,
    needsOwnedRoadWork,
    roadPlanStillComplete,
    packedOwnedRoadsNeedPlacement,
    isOwnedRoomRoadEligible,
    isOwnedHaulSpineEligible,
    ownedRoadNetIsSpineOnly,
    getRoadOrigin,
    getRoadTargets,
    countRoadConstructionSites,
    getRemoteRoadPlan,
    refreshRemotePlanMissing,
    canPlaceRemoteRoadSite,
    tileHasRoadBlockingStructure,
    tileHasRoadAvoid,
    clearRemoteRoadWorkHintCache,
    clearRoomMatrixCache,
    clearRoomPathCache,
    clearOwnedRoomRoadCaches,
    markPlannedTile,
    collectRoomRoadStructures,
    isRemoteRoadPlanComplete,
    clearOwnedMatrixHeap,
    pruneOwnedPlannedBlocked,
    plannerCpuLow,
    isColdOrRecentlyResetTick,
} = geom;

const {
    setRoadsBuiltFlag,
    getPosKey,
    canPlaceRoadInRoom,
    tryCreateConstructionSite,
    listVisibleOwnedRooms,
    invalidateRoomConstructionSiteCache,
} = require('planUtils');

// Round-robin cursor for cross-room road placement (heap — fine if reset).
let ownedRoadEnsureCursor = 0;
const VERIFY_EVERY = 200;
// Owned-road planning is skipped when less than this much CPU remains this tick.
const ROAD_PLAN_CPU_RESERVE = 5;
// Last tick the road planner was deferred for CPU; used to resume on a later tick.
let ownedRoadPlanDeferredTick = -1;

// Per-room quiet marks for a complete owned road spine (global heap; a reset just re-checks).
const ROAD_QUIET_RECHECK_TICKS = VERIFY_EVERY;

function roadSpineLayer(room) {
    const plan = room.memory && room.memory.plan;
    const layers = plan && plan.layers;
    return layers && layers.roads ? layers.roads : null;
}

/** Cheap obstacle/structure signature: counts only, no fingerprint or tile unpacking. */
function roadSpineSignature(room) {
    const roads = room.roads ? room.roads.length : -1;
    const sites = room.constructionSites ? room.constructionSites.length : -1;
    const structs = room.structures ? room.structures.length : -1;
    return roads + ':' + sites + ':' + structs;
}

function roadSpineQuiet(room) {
    const layer = roadSpineLayer(room);
    const extra = layer && layer.extra;
    if (!extra || !extra.complete) return false;
    const marks = global._roadQuiet;
    const mark = marks && marks[room.name];
    if (!mark) return false;
    if (Game.time - mark.tick >= ROAD_QUIET_RECHECK_TICKS) return false;
    return mark.rev === (layer.rev || 0) && mark.sig === roadSpineSignature(room);
}

function noteRoadSpineQuiet(room) {
    const layer = roadSpineLayer(room);
    const extra = layer && layer.extra;
    if (!extra || !extra.complete) return;
    const marks = global._roadQuiet || (global._roadQuiet = {});
    marks[room.name] = {
        tick: Game.time,
        rev: layer.rev || 0,
        sig: roadSpineSignature(room),
    };
}

function syncRemoteRoadBuiltFlag(room, colony, context = {}) {
    const intel = INTEL[room.name];
    if (!intel) return;
    if (isRemoteRoadPlanComplete(room, colony, context)) {
        setRoadsBuiltFlag(room, true);
    } else if (intel.roadsBuilt) {
        setRoadsBuiltFlag(room, undefined);
    }
}

const OBSTACLE_SWEEP_INTERVAL = 15;

function tryPlaceNextRemoteRoad(room, colony, context = {}) {
    if (!canPlaceRoadInRoom(room)) return false;
    try {
        if (require('remoteBudget').floorParked(room.name)) return false;
    } catch (e) { /* budget optional */
    }
    if (Game.time % OBSTACLE_SWEEP_INTERVAL === (room.name.charCodeAt(0) % OBSTACLE_SWEEP_INTERVAL)) {
        removeRoadsUnderObstacles(room);
    }
    const plan = getRemoteRoadPlan(room, colony, context);
    let placed = 0;
    for (const pos of plan.missing) {
        if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
        if (!canPlaceRemoteRoadSite(room)) break;
        const result = tryCreateConstructionSite(pos, STRUCTURE_ROAD);
        if (result === OK) {
            placed++;
            continue;
        }
        if (result === ERR_NOT_OWNER || result === ERR_FULL) break;
    }
    if (placed) {
        refreshRemotePlanMissing(room, plan);
        // Keep the corridor geometry; only drop work-hint caches.
        clearRemoteRoadWorkHintCache(room.name);
    }
    return placed > 0;
}

function clearOwnedRoomRoadNetwork(roomOrName) {
    const roomName = typeof roomOrName === 'string' ? roomOrName : roomOrName && roomOrName.name;
    if (!roomName) return {destroyed: 0, failed: 0, sites: 0, complete: true};

    const room = Game.rooms[roomName];
    let destroyed = 0;
    let failed = 0;
    let sites = 0;

    const roads = collectRoomRoadStructures(roomName);
    for (const road of roads) {
        if (room && !mayRemoveBuilt(room, road, 'clear-network')) { failed++; continue; }
        if (road.destroy() === OK) destroyed++;
        else failed++;
    }

    if (room) {
        const seenSites = new Set();
        const siteLists = [];
        if (room.__nativeFind) {
            try {
                siteLists.push(room.__nativeFind(FIND_MY_CONSTRUCTION_SITES) || []);
            } catch (e) { /* corrupt room */
            }
        }
        try {
            siteLists.push(room.find(FIND_MY_CONSTRUCTION_SITES));
        } catch (e) { /* corrupt room */
        }
        if (room.constructionSites) siteLists.push(room.constructionSites);
        for (const site of _.flatten(siteLists)) {
            if (!site || site.structureType !== STRUCTURE_ROAD || seenSites.has(site.id)) continue;
            seenSites.add(site.id);
            if (site.remove() === OK) sites++;
        }
    }

    clearOwnedMatrixHeap(roomName);
    clearOwnedRoomRoadCaches(roomName);

    return {destroyed, failed, sites, roadsFound: roads.length, roomName};
}

/**
 * Destroy roads (and cancel road sites) under obstacle buildings — e.g. dynamic
 * extensions that landed on an existing road. Network planning already routes
 * around the building; without this the dead road remains underneath.
 */
// Snapshots live in segments 45-49 (snapStore). Not on the heap yet = unknown, not empty.
function snapReady(room) {
    try {
        const ss = require('snapStore');
        if (ss.ready(room.name)) return true;
        ss.noteSkip();
        return false;
    } catch (e) {
        return true;
    }
}

function builtKeep(room) {
    if (room._builtKeep) return room._builtKeep;
    const mem = room.memory || {};
    const roads = new Set(mem.liveRoadSnapshot || []);
    const structs = new Set(mem.liveStructSnapshot || []);
    const keep = {roads: roads, structs: structs, empty: roads.size === 0 && structs.size === 0};
    room._builtKeep = keep;
    return keep;
}

/**
 * Built-road snapshots (#103) protect roads this bot laid before the planner
 * owned the room. A room claimed after that has been planned since its first
 * tick, so every road it should keep is in the plan and every other road was
 * left by the previous owner or a neutral room (E43S9: 82 inherited roads,
 * frozen as "built" at claim and never pruned).
 */
const ROAD_SNAPSHOT_EPOCH = 8290000;
const ROAD_SNAP_REV = 1;

function claimTick(room) {
    const stats = room && room.memory && room.memory.stats;
    const t = stats && stats.levelInfo && stats.levelInfo['1'];
    return typeof t === 'number' ? t : null;
}

/** First ticks of a claim: anything already standing is not ours. */
function isFreshClaim(room) {
    const c = room && room.controller;
    if (!c || !c.my || c.level > 2) return false;
    const stats = room.memory && room.memory.stats;
    return !(stats && stats.highestRCL > 2);
}

/**
 * One-time fix for rooms whose snapshot was taken at claim: drop the snapshot
 * roads from the keep list and the packed plan, then force a seeded replan so
 * off-plan pruning can remove them. Roads the plan still wants (exits used by
 * remote routes, source/controller paths) get repainted by the replan.
 */
function purgeInheritedRoadSnapshot(room) {
    if (!room || !room.memory || !snapReady(room)) return false;
    const mem = room.memory;
    if (mem.roadSnapRev === ROAD_SNAP_REV) return false;
    const claimed = claimTick(room);
    const snap = mem.liveRoadSnapshot;
    const inherited = claimed != null && claimed > ROAD_SNAPSHOT_EPOCH
        && claimed <= Game.time && snap && snap.length;
    if (!inherited) {
        mem.roadSnapRev = ROAD_SNAP_REV;
        return false;
    }
    const doc = getPlan(room);
    // Plan doc not loaded yet: try again next tick rather than leave stale packed.
    if (!doc || !doc.layers || !doc.layers.roads) return false;
    const drop = {};
    for (let i = 0; i < snap.length; i++) {
        const comma = snap[i].indexOf(',');
        drop[(+snap[i].slice(comma + 1)) * 50 + (+snap[i].slice(0, comma))] = 1;
    }
    const layer = doc.layers.roads;
    if (layer.packed && layer.packed.length) {
        layer.packed = layer.packed.filter((n) => !drop[n]);
        layer.rev = (layer.rev || 0) + 1;
    }
    if (layer.extra) {
        delete layer.extra.fingerprint;
        delete layer.extra.complete;
    }
    const count = snap.length;
    mem.liveRoadSnapshot = [];
    mem.roadSnapRev = ROAD_SNAP_REV;
    room._builtKeep = null;
    room._roadKeepTick = undefined;
    room._roadKeepSet = undefined;
    room._needsRoadWorkTick = undefined;
    room._roadPlanFrozen = undefined;
    if (geom.clearRoomPlanCache) geom.clearRoomPlanCache(room.name);
    if (typeof log !== 'undefined' && log.a) {
        log.a(room.name + ' dropped ' + count + ' inherited road(s) from the built-road snapshot (claimed '
            + claimed + ')', 'PLANNER');
    }
    return true;
}

function liveRoadSnapshot(room) {
    if (!room || !room.memory) return new Set();
    if (!snapReady(room)) return new Set();
    if (!room.memory.liveRoadSnapshot) {
        const keys = [];
        // A new claim keeps nothing it found: those roads are not ours.
        if (isFreshClaim(room)) {
            room.memory.liveRoadSnapshot = keys;
            room.memory.roadSnapRev = ROAD_SNAP_REV;
            room._builtKeep = null;
            return (room._builtKeep || builtKeep(room)).roads;
        }
        const roads = room.roads || [];
        for (let i = 0; i < roads.length; i++) {
            const road = roads[i];
            if (road && road.pos) keys.push(road.pos.x + ',' + road.pos.y);
        }
        room.memory.liveRoadSnapshot = keys;
        room._builtKeep = null;
    }
    return (room._builtKeep || builtKeep(room)).roads;
}

/**
 * One gate for deleting something that was already built when planning started.
 * Returns false when the object must stay. Keep-notes are debug-only and fire
 * at most once per room/structure (heap; room objects reset every tick).
 * Removals of a snapshotted road still log at ALERT, once.
 */
function plannerAlreadyLogged(room, id) {
    const bag = global._plannerKeepLog || (global._plannerKeepLog = {});
    const key = room.name + '|' + id;
    if (bag[key]) return true;
    bag[key] = 1;
    return false;
}

function mayRemoveBuilt(room, obj, reason) {
    if (!room || !obj || !obj.pos || !room.memory) return true;
    // Storage and terminal stock leaves first (room evacuation). Hostile
    // structures are not ours to drain.
    if (reason !== 'hostile' && obj.my !== false && obj.store
        && (obj.structureType === STRUCTURE_STORAGE || obj.structureType === STRUCTURE_TERMINAL)
        && !require('module.evacuate').rebuildMayDemolish(room, obj)) return false;
    if (room.memory.keepLiveLayout && reason !== 'hostile') return false;
    if (shouldKeepEconomyAnchor(room, obj, reason)) return false;
    // Staged rebuild: the seal stays up, and extension retirement is paced.
    // Rebuild reasons are exempt from the built-structure snapshot below, so
    // an off-plan structure can come down without freezing new stamp tiles.
    const rebuildOn = rebuildActive(room) && obj.my !== false;
    const rebuildReason = rebuildOn && (reason === 'fastfill-replace' || reason === 'rebuild-retire');
    if (rebuildOn) {
        const t0 = obj.structureType || obj.type;
        // Barriers: held until the new seal is built, then only strays go.
        if ((t0 === STRUCTURE_RAMPART || t0 === STRUCTURE_WALL) && reason !== 'hostile'
            && !rebuildGate(room, obj, reason).ok) return false;
        // Any extension removal (clearance included) is paced and floored while the layout moves.
        // Dry here; the retire window is charged only when the removal is granted.
        if ((t0 === STRUCTURE_EXTENSION || t0 === STRUCTURE_LAB) && reason !== 'hostile'
            && !rebuildGate(room, obj, reason, {dry: true}).ok) return false;
    }
    // Snapshot not loaded: keep everything this tick.
    if (!snapReady(room)) return false;
    const sets = room._builtKeep || builtKeep(room);
    const type = obj.structureType || obj.type;
    if (sets.empty) {
        if (rebuildOn && (type === STRUCTURE_EXTENSION || type === STRUCTURE_LAB) && reason !== 'hostile') return rebuildGate(room, obj, reason).ok;
        if (rebuildOn && type === STRUCTURE_TOWER) rebuildChargeTower(room);
        return true;
    }
    const key = obj.pos.x + ',' + obj.pos.y;
    const mem = room.memory;
    let keep = false;
    if (type === STRUCTURE_ROAD && sets.roads.has(key)
        && reason !== 'lab-tile' && reason !== 'enclosed-road'
        && !labOnTile(room, obj.pos.x, obj.pos.y)) {
        keep = true;
    }
    const barrier = type === STRUCTURE_RAMPART || type === STRUCTURE_WALL;
    // During a rebuild the gate owns extensions (off-plan only, paced, floored).
    const exempt = (rebuildOn && barrier) || (rebuildOn && (type === STRUCTURE_EXTENSION || type === STRUCTURE_LAB))
        || rebuildReason && (type === STRUCTURE_SPAWN
        || type === STRUCTURE_STORAGE || type === STRUCTURE_TERMINAL || type === STRUCTURE_TOWER
        || type === STRUCTURE_FACTORY || type === STRUCTURE_POWER_SPAWN);
    if (type !== STRUCTURE_ROAD && !exempt && sets.structs.has(type + '@' + key)) {
        keep = true;
    }
    const id = (keep ? 'keep:' : 'drop:') + type + ':' + key + ':' + reason;
    if (keep) {
        if (typeof log !== 'undefined' && log.d && !plannerAlreadyLogged(room, id)) {
            log.d(room.name + ' kept built ' + type + ' ' + key + ' (' + reason + ')', 'PLANNER');
        }
        return false;
    }
    if (type === STRUCTURE_ROAD && sets.roads.has(key)
        && typeof log !== 'undefined' && log.a && !plannerAlreadyLogged(room, id)) {
        log.a(room.name + ' removed built road ' + key + ' (' + reason + ')', 'PLANNER');
    }
    if (rebuildOn && (type === STRUCTURE_EXTENSION || type === STRUCTURE_LAB) && reason !== 'hostile') return rebuildGate(room, obj, reason).ok;
    if (rebuildOn && type === STRUCTURE_TOWER) rebuildChargeTower(room);
    return true;
}

/**
 * A rebuilt road plan keeps every road that was already built, except a tile
 * a new lab is standing on. Returns the packed list (y*50+x).
 */
function keepLiveRoadsInPacked(room, packed) {
    if (!room || !room.memory) return packed || [];
    if (!snapReady(room)) return packed || [];
    const sets = room._builtKeep || builtKeep(room);
    if (!sets.roads.size) return packed || [];
    const out = packed ? packed.slice() : [];
    const have = {};
    for (let i = 0; i < out.length; i++) have[out[i]] = 1;
    let kept = 0;
    sets.roads.forEach(function (key) {
        const comma = key.indexOf(',');
        const x = +key.slice(0, comma);
        const y = +key.slice(comma + 1);
        if (labOnTile(room, x, y)) {
            mayRemoveBuilt(room, {structureType: STRUCTURE_ROAD, pos: {x: x, y: y}}, 'lab-tile');
            return;
        }
        const n = y * 50 + x;
        if (have[n]) return;
        have[n] = 1;
        out.push(n);
        kept++;
    });
    if (kept && typeof log !== 'undefined' && log.d && !plannerAlreadyLogged(room, 'roadplan:' + kept)) {
        log.d(room.name + ' kept ' + kept + ' built road(s) in the road plan', 'PLANNER');
    }
    return out;
}

function labOnTile(room, x, y) {
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (lab && lab.pos && lab.pos.x === x && lab.pos.y === y) return true;
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (!site || !site.pos || site.structureType !== STRUCTURE_LAB) continue;
        if (site.pos.x === x && site.pos.y === y) return true;
    }
    return false;
}

function removeRoadsUnderObstacles(room) {
    if (!room) return 0;
    let changed = 0;

    const roads = room.roads || [];
    for (const road of roads) {
        if (!tileHasRoadBlockingStructure(road.pos)) continue;
        const reason = labOnTile(room, road.pos.x, road.pos.y) ? 'lab-tile' : 'under-obstacle';
        if (!mayRemoveBuilt(room, road, reason)) continue;
        if (road.destroy() === OK) changed++;
    }

    for (const site of room.constructionSites) {
        if (site.structureType !== STRUCTURE_ROAD) continue;
        if (!tileHasRoadBlockingStructure(site.pos)) continue;
        if (site.remove() === OK) changed++;
    }

    if (changed) {
        clearRoomMatrixCache(room.name, 'owned');
        clearRoomMatrixCache(room.name, 'remote');
        clearRoomPathCache(room.name, 'owned');
        clearRoomPathCache(room.name, 'remote');
        pruneOwnedPlannedBlocked(room.name);
        if (room._invalidateStructureCaches) room._invalidateStructureCaches();
    }
    return changed;
}

const MAX_OFF_PLAN_ROADS_PER_CALL = 3;
const MAX_ISOLATED_OFF_PLAN_PER_CALL = 5;
/** Chebyshev tiles from the planned net (or a target) before a leftover is "isolated". */
const ISOLATED_ROAD_RANGE = 3;

function chebyshevRange(ax, ay, bx, by) {
    const dx = ax > bx ? ax - bx : bx - ax;
    const dy = ay > by ? ay - by : by - ay;
    return dx > dy ? dx : dy;
}

/** Flat [x0, y0, x1, y1, ...] for a key set, so range scans do not re-parse strings. */
function parseKeepCoords(keep) {
    const out = [];
    for (const key of keep) {
        const split = key.indexOf('x');
        out.push(Number(key.slice(0, split)), Number(key.slice(split + 1)));
    }
    return out;
}

function minRangeToKeep(x, y, keep, coords) {
    let best = Infinity;
    if (coords) {
        for (let i = 0; i < coords.length; i += 2) {
            const range = chebyshevRange(x, y, coords[i], coords[i + 1]);
            if (range < best) {
                best = range;
                if (best === 0) return 0;
            }
        }
        return best;
    }
    for (const key of keep) {
        const split = key.indexOf('x');
        const range = chebyshevRange(x, y, Number(key.slice(0, split)), Number(key.slice(split + 1)));
        if (range < best) {
            best = range;
            if (best === 0) return 0;
        }
    }
    return best;
}

function targetGuardKeys(room) {
    const keys = new Set();
    const add = (pos) => {
        if (pos) keys.add(getPosKey(pos));
    };
    add(getRoadOrigin(room));
    const targets = getRoadTargets(room);
    for (let i = 0; i < targets.length; i++) add(targets[i]);
    return keys;
}

/**
 * Destroy live roads / cancel sites not in the desired set.
 * Complete net: any off-plan tile. Incomplete net: only isolated leftovers
 * (far from packed tiles and from sources/exits) so old-iteration fragments
 * in the corners go away without eating a corridor we have not paved yet.
 */
function removeOffPlanOwnedRoads(room, options) {
    const opts = options || {};
    if (!room) return {removed: 0, sites: 0, stray: 0, reason: 'no_room'};
    if (!opts.force && isPlannerShadow(room)) return {removed: 0, sites: 0, stray: 0, reason: 'shadow'};
    // A plan built on a yielded extension fill/layout is partial: never prune against it.
    if (room._fillYieldTick === Game.time) return {removed: 0, sites: 0, stray: 0, reason: 'fill_yield'};
    if (!isOwnedRoomRoadEligible(room)) return {removed: 0, sites: 0, stray: 0, reason: 'gated'};

    const plan = opts.plan || getRoadPlan(room);
    if (!plan || !plan.desired || !plan.desired.size) {
        return {removed: 0, sites: 0, stray: 0, reason: 'no_desired'};
    }
    // A solve cut short by the CPU gate has an incomplete desired set. Roads on
    // corridors it never searched would read as isolated strays and be destroyed.
    if (plan.cpuYielded) return {removed: 0, sites: 0, stray: 0, reason: 'cpu_yield'};
    // A plan served under the CPU guard predates the current inputs; do not prune from it.
    if (plan.fingerprint && plan.fingerprint !== ownedRoadFingerprint(room)) {
        return {removed: 0, sites: 0, stray: 0, reason: 'stale_plan'};
    }
    if (plan.layout && plan.layout.size && plan.desired.size < plan.layout.size) {
        return {removed: 0, sites: 0, stray: 0, reason: 'desired_lt_layout'};
    }

    const isolatedOnly = opts.isolatedOnly != null
        ? !!opts.isolatedOnly
        : (opts.force && !(plan.pathFailures > 0)
            ? false
            : (!plan.complete || (plan.pathFailures || 0) > 0
                || !!(plan.missing && plan.missing.length)
                || (!opts.force && computeLayoutPending(room))));
    if (!isolatedOnly && !opts.force && computeLayoutPending(room)) {
        return {removed: 0, sites: 0, stray: 0, reason: 'layout_pending'};
    }

    const keep = plan.desired;
    const keepCoords = parseKeepCoords(keep);
    const guards = isolatedOnly ? targetGuardKeys(room) : null;
    const maxDestroy = opts.maxDestroy != null
        ? opts.maxDestroy
        : (isolatedOnly ? MAX_ISOLATED_OFF_PLAN_PER_CALL : MAX_OFF_PLAN_ROADS_PER_CALL);

    const candidates = [];
    const roads = collectRoomRoadStructures(room);
    for (let i = 0; i < roads.length; i++) {
        const road = roads[i];
        if (!road || keep.has(getPosKey(road.pos))) continue;
        if (!mayRemoveBuilt(room, road, 'off-plan')) continue;
        const rangeKeep = minRangeToKeep(road.pos.x, road.pos.y, keep, keepCoords);
        if (isolatedOnly && rangeKeep < ISOLATED_ROAD_RANGE) continue;
        if (isolatedOnly && guards && minRangeToKeep(road.pos.x, road.pos.y, guards) < ISOLATED_ROAD_RANGE) continue;
        candidates.push({road, rangeKeep});
    }

    const origin = getRoadOrigin(room) || (room.spawns[0] && room.spawns[0].pos);
    candidates.sort((a, b) => {
        if (!origin) return b.rangeKeep - a.rangeKeep;
        const da = origin.getRangeTo(a.road.pos);
        const db = origin.getRangeTo(b.road.pos);
        return db - da;
    });

    let removed = 0;
    let sites = 0;
    const stray = candidates.length;
    for (let i = 0; i < candidates.length && removed < maxDestroy; i++) {
        try {
            if (!mayRemoveBuilt(room, candidates[i].road, 'off-plan')) continue;
            if (candidates[i].road.destroy() === OK) removed++;
        } catch (e) { /* ignore */
        }
    }

    for (const site of room.constructionSites) {
        if (site.structureType !== STRUCTURE_ROAD) continue;
        if (keep.has(getPosKey(site.pos))) continue;
        if (isolatedOnly) {
            const rangeKeep = minRangeToKeep(site.pos.x, site.pos.y, keep, keepCoords);
            if (rangeKeep < ISOLATED_ROAD_RANGE) continue;
            if (guards && minRangeToKeep(site.pos.x, site.pos.y, guards) < ISOLATED_ROAD_RANGE) continue;
        }
        try {
            if (site.remove() === OK) sites++;
        } catch (e) { /* ignore */
        }
    }

    if (removed || sites) {
        clearRoomMatrixCache(room.name, 'owned');
        clearRoomPathCache(room.name, 'owned');
        pruneOwnedPlannedBlocked(room.name);
        if (sites) invalidateRoomConstructionSiteCache(room);
        if (room._invalidateStructureCaches) room._invalidateStructureCaches();
        room._roadKeepTick = undefined;
        room._roadKeepSet = undefined;
        if (typeof log !== 'undefined' && log.a) {
            log.a(`${room.name} removed ${removed} off-plan road(s)`
                + (isolatedOnly ? ' (isolated)' : '')
                + (sites ? `, ${sites} site(s)` : '')
                + ` (${stray} stray / ${keep.size} keep)`, 'PLANNER');
        }
    }
    return {
        removed,
        sites,
        stray,
        isolatedOnly,
        keep: keep.size,
        reason: removed || sites ? 'ok' : (stray ? 'none' : 'none'),
    };
}

function persistedRoadStale(room, fingerprint) {
    try {
        const layer = room.memory && room.memory.plan && room.memory.plan.layers
            && room.memory.plan.layers.roads;
        const extra = layer && layer.extra;
        return !extra || extra.fingerprint !== fingerprint || typeof extra.pathFailures !== 'number';
    } catch (e) {
        return true;
    }
}

function reportFrom(room, report, extra) {
    return Object.assign({
        ok: !!(report.placed || report.cleaned),
        placed: report.placed || 0,
        cleaned: report.cleaned || 0,
        limit: report.limit,
        complete: report.complete,
        missing: report.missing,
        layoutPending: report.layoutPending,
        reason: report.reason,
        pathFailures: report.pathFailures,
    }, extra || {});
}

/**
 * Place owned-room roads via siteBudget from the persisted desired set.
 * @param {Room} room
 * @param {{layoutPending?: boolean, forceRebuild?: boolean, verify?: boolean}} [options]
 * @returns {{ok: boolean, placed: number, cleaned?: number, limit?: number, complete?: boolean, reason?: string, shadow?: boolean}}
 */
function placeOwnedRoads(room, options) {
    const opts = options || {};
    // Cold/recently-reset tick: defer owned road planning to a warm tick.
    if (!opts.forceRebuild && isColdOrRecentlyResetTick()) {
        return {ok: false, placed: 0, cleaned: 0, reason: 'cold-reset'};
    }
    // The fill pass yielded this tick: defer road planning to a later tick.
    if (!opts.forceRebuild && room && room._fillYieldTick === Game.time) {
        return {ok: false, placed: 0, cleaned: 0, reason: 'fill-yield'};
    }
    // Tick CPU is spent: leave road planning for a later tick.
    if (!opts.forceRebuild && plannerCpuLow()) {
        return {ok: false, placed: 0, cleaned: 0, reason: 'cpu-low'};
    }
    const layoutPending = opts.layoutPending != null
        ? !!opts.layoutPending
        : computeLayoutPending(room);
    const forceRebuild = !!opts.forceRebuild;
    const verify = !!opts.verify;

    // Completed spine, unchanged obstacles, nothing missing: skip the fingerprint
    // rebuild and the policy setup. Force and verify runs still take the full path.
    if (!forceRebuild && !verify && !isPlannerShadow(room)
        && isOwnedHaulSpineEligible(room) && roadPlanStillComplete(room)) {
        return reportFrom(room, {
            placed: 0,
            cleaned: 0,
            complete: true,
            missing: 0,
            layoutPending,
            pathFailures: 0,
            reason: 'roads_built',
        });
    }

    siteBudget.setRoomPolicy(room, {layoutPending});

    const fingerprint = ownedRoadFingerprint(room);
    // Extension fill yielded on the tick CPU budget: the fingerprint and avoid set
    // came from a partial extension list. Do not prune or persist from it.
    if (room._fillYieldTick === Game.time) {
        return {
            ok: false,
            placed: 0,
            cleaned: 0,
            reason: 'fill-deferred',
            layoutPending,
        };
    }
    const stale = forceRebuild || persistedRoadStale(room, fingerprint);

    let cleaned = 0;
    // Shadow mode must not mutate the world.
    if (!isPlannerShadow(room) && (forceRebuild || verify || stale)) {
        cleaned = removeRoadsUnderObstacles(room);
    }

    const finish = (report) => {
        report.cleaned = cleaned;
        report.layoutPending = layoutPending;
        persistOwnedRoadPlan(room, report.plan, {
            layoutPending,
            limit: report.limit,
            reason: report.reason,
            placed: report.placed || 0,
            v2: true,
            shadow: !!report.shadow,
        });
        return reportFrom(room, report, {shadow: report.shadow});
    };

    if (isPlannerShadow(room)) {
        const plan = getRoadPlan(room, {force: forceRebuild});
        return finish({
            plan,
            placed: 0,
            missing: plan.missing.length,
            complete: plan.complete,
            limit: siteBudget.roadLimit(room, {layoutPending}),
            pathFailures: plan.pathFailures || 0,
            shadow: true,
            reason: 'shadow',
        });
    }

    if (!isOwnedHaulSpineEligible(room)) {
        setRoadsBuiltFlag(room, undefined);
        return {
            ok: cleaned > 0,
            placed: 0,
            cleaned,
            reason: 'gated',
            layoutPending,
        };
    }
    if (!canPlaceRoadInRoom(room)) {
        return {
            ok: cleaned > 0,
            placed: 0,
            cleaned,
            reason: 'cannot-place-roads',
            layoutPending,
        };
    }
    if (Memory.pauseOwnedRoads && Memory.pauseOwnedRoads > Game.time) {
        return {
            ok: cleaned > 0,
            placed: 0,
            cleaned,
            reason: 'paused',
            layoutPending,
        };
    }

    const plan = getRoadPlan(room, {force: forceRebuild || stale});
    // The extension fill yielded on CPU this tick: the avoid set behind this
    // plan may be partial, so do not destroy roads on it. Retry next tick.
    const fillDeferred = !forceRebuild && room._fillYieldTick === Game.time;
    const pruned = fillDeferred ? {removed: 0, sites: 0} : removeOffPlanOwnedRoads(room, {
        plan,
        isolatedOnly: !plan.complete || layoutPending,
        maxDestroy: verify || stale || forceRebuild
            ? (plan.complete && !layoutPending ? MAX_OFF_PLAN_ROADS_PER_CALL : MAX_ISOLATED_OFF_PLAN_PER_CALL)
            : (plan.complete && !layoutPending ? 1 : MAX_ISOLATED_OFF_PLAN_PER_CALL),
    });
    cleaned += (pruned.removed || 0) + (pruned.sites || 0);
    if (plan.complete) {
        return finish({
            plan,
            placed: 0,
            missing: 0,
            complete: true,
            pathFailures: 0,
            reason: 'roads_built',
        });
    }

    const maxThisTick = siteBudget.roadLimit(room, {layoutPending});
    if (maxThisTick === 0) {
        return finish({
            plan,
            placed: 0,
            missing: plan.missing.length,
            complete: plan.complete,
            limit: 0,
            pathFailures: plan.pathFailures || 0,
            reason: 'limit-zero',
        });
    }

    let placed = 0;
    for (let i = 0; i < plan.missing.length; i++) {
        if (placed >= maxThisTick) break;
        const pos = plan.missing[i];
        if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
        const res = siteBudget.tryPlace(room, 'roads', pos, STRUCTURE_ROAD, {layoutPending});
        if (res.ok) {
            placed++;
            markPlannedTile(room.name, 'owned', getPosKey(pos));
            continue;
        }
        if (res.result === ERR_NOT_OWNER) break;
        if (res.code === FailureCodes.SITE_BUDGET_GLOBAL
            || res.code === FailureCodes.SITE_BUDGET_ROOM
            || res.code === FailureCodes.BUDGET_RESERVED_FOR_HIGHER) {
            const doc = getPlan(room);
            if (doc && res.code) {
                pushFailure(doc, {
                    code: res.code,
                    layer: 'roads',
                    detail: {x: pos.x, y: pos.y},
                    tick: Game.time,
                    source: 'planRoads.placeOwnedRoads',
                });
            }
            break;
        }
    }

    if (placed) refreshRoadPlanMissing(room, plan);

    return finish({
        plan,
        placed,
        missing: plan.missing.length,
        complete: plan.complete,
        limit: maxThisTick,
        pathFailures: plan.pathFailures || 0,
    });
}

function placeOwnedRoadsProgress(room, verify) {
    if (isColdOrRecentlyResetTick()) return 0;
    const before = countRoadConstructionSites(room);
    placeOwnedRoads(room, {
        layoutPending: computeLayoutPending(room),
        verify,
    });
    const after = countRoadConstructionSites(room);
    return Math.max(0, after - before);
}

/**
 * Global progress for owned roads — live queue.
 * Room-phase placement is verify-only.
 */
function ensureOwnedRoadsProgress() {
    // Runs before the CPU and bucket early returns so stalled remote sites are reaped on any tick.
    try {
        require('planCleanup').reapParkedRemoteSites();
    } catch (e) { /* cleanup optional */
    }
    if (Memory.pauseOwnedRoads && Memory.pauseOwnedRoads > Game.time) return 0;
    if (isColdOrRecentlyResetTick()) return 0;
    if (Game.cpu && typeof Game.cpu.getUsed === 'function' && Game.cpu.limit) {
        const remaining = Game.cpu.limit - Game.cpu.getUsed();
        if (remaining < ROAD_PLAN_CPU_RESERVE) {
            // Not done this tick: record the deferral and let a later tick resume planning.
            ownedRoadPlanDeferredTick = Game.time;
            return 0;
        }
    }
    const bucket = Game.cpu && Game.cpu.bucket != null ? Game.cpu.bucket : 10000;
    if (bucket < 2000 && Game.time % 5 !== 0) return 0;
    if (bucket < 5000 && Game.time % 3 !== 0) return 0;

    const owned = listVisibleOwnedRooms();
    const rooms = [];
    for (let i = 0; i < owned.length; i++) {
        if (isOwnedHaulSpineEligible(owned[i])) rooms.push(owned[i]);
    }
    if (!rooms.length) return 0;

    const start = ownedRoadEnsureCursor % rooms.length;
    const maxRooms = bucket >= 8000 ? 2 : 1;
    let placed = 0;
    let served = 0;

    for (let offset = 0; offset < rooms.length && served < maxRooms; offset++) {
        const room = rooms[(start + offset) % rooms.length];
        if (room._fillYieldTick === Game.time) continue;
        if (roadSpineQuiet(room)) continue;
        if (!needsOwnedRoadWork(room)) {
            noteRoadSpineQuiet(room);
            continue;
        }
        // Yield: do not start another room's solve once the tick CPU is spent.
        if (plannerCpuLow()) break;
        placed += placeOwnedRoadsProgress(room, false);
        served++;
        ownedRoadEnsureCursor = start + offset + 1;
    }
    if (served) return placed;

    ownedRoadEnsureCursor = start + 1;
    if (bucket < 5000 || Game.time % VERIFY_EVERY !== 0) return 0;
    return placeOwnedRoadsProgress(rooms[start % rooms.length], true);
}

/**
 * @param {Room} room
 */
function inspectRoads(room) {
    let evalPlan = null;
    try {
        evalPlan = evaluateRoadPlan(room);
    } catch (e) {
        evalPlan = {error: (e && e.message) || String(e)};
    }

    const layoutPending = computeLayoutPending(room);
    const plan = evalPlan && !evalPlan.error ? getRoadPlan(room) : null;

    return {
        room: room.name,
        eligible: isOwnedHaulSpineEligible(room),
        fullNet: isOwnedRoomRoadEligible(room),
        spineOnly: ownedRoadNetIsSpineOnly(room),
        needsWork: needsOwnedRoadWork(room),
        complete: plan ? plan.complete : false,
        roadSites: countRoadConstructionSites(room),
        layoutPending,
        availableBudget: siteBudget.available(room, 'roads', {layoutPending}),
        roadLimit: siteBudget.roadLimit(room, {layoutPending}),
        desiredTiles: plan && plan.desired ? plan.desired.size : 0,
        pathFailures: plan ? plan.pathFailures || 0 : undefined,
        fingerprint: plan ? plan.fingerprint : ownedRoadFingerprint(room),
        hydrated: plan ? !!plan.hydrated : undefined,
        cleanupRev: room.memory.plan && room.memory.plan.layers && room.memory.plan.layers.roads
        && room.memory.plan.layers.roads.extra
            ? room.memory.plan.layers.roads.extra.cleanupRev
            : null,
        planRev: room.memory.plan && room.memory.plan.layers && room.memory.plan.layers.roads
        && room.memory.plan.layers.roads.extra
            ? room.memory.plan.layers.roads.extra.planRev
            : null,
        packedNeedPlacement: packedOwnedRoadsNeedPlacement(room),
        strayRoads: plan && plan.desired
            ? (room.roads || []).filter(s => s && !plan.desired.has(getPosKey(s.pos))).length
            : undefined,
        isolatedStrayRoads: plan && plan.desired
            ? (room.roads || []).filter((s) => {
                if (!s || plan.desired.has(getPosKey(s.pos))) return false;
                return minRangeToKeep(s.pos.x, s.pos.y, plan.desired) >= ISOLATED_ROAD_RANGE;
            }).length
            : undefined,
        evaluate: evalPlan,
        planLayer: room.memory.plan && room.memory.plan.layers && room.memory.plan.layers.roads
            ? room.memory.plan.layers.roads.extra
            : null,
        pauseOwnedRoads: Memory.pauseOwnedRoads || null,
    };
}

module.exports = Object.assign({}, geom, {
    placeOwnedRoads,
    inspectRoads,
    planOwnedRoomRoads: placeOwnedRoads,
    roadBuilder: placeOwnedRoads,
    ensureOwnedRoadsProgress,
    tryPlaceNextRemoteRoad,
    removeRoadsUnderObstacles,
    rememberLiveRoads: liveRoadSnapshot,
    purgeInheritedRoadSnapshot,
    mayRemoveBuilt,
    keepLiveRoadsInPacked,
    removeOffPlanOwnedRoads,
    clearOwnedRoomRoadNetwork,
    syncRemoteRoadBuiltFlag,
});
