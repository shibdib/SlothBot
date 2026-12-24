/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Road GEOMETRY / planning library (Wave E4).
 *
 * PathFinder plans, matrices, eligibility, completeness — no site placement.
 * Placement: planRoads.placeOwnedRoads + siteBudget.
 * Owned desired tiles persist on plan.layers.roads.packed; recompute only when
 * the fingerprint changes (hub / targets / blockers) or a failed path is retried.
 * The built-road snapshot is not a source of wanted roads; only the plan is.
 *
 * Implementation lives here (no longer a re-export shim of planRoads).
 */

const {bunkerTemplate, labRoadTemplate, stampForRoom, roomLayoutMode} = require('planTemplates');
const {ensurePlan, getPlan, packTiles, unpackTiles, getLabHub, getHub} = require('planDoc');
const {
    setRoadsBuiltFlag,
    getRoadsBuiltFlag,
    resolveSourceContainer,
    roomHasUnbuiltSourcePad,
    getPosKey,
    isRoadSatisfied,
    isRoadPlaceable,
    isRemoteRoadRoomEligible,
    roomConstructionSiteBudget,
    isExtraClaimRoom,
} = require('planUtils');
const {getMiningRouteRooms, skGuardBlocksWork, remoteCombatBlocksMining} = require('remoteMining');
const planAccess = require('planAccess');

/** True while the remote is floor-parked by the budget. Parked remotes get no road work. */
function remoteFloorParked(roomName) {
    try {
        return !!require('remoteBudget').floorParked(roomName);
    } catch (e) {
        return false;
    }
}

const COSTS = {
    // Swamp matches plain: a paved swamp tile is the same move cost as a paved
    // plain, so the owned net is the shortest tile path. 75 vs 45 used to add
    // extra plains forever to skip one swamp.
    owned: {wall: 255, swamp: 45, plain: 45, road: 1, container: 255},
    // wall must be 255 — PathFinder treats lower costs as walkable and will
    // route through terrain walls, producing unbuildable "desired" tiles.
    // Containers are 255: a stationary harvester/upgrader sits on them, so the
    // network must route around rather than through that tile.
    remote: {wall: 255, swamp: 25, plain: 5, road: 1, container: 255},
};

const PATH_CACHE_TTL = 5000;
const PLAN_CACHE = Object.create(null);
const MATRIX_HEAP = {owned: Object.create(null), remote: Object.create(null)};
const TERRAIN_MATRIX = Object.create(null);
const EXIT_KEY_PATH_CACHE = Object.create(null);
const FAILED_PATH_RETRY = 50;
/**
 * Bump when desired-set geometry changes (lab collar, walkway, extension spurs, …) so packed plans rebuild.
 * 19: the plan is the only source of desired road tiles. Tiles that only exist
 * because a live-road snapshot recorded them are no longer adopted into packed,
 * so every owned room rebuilds its net from the planner's own output.
 * 20: packed/live tiles are not seeded into a new solve at all. Desired is
 * the filtered stamp layout plus paths painted in this solve (plus lab
 * collar/walkway), so a snapshot parallel lane cannot re-enter desired by
 * being traversed or by being unioned in from the previous packed set.
 * 21: storage is an explicit target and connector paths are trimmed at their
 * last contact with the linked net, preventing redundant parallel/looping spurs.
 */
const OWNED_ROAD_PLAN_REV = 21;
const ROAD_CARDINALS = [[0, -1], [0, 1], [-1, 0], [1, 0]];
const ROAD_OCT = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
/** PathFinder surcharge on a tile whose removal disconnects the haul trunk. */
const TRUNK_CHOKE_PENALTY = 55;
/** Keep the 0-MOVE filler off the search so the trunk takes a bypass. */
const TRUNK_SEAT_PENALTY = 70;
/** Hub-to-harvest 2-wide keys, keyed room:origin:mode. Lives across ticks. */
const TRUNK_TWO_WIDE_CACHE = Object.create(null);
const emptyTrunkCuts = new Set();
/**
 * One-shot: recompute packed without adopting leftover live roads, then prune extras.
 * 2: migration for ALL owned rooms, not just late claims. The claim-tick gate
 * that used to scope this to fresh rooms left older rooms holding snapshot
 * tiles in packed forever (E49S21 doubled/looping roads outside the plan).
 * Bumping this makes persistedCleanupRev() mismatch for every owned room, so
 * each one does one strict replan with no packed seed and no snapshot adoption.
 * 3: same all-rooms migration again for rev 20. Persist/clear no longer call
 * keepLiveRoadsInPacked, and packed tiles are no longer seeded, so snapshot
 * tiles are removed from packed and cannot come back after the replan.
 * 4: repeat the all-rooms strict replan for rev 21 so packed tiles from older
 * snapshot-seeded solves cannot survive the target/path-painting fix.
 */
const OWNED_ROAD_CLEANUP_REV = 4;
/**
 * Bump when the connector solve changes but the persisted net must stay the
 * seed (OWNED_ROAD_PLAN_REV would drop the seed and redraw every corridor).
 * 1: anchors and extension spurs only count roads that reach the origin.
 * 2: tower refill points are road targets (joined via the nearest trunk tile).
 * 3: exit goals are deduped by side, and desired is layout plus painted
 * paths only (no packed seed union), so same-side exit targets and seeded
 * fragments no longer build parallel lanes/loops.
 */
const OWNED_ROAD_LINK_REV = 3;

const TARGET_ORDER = {controller: 0, source: 1, storage: 2, tower: 3, thorium: 4, mineral: 5, exit: 6};

/** Fraction of the tick CPU limit after which planner solves yield to a later tick. */
const PLANNER_CPU_YIELD = 0.8;

/** Heap counter of CPU yields; a solve compares it before/after to know it was cut short. */
let plannerYieldCount = 0;
/** Per-room heap memos (survive across ticks; room objects are rebuilt each tick). */
const roadFpMemo = new Map();
const needsRoadWorkMemo = new Map();

/** Last computed owned-road fingerprint for this room, or null. */
function lastRoadFp(room) {
    const memo = roadFpMemo.get(room.name);
    return memo ? memo.fp : null;
}

/**
 * True when this tick has spent most of its CPU. Callers skip further
 * PathFinder work and count it as a path failure so the plan is retried
 * (never persisted as complete).
 */
function plannerCpuLow() {
    if (typeof Game === 'undefined' || !Game.cpu || typeof Game.cpu.getUsed !== 'function') return false;
    const limit = Game.cpu.tickLimit;
    if (!(limit > 0)) return false;
    const low = Game.cpu.getUsed() > limit * PLANNER_CPU_YIELD;
    if (low) plannerYieldCount++;
    return low;
}

/** Tick this module was loaded; a global reset reloads it and resets this. */
const PLANNER_BOOT_TICK = typeof Game !== 'undefined' ? Game.time : 0;
/** Ticks after a (re)load that count as cold: no per-tick caches, heavy work deferred. */
const COLD_RESET_WINDOW = 2;

/**
 * True on a cold/recently-reset tick. Owned-road planning returns cached or
 * no-op results here and defers the expensive rebuild to a later tick.
 */
function isColdOrRecentlyResetTick() {
    if (typeof Game === 'undefined' || !Game.time) return false;
    return Game.time - PLANNER_BOOT_TICK < COLD_RESET_WINDOW;
}

function getPathKey(from, to) {
    return `${from.x}x${from.y}$${to.x}x${to.y}`;
}

function getCacheStore(profile) {
    if (profile === 'remote') {
        if (!global.ROAD_CACHE_REMOTE) global.ROAD_CACHE_REMOTE = {};
        return global.ROAD_CACHE_REMOTE;
    }
    if (!global.ROAD_CACHE_OWNED) global.ROAD_CACHE_OWNED = {};
    return global.ROAD_CACHE_OWNED;
}

function getCacheBucket(roomName, profile) {
    const store = getCacheStore(profile);
    if (!store[roomName]) store[roomName] = {};
    return store[roomName];
}

function getCachedPath(room, from, to, profile = 'owned') {
    const bucket = getCacheBucket(room.name, profile);
    const entry = bucket[getPathKey(from, to)];
    if (!entry || entry.tick + PATH_CACHE_TTL < Game.time) return null;
    const fingerprint = roomStructureFingerprint(room.name);
    if (entry.fingerprint !== fingerprint) return null;
    return entry.path;
}

function cachePath(room, from, to, path, profile = 'owned') {
    const bucket = getCacheBucket(room.name, profile);
    bucket[getPathKey(from, to)] = {
        path,
        tick: Game.time,
        fingerprint: roomStructureFingerprint(room.name),
    };
}

function clearRoomPathCache(roomName, profile = 'owned') {
    delete getCacheStore(profile)[roomName];
}

function isBlockingRoadStructureType(structureType) {
    if (!structureType || structureType === STRUCTURE_ROAD) return false;
    if (structureType === STRUCTURE_RAMPART || structureType === STRUCTURE_CONTAINER) return false;
    return structureType === STRUCTURE_WALL || OBSTACLE_OBJECT_TYPES.includes(structureType);
}

/**
 * True when a non-walkable building (extension, spawn, wall, …) occupies the tile.
 * Roads under those structures are useless; the network should route around them.
 */
function tileHasRoadBlockingStructure(pos) {
    if (!pos) return false;
    const room = Game.rooms[pos.roomName];
    if (!room) return false;
    for (const s of pos.lookFor(LOOK_STRUCTURES)) {
        if (isBlockingRoadStructureType(s.structureType)) return true;
    }
    for (const site of pos.lookFor(LOOK_CONSTRUCTION_SITES)) {
        if (isBlockingRoadStructureType(site.structureType)) return true;
    }
    return false;
}

/** True when a container (or container site) occupies the tile. */
function tileHasContainer(pos) {
    if (!pos) return false;
    const room = Game.rooms[pos.roomName];
    if (!room) return false;
    for (const s of pos.lookFor(LOOK_STRUCTURES)) {
        if (s.structureType === STRUCTURE_CONTAINER) return true;
    }
    for (const site of pos.lookFor(LOOK_CONSTRUCTION_SITES)) {
        if (site.structureType === STRUCTURE_CONTAINER) return true;
    }
    return false;
}

/** Buildings and containers the road net must not traverse or land on. */
function tileHasRoadAvoid(pos) {
    return tileHasRoadBlockingStructure(pos) || tileHasContainer(pos);
}

let fingerprintTick = -1;
const fingerprintCache = Object.create(null);

function roomStructureFingerprint(roomName) {
    if (fingerprintTick !== Game.time) {
        fingerprintTick = Game.time;
        for (const key of Object.keys(fingerprintCache)) delete fingerprintCache[key];
    }
    if (fingerprintCache[roomName] !== undefined) return fingerprintCache[roomName];
    const room = Game.rooms[roomName];
    if (!room) {
        fingerprintCache[roomName] = '0';
        return '0';
    }
    let roads = 0;
    let sites = 0;
    let blockers = 0;
    let containers = 0;
    for (const s of room.structures) {
        if (s.structureType === STRUCTURE_ROAD) roads++;
        else if (s.structureType === STRUCTURE_CONTAINER) containers++;
        else if (isBlockingRoadStructureType(s.structureType)) blockers++;
    }
    for (const site of room.constructionSites) {
        if (site.structureType === STRUCTURE_ROAD) sites++;
        else if (site.structureType === STRUCTURE_CONTAINER) containers++;
        else if (isBlockingRoadStructureType(site.structureType)) blockers++;
    }
    const stamp = `${roads}x${sites}x${blockers}x${containers}`;
    fingerprintCache[roomName] = stamp;
    return stamp;
}

function getHeapEntry(roomName, profile) {
    const store = MATRIX_HEAP[profile];
    if (!store[roomName]) {
        store[roomName] = {fingerprint: null, matrix: null, planned: new Set()};
    }
    return store[roomName];
}

function collectBlockedRoadKeys(room) {
    const blocked = new Set();
    if (!room) return blocked;
    // Labs stay out of the haul matrix. A lab tile is not a road target, and
    // routing through it redraws the net (W4N8 grew by 30 roads).
    for (const s of room.structures) {
        if (s.structureType === STRUCTURE_LAB) continue;
        if (isBlockingRoadStructureType(s.structureType)) blocked.add(getPosKey(s.pos));
    }
    for (const site of room.constructionSites) {
        if (site.structureType === STRUCTURE_LAB) continue;
        if (isBlockingRoadStructureType(site.structureType)) blocked.add(getPosKey(site.pos));
    }
    return blocked;
}

function collectContainerRoadKeys(room) {
    const keys = new Set();
    if (!room) return keys;
    for (const s of room.structures) {
        if (s.structureType === STRUCTURE_CONTAINER) keys.add(getPosKey(s.pos));
    }
    for (const site of room.constructionSites) {
        if (site.structureType === STRUCTURE_CONTAINER) keys.add(getPosKey(site.pos));
    }
    return keys;
}

/**
 * Extension tiles the stamp will build. Roads must not pave them first:
 * a road site on the tile makes the extension planner skip it, and a fastfill
 * room then keeps only the first batch.
 */
function collectPlannedExtensionKeys(room) {
    const hub = room && room.hub;
    if (!hub) return new Set();
    // Called from fingerprint, avoid, and spur collectors in one tick. Each call
    // re-ran the fastfill top-up (full fill passes), so share one result per tick.
    const cacheKey = hub.x + ',' + hub.y;
    if (room._plannedExtKeysTick === Game.time
        && room._plannedExtKeysHub === cacheKey
        && room._plannedExtKeys) {
        return room._plannedExtKeys;
    }
    const result = computePlannedExtensionKeys(room);
    room._plannedExtKeys = result;
    room._plannedExtKeysHub = cacheKey;
    room._plannedExtKeysTick = Game.time;
    return result;
}

function computePlannedExtensionKeys(room) {
    const keys = new Set();
    const hub = room && room.hub;
    if (!hub) return keys;
    let mode = 'bunker';
    try {
        mode = roomLayoutMode(room);
    } catch (e) { /* bunker */
    }
    if (mode === 'fastfill') {
        let tiles = [];
        try {
            const t = require('planTemplates');
            const rot = t.fastfillRotationOf(room);
            const terrain = (typeof Game !== 'undefined' && Game.map && Game.map.getRoomTerrain)
                ? Game.map.getRoomTerrain(room.name) : null;
            tiles = t.fastfillExtensionTiles(hub.x, hub.y, null, rot, terrain, t.fastfillVariantOf(room)) || [];
            try {
                const geom = require('planGeomExtensions');
                const filled = geom.topUpExtensionTiles(room, tiles);
                if (filled && filled.tiles) tiles = filled.tiles;
            } catch (e) { /* keep stamp tiles */
            }
        } catch (e) { /* ignore */
        }
        for (let i = 0; i < tiles.length; i++) keys.add(getPosKey(tiles[i]));
        return keys;
    }
    if (mode === 'dynamic') {
        try {
            const tiles = require('planGeomExtensions').getExtensionPositions(room) || [];
            for (let i = 0; i < tiles.length; i++) keys.add(getPosKey(tiles[i]));
        } catch (e) { /* ignore */ }
        return keys;
    }
    const entry = bunkerTemplate.find(s => s.structureType === STRUCTURE_EXTENSION);
    const pos = (entry && entry.pos) || [];
    for (let i = 0; i < pos.length; i++) {
        keys.add(getPosKey({x: hub.x + pos[i].x, y: hub.y + pos[i].y}));
    }
    return keys;
}

/** Fastfill 0-MOVE filler seats. Reserved before any haul-lane flood. */
function collectFillerSeatKeys(room) {
    const keys = new Set();
    const hub = room && room.hub;
    if (!hub) return keys;
    let mode = 'bunker';
    try {
        mode = roomLayoutMode(room);
    } catch (e) { /* bunker */
    }
    if (mode !== 'fastfill') return keys;
    let seats = [];
    try {
        const templates = require('planTemplates');
        const stored = templates.fastfillSeatsFromRoom(room);
        if (stored && stored.length) {
            for (let i = 0; i < stored.length; i++) keys.add(getPosKey(stored[i]));
            return keys;
        }
        seats = templates.geomForRoom(room).seats || templates.FASTFILL_SEAT_OFFSETS || [];
    } catch (e) { /* ignore */
    }
    for (let i = 0; i < seats.length; i++) {
        keys.add(getPosKey({x: hub.x + seats[i].x, y: hub.y + seats[i].y}));
    }
    return keys;
}

/** Hub stand and fastfill seats are where a 0-MOVE creep sits, not a road. */
function collectStandRoadKeys(room) {
    const keys = collectFillerSeatKeys(room);
    const hub = room && room.hub;
    if (hub) keys.add(getPosKey(hub));
    return keys;
}

/**
 * 8-adjacent stands of sources / controller / mineral / thorium.
 * Containers sit on those tiles; blocking them in the trunk flood hides the
 * whole haul path, so the 2-wide reservation never claims the corridor.
 */
function collectHarvestAdjKeys(room) {
    const keys = new Set();
    const take = (pos) => {
        if (!pos || pos.x == null) return;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const x = pos.x + dx;
                const y = pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                keys.add(x + 'x' + y);
            }
        }
    };
    const sources = (room && room.sources) || [];
    for (let i = 0; i < sources.length; i++) {
        take(sources[i] && (sources[i].pos || sources[i]));
    }
    if (room && room.controller && room.controller.pos) take(room.controller.pos);
    if (room && room.mineral && room.mineral.pos) take(room.mineral.pos);
    if (room && room.thorium && room.thorium.pos) take(room.thorium.pos);
    return keys;
}

function collectAvoidRoadKeys(room) {
    const avoid = collectBlockedRoadKeys(room);
    const containers = collectContainerRoadKeys(room);
    for (const key of containers) avoid.add(key);
    const planned = collectPlannedExtensionKeys(room);
    for (const key of planned) avoid.add(key);
    const stands = collectStandRoadKeys(room);
    for (const key of stands) avoid.add(key);
    return avoid;
}

function collectCoreStampBlockKeys(room) {
    const keys = new Set();
    const hub = room && room.hub;
    if (!hub) return keys;
    let tmpl;
    try {
        tmpl = stampForRoom(room);
    } catch (e) {
        return keys;
    }
    if (!tmpl) return keys;
    let mode = 'bunker';
    try {
        mode = roomLayoutMode(room);
    } catch (e) { /* bunker */
    }
    for (let e = 0; e < tmpl.length; e++) {
        const entry = tmpl[e];
        if (!entry || !isBlockingRoadStructureType(entry.structureType)) continue;
        // Fastfill cluster/outer tiles may yield to a 2-wide trunk. A bunker
        // stamp is the plan; punching roads through it scatters the field.
        if (entry.structureType === STRUCTURE_EXTENSION && mode === 'fastfill') continue;
        const pos = entry.pos || [];
        for (let i = 0; i < pos.length; i++) {
            keys.add(getPosKey({x: hub.x + pos[i].x, y: hub.y + pos[i].y}));
        }
    }
    return keys;
}

function addTrunkShoulder(keys, x, y, px, py, blocked, terrain, seats, origin, layoutRoads, allowSeatTouch) {
    let dx = 0;
    let dy = 0;
    if (px != null) {
        dx = x === px ? 0 : (x > px ? 1 : -1);
        dy = y === py ? 0 : (y > py ? 1 : -1);
    }
    const perps = (dx && dy) ? [[dx, 0], [0, dy]] : (dx ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]]);
    const onLayout = !!(layoutRoads && layoutRoads.has(x + 'x' + y)
        && origin
        && Math.max(Math.abs(x - origin.x), Math.abs(y - origin.y)) <= 3);
    const tryPerp = (skipLayout, addAll) => {
        let added = false;
        for (let i = 0; i < perps.length; i++) {
            const sx = x + perps[i][0];
            const sy = y + perps[i][1];
            if (sx < 1 || sx > 48 || sy < 1 || sy > 48) continue;
            const key = sx + 'x' + sy;
            if (blocked.has(key) || seats.has(key)) continue;
            // A shoulder that 8-touches a seat is a shortcut through the
            // 0-MOVE stand. Never treat the seat as the second lane.
            const nearHub = origin
                && Math.max(Math.abs(x - origin.x), Math.abs(y - origin.y)) <= 4;
            if (tileNearSeats(sx, sy, seats, nearHub ? 2 : 1) && !allowSeatTouch) continue;
            if (terrain.get(sx, sy) === TERRAIN_MASK_WALL) continue;
            if (origin && sx === origin.x && sy === origin.y) continue;
            if (skipLayout && layoutRoads && layoutRoads.has(key)) continue;
            keys.add(key);
            if (!addAll) return true;
            added = true;
        }
        return added;
    };
    // The stamp road column is 1-wide against packed cluster. Take both
    // perpendiculars there so the hub-side neighbour stays a bypass.
    // Elsewhere prefer a plains/cluster shoulder over that same column.
    if (onLayout) {
        if (tryPerp(true, true) || tryPerp(false, true)) return true;
        return false;
    }
    if (tryPerp(true, false)) return true;
    return tryPerp(false, false);
}

function floodReach(origin, blocked, terrain) {
    const seen = new Set();
    const parent = Object.create(null);
    if (!origin) return {seen, parent};
    const originKey = origin.x + 'x' + origin.y;
    seen.add(originKey);
    const q = [origin.x, origin.y];
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let d = 0; d < ROAD_OCT.length; d++) {
            const nx = x + ROAD_OCT[d][0];
            const ny = y + ROAD_OCT[d][1];
            if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
            const key = nx + 'x' + ny;
            if (seen.has(key) || blocked.has(key)) continue;
            if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
            seen.add(key);
            parent[key] = x + 'x' + y;
            q.push(nx, ny);
        }
    }
    return {seen, parent};
}

function trunkGoalFingerprint(room) {
    let s = '';
    const sources = (room && room.sources) || [];
    for (let i = 0; i < sources.length; i++) {
        const p = sources[i] && (sources[i].pos || sources[i]);
        if (p && p.x != null) s += 's' + p.x + 'x' + p.y;
    }
    if (room && room.controller && room.controller.pos) {
        s += 'c' + room.controller.pos.x + 'x' + room.controller.pos.y;
    }
    if (room && room.mineral && room.mineral.pos) {
        s += 'm' + room.mineral.pos.x + 'x' + room.mineral.pos.y;
    }
    if (room && room.thorium && room.thorium.pos) {
        s += 't' + room.thorium.pos.x + 'x' + room.thorium.pos.y;
    }
    // Lengths only. Walking every structure to classify blockers was
    // thousands of extra visits per call even on a cache hit.
    const structN = (room && room.structures && room.structures.length) || 0;
    const siteN = (room && room.constructionSites && room.constructionSites.length) || 0;
    return s + ':' + structN + 'x' + siteN;
}

function floodTrunkTo(origin, blocked, terrain, extraBlock, goalSet) {
    if (!origin || !goalSet || !goalSet.size) return null;
    const extraKey = extraBlock || '';
    const seen = new Set();
    const parent = Object.create(null);
    const originKey = origin.x + 'x' + origin.y;
    seen.add(originKey);
    const q = [origin.x, origin.y];
    let qi = 0;
    let hit = null;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        const here = x + 'x' + y;
        if (goalSet.has(here)) {
            hit = here;
            break;
        }
        for (let d = 0; d < ROAD_OCT.length; d++) {
            const nx = x + ROAD_OCT[d][0];
            const ny = y + ROAD_OCT[d][1];
            if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
            const key = nx + 'x' + ny;
            if (key === extraKey || seen.has(key) || blocked.has(key)) continue;
            if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
            seen.add(key);
            parent[key] = here;
            q.push(nx, ny);
        }
    }
    if (!hit) return null;
    const stack = [];
    let k = hit;
    let guard = 0;
    while (k && k !== originKey && guard++ < 3000) {
        stack.push(k);
        k = parent[k];
    }
    stack.reverse();
    return stack;
}

/**
 * True when extraKey is a cut of the hub-to-goal walk with seats already
 * in `blocked` (non-walkable). A seat must not count as the second lane.
 */
function isUniqueTrunkCut(origin, blocked, terrain, extraKey, goalSet) {
    if (!extraKey || !goalSet || !goalSet.size) return false;
    return !floodTrunkTo(origin, blocked, terrain, extraKey, goalSet);
}

function tileNearSeats(x, y, seats, range) {
    if (!seats || !seats.size) return false;
    for (const key of seats) {
        const parts = key.split('x');
        if (Math.max(Math.abs(x - Number(parts[0])), Math.abs(y - Number(parts[1]))) <= range) return true;
    }
    return false;
}

/**
 * Keep the tile east of the stamp road column open at the hub apron so
 * that column is not a unique cut once the cluster packs around it.
 */
function addFastfillSeatBypass(keys, origin, blocked, terrain, seats) {
    if (!origin) return;
    let seatOff = [];
    try {
        seatOff = require('planTemplates').FASTFILL_SEAT_OFFSETS || [];
    } catch (e) {
        return;
    }
    if (!seatOff.length) return;
    let sharedX = seatOff[0].x;
    for (let i = 1; i < seatOff.length; i++) {
        if (seatOff[i].x !== sharedX) return;
    }
    const seatX = origin.x + seatOff[0].x;
    const roadX = seatX - 1;
    const tryAdd = (x, y) => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return;
        const key = x + 'x' + y;
        if (seats.has(key) || blocked.has(key)) return;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) return;
        if (x === origin.x && y === origin.y) return;
        if (tileNearSeats(x, y, seats, 2)) return;
        keys.add(key);
    };
    // East of the stamp road column at the hub apron: the packed cluster
    // otherwise makes that road a unique cut (hub+2, hub+1).
    for (let dy = -1; dy <= 1; dy++) tryAdd(roadX, origin.y + dy);
}

function rememberTrunkLanes(room, originKey, cacheKey, keys, cuts) {
    TRUNK_TWO_WIDE_CACHE[cacheKey] = {keys, cuts};
    room._trunkLanes = keys;
    room._trunkLanesTick = Game.time;
    room._trunkLanesOrigin = originKey;
    room._trunkLanesCuts = cuts;
    room._trunkLanesKey = cacheKey;
}

/**
 * Hub-to-source/controller/mineral tiles plus a walkable shoulder.
 * Filler seats are reserved first and treated as walls for uniqueness:
 * punching a stamp tile beside a seat opens a shortcut the checker walks
 * through the 0-MOVE stand. Cached per room/origin/mode/goals.
 *
 * Reusable helper for later access-guard work: returns the reserved
 * walkable lane set (seats themselves are not in the set).
 */
function reserveTrunkLanes(room) {
    const empty = new Set();
    if (!room) return empty;
    const origin = getRoadOrigin(room);
    // No origin yet: do not write a miss that would hide a later spawn/hub
    // this tick. That path does not flood.
    if (!origin) return empty;
    const sources = room.sources || [];
    if (!sources.length) return empty;
    let mode = 'bunker';
    try {
        mode = roomLayoutMode(room);
    } catch (e) { /* bunker */
    }
    const laneOriginKey = origin.x + 'x' + origin.y + ':' + mode;
    // Tick-scoped: later calls skip the fingerprint and the flood. A timeout
    // mid-function never stores the module cache; this is the only miss then.
    if (room._trunkLanesTick === Game.time
        && room._trunkLanesOrigin === laneOriginKey
        && room._trunkLanes) {
        return room._trunkLanes;
    }
    const cacheKey = room.name + ':' + laneOriginKey + ':' + trunkGoalFingerprint(room);
    const cached = TRUNK_TWO_WIDE_CACHE[cacheKey];
    if (cached && cached.keys) {
        rememberTrunkLanes(room, laneOriginKey, cacheKey, cached.keys, cached.cuts || emptyTrunkCuts);
        return cached.keys;
    }
    const keys = new Set();
    const cuts = new Set();
    const terrain = Game.map.getRoomTerrain(room.name);
    const seats = collectFillerSeatKeys(room);
    const blocked = collectBlockedRoadKeys(room);
    for (const key of seats) blocked.add(key);
    const harvestAdj = collectHarvestAdjKeys(room);
    const containers = collectContainerRoadKeys(room);
    for (const key of containers) {
        if (!harvestAdj.has(key)) blocked.add(key);
    }
    const core = collectCoreStampBlockKeys(room);
    for (const key of core) blocked.add(key);
    const hubKey = getPosKey(origin);

    const stampExt = new Set();
    if (mode === 'fastfill') {
        try {
            const stampAt = room.hub || origin;
            const t = require('planTemplates');
            const rot = t.fastfillRotationOf(room);
            const terrain = (typeof Game !== 'undefined' && Game.map && Game.map.getRoomTerrain)
                ? Game.map.getRoomTerrain(room.name) : null;
            const tiles = t.fastfillExtensionTiles(stampAt.x, stampAt.y, null, rot, terrain, t.fastfillVariantOf(room)) || [];
            for (let i = 0; i < tiles.length; i++) stampExt.add(getPosKey(tiles[i]));
        } catch (e) { /* optional */
        }
    }
    const originKey = hubKey;
    const reach = floodReach(origin, blocked, terrain);
    const seen = reach.seen;
    const parent = reach.parent;
    const layoutRoads = getLayoutRoadTiles(room);

    const takeTile = (cur) => {
        if (!cur || seats.has(cur)) return;
        const parts = cur.split('x');
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        if (Math.max(Math.abs(x - origin.x), Math.abs(y - origin.y)) <= 1) return;
        keys.add(cur);
    };

    const stackHasNarrow = (stack) => {
        if (!stack || !stack.length) return false;
        const probe = new Set();
        let prevX = origin.x;
        let prevY = origin.y;
        for (let i = 0; i < stack.length; i++) {
            const cur = stack[i];
            const parts = cur.split('x');
            const x = Number(parts[0]);
            const y = Number(parts[1]);
            const wide = addTrunkShoulder(
                probe, x, y, prevX, prevY, blocked, terrain, seats, origin, layoutRoads, false);
            // A 1-wide against the packed stamp is expected. A 1-wide
            // far from seats is a terrain cut the through-stamp path
            // should replace.
            if (!wide && !tileNearSeats(x, y, seats, 4)) return true;
            prevX = x;
            prevY = y;
        }
        return false;
    };

    const pathStack = (endKey, parentMap) => {
        if (!endKey) return [];
        let k = endKey;
        let guard = 0;
        const stack = [];
        while (k && k !== originKey && guard++ < 3000) {
            stack.push(k);
            k = parentMap[k];
        }
        stack.reverse();
        return stack;
    };

    // Packed around (stamp as walls) is 1-wide on a terrain cut: punch
    // the through-stamp path for that goal unless that path 8-touches a
    // seat. Otherwise keep the cheby-3 seat ring packed.
    const punchGoals = new Set();
    let reach2 = null;
    let blocked2 = null;
    if (mode === 'fastfill' && stampExt.size) {
        blocked2 = new Set(blocked);
        for (const key of stampExt) blocked2.add(key);
        reach2 = floodReach(origin, blocked2, terrain);
        const nearestAdj = (pos, seenMap) => {
            if (!pos) return null;
            let best = null;
            let bestRange = Infinity;
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const x = pos.x + dx;
                    const y = pos.y + dy;
                    if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                    const key = x + 'x' + y;
                    if (!seenMap.has(key)) continue;
                    const range = Math.max(Math.abs(x - origin.x), Math.abs(y - origin.y));
                    if (range < bestRange) {
                        bestRange = range;
                        best = key;
                    }
                }
            }
            return best;
        };
        const stackTouchesSeats = (stack) => {
            for (let i = 0; i < stack.length; i++) {
                const parts = stack[i].split('x');
                if (tileNearSeats(Number(parts[0]), Number(parts[1]), seats, 1)) return true;
            }
            return false;
        };
        const probeGoal = (pos) => {
            const around = nearestAdj(pos, reach2.seen);
            if (!around || !stackHasNarrow(pathStack(around, reach2.parent))) return;
            const through = nearestAdj(pos, seen);
            const throughStack = pathStack(through, parent);
            if (throughStack.length && !stackTouchesSeats(throughStack)) {
                punchGoals.add(pos.x + 'x' + pos.y);
            }
        };
        for (let i = 0; i < sources.length; i++) {
            probeGoal(sources[i] && (sources[i].pos || sources[i]));
        }
        if (room.controller && room.controller.pos) probeGoal(room.controller.pos);
        if (room.mineral && room.mineral.pos) probeGoal(room.mineral.pos);
        if (room.thorium && room.thorium.pos) probeGoal(room.thorium.pos);
    }

    const markStack = (stack, packSeatRing) => {
        if (!stack || !stack.length) return [];
        let prevX = origin.x;
        let prevY = origin.y;
        const needBypass = [];
        for (let i = 0; i < stack.length; i++) {
            const cur = stack[i];
            const parts = cur.split('x');
            const x = Number(parts[0]);
            const y = Number(parts[1]);
            // Stamp extensions stay packed. The square stamp already has
            // its own roads; a haul trunk through an extension tile drops
            // that extension (55/60) and pulls traffic through filler seats.
            if (stampExt.has(cur)) {
                prevX = x;
                prevY = y;
                continue;
            }
            takeTile(cur);
            // Width-2 on the haul path; a later stamp/backfill fill of the
            // shoulder is what turns an open corridor into a cut.
            const wide = addTrunkShoulder(
                keys, x, y, prevX, prevY, blocked, terrain, seats, origin, layoutRoads, false);
            if (!wide) {
                needBypass.push(cur);
                cuts.add(cur);
            }
            prevX = x;
            prevY = y;
        }
        return needBypass;
    };

    const markPath = (endKey, seenMap, parentMap, extraBlocked, goalSet, allowBypass, packSeatRing) => {
        if (!endKey || !seenMap.has(endKey)) return;
        let k = endKey;
        let guard = 0;
        const stack = [];
        while (k && k !== originKey && guard++ < 3000) {
            stack.push(k);
            k = parentMap[k];
        }
        stack.reverse();
        const wall = extraBlocked || blocked;
        const needBypass = markStack(stack, packSeatRing);
        if (!allowBypass) return;
        const bypassN = needBypass.length < 2 ? needBypass.length : 2;
        for (let i = 0; i < bypassN; i++) {
            const alt = floodTrunkTo(origin, wall, terrain, needBypass[i], goalSet);
            if (alt) markStack(alt, packSeatRing);
        }
    };

    const addAdjGoals = (pos, seenMap, parentMap, extraBlocked, allowBypass) => {
        if (!pos) return;
        const packSeatRing = !punchGoals.has(pos.x + 'x' + pos.y);
        const goalSet = new Set();
        let best = null;
        let bestRange = Infinity;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const x = pos.x + dx;
                const y = pos.y + dy;
                if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                const key = x + 'x' + y;
                if (!seenMap.has(key)) continue;
                goalSet.add(key);
                const range = Math.max(Math.abs(x - origin.x), Math.abs(y - origin.y));
                if (range < bestRange) {
                    bestRange = range;
                    best = key;
                }
            }
        }
        markPath(best, seenMap, parentMap, extraBlocked, goalSet, allowBypass, packSeatRing);
    };

    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && (sources[i].pos || sources[i]);
        addAdjGoals(s, seen, parent, blocked, true);
    }
    if (room.controller && room.controller.pos) {
        addAdjGoals(room.controller.pos, seen, parent, blocked, true);
    }
    if (room.mineral && room.mineral.pos) {
        addAdjGoals(room.mineral.pos, seen, parent, blocked, true);
    }
    if (room.thorium && room.thorium.pos) {
        addAdjGoals(room.thorium.pos, seen, parent, blocked, true);
    }

    // Second flood: stamp extensions will be built, so also 2-wide the
    // corridor that remains after they land.
    if (reach2 && blocked2) {
        for (let i = 0; i < sources.length; i++) {
            const s = sources[i] && (sources[i].pos || sources[i]);
            addAdjGoals(s, reach2.seen, reach2.parent, blocked2, false);
        }
        if (room.controller && room.controller.pos) {
            addAdjGoals(room.controller.pos, reach2.seen, reach2.parent, blocked2, false);
        }
        if (room.mineral && room.mineral.pos) {
            addAdjGoals(room.mineral.pos, reach2.seen, reach2.parent, blocked2, false);
        }
        if (room.thorium && room.thorium.pos) {
            addAdjGoals(room.thorium.pos, reach2.seen, reach2.parent, blocked2, false);
        }
    }

    if (mode === 'fastfill') {
        addFastfillSeatBypass(keys, origin, blocked, terrain, seats);
    } // seat-column gaps: eastbound BFS otherwise uses 0-MOVE stands.

    // Store empty floods too. A 2-wide that takeTile'd nothing past cheby-1
    // of the spawn used to recompute on every classify during hub search.
    rememberTrunkLanes(room, laneOriginKey, cacheKey, keys, cuts);
    return keys;
}

function getTrunkRoadTiles(room) {
    return reserveTrunkLanes(room);
}

/**
 * Cost-matrix penalty on tiles whose removal disconnects the hub-to-source /
 * controller / mineral trunk. PathFinder then prefers a 2-wide bypass when
 * one exists. Filler seats get the same surcharge so the search does not
 * step through the 0-MOVE stand.
 */
function applyTrunkTrafficBias(matrix, room, origin) {
    if (!matrix) return;
    const stands = collectStandRoadKeys(room);
    const hub = room && room.hub;
    const hubKey = hub ? getPosKey(hub) : null;
    for (const key of stands) {
        if (key === hubKey) continue;
        const parts = key.split('x');
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        const cur = matrix.get(x, y);
        if (cur >= 255) continue;
        matrix.set(x, y, Math.min(254, cur + TRUNK_SEAT_PENALTY));
    }
    if (!origin || !room) return;
    // Penalize the 1-wide cuts, not the whole 2-wide corridor: adding cost
    // on the corridor made PathFinder abandon it. Re-flooding the matrix
    // per tile was a second room walk on every buildRoom.
    reserveTrunkLanes(room);
    const cuts = (room._trunkLanesTick === Game.time && room._trunkLanesCuts)
        || emptyTrunkCuts;
    for (const key of cuts) {
        const parts = key.split('x');
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        const cur = matrix.get(x, y);
        if (cur >= 255 || cur <= COSTS.owned.road) continue;
        matrix.set(x, y, Math.min(254, cur + TRUNK_CHOKE_PENALTY));
    }
}

function stepIsStructureDense(matrix, x, y, avoid) {
    let blocked = 0;
    for (let i = 0; i < ROAD_CARDINALS.length; i++) {
        const nx = x + ROAD_CARDINALS[i][0];
        const ny = y + ROAD_CARDINALS[i][1];
        if (nx < 1 || nx > 48 || ny < 1 || ny > 48) {
            blocked++;
            continue;
        }
        if (avoid && avoid.has(nx + 'x' + ny)) {
            blocked++;
            continue;
        }
        if (matrix.get(nx, ny) >= 255) blocked++;
    }
    return blocked >= 2;
}

function clonePlannerTerrain(roomName, profile) {
    const costs = COSTS[profile];
    const key = `${roomName}_${profile}_${costs.wall}_${costs.swamp}_${costs.plain}`;
    const cached = TERRAIN_MATRIX[key];
    if (cached) return cached.clone();
    const matrix = new PathFinder.CostMatrix();
    const terrain = Game.map.getRoomTerrain(roomName);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const tile = terrain.get(x, y);
            if (tile === TERRAIN_MASK_WALL) matrix.set(x, y, costs.wall);
            else if (tile === TERRAIN_MASK_SWAMP) matrix.set(x, y, costs.swamp);
            else matrix.set(x, y, costs.plain);
        }
    }
    TERRAIN_MATRIX[key] = matrix;
    return matrix.clone();
}

function buildTerrainMatrix(roomName, profile) {
    const costs = COSTS[profile];
    const matrix = clonePlannerTerrain(roomName, profile);

    const room = Game.rooms[roomName];
    if (!room) return matrix;

    const blocked = collectBlockedRoadKeys(room);
    const containers = collectContainerRoadKeys(room);

    // Remotes follow existing pavement. Owned does not — leftover previous-owner
    // roads would get adopted into packed and never become prunable.
    // Planned tiles are painted separately (layout / packed seed / markPlannedTile).
    if (profile !== 'owned') {
        for (const s of room.structures) {
            if (s.structureType === STRUCTURE_ROAD) {
                const key = getPosKey(s.pos);
                if (!blocked.has(key) && !containers.has(key)) matrix.set(s.pos.x, s.pos.y, costs.road);
            }
        }
        for (const site of room.constructionSites) {
            if (site.structureType !== STRUCTURE_ROAD) continue;
            const key = getPosKey(site.pos);
            if (!blocked.has(key) && !containers.has(key)) matrix.set(site.pos.x, site.pos.y, costs.road);
        }
    }
    for (const key of containers) {
        const parts = key.split('x');
        matrix.set(Number(parts[0]), Number(parts[1]), costs.container);
    }
    for (const key of blocked) {
        const parts = key.split('x');
        matrix.set(Number(parts[0]), Number(parts[1]), costs.wall);
    }
    return matrix;
}

function markTileOnMatrix(matrix, key, profile) {
    const parts = key.split('x');
    matrix.set(Number(parts[0]), Number(parts[1]), COSTS[profile].road);
}

function ensureRoomMatrix(roomName, profile = 'owned') {
    const entry = getHeapEntry(roomName, profile);
    const fingerprint = roomStructureFingerprint(roomName);
    if (entry.fingerprint !== fingerprint || !entry.matrix) {
        if (entry.fingerprint && entry.fingerprint !== fingerprint) {
            clearRoomPathCache(roomName, profile);
        }
        entry.matrix = buildTerrainMatrix(roomName, profile);
        entry.fingerprint = fingerprint;
        for (const key of entry.planned) {
            if (plannedTileBlocked(roomName, key)) {
                entry.planned.delete(key);
                continue;
            }
            markTileOnMatrix(entry.matrix, key, profile);
        }
    }
    return entry.matrix;
}

function plannedTileBlocked(roomName, key) {
    const parts = key.split('x');
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (Number.isNaN(x) || Number.isNaN(y)) return true;
    return tileHasRoadAvoid(new RoomPosition(x, y, roomName));
}

function markPlannedTile(roomName, profile, key) {
    if (plannedTileBlocked(roomName, key)) return;
    const entry = getHeapEntry(roomName, profile);
    entry.planned.add(key);
    if (entry.matrix) markTileOnMatrix(entry.matrix, key, profile);
}

function clearRoomMatrixCache(roomName, profile = 'owned') {
    const entry = MATRIX_HEAP[profile] && MATRIX_HEAP[profile][roomName];
    if (entry) {
        entry.fingerprint = null;
        entry.matrix = null;
    }
}

function buildCostMatrix(roomName, profile = 'owned') {
    return ensureRoomMatrix(roomName, profile).clone();
}

function searchOnMatrix(from, to, matrix, options) {
    const begin = from instanceof RoomPosition ? from : from.pos;
    const roomName = begin.roomName;
    const goals = options && options.goals
        ? options.goals
        : {
            pos: (to instanceof RoomPosition ? to : to.pos),
            range: options && options.range != null ? options.range : 1
        };
    const result = pfSearch(begin, goals, {
        heuristicWeight: 1,
        maxRooms: 1,
        maxOps: (options && options.maxOps) || 8000,
        // Returning the same matrix for every room lets PathFinder step onto an
        // exit and mark the search incomplete under maxRooms:1.
        roomCallback: (rn) => (rn === roomName ? matrix : false),
    });
    if (global._plannerStats) {
        global._plannerStats.search = (global._plannerStats.search || 0) + 1;
        global._plannerStats.ops = (global._plannerStats.ops || 0) + (result.ops || 0);
    }
    global._lastPf = {ops: result.ops || 0, incomplete: !!result.incomplete, len: result.path ? result.path.length : 0};
    if (typeof global !== 'undefined' && !global._cpuWatchHooks && typeof notePathFinderSearch === 'function') {
        notePathFinderSearch(result, 0);
    }
    if (result.incomplete || !result.path.length) return null;
    return result.path;
}

/** Remote corridors: prefer a complete path (heuristic 1) and keep stubs if ops run out. */
function searchRemoteRoadPath(from, to, matrix) {
    const begin = from instanceof RoomPosition ? from : from.pos;
    const target = to instanceof RoomPosition ? to : to.pos;
    const roomName = begin.roomName;
    const result = pfSearch(begin, {pos: target, range: 1}, {
        heuristicWeight: 1,
        maxRooms: 1,
        maxOps: 8000,
        roomCallback: (rn) => (rn === roomName ? matrix : false),
    });
    if (global._plannerStats) {
        global._plannerStats.search = (global._plannerStats.search || 0) + 1;
        global._plannerStats.ops = (global._plannerStats.ops || 0) + (result.ops || 0);
    }
    if (typeof global !== 'undefined' && !global._cpuWatchHooks && typeof notePathFinderSearch === 'function') {
        notePathFinderSearch(result, 0);
    }
    if (!result.path.length) return {path: null, incomplete: true};
    return {path: result.path, incomplete: !!result.incomplete};
}

function findRoadPath(room, from, to, profile = 'owned') {
    const begin = from instanceof RoomPosition ? from : from.pos;
    const target = to instanceof RoomPosition ? to : to.pos;

    const cached = getCachedPath(room, begin, target, profile);
    if (cached) return cached;

    const matrix = buildCostMatrix(room.name, profile);
    const path = searchOnMatrix(begin, target, matrix);
    if (!path) return null;

    cachePath(room, begin, target, path, profile);
    return path;
}

function pathTilesNeedRoads(room, points, target) {
    for (const point of points) {
        if ((point.roomName || room.name) !== room.name) continue;
        if (point.x < 0 || point.x > 49 || point.y < 0 || point.y > 49) continue;
        const pos = new RoomPosition(point.x, point.y, room.name);
        if (pos.isExit()) continue;
        if (!isRoadSatisfied(pos)) return true;
    }

    const targetPos = target instanceof RoomPosition ? target : target && target.pos;
    if (!targetPos) return true;

    const roomName = targetPos.roomName || room.name;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = targetPos.x + dx;
            const y = targetPos.y + dy;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            const adj = new RoomPosition(x, y, roomName);
            if (isRoadSatisfied(adj)) return false;
        }
    }
    return true;
}

function getRoadOrigin(room) {
    // Same start as the baseline search. A neighbor start pushed the whole
    // net through filler seats and the W4N1 swamp corridor.
    if (room.hub && !room.hub.checkForWall() && !room.hub.checkForImpassible(true)) return room.hub;
    if (room.spawns[0]) return room.spawns[0].pos;
    return null;
}

/** Per-tick cache: this set is read from trunk, extension, hydrate and plan paths. */
function getLayoutRoadTiles(room) {
    const hubKey = room && room.hub ? room.hub.x + ',' + room.hub.y : '';
    if (room._layoutRoadTick === Game.time && room._layoutRoadHub === hubKey && room._layoutRoadTiles) {
        return room._layoutRoadTiles;
    }
    const built = computeLayoutRoadTiles(room);
    room._layoutRoadTiles = built;
    room._layoutRoadTick = Game.time;
    room._layoutRoadHub = hubKey;
    return built;
}

function computeLayoutRoadTiles(room) {
    const tiles = new Set();
    if (ownedRoadNetIsSpineOnly(room)) return tiles;
    const mode = roomLayoutMode(room);
    if (!room.hub || mode === 'dynamic') return tiles;
    const terrain = Game.map.getRoomTerrain(room.name);
    const tmpl = mode === 'fastfill' ? stampForRoom(room) : bunkerTemplate;

    for (const entry of tmpl) {
        if (entry.structureType !== STRUCTURE_ROAD) continue;
        for (const offset of entry.pos) {
            const x = room.hub.x + offset.x;
            const y = room.hub.y + offset.y;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            tiles.add(getPosKey({x, y}));
        }
    }
    return tiles;
}

function resolveLabHubXY(room) {
    try {
        const res = getLabHub(room);
        return res && res.hub ? res.hub : null;
    } catch (e) {
        return room.memory && room.memory.labHub ? room.memory.labHub : null;
    }
}

/**
 * Collar around the lab stamp so half-move labTech can stand/walk on roads
 * while filling. Not seeded into the connector network first — that would
 * make the lab target already "in range" and skip the bunker→lab path.
 */
function getLabRingRoadTiles(room) {
    const tiles = new Set();
    const cache = room.memory && room.memory.labClusterCache;
    // Pair clusters get one access road placed beside the labs. Folding it
    // into the haul plan recomputes every road and moves towers.
    if (cache && cache.phase && cache.phase !== 'stamp') return tiles;
    const hub = resolveLabHubXY(room);
    if (!hub || !labRoadTemplate) return tiles;
    const terrain = Game.map.getRoomTerrain(room.name);
    for (let i = 0; i < labRoadTemplate.length; i++) {
        const x = hub.x + labRoadTemplate[i].x;
        const y = hub.y + labRoadTemplate[i].y;
        if (x < 1 || x > 48 || y < 1 || y > 48) continue;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        const pos = new RoomPosition(x, y, room.name);
        if (tileHasRoadAvoid(pos)) continue;
        tiles.add(getPosKey(pos));
    }
    return tiles;
}

/** RCL8 inner walkway — roads so defenders can slide without dropping fatigue. */
function getWalkwayRoadTiles(room) {
    const tiles = new Set();
    if (!room || !room.controller || room.controller.level < 8) return tiles;
    let spots;
    try {
        spots = require('planGeomRamparts').getWalkwaySpots(room);
    } catch (e) {
        return tiles;
    }
    if (!spots || !spots.length) return tiles;
    const extensions = collectPlannedExtensionKeys(room);
    for (let i = 0; i < spots.length; i++) {
        const p = spots[i];
        if (!p) continue;
        const key = getPosKey(p);
        // A walkway on a planned extension removes that extension and pulls
        // hub traffic through the filler seats.
        if (extensions.has(key)) continue;
        const pos = new RoomPosition(p.x, p.y, room.name);
        if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
        tiles.add(key);
    }
    return tiles;
}

function classifyTarget(room, pos) {
    if (pos && pos._exitRoadGoal) return 'exit';
    if (pos && pos._towerRoadGoal) return 'tower';
    if (room.controller && pos.inRangeTo(room.controller, 1)) return 'controller';
    if (room.storage && pos.inRangeTo(room.storage, 1)) return 'storage';
    for (const source of room.sources) {
        if (pos.inRangeTo(source, 1)) return 'source';
    }
    if (room.thorium && pos.inRangeTo(room.thorium, 1)) return 'thorium';
    if (room.mineral && pos.inRangeTo(room.mineral, 1)) return 'mineral';
    if (pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49) return 'exit';
    return 'other';
}

function roadGoalRange(pos) {
    return pos && (pos._exitRoadGoal || pos._standRoadGoal) ? 0 : 1;
}

/**
 * Walkable adjacent stand for a mineral/thorium extractor. PathFinder targeting
 * the mineral tile (extractor = 255) with range 1 can complete without a paved
 * working tile; range 0 on this stand puts the last road where the miner stands.
 */
function getHarvestStandGoal(room, harvestPos) {
    if (!room || !harvestPos) return null;
    const terrain = Game.map.getRoomTerrain(room.name);
    const origin = getRoadOrigin(room);
    let best = null;
    let bestScore = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = harvestPos.x + dx;
            const y = harvestPos.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            const pos = new RoomPosition(x, y, room.name);
            if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
            const swamp = terrain.get(x, y) === TERRAIN_MASK_SWAMP;
            const dist = origin ? origin.getRangeTo(pos) : 0;
            const score = (swamp ? 20 : 0) + dist;
            if (score < bestScore) {
                bestScore = score;
                best = pos;
            }
        }
    }
    return best;
}

function collectHarvestStandGoals(room, harvestPos, avoid) {
    const goals = [];
    if (!room || !harvestPos) return goals;
    const terrain = Game.map.getRoomTerrain(room.name);
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = harvestPos.x + dx;
            const y = harvestPos.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            const key = x + 'x' + y;
            if (avoid && avoid.has(key)) continue;
            const pos = new RoomPosition(x, y, room.name);
            if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
            goals.push({pos, range: 0});
        }
    }
    return goals;
}

function addHarvestRoadTarget(room, harvestPos, add) {
    if (!harvestPos) return;
    const stand = getHarvestStandGoal(room, harvestPos);
    if (stand) {
        stand._standRoadGoal = true;
        add(stand);
        return;
    }
    add(harvestPos);
}

/**
 * Exit neighbors worth connecting: remote mining hops, adjacent remotes
 * (even before a route cache exists), and neighboring owned rooms.
 */
function getOwnedExitNeighborRooms(room) {
    const useful = new Set();
    const neighboring = Game.map.describeExits(room.name) || {};
    const neighborSet = new Set(Object.values(neighboring));

    const remotes = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[room.name]) || [];
    for (const entry of remotes) {
        if (entry.room && neighborSet.has(entry.room)) useful.add(entry.room);
        const route = getMiningRouteRooms(room.name, entry.room);
        if (!route.length) continue;
        const idx = route.indexOf(room.name);
        const hop = idx >= 0 && idx < route.length - 1 ? route[idx + 1]
            : (idx < 0 ? route[0] : null);
        if (hop && neighborSet.has(hop)) useful.add(hop);
    }

    const owned = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    for (let i = 0; i < owned.length; i++) {
        if (neighborSet.has(owned[i])) useful.add(owned[i]);
    }
    return useful;
}

function isWalkableInteriorGoal(pos) {
    if (!pos) return false;
    if (pos.x < 1 || pos.x > 48 || pos.y < 1 || pos.y > 48) return false;
    const terrain = Game.map.getRoomTerrain(pos.roomName);
    if (terrain.get(pos.x, pos.y) === TERRAIN_MASK_WALL) return false;
    if (tileHasRoadAvoid(pos)) return false;
    return true;
}

/** Side ('n'|'s'|'w'|'e') for a tile within one step of an edge, else null. */
function exitSideKey(pos) {
    if (!pos || pos.x == null || pos.y == null) return null;
    const dNorth = pos.y;
    const dSouth = 49 - pos.y;
    const dWest = pos.x;
    const dEast = 49 - pos.x;
    const m = Math.min(dNorth, dSouth, dWest, dEast);
    if (m > 1) return null;
    if (m === dNorth) return 'n';
    if (m === dSouth) return 's';
    if (m === dWest) return 'w';
    return 'e';
}

/** Drop cached exit key paths for a room (hub moved or road caches cleared). */
function clearExitKeyPathCache(roomName) {
    if (!roomName) return;
    const prefix = roomName + ':';
    for (const key of Object.keys(EXIT_KEY_PATH_CACHE)) {
        if (key.indexOf(prefix) === 0) delete EXIT_KEY_PATH_CACHE[key];
    }
    try {
        planAccess.clearExitPathCache(roomName);
    } catch (e) { /* planAccess memo is optional */
    }
    const room = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[roomName] : null;
    if (room) {
        room._exitKeyPathTick = undefined;
        room._exitKeyPaths = undefined;
    }
}

/** Exit sides with open terrain, memoized per room (terrain never changes). */
const EXIT_SIDE_MEMO = Object.create(null);

/**
 * Cheap, deterministic stand-in for the exit key-path flood in the road
 * fingerprint. Open exit sides are memoized per room; the hub is appended so
 * a moved hub still changes the stamp. Does not run PathFinder or the flood.
 */
function exitSideStamp(room) {
    if (!room) return '0';
    let sides = EXIT_SIDE_MEMO[room.name];
    if (sides === undefined) {
        const terrain = Game.map.getRoomTerrain(room.name);
        const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
        const open = [false, false, false, false];
        for (let i = 0; i < 50; i++) {
            if (terrain.get(i, 0) !== wall) open[0] = true;
            if (terrain.get(i, 49) !== wall) open[1] = true;
            if (terrain.get(0, i) !== wall) open[2] = true;
            if (terrain.get(49, i) !== wall) open[3] = true;
        }
        sides = open.map((o, i) => (o ? 'nsew'[i] : '')).join('');
        EXIT_SIDE_MEMO[room.name] = sides;
    }
    const hub = room.hub || getRoadOrigin(room);
    return sides + '@' + (hub ? hub.x + ',' + hub.y : 'no');
}

function inwardFromExit(pos) {
    let x = pos.x;
    let y = pos.y;
    if (x <= 0) x = 1;
    else if (x >= 49) x = 48;
    if (y <= 0) y = 1;
    else if (y >= 49) y = 48;
    if (x === pos.x && y === pos.y) return pos;
    return new RoomPosition(x, y, pos.roomName);
}

/**
 * One inward tile per exit side the hub can already reach on open terrain.
 * Same flood as keyPathsStayOpen, so the paved lane is the scored key path.
 */
function collectExitKeyPathGoals(room, allowFlood) {
    const out = [];
    if (!room) return out;
    // Fingerprint callers pass allowFlood=false: never reach PathFinder from there.
    if (allowFlood === false) return out;
    const hub = room.hub || getRoadOrigin(room);
    if (!hub) return out;
    if (room._exitKeyPathTick === Game.time && room._exitKeyPaths) return room._exitKeyPaths;
    const ekKey = room.name + ':' + hub.x + ',' + hub.y;
    const ekHit = EXIT_KEY_PATH_CACHE[ekKey];
    if (ekHit) {
        room._exitKeyPathTick = Game.time;
        room._exitKeyPaths = ekHit;
        return ekHit;
    }
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) {
        return out;
    }
    if (!terrain) return out;
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const exits = {};
    for (let i = 0; i < 50; i++) {
        if (terrain.get(i, 0) !== wall) exits[1] = true;
        if (terrain.get(i, 49) !== wall) exits[5] = true;
        if (terrain.get(0, i) !== wall) exits[7] = true;
        if (terrain.get(49, i) !== wall) exits[3] = true;
    }
    if (!Object.keys(exits).length) return out;
    // Out of CPU: skip the flood and report nothing. Nothing is stored, so the
    // next tick with budget computes and caches the real result.
    if (plannerCpuLow()) return out;
    try {
        const paths = planAccess.exitKeyPaths(terrain, hub, {
            roomName: room.name,
            sources: [],
            minerals: [],
            controller: null,
            exits,
        });
        room._exitKeyPathTick = Game.time;
        room._exitKeyPaths = paths;
        if (paths && Game.cpu.getUsed() < Game.cpu.tickLimit * PLANNER_CPU_YIELD) {
            EXIT_KEY_PATH_CACHE[ekKey] = paths;
        }
        return paths;
    } catch (e) {
        return out;
    }
}

/**
 * Interior tile just inside the chosen exit. PathFinder targeting the edge
 * itself often goes incomplete under maxRooms:1 (it wants to step into the
 * next room). Range 0 on this tile places the last road against the exit.
 */
function getOwnedExitGoal(room, neighbor) {
    const dir = Game.map.findExit(room.name, neighbor);
    if (!(dir > 0)) return null;
    const tiles = room.find(dir);
    if (!tiles.length) return null;
    const mid = Math.floor((tiles.length - 1) / 2);
    const tryAt = (i) => {
        const edge = tiles[i];
        if (!edge) return null;
        const inward = inwardFromExit(edge);
        return isWalkableInteriorGoal(inward) ? inward : null;
    };
    const direct = tryAt(mid);
    if (direct) return direct;
    for (let d = 1; d < tiles.length; d++) {
        const a = tryAt(mid + d);
        if (a) return a;
        const b = tryAt(mid - d);
        if (b) return b;
    }
    return tiles[mid];
}

function getRoadTargets(room, options) {
    const targets = [];
    const seen = new Set();
    const add = (pos) => {
        if (!pos) return;
        const key = getPosKey(pos);
        if (seen.has(key)) return;
        seen.add(key);
        targets.push(pos);
    };

    // Path to the structure, not its container. Containers are impassable in
    // the matrix (stationary creep); range 1 lands on a free adjacent tile.
    // Targeting the container instead stopped one tile short of the source,
    // and a source-pad extension on that last road left the source unpaved.
    if (room.controller) add(room.controller.pos);
    // Storage is a haul endpoint even in spine-only mode; do not rely on a
    // stamp tile happening to pave its access.
    if (room.storage) add(room.storage.pos);

    for (const source of room.sources) {
        add(source.pos);
    }

    const spineOnly = ownedRoadNetIsSpineOnly(room);

    // room.mineral excludes Thorium; season extractor is on the Thorium tile.
    // Path to a walkable stand, not the mineral tile (extractor is unwalkable).
    if (!spineOnly) {
        if (room.thorium) addHarvestRoadTarget(room, room.thorium.pos, add);
        if (room.mineral) addHarvestRoadTarget(room, room.mineral.pos, add);
    }

    // Tower refill points: a short spur to the nearest trunk tile. Tower tiles
    // are blocked in the matrix, so the goal is range 1 (no exit flood here).
    // Tower positions are hashed through targetKeys in ownedRoadFingerprint;
    // a tower change bumps that hash without touching the exit-flood inputs.
    if (!spineOnly && room.towers) {
        for (const tower of room.towers) {
            if (!tower || !tower.pos) continue;
            const pos = new RoomPosition(tower.pos.x, tower.pos.y, room.name);
            pos._towerRoadGoal = true;
            add(pos);
        }
    }

    const usefulExits = getOwnedExitNeighborRooms(room);
    const exitSides = new Set();
    const addExitGoal = (goal) => {
        if (!goal) return;
        const side = exitSideKey(goal);
        if (side) {
            if (exitSides.has(side)) return;
            exitSides.add(side);
        }
        add(goal);
    };
    for (const neighbor of usefulExits) {
        const goal = getOwnedExitGoal(room, neighbor);
        if (!goal) continue;
        // Range 0 only on an interior tile — targeting the edge with range 0
        // is the PathFinder maxRooms:1 incomplete-path case.
        if (!(goal.isExit && goal.isExit())) goal._exitRoadGoal = true;
        addExitGoal(goal);
    }

    // Every exit side with a key path gets a storage-net road, even when no
    // remote/owned neighbor exists (construction-direct and early claims).
    // Fingerprint callers skip the flood; the exit stand-in covers that input.
    // One goal per side: a useful-exit goal and a key-path goal on the same
    // side used to each get a path, building a parallel lane/loop along the
    // exit band (E49S21 doubled roads).
    const allowExitFlood = !(options && options.skipExitFlood);
    const keyExits = allowExitFlood ? collectExitKeyPathGoals(room, allowExitFlood) : [];
    for (let i = 0; i < keyExits.length; i++) {
        const g = keyExits[i] && keyExits[i].goal;
        if (!g || g.x == null) continue;
        const pos = new RoomPosition(g.x, g.y, room.name);
        pos._exitRoadGoal = true;
        addExitGoal(pos);
    }

    if (!spineOnly) {
        const cache = room.memory && room.memory.labClusterCache;
        // A stored cluster brings its own access road. A second path to the
        // lab hub redraws the haul network around the labs.
        const beside = !!(cache && cache.tiles && cache.tiles.length);
        if (!beside) {
            const lab = getLabHub(room);
            if (lab && lab.hub) {
                add(new RoomPosition(lab.hub.x, lab.hub.y, room.name));
            } else if (room.memory.labHub) {
                add(new RoomPosition(room.memory.labHub.x, room.memory.labHub.y, room.name));
            }
        }
    }

    return targets;
}

function sortTargets(room, origin, targets) {
    return targets.slice().sort((a, b) => {
        const pa = TARGET_ORDER[classifyTarget(room, a)] ?? 9;
        const pb = TARGET_ORDER[classifyTarget(room, b)] ?? 9;
        if (pa !== pb) return pa - pb;
        const range = origin.getRangeTo(a) - origin.getRangeTo(b);
        if (range) return range;
        return a.x - b.x || a.y - b.y;
    });
}

function containerAdjacentTo(room, pos) {
    if (!room || !pos) return null;
    const containers = room.containers || [];
    for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        if (c && c.pos && c.pos.inRangeTo(pos, 1)) return c.pos;
    }
    return null;
}

function nearestNetworkPos(target, network, roomName, avoid) {
    let best = null;
    let bestRange = Infinity;
    for (const key of network) {
        if (avoid && avoid.has(key)) continue;
        const parts = key.split('x');
        const pos = new RoomPosition(Number(parts[0]), Number(parts[1]), roomName);
        const range = target.getRangeTo(pos);
        const closer = range < bestRange
            || (range === bestRange && best && (pos.x < best.x || (pos.x === best.x && pos.y < best.y)));
        if (closer) {
            bestRange = range;
            best = pos;
        }
    }
    return best;
}

function isCorridorParity(hub, x, y) {
    if (!hub) return ((x + y) & 1) !== 0;
    return (((x - hub.x) + (y - hub.y)) & 1) !== 0;
}

function applyCorridorBias(matrix, room) {
    const hub = room.hub;
    if (!hub || !matrix) return;
    const terrain = Game.map.getRoomTerrain(room.name);
    const roadCost = COSTS.owned.road;
    for (let y = 1; y < 49; y++) {
        for (let x = 1; x < 49; x++) {
            const cur = matrix.get(x, y);
            if (cur >= 255 || cur <= roadCost) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (isCorridorParity(hub, x, y)) {
                if (cur >= COSTS.owned.plain) matrix.set(x, y, Math.min(cur, 12));
            } else {
                matrix.set(x, y, Math.min(254, cur + 40));
            }
        }
    }
}

function collectDynamicExtensionRoadGoals(room) {
    const seen = new Set();
    const out = [];
    const add = (x, y) => {
        if (x < 2 || x > 47 || y < 2 || y > 47) return;
        const key = x + 'x' + y;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({x, y});
    };
    try {
        const tiles = require('planGeomRamparts').getDynamicExtensionProtectTiles(room) || [];
        for (let i = 0; i < tiles.length; i++) {
            if (tiles[i]) add(tiles[i].x, tiles[i].y);
        }
    } catch (e) { /* optional */
    }
    const exts = room.extensions || [];
    for (let i = 0; i < exts.length; i++) {
        const e = exts[i];
        if (e && e.pos) add(e.pos.x, e.pos.y);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && s.pos && s.structureType === STRUCTURE_EXTENSION) add(s.pos.x, s.pos.y);
    }
    return out;
}

/** Chebyshev range from the origin that counts as the core (hub ring + its doors). */
const CORE_LINK_RANGE = 2;

/**
 * Network tiles joined to the core through other network tiles (8-way).
 * The core is the origin (hub stand or spawn) and the structure ring around
 * it, so every net tile within CORE_LINK_RANGE of the origin is a root: a
 * dynamic core puts spawns, storage and terminal on ring 1 and its roads on
 * ring 2. Seeded tiles (persisted packed, kept live roads) that do not join
 * a root are fragments: an extension or wall landed on the corridor between
 * them and the core. Anchoring to a fragment is how a room kept "complete"
 * roads that do not connect (E43S22: 16 pieces, 6 of 136 tiles on the core).
 */
function createLinkedNet(network, origin) {
    const linked = new Set();
    const absorb = (startKey) => {
        if (!network.has(startKey) || linked.has(startKey)) return;
        linked.add(startKey);
        const stack = [startKey];
        while (stack.length) {
            const key = stack.pop();
            const split = key.indexOf('x');
            const x = Number(key.slice(0, split));
            const y = Number(key.slice(split + 1));
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    if (!dx && !dy) continue;
                    const n = (x + dx) + 'x' + (y + dy);
                    if (network.has(n) && !linked.has(n)) {
                        linked.add(n);
                        stack.push(n);
                    }
                }
            }
        }
    };
    if (origin) {
        for (let dx = -CORE_LINK_RANGE; dx <= CORE_LINK_RANGE; dx++) {
            for (let dy = -CORE_LINK_RANGE; dy <= CORE_LINK_RANGE; dy++) {
                absorb((origin.x + dx) + 'x' + (origin.y + dy));
            }
        }
    }
    return {
        set: linked,
        absorb,
        /** After a path is painted: pull in its tiles and any fragment they touch. */
        absorbPath(path, roomName) {
            for (let i = 0; i < path.length; i++) {
                const step = path[i];
                if ((step.roomName || roomName) !== roomName) continue;
                absorb(step.x + 'x' + step.y);
            }
        },
    };
}

/**
 * Walkable tile on the core ring nearest to target: where a path leaves the
 * core when no linked road exists yet. Starting at the origin itself fails
 * when the ring is all structures (a dynamic core), and the old fallback then
 * read that as "walled off" and painted nothing.
 */
function nearestCoreDoor(target, origin, matrix, avoid) {
    if (!origin) return null;
    let best = null;
    let bestRange = Infinity;
    for (let dx = -CORE_LINK_RANGE; dx <= CORE_LINK_RANGE; dx++) {
        for (let dy = -CORE_LINK_RANGE; dy <= CORE_LINK_RANGE; dy++) {
            if (!dx && !dy) continue;
            const x = origin.x + dx;
            const y = origin.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (avoid && avoid.has(x + 'x' + y)) continue;
            if (matrix.get(x, y) >= 255) continue;
            const range = Math.max(Math.abs(x - target.x), Math.abs(y - target.y));
            if (range < bestRange) {
                bestRange = range;
                best = new RoomPosition(x, y, origin.roomName);
            }
        }
    }
    return best;
}

function extensionHasNetworkRoad(x, y, network, oct) {
    const dirs = oct ? ROAD_OCT : ROAD_CARDINALS;
    for (let i = 0; i < dirs.length; i++) {
        const nx = x + dirs[i][0];
        const ny = y + dirs[i][1];
        if (network.has(nx + 'x' + ny)) return true;
    }
    return false;
}

function extensionSpurStandTiles(room, x, y, avoid, oct) {
    const goals = [];
    const dirs = oct ? ROAD_OCT : ROAD_CARDINALS;
    for (let i = 0; i < dirs.length; i++) {
        const nx = x + dirs[i][0];
        const ny = y + dirs[i][1];
        if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
        const key = nx + 'x' + ny;
        if (avoid.has(key)) continue;
        const pos = new RoomPosition(nx, ny, room.name);
        if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
        const terrain = Game.map.getRoomTerrain(room.name);
        if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
        goals.push({pos, range: 0});
    }
    return goals;
}

function adjToFillerSeat(x, y, seats) {
    for (let i = 0; i < seats.length; i++) {
        if (Math.max(Math.abs(seats[i].x - x), Math.abs(seats[i].y - y)) <= 1) return true;
    }
    return false;
}

/**
 * Unfilled fastfill extras and extra hub spawns. Filled (seat-adjacent)
 * tiles are served by sitters. Each goal gets a spur onto the storage net.
 */
function collectFastfillUnfilledRoadGoals(room) {
    const out = [];
    if (!room || !room.hub) return out;
    let mode = 'bunker';
    try {
        mode = roomLayoutMode(room);
    } catch (e) {
        return out;
    }
    if (mode !== 'fastfill' && mode !== 'dynamic') return out;
    const hub = room.hub;
    const seen = new Set();
    const add = (x, y) => {
        if (x < 2 || x > 47 || y < 2 || y > 47) return;
        const key = x + 'x' + y;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({x, y});
    };
    const seats = [{x: hub.x, y: hub.y}];
    if (mode === 'fastfill') {
        try {
            const stored = require('planTemplates').fastfillSeatsFromRoom(room);
            if (stored && stored.length) {
                for (let i = 0; i < stored.length; i++) seats.push(stored[i]);
            } else {
                const geom = require('planTemplates').geomForRoom(room);
                const offs = (geom && geom.seats) || [];
                for (let i = 0; i < offs.length; i++) {
                    seats.push({x: hub.x + offs[i].x, y: hub.y + offs[i].y});
                }
            }
        } catch (e) { /* optional */
        }
    }
    const keys = collectPlannedExtensionKeys(room);
    keys.forEach(function (key) {
        const parts = key.split('x');
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        if (adjToFillerSeat(x, y, seats)) return;
        add(x, y);
    });
    if (mode === 'fastfill') {
        try {
            const geom = require('planTemplates').geomForRoom(room);
            const core = (geom && geom.core) || [];
            for (let i = 0; i < core.length; i++) {
                if (core[i].structureType !== STRUCTURE_SPAWN) continue;
                const x = hub.x + core[i].x;
                const y = hub.y + core[i].y;
                if (adjToFillerSeat(x, y, seats)) continue;
                add(x, y);
            }
        } catch (e) { /* optional */
        }
    }
    return out;
}

function addFastfillUnfilledSpurs(room, network, connector, layout, matrix, avoid, origin, linkedNet, stats) {
    if (ownedRoadNetIsSpineOnly(room)) return;
    let mode = 'bunker';
    try {
        mode = roomLayoutMode(room);
    } catch (e) {
        return;
    }
    if (mode !== 'fastfill' && mode !== 'dynamic') return;
    const goals = collectFastfillUnfilledRoadGoals(room);
    if (!goals.length) return;
    const anchorPos = origin || (room.spawns[0] && room.spawns[0].pos);
    if (!anchorPos) return;
    goals.sort((a, b) =>
        Math.max(Math.abs(a.x - anchorPos.x), Math.abs(a.y - anchorPos.y))
        - Math.max(Math.abs(b.x - anchorPos.x), Math.abs(b.y - anchorPos.y))
        || a.y - b.y || a.x - b.x);
    const reach = linkedNet ? linkedNet.set : network;
    const cap = Math.min(goals.length, 28);
    for (let i = 0; i < cap; i++) {
        if (plannerCpuLow()) {
            if (stats) stats.skipped += cap - i;
            break;
        }
        const g = goals[i];
        if (extensionHasNetworkRoad(g.x, g.y, reach, true)) continue;
        const stands = extensionSpurStandTiles(room, g.x, g.y, avoid, true);
        if (!stands.length) continue;
        const target = new RoomPosition(g.x, g.y, room.name);
        const anchor = nearestNetworkPos(target, reach, room.name, avoid)
            || (linkedNet ? nearestCoreDoor(target, anchorPos, matrix, avoid) : null)
            || origin || anchorPos;
        if (!anchor) continue;
        const path = searchOnMatrix(anchor, target, matrix, {goals: stands});
        if (!path) continue;
        const painted = commitOwnedRoadPath(room, path, network, connector, layout, matrix, avoid, false, reach);
        if (linkedNet) linkedNet.absorbPath(painted, room.name);
    }
}

function paintOwnedRoad(room, x, y, network, connector, layout, matrix, avoid) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    const key = getPosKey({x, y});
    if (avoid.has(key)) return false;
    const pos = new RoomPosition(x, y, room.name);
    if (pos.isExit() || tileHasRoadAvoid(pos)) return false;
    const terrain = Game.map.getRoomTerrain(room.name);
    if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
    network.add(key);
    markTileOnMatrix(matrix, key, 'owned');
    if (!isRoadSatisfied(pos)) markPlannedTile(room.name, 'owned', key);
    if (!layout.has(key)) connector.add(key);
    return true;
}

/**
 * A one-tile road is a choke: the filler or a hauler standing on it blocks
 * the source. Where terrain allows, pave one perpendicular neighbor too.
 */
function clearExtensionForRoad(room, x, y) {
    const pos = new RoomPosition(x, y, room.name);
    const structs = (pos.lookFor && pos.lookFor(LOOK_STRUCTURES)) || [];
    for (let i = 0; i < structs.length; i++) {
        const type = structs[i].structureType;
        if (type === STRUCTURE_ROAD || type === STRUCTURE_RAMPART) continue;
        if (type !== STRUCTURE_EXTENSION) return false;
        try {
            if (!require('planRoads').mayRemoveBuilt(room, structs[i], 'widen-road')) return false;
            if (structs[i].destroy() !== OK) return false;
        } catch (e) {
            return false;
        }
    }
    const sites = (pos.lookFor && pos.lookFor(LOOK_CONSTRUCTION_SITES)) || [];
    for (let i = 0; i < sites.length; i++) {
        const type = sites[i].structureType;
        if (type === STRUCTURE_ROAD || type === STRUCTURE_RAMPART) continue;
        if (type !== STRUCTURE_EXTENSION) return false;
        try {
            if (sites[i].remove() !== OK) return false;
        } catch (e) {
            return false;
        }
    }
    return true;
}

function widenRoadStep(room, x, y, px, py, network, connector, layout, matrix, avoid) {
    let dx = 0;
    let dy = 0;
    if (px != null) {
        dx = x === px ? 0 : (x > px ? 1 : -1);
        dy = y === py ? 0 : (y > py ? 1 : -1);
    }
    const perps = (dx && dy) ? [[dx, 0], [0, dy]] : (dx ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]]);
    for (let i = 0; i < perps.length; i++) {
        if (paintOwnedRoad(room, x + perps[i][0], y + perps[i][1], network, connector, layout, matrix, avoid)) {
            return;
        }
    }
}

function commitOwnedRoadPath(room, path, network, connector, layout, matrix, avoid, widen, connected) {
    // A fresh path may leave the linked net and rejoin it later. Painting the
    // whole path then adds a cycle (and often a parallel lane) even though the
    // target only needs the suffix after the last contact. Keep that suffix;
    // road connectivity is 8-way, so an adjacent contact is a valid anchor too.
    const linked = connected || network;
    let start = 0;
    let contact = 0; // 0: no contact, 1: adjacent, 2: already in the net
    for (let i = 0; i < path.length; i++) {
        const step = path[i];
        if ((step.roomName || room.name) !== room.name) continue;
        const key = getPosKey(step);
        let hit = linked.has(key) ? 2 : 0;
        if (!hit) {
            for (let dx = -1; dx <= 1 && !hit; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    if (!dx && !dy) continue;
                    if (linked.has((step.x + dx) + 'x' + (step.y + dy))) {
                        hit = 1;
                        break;
                    }
                }
            }
        }
        if (hit) {
            start = i;
            contact = hit;
        }
    }

    let prevX = null;
    let prevY = null;
    let first = start;
    if (contact === 2) {
        // The anchor is already paved; only paint the suffix after it.
        prevX = path[start].x;
        prevY = path[start].y;
        first++;
    }
    for (let i = first; i < path.length; i++) {
        const step = path[i];
        if ((step.roomName || room.name) !== room.name) continue;
        const key = getPosKey(step);
        if (avoid.has(key)) {
            prevX = step.x;
            prevY = step.y;
            continue;
        }
        const pos = new RoomPosition(step.x, step.y, room.name);
        if (pos.isExit() || tileHasRoadAvoid(pos)) {
            prevX = step.x;
            prevY = step.y;
            continue;
        }
        paintOwnedRoad(room, step.x, step.y, network, connector, layout, matrix, avoid);
        // A second lane on every step doubled W5N2's road net (204 vs 113) and
        // the global road placer. Widen only the haul trunk, and only where
        // two cardinal neighbours are already blocked (structure-dense).
        if (widen && stepIsStructureDense(matrix, step.x, step.y, avoid)) {
            widenRoadStep(room, step.x, step.y, prevX, prevY, network, connector, layout, matrix, avoid);
        }
        prevX = step.x;
        prevY = step.y;
    }
    return path.slice(start);
}

function addDynamicExtensionSpurs(room, network, connector, layout, matrix, avoid, origin, linkedNet, stats) {
    if (ownedRoadNetIsSpineOnly(room)) return;
    if (!room.memory || !room.memory.dynamicLayout) return;
    const goals = collectDynamicExtensionRoadGoals(room);
    if (!goals.length) return;
    const anchorPos = origin || (room.spawns[0] && room.spawns[0].pos);
    if (!anchorPos) return;
    goals.sort((a, b) =>
        Math.max(Math.abs(a.x - anchorPos.x), Math.abs(a.y - anchorPos.y))
        - Math.max(Math.abs(b.x - anchorPos.x), Math.abs(b.y - anchorPos.y))
        || a.y - b.y || a.x - b.x);

    // A spur counts only if its road reaches the origin. A road beside the
    // extension that is a cut-off fragment does not let a filler in.
    const reach = linkedNet ? linkedNet.set : network;
    for (let i = 0; i < goals.length; i++) {
        if (plannerCpuLow()) {
            if (stats) stats.skipped += goals.length - i;
            break;
        }
        const g = goals[i];
        if (extensionHasNetworkRoad(g.x, g.y, reach)) continue;
        const stands = extensionSpurStandTiles(room, g.x, g.y, avoid);
        if (!stands.length) continue;
        const target = new RoomPosition(g.x, g.y, room.name);
        const anchor = nearestNetworkPos(target, reach, room.name, avoid)
            || (linkedNet ? nearestCoreDoor(target, anchorPos, matrix, avoid) : null)
            || origin || anchorPos;
        if (!anchor) continue;
        const path = searchOnMatrix(anchor, target, matrix, {goals: stands});
        if (!path) continue;
        const painted = commitOwnedRoadPath(room, path, network, connector, layout, matrix, avoid, false, reach);
        if (linkedNet) linkedNet.absorbPath(painted, room.name);
    }
}

function buildConnectorTiles(room, layout) {
    room._planningRoads = true;
    try {
        return buildConnectorTilesInner(room, layout);
    } finally {
        room._planningRoads = false;
    }
}

function buildConnectorTilesInner(room, layout) {
    // The network starts from the stamp layout only. Persisted packed tiles
    // and live/snapshot roads are never seeded into it: seeding them made
    // every old tile desired again and let a parallel snapshot lane survive
    // alongside the newly painted trunk (doubled/looping roads). A tile
    // enters the desired set only when it is a layout tile or when a path
    // painted in this solve traverses it.
    const network = new Set(layout);
    const origin = getRoadOrigin(room);
    if (origin) network.add(getPosKey(origin));

    const connector = new Set();
    let pathFailures = 0;
    let pathsAttempted = 0;
    const avoid = collectAvoidRoadKeys(room);
    const matrix = ensureRoomMatrix(room.name, 'owned').clone();
    const terrain = Game.map.getRoomTerrain(room.name);
    // Filler seats are not a search wall. Blocking the hub and the seats made
    // every path detour through the seat column and the swamp. Paint still
    // skips those tiles via `avoid`, so the road is not built under the creep.

    for (const key of [...network]) {
        const parts = key.split('x');
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        if (avoid.has(key)
            || x < 1 || x > 48 || y < 1 || y > 48
            || terrain.get(x, y) === TERRAIN_MASK_WALL) {
            network.delete(key);
            continue;
        }
        markTileOnMatrix(matrix, key, 'owned');
        markPlannedTile(room.name, 'owned', key);
    }
    const layoutKept = new Set();
    for (const key of layout) {
        if (network.has(key)) layoutKept.add(key);
    }

    if (room.memory && room.memory.dynamicLayout) applyCorridorBias(matrix, room);
    applyTrunkTrafficBias(matrix, room, origin);

    const anchorPos = origin || (room.spawns[0] && room.spawns[0].pos);
    if (!anchorPos) return {connector, layout: layoutKept, pathFailures: 1, pathsAttempted: 1};

    // Paths start from roads that reach the origin, never from a seeded
    // fragment. Fragments still lower path cost (they are painted on the
    // matrix), so a corridor that is only broken in one place is mended
    // through that gap instead of being redrawn.
    const linkedNet = createLinkedNet(network, anchorPos);
    const exitGoals = collectExitKeyPathGoals(room);
    for (let i = 0; i < exitGoals.length; i++) {
        const g = exitGoals[i] && exitGoals[i].goal;
        if (g) clearExtensionForRoad(room, g.x, g.y);
    }

    for (const target of sortTargets(room, anchorPos, getRoadTargets(room))) {
        // Out of CPU: leave this target for the retry instead of searching.
        if (plannerCpuLow()) {
            pathsAttempted++;
            pathFailures++;
            continue;
        }
        const goalRange = roadGoalRange(target);
        const anchor = nearestNetworkPos(target, linkedNet.set, room.name, avoid)
            || nearestCoreDoor(target, anchorPos, matrix, avoid)
            || origin || anchorPos;
        if (!anchor) {
            pathsAttempted++;
            pathFailures++;
            continue;
        }
        if (anchor.getRangeTo(target) <= goalRange) continue;

        // A controller walled in by the bunker has no route. Remember that
        // and don't PathFinder it again on every extension fingerprint bump.
        const controllerTile = room.controller && room.controller.pos
            && target.x === room.controller.pos.x && target.y === room.controller.pos.y;
        if (controllerTile && room._controllerRoadSealed) continue;

        pathsAttempted++;
        let path = searchOnMatrix(anchor, target, matrix, {range: goalRange});
        // Harvest ring fully blocked (source-pad extensions): still reach the
        // container so haulers have a paved stand next to it.
        if (!path && goalRange === 1) {
            const fallback = containerAdjacentTo(room, target);
            if (fallback && anchor.getRangeTo(fallback) > 1) {
                path = searchOnMatrix(anchor, fallback, matrix, {range: 1});
            }
        }
        // Thorium has no container; PathFinder on the extractor tile (255) can
        // fail range-1. Retry explicit adjacent stands, then the hub origin.
        if (!path) {
            const harvestPos = (room.thorium && target.inRangeTo(room.thorium, 1) && room.thorium.pos)
                || (room.mineral && target.inRangeTo(room.mineral, 1) && room.mineral.pos);
            if (harvestPos) {
                const stands = collectHarvestStandGoals(room, harvestPos, avoid);
                if (stands.length) path = searchOnMatrix(anchor, target, matrix, {goals: stands});
            }
        }
        if (!path && origin && anchor !== origin) {
            path = searchOnMatrix(origin, target, matrix, {range: goalRange});
        }
        if (!path) {
            // A search that dies well under maxOps has no route: the goal is
            // walled off. Counting it as a failure recomputes the whole net
            // every few ticks (gen-controller's controller notch). Blockers
            // changing is already a new fingerprint, so this does not need a retry.
            const last = global._lastPf || {};
            if (last.incomplete && last.ops < 4000) {
                if (controllerTile) room._controllerRoadSealed = 1;
                continue;
            }
            pathFailures++;
            continue;
        }

        const kind = classifyTarget(room, target);
        const widen = kind === 'source' || kind === 'controller'
            || kind === 'mineral' || kind === 'thorium';
        const painted = commitOwnedRoadPath(room, path, network, connector, layout, matrix, avoid, widen, linkedNet.set);
        linkedNet.absorbPath(painted, room.name);
    }

    const spurStats = {skipped: 0};
    addDynamicExtensionSpurs(room, network, connector, layout, matrix, avoid, origin, linkedNet, spurStats);
    addFastfillUnfilledSpurs(room, network, connector, layout, matrix, avoid, origin, linkedNet, spurStats);
    if (spurStats.skipped) {
        pathsAttempted += spurStats.skipped;
        pathFailures += spurStats.skipped;
    }

    // The search may step on the hub or a filler seat. Those tiles stay out
    // of the published net so a 0-MOVE creep is not standing on the road.
    collectStandRoadKeys(room).forEach(function (key) {
        network.delete(key);
        connector.delete(key);
        layoutKept.delete(key);
    });

    return {connector, layout: layoutKept, pathFailures, pathsAttempted};
}

function clearRoomPlanCache(roomName) {
    delete PLAN_CACHE[roomName];
}

function hashString(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) {
        h = ((h << 5) - h) + s.charCodeAt(i);
        h |= 0;
    }
    return (h >>> 0).toString(36);
}

function packedNumsSame(a, b) {
    if (a === b) return true;
    if (!a || !b) return !a && !b;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function getPersistedRoadLayer(room) {
    try {
        const doc = getPlan(room);
        return doc && doc.layers && doc.layers.roads ? doc.layers.roads : null;
    } catch (e) {
        return null;
    }
}

function walkwayRoadFingerprint(room) {
    if (!room || !room.controller || room.controller.level < 8) return '0';
    try {
        const spots = require('planGeomRamparts').getWalkwaySpots(room);
        if (!spots || !spots.length) return '0';
        const keys = [];
        for (let i = 0; i < spots.length; i++) {
            const p = spots[i];
            if (p && p.x != null && p.y != null) keys.push(p.x + 'x' + p.y);
        }
        keys.sort();
        return keys.length + ':' + hashString(keys.join('|'));
    } catch (e) {
        return '0';
    }
}

function dynamicExtRoadFingerprint(room) {
    if (!room || !room.memory || !room.memory.dynamicLayout) return '0';
    const goals = collectDynamicExtensionRoadGoals(room);
    if (!goals.length) return '0';
    const keys = goals.map(g => g.x + 'x' + g.y).sort();
    return keys.length + ':' + hashString(keys.join('|'));
}

function fastfillExtRoadFingerprint(room) {
    if (!room) return '0';
    let mode = 'bunker';
    try {
        mode = roomLayoutMode(room);
    } catch (e) {
        return '0';
    }
    if (mode !== 'fastfill') return '0';
    const goals = collectFastfillUnfilledRoadGoals(room);
    if (!goals.length) return '0';
    const keys = goals.map(g => g.x + 'x' + g.y).sort();
    return keys.length + ':' + hashString(keys.join('|'));
}

/**
 * Stable identity of the owned desired-set inputs. Existing roads are excluded
 * so placing a site does not force a PathFinder recompute.
 */
function ownedRoadFingerprint(room) {
    const fpMemo = room && roadFpMemo.get(room.name);
    if (fpMemo && fpMemo.tick === Game.time) return fpMemo.fp;
    // Cold tick: reuse the persisted fingerprint instead of rebuilding geometry.
    if (room && (isColdOrRecentlyResetTick() || plannerCpuLow())) {
        const cold = PLAN_CACHE[room.name];
        if (cold && cold.fingerprint) return cold.fingerprint;
        const persistedFp = getPersistedRoadLayer(room);
        if (persistedFp && persistedFp.extra && persistedFp.extra.fingerprint) {
            return persistedFp.extra.fingerprint;
        }
        // Never build a partial fingerprint on a cold or low-CPU tick.
        return '';
    }
    // The fill pass yielded this tick: reuse the last fingerprint instead of
    // recomputing the avoid-set hash (the expensive part) on a spent tick.
    if (room && room._fillYieldTick === Game.time) {
        const lastFp = lastRoadFp(room);
        if (lastFp) return lastFp;
        const yielded = PLAN_CACHE[room.name];
        if (yielded && yielded.fingerprint) return yielded.fingerprint;
        // Heap lost (global reset): fall back to the persisted fingerprint.
        const persisted = getPersistedRoadLayer(room);
        if (persisted && persisted.extra && persisted.extra.fingerprint) {
            return persisted.extra.fingerprint;
        }
    }
    const origin = getRoadOrigin(room);
    const parts = [
        'r' + OWNED_ROAD_PLAN_REV + (OWNED_ROAD_LINK_REV ? 'l' + OWNED_ROAD_LINK_REV : ''),
        origin ? `${origin.x},${origin.y}` : 'no',
        room.memory && room.memory.dynamicLayout ? 'd' : 'b',
        ownedRoadNetIsSpineOnly(room) ? 'sp' : 'full',
        room.controller && room.controller.level >= 8 ? 'w8' : 'w0',
        'ww' + walkwayRoadFingerprint(room),
        'ex' + dynamicExtRoadFingerprint(room),
        'ff' + fastfillExtRoadFingerprint(room),
        'xs' + exitSideStamp(room),
    ];
    // Fingerprint path: no exit key-path flood (it ran PathFinder on every
    // classify and made the hash depend on the tick's CPU budget).
    const targets = getRoadTargets(room, {skipExitFlood: true});
    const targetKeys = [];
    for (let i = 0; i < targets.length; i++) {
        targetKeys.push(getPosKey(targets[i]));
    }
    targetKeys.sort();
    parts.push(targetKeys.join('|'));
    // A lab site must not change this hash. The recompute that followed was
    // a second full solve on top of dev's, and it is what pushed the two
    // heavy rooms over the CPU gate.
    const labKeys = new Set();
    const builtLabs = room.labs || [];
    for (let i = 0; i < builtLabs.length; i++) {
        const lab = builtLabs[i];
        if (lab && lab.pos) labKeys.add(getPosKey(lab.pos));
    }
    const labSites = room.constructionSites || [];
    for (let i = 0; i < labSites.length; i++) {
        const site = labSites[i];
        if (site && site.structureType === STRUCTURE_LAB && site.pos) labKeys.add(getPosKey(site.pos));
    }
    const avoided = [...collectAvoidRoadKeys(room)].filter(function (key) {
        return !labKeys.has(key);
    }).sort();
    parts.push(String(avoided.length));
    parts.push(hashString(avoided.join('|')));
    const fp = parts.join(';');
    // A fill that yielded on CPU leaves a partial planned-extension set. Hashing
    // it would look like a geometry change and force a full replan, so keep the
    // persisted fingerprint this tick and do not cache the partial value.
    if (room && room._fillYieldTick === Game.time) {
        const layer = getPersistedRoadLayer(room);
        const prev = layer && layer.extra && layer.extra.fingerprint;
        if (prev) return prev;
    }
    if (room) roadFpMemo.set(room.name, {fp, tick: Game.time});
    return fp;
}

function isOwnedExitBand(pos) {
    return pos.x <= 1 || pos.x >= 48 || pos.y <= 1 || pos.y >= 48;
}

/**
 * Site order: economy spokes (hub-out, swamp first), then lab collar, then
 * exit band, then RCL8 walkway. Packed/hydrate order is y-major scanline,
 * which scattered the 4-site queue across the room.
 */
function sortOwnedRoadMissing(room, missing) {
    if (!missing || missing.length <= 1) return missing;
    const origin = getRoadOrigin(room);
    const terrain = Game.map.getRoomTerrain(room.name);
    const labRing = getLabRingRoadTiles(room);
    const walkway = getWalkwayRoadTiles(room);
    const klass = (pos) => {
        const key = pos.x + 'x' + pos.y;
        if (walkway.has(key)) return 3;
        if (isOwnedExitBand(pos)) return 2;
        if (labRing.has(key)) return 1;
        return 0;
    };
    missing.sort((a, b) => {
        const ca = klass(a);
        const cb = klass(b);
        if (ca !== cb) return ca - cb;
        const ra = origin ? origin.getRangeTo(a) : 0;
        const rb = origin ? origin.getRangeTo(b) : 0;
        if (ra !== rb) return ra - rb;
        const sa = terrain.get(a.x, a.y) === TERRAIN_MASK_SWAMP ? 0 : 1;
        const sb = terrain.get(b.x, b.y) === TERRAIN_MASK_SWAMP ? 0 : 1;
        return sa - sb;
    });
    return missing;
}

function refreshRoadPlanMissing(room, plan) {
    const missing = [];
    let tilesDone = true;
    let packable = 0;
    for (const key of plan.desired) {
        const parts = key.split('x');
        const pos = new RoomPosition(Number(parts[0]), Number(parts[1]), room.name);
        if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
        packable++;
        if (isRoadSatisfied(pos)) continue;
        // A structure on the tile cannot be paved. It must not keep the
        // network incomplete, or half-move never turns on.
        if (!isRoadPlaceable(pos)) continue;
        tilesDone = false;
        missing.push(pos);
    }
    plan.missing = sortOwnedRoadMissing(room, missing);
    const hasWork = plan.targetCount > 0 && plan.origin;
    // Empty packable + targets still due means PathFinder only hit avoid tiles.
    // Marking complete here left extra.complete set with packed=[] and the
    // live queue never visited the room again.
    plan.complete = tilesDone
        && (plan.pathFailures || 0) === 0
        && (packable > 0 || !hasWork);
    return plan;
}

function desiredTilesForPack(room, desired) {
    const tiles = [];
    const terrain = Game.map.getRoomTerrain(room.name);
    for (const key of desired) {
        const parts = key.split('x');
        const x = Number(parts[0]);
        const y = Number(parts[1]);
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        const pos = new RoomPosition(x, y, room.name);
        if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
        tiles.push({x, y});
    }
    return tiles;
}

function persistedCleanupRev(room) {
    try {
        const extra = getPersistedRoadLayer(room) && getPersistedRoadLayer(room).extra;
        return extra && extra.cleanupRev;
    } catch (e) {
        return undefined;
    }
}

function persistedPlanRev(room) {
    try {
        const extra = getPersistedRoadLayer(room) && getPersistedRoadLayer(room).extra;
        return extra && extra.planRev;
    } catch (e) {
        return undefined;
    }
}

function shouldSeedPackedPlan(room) {
    return persistedCleanupRev(room) === OWNED_ROAD_CLEANUP_REV
        && persistedPlanRev(room) === OWNED_ROAD_PLAN_REV;
}

function persistOwnedRoadPlan(room, plan, extraMeta) {
    if (!room || !plan) return null;
    try {
        const doc = ensurePlan(room, {resync: false}) || getPlan(room);
        if (!doc || !doc.layers || !doc.layers.roads) return null;
        const tiles = desiredTilesForPack(room, plan.desired);
        // The plan is the only source of packed road tiles. Live/snapshot
        // roads are never adopted here: keepLiveRoadsInPacked used to add
        // every already-built road to packed, so off-plan snapshot tiles
        // (E49S21's doubled/looping lanes) came back on every persist.
        let packed = packTiles(tiles).sort((a, b) => a - b);
        const packedSet = new Set();
        const unpacked = unpackTiles(packed);
        for (let i = 0; i < unpacked.length; i++) packedSet.add(getPosKey(unpacked[i]));
        if (pruneEnclosedOwnedRoads(room, packedSet, plan.connector)) {
            const kept = [];
            packedSet.forEach(function (k) {
                const parts = k.split('x');
                kept.push({x: +parts[0], y: +parts[1]});
            });
            packed = packTiles(kept).sort((a, b) => a - b);
        }
        // Keep the live plan identical to the packed source of truth, including
        // tiles filtered while packing; otherwise callers can reuse off-plan
        // desired tiles until the next solve.
        plan.desired = packedSet;
        const packedChanged = !packedNumsSame(doc.layers.roads.packed, packed);
        doc.layers.roads.packed = packed.length ? packed : [];
        if (packedChanged) doc.layers.roads.rev = (doc.layers.roads.rev || 0) + 1;
        const prevCleanupRev = doc.layers.roads.extra && doc.layers.roads.extra.cleanupRev;
        const extra = Object.assign({}, doc.layers.roads.extra || {}, {
            missing: plan.missing ? plan.missing.length : 0,
            complete: !!plan.complete,
            connector: plan.connector ? plan.connector.size : 0,
            layout: plan.layout ? plan.layout.size : 0,
            desired: tiles.length,
            pathFailures: plan.pathFailures || 0,
            pathsAttempted: plan.pathsAttempted || 0,
            targetCount: plan.targetCount || 0,
            cpuYielded: !!plan.cpuYielded,
            fingerprint: plan.fingerprint,
            computedTick: plan.computedTick || Game.time,
            planRev: OWNED_ROAD_PLAN_REV,
        }, extraMeta || {});
        // Only stamp cleanupRev on a fresh compute. Hydrating leftover packed
        // and then persisting would skip the one-shot strict replan.
        if (!plan.hydrated) extra.cleanupRev = OWNED_ROAD_CLEANUP_REV;
        else if (prevCleanupRev) extra.cleanupRev = prevCleanupRev;
        doc.layers.roads.extra = extra;
        setRoadsBuiltFlag(room, plan.complete ? true : undefined);
        room._roadKeepTick = undefined;
        room._roadKeepSet = undefined;
        needsRoadWorkMemo.delete(room.name);
        return doc;
    } catch (e) {
        return null;
    }
}

function hydrateRoadPlanFromDoc(room, fingerprint) {
    const layer = getPersistedRoadLayer(room);
    if (!layer || !layer.packed || !layer.packed.length || !layer.extra) return null;
    const extra = layer.extra;
    if (extra.fingerprint !== fingerprint) return null;
    // A packed layer from before the snapshot migration must not be
    // hydrated back into desired, even if its fingerprint was recomputed.
    if (!shouldSeedPackedPlan(room)) return null;
    if (typeof extra.pathFailures !== 'number') return null;

    const tiles = unpackTiles(layer.packed);
    const desired = new Set();
    for (let i = 0; i < tiles.length; i++) {
        desired.add(tiles[i].x + 'x' + tiles[i].y);
    }
    const layout = getLayoutRoadTiles(room);
    const connector = new Set();
    for (const key of desired) {
        if (!layout.has(key)) connector.add(key);
    }
    const plan = {
        layout,
        connector,
        desired,
        missing: [],
        complete: false,
        targetCount: extra.targetCount || 0,
        pathFailures: extra.pathFailures,
        pathsAttempted: extra.pathsAttempted || 0,
        cpuYielded: !!extra.cpuYielded,
        origin: !!getRoadOrigin(room),
        fingerprint,
        computedTick: extra.computedTick || 0,
        hydrated: true,
    };
    return refreshRoadPlanMissing(room, plan);
}

function invalidateOwnedPlanGeometry(roomName) {
    clearRoomPlanCache(roomName);
    clearRoomMatrixCache(roomName, 'owned');
    const entry = MATRIX_HEAP.owned[roomName];
    if (entry && entry.planned) entry.planned.clear();
}

function shouldRetryFailedPaths(plan) {
    if (!plan) return false;
    // A CPU-yielded solve is partial for budget reasons only. Resume on the
    // next tick instead of waiting out FAILED_PATH_RETRY.
    if (plan.cpuYielded) return Game.time > (plan.computedTick || 0);
    if (!(plan.pathFailures > 0)) return false;
    const computed = plan.computedTick || 0;
    // A computedTick in the future is stale state; retry rather than wait on it.
    if (computed > Game.time) return true;
    return Game.time - computed >= FAILED_PATH_RETRY;
}

/*
 * Packed tiles are deliberately not seeded into a new solve. Seeding them
 * (even as a matrix hint) let a previous doubled/looping lane be traversed
 * and painted again, so the planner's own output was never clean. The
 * layout stamp plus painted target paths are the whole desired set;
 * PathFinder tie-breaking is deterministic for a given matrix, so a clean
 * net rebuilds identically on the next fingerprint bump.
 */

function computeOwnedRoadPlan(room, fingerprint) {
    const yieldsBefore = plannerYieldCount;
    const layout = getLayoutRoadTiles(room);
    // No packed/live seed: desired is the stamp layout plus the paths this
    // solve paints (plus lab collar / walkway below). Seeding the previous
    // packed set put every snapshot tile back into desired, including
    // parallel lanes that no target path in this solve ever traversed.
    const built = buildConnectorTiles(room, layout);
    if (!ownedRoadNetIsSpineOnly(room)) {
        const labRing = getLabRingRoadTiles(room);
        for (const key of labRing) {
            built.connector.add(key);
            markPlannedTile(room.name, 'owned', key);
        }
        const walkway = getWalkwayRoadTiles(room);
        for (const key of walkway) {
            built.connector.add(key);
            markPlannedTile(room.name, 'owned', key);
        }
    }
    const desired = new Set([...built.layout, ...built.connector]);
    const targets = getRoadTargets(room);
    const origin = getRoadOrigin(room);
    const plan = {
        layout,
        connector: built.connector,
        desired,
        missing: [],
        complete: false,
        targetCount: targets.length,
        pathFailures: built.pathFailures,
        pathsAttempted: built.pathsAttempted,
        cpuYielded: plannerYieldCount > yieldsBefore,
        origin: !!origin,
        fingerprint,
        computedTick: Game.time,
        hydrated: false,
    };
    return refreshRoadPlanMissing(room, plan);
}

function getRoadPlan(room, options) {
    const force = !!(options && options.force);
    // Cold tick: serve the last heap plan; the full solve waits for a warm tick.
    if (!force && room && isColdOrRecentlyResetTick()) {
        const cold = PLAN_CACHE[room.name];
        if (cold && cold.plan) return rememberRoadPlan(room, refreshRoadPlanMissing(room, cold.plan));
    }
    // One PathFinder + min-cut pass per tick. A second call after extensions
    // land was the tick-1 cost above baseline (fingerprint changed, full replan).
    if (!force && room && room._roadPlanTick === Game.time && room._roadPlanFrozen) {
        return room._roadPlanFrozen;
    }
    // The fill pass yielded this tick: serve the last plan, no new solve.
    if (!force && room && room._fillYieldTick === Game.time && PLAN_CACHE[room.name]) {
        return rememberRoadPlan(room, refreshRoadPlanMissing(room, PLAN_CACHE[room.name].plan));
    }
    const fingerprint = ownedRoadFingerprint(room);
    const heap = PLAN_CACHE[room.name];
    // The extension fill yielded this tick, so the avoid set (and fingerprint) is
    // built from a short extension list. Keep the last plan rather than replan
    // and persist from it; the next tick recomputes with the full list.
    if (!force && room && room._fillYieldTick === Game.time && heap && heap.plan) {
        return rememberRoadPlan(room, refreshRoadPlanMissing(room, heap.plan));
    }
    const needsCleanupReplan = persistedCleanupRev(room) !== OWNED_ROAD_CLEANUP_REV;
    // Extension fill/layout yielded this tick: avoid a full solve against a
    // partial extension set. Serve the persisted plan when it still matches.
    if (!force && room && room._fillYieldTick === Game.time) {
        const held = hydrateRoadPlanFromDoc(room, fingerprint);
        if (held) {
            PLAN_CACHE[room.name] = {fingerprint, plan: held};
            return rememberRoadPlan(room, held);
        }
    }

    const heapUsable = heap && heap.fingerprint === fingerprint
        && !shouldRetryFailedPaths(heap.plan)
        && (heap.plan.desired.size > 0 || !(heap.plan.targetCount > 0 && heap.plan.origin));
    if (!force && !needsCleanupReplan && heapUsable) {
        return rememberRoadPlan(room, refreshRoadPlanMissing(room, heap.plan));
    }

    if (!force && !needsCleanupReplan) {
        const hydrated = hydrateRoadPlanFromDoc(room, fingerprint);
        if (hydrated && !shouldRetryFailedPaths(hydrated)) {
            PLAN_CACHE[room.name] = {fingerprint, plan: hydrated};
            return rememberRoadPlan(room, hydrated);
        }
    }

    // Tick CPU is mostly spent: serve the last plan rather than start a full
    // solve. The fingerprint stays stale, so a later tick recomputes.
    if (!force && PLAN_CACHE[room.name] && plannerCpuLow()) {
        return rememberRoadPlan(room, refreshRoadPlanMissing(room, PLAN_CACHE[room.name].plan));
    }

    invalidateOwnedPlanGeometry(room.name);
    // A full solve already spent this tick. Lab search and the checker wait
    // for a tick that does not also cut the seal or rebuild the road net.
    room._heavyPlan = Game.time;
    try { require('planState').noteHeavySolve(); } catch (e) { /* schedule only */ }
    const plan = computeOwnedRoadPlan(room, fingerprint);
    PLAN_CACHE[room.name] = {fingerprint, plan};
    persistOwnedRoadPlan(room, plan);
    return rememberRoadPlan(room, plan);
}

/**
 * Drop planned roads the storage flood cannot reach once constructedWalls
 * close the seal. Harvest spurs that punched through an exit notch used to
 * sit behind the wall ring (no-enclosed-roads fails). Matches the checker:
 * owner-walk (ramparts ok, walls and obstacle structs not).
 */
function pruneEnclosedOwnedRoads(room, desired, connector) {
    if (!room || !desired || !desired.size) return 0;
    const storage = room.storage && room.storage.pos;
    if (!storage) return 0;
    const terrain = Game.map.getRoomTerrain(room.name);
    const wallBit = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const blocked = new Set();
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        const t = s.structureType;
        const k = getPosKey(s.pos);
        if (t === STRUCTURE_ROAD) continue;
        if (t === STRUCTURE_RAMPART || t === STRUCTURE_CONTAINER) continue;
        blocked.add(k);
    }
    const walk = (x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49) return false;
        const k = getPosKey({x, y});
        if (blocked.has(k)) return false;
        // Only planned tiles may walk a wall tile. A live/snapshot road
        // there does not make the tiles behind it reachable in the plan.
        if ((terrain.get(x, y) & wallBit) !== 0 && !desired.has(k)) {
            return false;
        }
        return true;
    };
    const seen = new Set();
    const q = [];
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const x = storage.x + dx;
            const y = storage.y + dy;
            if (!walk(x, y)) continue;
            const k = getPosKey({x, y});
            if (seen.has(k)) continue;
            seen.add(k);
            q.push(x, y);
        }
    }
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
                const nk = getPosKey({x: nx, y: ny});
                if (seen.has(nk)) continue;
                seen.add(nk);
                q.push(nx, ny);
            }
        }
    }
    const drop = [];
    desired.forEach(function (k) {
        if (!seen.has(k)) drop.push(k);
    });
    const dropSet = new Set(drop);
    for (let i = 0; i < drop.length; i++) {
        desired.delete(drop[i]);
        if (connector) connector.delete(drop[i]);
    }
    const blockedAnchor = new Set();
    const markAnchor = (pos) => {
        if (pos && pos.x != null) blockedAnchor.add(getPosKey(pos));
    };
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && (sources[i].pos || sources[i]);
        markAnchor(s);
    }
    if (room.mineral && room.mineral.pos) markAnchor(room.mineral.pos);
    if (room.controller && room.controller.pos) markAnchor(room.controller.pos);

    let destroyed = 0;
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos || s.structureType !== STRUCTURE_ROAD) continue;
        const k = getPosKey(s.pos);
        if (seen.has(k) && !blockedAnchor.has(k)) continue;
        desired.delete(k);
        if (connector) connector.delete(k);
        dropSet.add(k);
        try {
            if (!require('planRoads').mayRemoveBuilt(room, s, 'enclosed-road')) continue;
            if (s.destroy() === OK) destroyed++;
        } catch (e) { /* already gone */ }
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos || s.structureType !== STRUCTURE_ROAD) continue;
        const k = getPosKey(s.pos);
        if (seen.has(k) && !blockedAnchor.has(k)) continue;
        try { s.remove(); } catch (e) { /* already gone */ }
    }
    if (destroyed && room._invalidateStructureCaches) room._invalidateStructureCaches();
    return dropSet.size || destroyed;
}

function rememberRoadPlan(room, plan) {
    if (plan && plan.desired && pruneEnclosedOwnedRoads(room, plan.desired, plan.connector)) {
        refreshRoadPlanMissing(room, plan);
        persistOwnedRoadPlan(room, plan);
    }
    if (room) {
        room._roadPlanTick = Game.time;
        room._roadPlanFrozen = plan;
        if (plan && plan.desired) room._roadDesiredPeek = plan.desired;
    }
    return plan;
}

function getDesiredRoadTiles(room) {
    return getRoadPlan(room).desired;
}

function evaluateRoadPlan(room) {
    const plan = getRoadPlan(room);
    return {
        layout: plan.layout,
        connector: plan.connector,
        missing: plan.missing,
        complete: plan.complete,
        stats: {
            targetCount: plan.targetCount,
            connectorTileCount: plan.connector.size,
            desiredTiles: plan.desired.size,
            failedPaths: plan.pathFailures || 0,
        },
        connectorRequired: plan.targetCount > 0,
        connectorMissing: plan.missing.length > 0,
        pathFailures: plan.pathFailures || 0,
        fingerprint: plan.fingerprint,
        hydrated: !!plan.hydrated,
    };
}

function isRoadPlanComplete(room) {
    return getRoadPlan(room).complete;
}

function diffRoadTiles(room, desired) {
    const missing = [];
    let complete = true;
    for (const key of desired) {
        const parts = key.split('x');
        const pos = new RoomPosition(Number(parts[0]), Number(parts[1]), room.name);
        if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
        if (isRoadSatisfied(pos)) continue;
        complete = false;
        if (isRoadPlaceable(pos)) missing.push(pos);
    }
    return {missing, complete};
}

function countRoadConstructionSites(room) {
    let count = 0;
    for (const site of room.constructionSites) {
        if (site.structureType === STRUCTURE_ROAD) count++;
    }
    return count;
}

const MAX_ROAD_SITES_REMOTE = 5;
const VERIFY_CACHE_TTL = 50;
const COLONY_WORK_ROOMS_TTL = 15;
const VERIFY_CACHE = Object.create(null);
const NEEDS_WORK_CACHE = Object.create(null);
const REMOTE_PLAN_CACHE = Object.create(null);
const COLONY_WORK_ROOMS_CACHE = Object.create(null);

function remoteTargetsStamp(colony) {
    const targets = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[colony]) || [];
    if (!targets.length) return '0';
    const rooms = [];
    const seen = new Set();
    const add = (r) => {
        if (!r || seen.has(r)) return;
        seen.add(r);
        rooms.push(r);
    };
    for (let i = 0; i < targets.length; i++) {
        const remote = targets[i] && targets[i].room;
        if (!remote) continue;
        add(remote);
        const route = getMiningRouteRooms(colony, remote);
        for (let j = 0; j < route.length; j++) add(route[j]);
    }
    rooms.sort();
    return String(rooms.length) + '|' + rooms.join('|');
}

function clearColonyRoadWorkCache(colony) {
    if (colony) {
        delete COLONY_WORK_ROOMS_CACHE[colony];
        return;
    }
    for (const key of Object.keys(COLONY_WORK_ROOMS_CACHE)) {
        delete COLONY_WORK_ROOMS_CACHE[key];
    }
}

function dropColonyRoadWorkRoom(roomName) {
    if (!roomName) return;
    for (const colony of Object.keys(COLONY_WORK_ROOMS_CACHE)) {
        const cached = COLONY_WORK_ROOMS_CACHE[colony];
        if (!cached || !cached.rooms) continue;
        cached.rooms = cached.rooms.filter(entry => entry.room !== roomName);
    }
}

function canPlaceRemoteRoadSite(room) {
    if (countRoadConstructionSites(room) >= MAX_ROAD_SITES_REMOTE) return false;
    return roomConstructionSiteBudget(room) > 0;
}

function getExitCenter(room, targetRoomName) {
    const dir = Game.map.findExit(room.name, targetRoomName);
    if (dir === ERR_NO_PATH || dir === ERR_INVALID_ARGS) return null;
    const tiles = room.find(dir);
    if (!tiles.length) return null;
    // Math.round(1 / 2) is 1: clamp so a one-tile exit does not index past the end.
    return tiles[Math.min(tiles.length - 1, Math.round(tiles.length / 2))];
}

function getRouteNeighborRooms(roomName, colony) {
    const exits = Game.map.describeExits(roomName);
    if (!exits) return [];

    const remotes = (ROOM_REMOTE_TARGETS[colony] || []).map(s => s.room);
    const onRoute = new Set([colony, ...remotes]);
    for (const remote of remotes) {
        const route = getMiningRouteRooms(colony, remote);
        for (let i = 0; i < route.length; i++) onRoute.add(route[i]);
    }

    const neighbors = [];
    for (const neighbor of Object.values(exits)) {
        if (onRoute.has(neighbor)) neighbors.push(neighbor);
    }
    return neighbors;
}

function getTransitRemotesThroughRoom(roomName, colony) {
    const remotes = [];
    const seen = new Set();
    for (const entry of ROOM_REMOTE_TARGETS[colony] || []) {
        if (entry.room === roomName || seen.has(entry.room)) continue;
        const route = getMiningRouteRooms(colony, entry.room);
        if (!route.length || !route.includes(roomName)) continue;
        seen.add(entry.room);
        remotes.push(entry.room);
    }
    return remotes;
}

function getTransitExitPair(room, colony, remote) {
    const route = getMiningRouteRooms(colony, remote);
    if (!route.length) return null;
    const idx = route.indexOf(room.name);
    if (idx < 0) return null;

    const prevRoom = idx === 0 ? colony : route[idx - 1];
    const nextRoom = idx === route.length - 1 ? remote : route[idx + 1];
    const enter = getExitCenter(room, prevRoom);
    const exit = getExitCenter(room, nextRoom);
    if (!enter || !exit) return null;
    return {enter, exit};
}

function getRemoteRoadTargets(room, colony, context = {}) {
    // Transit: union of exit pairs for every remote that routes through this room.
    if (context.type === 'transit') {
        const remotes = getTransitRemotesThroughRoom(room.name, colony);
        const targets = [];
        const seen = new Set();
        const add = (pos) => {
            if (!pos) return;
            const key = getPosKey(pos);
            if (seen.has(key)) return;
            seen.add(key);
            targets.push(pos);
        };
        for (const remote of remotes) {
            const pair = getTransitExitPair(room, colony, remote);
            if (!pair) continue;
            add(pair.enter);
            add(pair.exit);
        }
        return targets;
    }

    const targets = [];
    const seen = new Set();
    const add = (pos) => {
        if (!pos) return;
        const key = getPosKey(pos);
        if (seen.has(key)) return;
        seen.add(key);
        targets.push(pos);
    };

    // Haul-facing exit is the origin even when the colony is not adjacent.
    // Controller is intentionally omitted — reservers do not need a paved path.
    const route = getMiningRouteRooms(colony, room.name);
    let haulFrom = colony;
    const routeIdx = route.indexOf(room.name);
    if (routeIdx > 0) haulFrom = route[routeIdx - 1];
    add(getExitCenter(room, haulFrom));

    for (const source of room.sources) {
        const container = resolveSourceContainer(source, room);
        add(container ? container.pos : source.pos);
    }

    const intel = INTEL[room.name];
    const centerRoom = global.isSectorCenterRoomName && global.isSectorCenterRoomName(room.name);
    if ((intel && intel.sk) || centerRoom) {
        const mineral = room.mineral || room.find(FIND_MINERALS)[0];
        if (mineral) add(mineral.pos);
    }

    for (const neighbor of getRouteNeighborRooms(room.name, colony)) {
        add(getExitCenter(room, neighbor));
    }

    return targets;
}

function sortRemoteTargets(room, origin, targets) {
    return targets.slice().sort((a, b) => {
        const pa = TARGET_ORDER[classifyTarget(room, a)] ?? 9;
        const pb = TARGET_ORDER[classifyTarget(room, b)] ?? 9;
        if (pa !== pb) return pa - pb;
        if (origin) return origin.getRangeTo(a) - origin.getRangeTo(b);
        return 0;
    });
}

function addRemotePathTiles(room, path, needed, network, matrix) {
    for (const point of path) {
        if ((point.roomName || room.name) !== room.name) continue;
        const pos = new RoomPosition(point.x, point.y, room.name);
        if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
        const key = getPosKey(pos);
        needed.add(key);
        if (network) network.add(key);
        if (matrix) markTileOnMatrix(matrix, key, 'remote');
    }
}

/**
 * Full corridor tiles (built and missing) for this room's remote plan.
 * Existing roads are cheap in the matrix so PathFinder follows them, but they
 * are not seeded into the connectivity network — stray fragments used to make
 * sources look already connected and left gap-y rooms marked roadsBuilt.
 */
function buildRemoteRoadTiles(room, colony, context = {}) {
    const needed = new Set();
    let pathsAttempted = 0;
    let pathFailures = 0;
    let pathIncomplete = false;

    if (context.type === 'transit') {
        const remotes = getTransitRemotesThroughRoom(room.name, colony);
        const matrix = ensureRoomMatrix(room.name, 'remote').clone();
        for (const remote of remotes) {
            const pair = getTransitExitPair(room, colony, remote);
            pathsAttempted++;
            if (!pair) {
                pathFailures++;
                continue;
            }
            const found = searchRemoteRoadPath(pair.enter, pair.exit, matrix);
            if (!found.path) {
                pathFailures++;
                continue;
            }
            if (found.incomplete) pathIncomplete = true;
            addRemotePathTiles(room, found.path, needed, null, matrix);
        }
        return {needed, pathsAttempted, pathFailures, pathIncomplete};
    }

    const targets = getRemoteRoadTargets(room, colony, context);
    if (!targets.length) return {needed, pathsAttempted, pathFailures, pathIncomplete};

    const network = new Set();
    const matrix = ensureRoomMatrix(room.name, 'remote').clone();
    const avoid = collectAvoidRoadKeys(room);

    const origin = targets[0];
    if (origin) {
        const originKey = getPosKey(origin);
        if (!avoid.has(originKey)) {
            network.add(originKey);
            markTileOnMatrix(matrix, originKey, 'remote');
        }
    }

    for (const target of sortRemoteTargets(room, origin, targets.slice(1))) {
        const networkAnchor = nearestNetworkPos(target, network, room.name, avoid);
        if (!networkAnchor) {
            pathsAttempted++;
            pathFailures++;
            continue;
        }
        if (networkAnchor.getRangeTo(target) <= 1) continue;

        pathsAttempted++;
        const found = searchRemoteRoadPath(networkAnchor, target, matrix);
        if (!found.path) {
            pathFailures++;
            continue;
        }
        if (found.incomplete) pathIncomplete = true;
        addRemotePathTiles(room, found.path, needed, network, matrix);
    }

    return {needed, pathsAttempted, pathFailures, pathIncomplete};
}

function verifyCacheKey(roomName, colony, context) {
    return `${roomName}|${colony}|${context.type || 'remote'}|${context.remote || ''}`;
}

function clearRemoteRoadPlanCache(roomName) {
    const prefix = `${roomName}|`;
    for (const key of Object.keys(REMOTE_PLAN_CACHE)) {
        if (key.startsWith(prefix)) delete REMOTE_PLAN_CACHE[key];
    }
}

function clearRemoteRoadWorkHintCache(roomName) {
    const prefix = `${roomName}|`;
    for (const key of Object.keys(VERIFY_CACHE)) {
        if (key.startsWith(prefix)) delete VERIFY_CACHE[key];
    }
    for (const key of Object.keys(NEEDS_WORK_CACHE)) {
        if (key.startsWith(prefix)) delete NEEDS_WORK_CACHE[key];
    }
}

function clearRemoteRoadVerifyCache(roomName) {
    clearRemoteRoadPlanCache(roomName);
    clearRemoteRoadWorkHintCache(roomName);
}

let remoteGeomFpTick = -1;
const remoteGeomFpCache = Object.create(null);

/**
 * Geometry identity for a remote corridor. Existing roads/sites are excluded
 * so placing a tile does not replan a different path mid-build.
 */
function remoteRoadGeometryFingerprint(room, colony, context = {}) {
    if (remoteGeomFpTick !== Game.time) {
        remoteGeomFpTick = Game.time;
        for (const key of Object.keys(remoteGeomFpCache)) delete remoteGeomFpCache[key];
    }
    const cacheKey = verifyCacheKey(room.name, colony, context);
    if (remoteGeomFpCache[cacheKey] !== undefined) return remoteGeomFpCache[cacheKey];

    const targets = getRemoteRoadTargets(room, colony, context);
    const targetKeys = [];
    for (let i = 0; i < targets.length; i++) targetKeys.push(getPosKey(targets[i]));
    targetKeys.sort();
    const avoided = [...collectAvoidRoadKeys(room)].sort();
    const fingerprint = [
        remoteTargetsStamp(colony),
        context.type || 'remote',
        context.remote || '',
        targetKeys.join('|'),
        String(avoided.length),
        hashString(avoided.join('|')),
    ].join(';');
    remoteGeomFpCache[cacheKey] = fingerprint;
    return fingerprint;
}

function remotePlanValid(plan) {
    if (plan.transitCount != null) {
        return plan.transitCount > 0 && plan.pathsAttempted > 0 && plan.pathFailures < plan.pathsAttempted;
    }
    const targetCount = plan.targets ? plan.targets.length : 0;
    return targetCount > 0 && (plan.pathsAttempted === 0 || plan.pathFailures < plan.pathsAttempted);
}

function refreshRemotePlanMissing(room, plan) {
    const missing = [];
    let tilesDone = true;
    for (const key of plan.desired) {
        const parts = key.split('x');
        const pos = new RoomPosition(Number(parts[0]), Number(parts[1]), room.name);
        if (pos.isExit() || tileHasRoadAvoid(pos)) continue;
        if (isRoadSatisfied(pos)) continue;
        // Unplaceable tiles (a building on the path) are not work. Leaving
        // tilesDone false camped the builder and cleared roadsBuilt forever.
        if (!isRoadPlaceable(pos)) continue;
        tilesDone = false;
        missing.push(pos);
    }
    plan.missing = missing;
    plan.tilesDone = tilesDone;
    plan.complete = !!(remotePlanValid(plan) && tilesDone);
    // A real gap drops roadsBuilt. A path miss with nothing left to pave does
    // not, or one failed search takes half-move away from a finished corridor.
    // Stamp the flag here too: a paved room with no builder in it otherwise
    // never recorded roadsBuilt, so the next hauler stayed full MOVE.
    const intel = INTEL[room.name];
    if (!tilesDone) {
        if (intel && intel.roadsBuilt) {
            setRoadsBuiltFlag(room, undefined);
            clearColonyRoadWorkCache();
        }
    } else if (plan.complete && countRoadConstructionSites(room) === 0 && intel && !intel.roadsBuilt) {
        setRoadsBuiltFlag(room, true);
    }
    return plan;
}

function getRemoteRoadPlan(room, colony, context = {}) {
    const cacheKey = verifyCacheKey(room.name, colony, context);
    const cached = REMOTE_PLAN_CACHE[cacheKey];
    const fingerprint = remoteRoadGeometryFingerprint(room, colony, context);
    if (cached && cached.fingerprint === fingerprint) {
        const retryIncomplete = cached.plan.pathIncomplete && shouldRetryFailedPaths(cached.plan);
        if (!retryIncomplete) return refreshRemotePlanMissing(room, cached.plan);
    }

    const targets = getRemoteRoadTargets(room, colony, context);
    const built = buildRemoteRoadTiles(room, colony, context);
    const plan = {
        targets,
        desired: built.needed,
        missing: [],
        complete: false,
        pathsAttempted: built.pathsAttempted,
        pathFailures: built.pathFailures,
        pathIncomplete: !!built.pathIncomplete,
        computedTick: Game.time,
        transitCount: context.type === 'transit'
            ? getTransitRemotesThroughRoom(room.name, colony).length
            : undefined,
    };
    refreshRemotePlanMissing(room, plan);
    REMOTE_PLAN_CACHE[cacheKey] = {tick: Game.time, fingerprint, plan};
    return plan;
}

function isRemoteRoadPlanComplete(room, colony, context = {}) {
    const plan = getRemoteRoadPlan(room, colony, context);
    return plan.complete && countRoadConstructionSites(room) === 0;
}

function remoteRoomRoadPathsComplete(room, colony, context = {}, options = {}) {
    const cacheKey = verifyCacheKey(room.name, colony, context);
    if (!options.force) {
        const cached = VERIFY_CACHE[cacheKey];
        if (cached && cached.tick + VERIFY_CACHE_TTL > Game.time) return cached.complete;
    }

    const complete = isRemoteRoadPlanComplete(room, colony, context);
    VERIFY_CACHE[cacheKey] = {tick: Game.time, complete};
    return complete;
}

function isColonyRoadRoom(roomName, colony) {
    if (roomName === colony) return null;
    const targets = ROOM_REMOTE_TARGETS[colony] || [];
    if (targets.some(s => s.room === roomName)) return {type: 'remote'};
    for (const s of targets) {
        const route = getMiningRouteRooms(colony, s.room);
        if (route.length && route.includes(roomName)) {
            return {type: 'transit', remote: s.room};
        }
    }
    return null;
}

function getColonyRoadRooms(colony) {
    const targets = ROOM_REMOTE_TARGETS[colony] || [];
    const rooms = [];
    const seen = new Set();

    const add = (roomName, priority) => {
        if (seen.has(roomName) || roomName === colony) return;
        if (!isRemoteRoadRoomEligible(roomName)) return;
        seen.add(roomName);
        rooms.push({room: roomName, priority: priority || 50});
    };

    // Transit first (hop index), then remotes (100 + haul score so closer = lower).
    const remotes = _.uniq(targets.map(s => s.room));
    for (const remote of remotes) {
        const route = getMiningRouteRooms(colony, remote);
        for (let i = 0; i < route.length; i++) {
            const r = route[i];
            if (r === colony || r === remote) continue;
            add(r, i);
        }
    }
    for (const s of targets) add(s.room, 100 + (s.score || 0));
    return _.sortBy(rooms, 'priority');
}

function roomNeedsRoadWorkByName(roomName, colony) {
    if (!isRemoteRoadRoomEligible(roomName)) return false;
    const intel = INTEL[roomName];
    if (!intel) return false;
    if (skGuardBlocksWork(colony, roomName)) return false;
    if (remoteCombatBlocksMining(roomName)) return false;
    const context = isColonyRoadRoom(roomName, colony);
    if (!context) return false;
    const room = Game.rooms[roomName];
    if (room) return remoteRoomNeedsRoadWork(room, colony, context);
    // Built rooms cannot show decay without vision. Open a short verify window
    // once per creep life so a builder goes in, sees the room, and repairs it.
    // The window is a sweep, not a whole creep life: it closes after
    // ROAD_SWEEP_WINDOW ticks and the next one opens after ROAD_SWEEP_PERIOD.
    const ROAD_SWEEP_WINDOW = 200;
    const ROAD_SWEEP_PERIOD = CREEP_LIFE_TIME;
    if (!intel.roadsBuilt) return true;
    if (intel.roadSweepUntil && Game.time < intel.roadSweepUntil) return true;
    if (!intel.roadSweepNext || Game.time >= intel.roadSweepNext) {
        intel.roadSweepUntil = Game.time + ROAD_SWEEP_WINDOW;
        intel.roadSweepNext = Game.time + ROAD_SWEEP_PERIOD;
        return true;
    }
    return false;
}

function getColonyRoadWorkRooms(colony) {
    const remotesStamp = remoteTargetsStamp(colony);
    const cached = COLONY_WORK_ROOMS_CACHE[colony];
    if (cached && cached.remotesStamp === remotesStamp && cached.tick + COLONY_WORK_ROOMS_TTL > Game.time) {
        return cached.rooms.slice();
    }
    const rooms = getColonyRoadRooms(colony).filter((entry) => {
        if (remoteFloorParked(entry.room)) return false;
        if (skGuardBlocksWork(colony, entry.room) || remoteCombatBlocksMining(entry.room)) return false;
        const vis = Game.rooms[entry.room];
        if (vis && roomHasUnbuiltSourcePad(vis)) return true;
        return roomNeedsRoadWorkByName(entry.room, colony);
    });
    COLONY_WORK_ROOMS_CACHE[colony] = {tick: Game.time, remotesStamp, rooms};
    return rooms.slice();
}

function getUnfinishedRoadRooms(colony) {
    return getColonyRoadWorkRooms(colony);
}

function colonyNeedsRoadWork(colony) {
    return getColonyRoadWorkRooms(colony).length > 0;
}

const REMOTE_BUILDER_ROLES = new Set(['remoteBuilder', 'roadBuilder']);

function countRemoteBuilderClaims(colony, excludeCreepName) {
    const claims = Object.create(null);
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (!c.my || !REMOTE_BUILDER_ROLES.has(c.memory.role)) continue;
        if (c.memory.colony !== colony) continue;
        if (excludeCreepName && c.name === excludeCreepName) continue;
        const dest = c.memory.destination;
        if (!dest || dest === colony) continue;
        claims[dest] = (claims[dest] || 0) + 1;
    }
    return claims;
}


// Build vs repair from intel/sites/pads. getColonyRoadWorkRooms already
// PathFinder'd unfinished rooms; re-calling getRemoteRoadPlan here used to
// bill the first remoteBuilder of a colony for every remote's corridor.
function roomLooksLikeBuildWork(roomName) {
    const vis = Game.rooms[roomName];
    if (vis && roomHasUnbuiltSourcePad(vis)) return true;
    if (vis && countRoadConstructionSites(vis) > 0) return true;
    const intel = INTEL[roomName];
    return !!(intel && !intel.roadsBuilt);
}

/**
 * Pick an unfinished remote/transit room. Prefer least-claimed rooms so multiple
 * remoteBuilders spread out instead of stacking on one hash bucket.
 * Missing tiles / sites beat repair-only so a swamp corridor does not hold the crew.
 */
function pickRoadWorkRoom(colony, creepName, excludeRoom) {
    const work = getColonyRoadWorkRooms(colony);
    if (!work.length) return null;

    const buildRooms = work.filter(e => roomLooksLikeBuildWork(e.room));
    const raw = buildRooms.length ? buildRooms : work;
    const pickList = raw.filter(e => {
        if (excludeRoom && e.room === excludeRoom) return false;
        if (skGuardBlocksWork(colony, e.room) || remoteCombatBlocksMining(e.room)) return false;
        return true;
    });
    if (!pickList.length) return null;

    if (creepName) {
        const creep = Game.creeps[creepName];
        const current = creep && creep.memory.destination;
        if (current && current !== excludeRoom
            && !skGuardBlocksWork(colony, current) && !remoteCombatBlocksMining(current)
            && pickList.some(e => e.room === current)) return current;
    }

    const claims = countRemoteBuilderClaims(colony, creepName);
    pickList.sort((a, b) => {
        const padA = roomHasUnbuiltSourcePad(Game.rooms[a.room]) ? 0 : 1;
        const padB = roomHasUnbuiltSourcePad(Game.rooms[b.room]) ? 0 : 1;
        if (padA !== padB) return padA - padB;
        const ca = claims[a.room] || 0;
        const cb = claims[b.room] || 0;
        if (ca !== cb) return ca - cb;
        return (a.priority || 0) - (b.priority || 0);
    });
    return pickList[0].room;
}

function remoteBuildersNeeded(colony) {
    const workRooms = getColonyRoadWorkRooms(colony).length;
    if (!workRooms) return 0;
    const remotes = _.uniq((ROOM_REMOTE_TARGETS[colony] || []).map(s => s.room));
    if (!remotes.length) return 0;
    // Scale by unfinished rooms and remote count, cap at 3.
    return Math.min(3, Math.max(1, Math.min(remotes.length, workRooms)));
}

/** @deprecated use remoteBuildersNeeded — kept for call-site compatibility */
function roadBuildersNeeded(colony) {
    return remoteBuildersNeeded(colony);
}

function remoteRoomNeedsRoadWork(room, colony, context = {}) {
    const cacheKey = verifyCacheKey(room.name, colony, context) + '|work';
    const cached = NEEDS_WORK_CACHE[cacheKey];
    if (cached && cached.tick + VERIFY_CACHE_TTL > Game.time) return cached.needsWork;

    let needsWork = roomHasUnbuiltSourcePad(room) || countRoadConstructionSites(room) > 0;
    if (!needsWork) {
        for (const road of room.roads) {
            if (road.hits < road.hitsMax * 0.75) {
                needsWork = true;
                break;
            }
        }
    }
    if (!needsWork) {
        // Containers decay too. Haulers no longer repair, so the crew must see them.
        const containers = room.containers || [];
        for (const c of containers) {
            if (c.hits < c.hitsMax * 0.75) {
                needsWork = true;
                break;
            }
        }
    }
    if (!needsWork) {
        const plan = getRemoteRoadPlan(room, colony, context);
        // Only tiles the builder can still place. An unplaceable leftover or a
        // failed path is not a job, or the crew idles in that room forever.
        needsWork = !!(plan.missing && plan.missing.length);
    }

    NEEDS_WORK_CACHE[cacheKey] = {tick: Game.time, needsWork};
    return needsWork;
}

function collectRoomRoadStructures(roomOrName) {
    const room = typeof roomOrName === 'string' ? Game.rooms[roomOrName] : roomOrName;
    const roomName = room ? room.name : (typeof roomOrName === 'string' ? roomOrName : null);
    const seen = new Set();
    const roads = [];
    const add = (s) => {
        if (!s || s.structureType !== STRUCTURE_ROAD || seen.has(s.id)) return;
        if (roomName && s.pos.roomName !== roomName) return;
        seen.add(s.id);
        roads.push(s);
    };

    if (room) {
        if (room.__nativeFind) {
            try {
                (room.__nativeFind(FIND_MY_STRUCTURES, {filter: {structureType: STRUCTURE_ROAD}}) || []).forEach(add);
            } catch (e) { /* corrupt room */
            }
        }
        try {
            room.find(FIND_MY_STRUCTURES, {filter: {structureType: STRUCTURE_ROAD}}).forEach(add);
        } catch (e) { /* corrupt room */
        }
        try {
            room.find(FIND_STRUCTURES, {filter: {structureType: STRUCTURE_ROAD}}).forEach(add);
        } catch (e) { /* corrupt room */
        }
        if (room.roads && room.roads.length) room.roads.forEach(add);
        if (room.structures) room.structures.filter(s => s.structureType === STRUCTURE_ROAD).forEach(add);
    }

    if (Game.structures) {
        for (const id in Game.structures) {
            add(Game.structures[id]);
        }
    }

    return roads;
}

function getRoomRoadStructures(room) {
    if (!room) return [];
    return collectRoomRoadStructures(room);
}

function clearOwnedRoomRoadCaches(roomName) {
    clearExitKeyPathCache(roomName);
    clearRoomPlanCache(roomName);
    clearRoomMatrixCache(roomName, 'owned');
    clearRoomMatrixCache(roomName, 'remote');
    clearRoomPathCache(roomName, 'owned');
    clearRoomPathCache(roomName, 'remote');
    if (global.ROAD_CACHE_OWNED) delete global.ROAD_CACHE_OWNED[roomName];
    if (global.ROAD_CACHE_REMOTE) delete global.ROAD_CACHE_REMOTE[roomName];
    // C2: clear plan complete + packed desired + any leftover INTEL.
    const room = typeof Game !== 'undefined' ? Game.rooms[roomName] : null;
    const clearLayer = (layer) => {
        if (!layer) return;
        // Drop the computed plan and the packed set entirely. Putting the
        // built (snapshot) roads straight back is what kept off-plan tiles
        // alive across a clear; the next solve rebuilds desired from the
        // layout stamp and painted target paths only, and live roads that
        // are not in that desired set are then prunable as off-plan.
        layer.packed = [];
        if (layer.extra) {
            delete layer.extra.complete;
            delete layer.extra.fingerprint;
            delete layer.extra.pathFailures;
            delete layer.extra.computedTick;
            delete layer.extra.planRev;
            delete layer.extra.cleanupRev;
        }
    };
    if (room) {
        setRoadsBuiltFlag(room, undefined);
        room._roadKeepTick = undefined;
        room._roadKeepSet = undefined;
        room._roadPlanTick = undefined;
        room._roadPlanFrozen = undefined;
        room._roadDesiredPeek = undefined;
        try {
            const layer = room.memory && room.memory.plan && room.memory.plan.layers
                && room.memory.plan.layers.roads;
            clearLayer(layer);
        } catch (e) { /* ignore */
        }
    } else if (typeof Memory !== 'undefined' && Memory.rooms && Memory.rooms[roomName]
        && Memory.rooms[roomName].plan && Memory.rooms[roomName].plan.layers
        && Memory.rooms[roomName].plan.layers.roads) {
        clearLayer(Memory.rooms[roomName].plan.layers.roads);
    }
    if (INTEL[roomName]) {
        delete INTEL[roomName].roadsBuilt;
        delete INTEL[roomName].roadCount;
    }
    needsRoadWorkMemo.delete(roomName);
    roadFpMemo.delete(roomName);
    clearRemoteRoadVerifyCache(roomName);
}

function ownedRoomHasHub(room) {
    try {
        if (getHub(room)) return true;
    } catch (e) { /* ignore */
    }
    return !!(room.memory && room.memory.bunkerHub && room.memory.bunkerHub.x !== undefined);
}

/** Full bunker extra: storage + ROAD_LEVEL. */
function isOwnedRoomRoadEligible(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (!room.storage || !(room.spawns && room.spawns.length)) return false;
    const roadLevel = typeof ROAD_LEVEL !== 'undefined' ? ROAD_LEVEL : 4;
    if ((room.controller.level || room.level || 0) < roadLevel) return false;
    return ownedRoomHasHub(room);
}

/** Spawn/controller/sources/exits. Extra claims start at RCL2; first room at 3. */
function isOwnedHaulSpineEligible(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (!(room.spawns && room.spawns.length)) return false;
    if (!ownedRoomHasHub(room)) return false;
    const rcl = room.controller.level || 0;
    if (rcl >= 3) return true;
    if (rcl >= 2) return isExtraClaimRoom();
    return false;
}

function ownedRoadNetIsSpineOnly(room) {
    return isOwnedHaulSpineEligible(room) && !isOwnedRoomRoadEligible(room);
}

/**
 * Packed desired tiles with no live road and no road site.
 * extra.complete / roadsBuilt ignore existing pavement, so a room that lost
 * its roads stayed idle until a 200-tick verify.
 */
function packedOwnedRoadsNeedPlacement(room) {
    const layer = getPersistedRoadLayer(room);
    if (!layer || !layer.packed || !layer.packed.length) return true;
    const keep = getOwnedRoadKeepSet(room);
    if (!keep || !keep.size) return true;
    const covered = new Set();
    const roads = room.roads || [];
    for (let i = 0; i < roads.length; i++) {
        const road = roads[i];
        if (!road || !road.pos) continue;
        const key = road.pos.x + 'x' + road.pos.y;
        if (keep.has(key)) covered.add(key);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (!site || site.structureType !== STRUCTURE_ROAD || !site.pos) continue;
        const key = site.pos.x + 'x' + site.pos.y;
        if (keep.has(key)) covered.add(key);
    }
    return covered.size < keep.size;
}

/**
 * True when the owned road net is not marked complete.
 * Complete requires packed tiles satisfied and pathFailures === 0.
 * Stale fingerprints (new blockers/containers/exits) must replan even if a
 * previous tick stamped complete.
 */
/** Ticks a needsOwnedRoadWork answer is reused before the fingerprint/pack scan runs again. */
const NEEDS_ROAD_WORK_INTERVAL = 10;

function needsOwnedRoadWork(room) {
    if (!room) return false;
    const memo = needsRoadWorkMemo.get(room.name);
    if (memo && memo.tick === Game.time) return memo.result;
    // Throttle: the fingerprint and packed scan are not free. persistOwnedRoadPlan
    // drops this memo entry, so a replan is seen on the next call.
    if (memo && Game.time - memo.tick < NEEDS_ROAD_WORK_INTERVAL) {
        return memo.result;
    }
    // Planner budget spent: keep the last answer instead of re-fingerprinting.
    if (plannerCpuLow() && memo) return memo.result;
    let result = false;
    if (isOwnedHaulSpineEligible(room)
        && !(Memory.pauseOwnedRoads && Memory.pauseOwnedRoads > Game.time)) {
        if (persistedCleanupRev(room) !== OWNED_ROAD_CLEANUP_REV) result = true;
        else if (persistedPlanRev(room) !== OWNED_ROAD_PLAN_REV) result = true;
        else if (!getRoadsBuiltFlag(room)) result = true;
        else {
            try {
                const extra = room.memory && room.memory.plan && room.memory.plan.layers
                    && room.memory.plan.layers.roads && room.memory.plan.layers.roads.extra;
                if (!extra || extra.fingerprint !== ownedRoadFingerprint(room)) result = true;
                else if (packedOwnedRoadsNeedPlacement(room)) result = true;
                else if (!ownedRoadNetIsSpineOnly(room) && hasOffPlanOwnedRoads(room)) result = true;
            } catch (e) {
                result = true;
            }
        }
    }
    needsRoadWorkMemo.set(room.name, {result, tick: Game.time});
    return result;
}

function hasOffPlanOwnedRoads(room) {
    const keep = getOwnedRoadKeepSet(room);
    if (!keep) return false;
    const roads = room.roads || [];
    for (let i = 0; i < roads.length; i++) {
        const road = roads[i];
        if (road && !keep.has(getPosKey(road.pos))) return true;
    }
    return false;
}

/**
 * Packed desired tiles when it is safe to ignore leftover live roads.
 * null = plan not trustworthy; repair/keep everything.
 */
function getOwnedRoadKeepSet(room) {
    if (!room) return null;
    if (room._roadKeepTick === Game.time) return room._roadKeepSet;
    room._roadKeepTick = Game.time;
    room._roadKeepSet = null;
    if (!isOwnedHaulSpineEligible(room)) return null;
    const layer = getPersistedRoadLayer(room);
    if (!layer || !layer.packed || !layer.packed.length) return null;
    const extra = layer.extra || {};
    // A pre-migration packed layer (snapshot tiles included) is never a
    // keep set, even when it was stamped complete. Only a plan persisted
    // at the current revs may be used to ignore/prune leftover live roads.
    if (!shouldSeedPackedPlan(room)) return null;
    if (!extra.complete && extra.cleanupRev !== OWNED_ROAD_CLEANUP_REV) return null;
    const tiles = unpackTiles(layer.packed);
    if (!tiles.length) return null;
    const keep = new Set();
    for (let i = 0; i < tiles.length; i++) keep.add(tiles[i].x + 'x' + tiles[i].y);
    room._roadKeepSet = keep;
    return keep;
}

function clearOwnedMatrixHeap(roomName) {
    delete MATRIX_HEAP.owned[roomName];
}

function pruneOwnedPlannedBlocked(roomName) {
    const entry = MATRIX_HEAP.owned[roomName];
    if (!entry || !entry.planned) return;
    for (const key of [...entry.planned]) {
        if (plannedTileBlocked(roomName, key)) entry.planned.delete(key);
    }
}

module.exports = {
    getRoadPlan,
    getDesiredRoadTiles,
    evaluateRoadPlan,
    isRoadPlanComplete,
    layoutRoadsComplete: isRoadPlanComplete,
    hasPendingRoadWork: room => !isRoadPlanComplete(room),
    persistOwnedRoadPlan,
    ownedRoadFingerprint,
    refreshRoadPlanMissing,
    diffRoadTiles,
    getRoadOrigin,
    getLayoutRoadTiles,
    getLabRingRoadTiles,
    getConnectorRoadTiles: room => getRoadPlan(room).connector,
    getRoadTargets,
    getOwnedExitGoal,
    clearExitKeyPathCache,
    findRoadPath,
    buildCostMatrix,
    pathTilesNeedRoads,
    getPathKey,
    getCachedPath,
    cachePath,
    clearRoomPathCache,
    clearRoomMatrixCache,
    clearRoomPlanCache,
    tileHasRoadBlockingStructure,
    tileHasRoadAvoid,
    isOwnedRoomRoadEligible,
    isOwnedHaulSpineEligible,
    ownedRoadNetIsSpineOnly,
    needsOwnedRoadWork,
    packedOwnedRoadsNeedPlacement,
    hasOffPlanOwnedRoads,
    getOwnedRoadKeepSet,
    createLinkedNet,
    OWNED_ROAD_PLAN_REV,
    OWNED_ROAD_CLEANUP_REV,
    countRoadConstructionSites,
    getRoomRoadStructures,
    collectRoomRoadStructures,
    getRemoteRoadTargets,
    getRemoteRoadPlan,
    refreshRemotePlanMissing,
    isRemoteRoadPlanComplete,
    remoteRoomRoadPathsComplete,
    remoteRoomNeedsRoadWork,
    roomNeedsRoadWorkByName,
    isColonyRoadRoom,
    getColonyRoadRooms,
    getColonyRoadWorkRooms,
    getUnfinishedRoadRooms,
    colonyNeedsRoadWork,
    pickRoadWorkRoom,
    remoteBuildersNeeded,
    roadBuildersNeeded,
    canPlaceRemoteRoadSite,
    clearRemoteRoadPlanCache,
    clearRemoteRoadWorkHintCache,
    clearRemoteRoadVerifyCache,
    clearColonyRoadWorkCache,
    dropColonyRoadWorkRoom,
    clearOwnedRoomRoadCaches,
    markPlannedTile,
    plannedTileBlocked,
    clearOwnedMatrixHeap,
    pruneOwnedPlannedBlocked,
    getTrunkRoadTiles,
    reserveTrunkLanes,
    collectFillerSeatKeys,
    isUniqueTrunkCut,
    plannerCpuLow,
    isColdOrRecentlyResetTick,
};
