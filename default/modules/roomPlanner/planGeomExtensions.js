/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Extension GEOMETRY library (Wave E4).
 *
 * Pure / plan-state APIs — no createConstructionSite / destroy for placement.
 * World placement: planExtensions (siteBudget tick + console helpers).
 *
 * Implementation lives here (no longer a re-export shim of planExtensions).
 *
 * Dynamic rooms use a hub-relative checkerboard. Walk is 8-connected on the
 * off-color (corridor) tiles. Labs, storage, towers, and links sit on that
 * color and can seal a path; relocating 1–2 extensions reopens it.
 * Extensions / factory / nuker / observer must stay on the extension color.
 */

const {extensionPositionCache, dynamicLayoutCache} = require('planState');
const planAccess = require('planAccess');
const planStateMod = require('planState');

const {
    bunkerTemplate,
    coreTemplate,
    reservedHubTileKeys,
    labTemplate,
    labRoadTemplate,
    roomLayoutMode,
    stampForRoom,
    stampForAccessReserve,
    fastfillBlockedKeys,
    fastfillInteriorKeys,
    geomForRoom,
    fastfillRotationOf,
    fastfillVariantOf,
    fastfillHaulerWalkOk,
    fastfillHaulerHopMap,
    ensureTerrainExitDist,
    tileStandoffOk,
    FASTFILL_HAULER_WALK_MAX,
    FASTFILL_KEY_PATH_SLACK,
} = require('planTemplates');

const {
    roomConstructionSiteBudget,
    roomMinerals,
    isNearAnyMineral,
} = require('planUtils');

/**
 * Per-tick CPU budget for the road fill (the #379 mid-abort budget). Thrown from
 * inside the road scan and caught by fillRoadAdjacentExtras, which returns the
 * input untouched and flags room._fillYieldTick so callers defer.
 */
const FILL_YIELD = {fillYield: true};
/** Budget is sampled every N scan iterations so the check itself stays cheap. */
const FILL_YIELD_CHECK_EVERY = 1;

/** Rate-limited debug log for a CPU-budget yield (no-op if planState is stubbed). */
function noteYield(room, tag) {
    if (!room || typeof planStateMod.logPlannerYield !== 'function') return;
    planStateMod.logPlannerYield(tag, room.name);
}

/**
 * Planner-wide CPU gate. A tripped budget marks the room as yielded for this
 * tick (callers already defer on _fillYieldTick) and is counted for grafana.
 */
function planBudgetTripped(room, tag) {
    if (!planStateMod.cpuBudgetExhausted(planStateMod.CPU_RESERVE_BFS)) return false;
    if (room) {
        room._fillYieldTick = Game.time;
        noteYield(room, tag);
    }
    global._plannerYieldTotal = (global._plannerYieldTotal || 0) + 1;
    return true;
}

function fillBudgetTick(o, needProgress) {
    const b = o && o._budget;
    if (!b || typeof b.n !== 'number') return;
    b.n++;
    if (b.tick !== Game.time) b.tick = Game.time;
    // Held while one road's candidates are taken: a yield mid-road would
    // checkpoint a half-processed road (no progress, different layout).
    if (b.hold) return;
    if (b.n % FILL_YIELD_CHECK_EVERY) return;
    // A mid-road yield restarts that road on resume. Without at least one road
    // finished in this call, a small budget would restart the same road every
    // tick and the fill would never advance.
    if (needProgress && !b.done) return;
    if (planStateMod.cpuBudgetExhausted(planStateMod.CPU_RESERVE_BFS)) throw FILL_YIELD;
}

/**
 * Storage-net road list sorted by hub distance. Cached on the room and reused
 * while the road set is unchanged, so resumed scans do not re-sort.
 */
function roadScanList(room, hub, roadSet, skipRoads) {
    let sig = hub.x + ',' + hub.y + '|';
    roadSet.forEach(function (k) { sig += k + ';'; });
    sig += '|';
    skipRoads.forEach(function (k) { sig += k + ';'; });
    const cache = room._roadScanCache;
    if (cache && cache.sig === sig) return cache.list;
    const list = [];
    roadSet.forEach(function (k) {
        if (skipRoads.has(k)) return;
        const comma = k.indexOf(',');
        list.push({x: +k.slice(0, comma), y: +k.slice(comma + 1)});
    });
    list.sort((a, b) => Math.max(Math.abs(a.x - hub.x), Math.abs(a.y - hub.y))
        - Math.max(Math.abs(b.x - hub.x), Math.abs(b.y - hub.y))
        || a.y - b.y || a.x - b.x);
    room._roadScanCache = {sig, list};
    return list;
}

/** Inputs that fully determine the first road scan; equal sig means equal scan state. */
function fillScanSignature(hub, tiles, roadSet, blocked, skipRoads) {
    let sig = hub.x + ',' + hub.y + '|';
    for (let i = 0; i < tiles.length; i++) sig += tiles[i].x + ',' + tiles[i].y + ';';
    sig += '|';
    roadSet.forEach(function (k) { sig += k + ';'; });
    sig += '|';
    blocked.forEach(function (k) { sig += k + ';'; });
    sig += '|';
    skipRoads.forEach(function (k) { sig += k + ';'; });
    return sig;
}

function saveFillScan(room, sig, next, tiles, haveSet, blocked) {
    room._fillResume = {
        sig,
        tick: Game.time,
        next,
        tiles: tiles.slice(),
        haveSet: Array.from(haveSet),
        blocked: Array.from(blocked),
    };
}
const EXTENSION_BATCH_RUSH = 5;
// Dynamic extension clearances (Chebyshev / getRangeTo).
const EXTENSION_EXIT_CLEARANCE = 5;
const EXTENSION_EXIT_CLEARANCE_MIN = 2;
const EXTENSION_SOURCE_CLEARANCE = 2;
const EXTENSION_CONTROLLER_CLEARANCE = 3;
const EXTENSION_MINERAL_CLEARANCE = 2;
// Keep ring around spawns open so new creeps can spawn onto a free tile.
const EXTENSION_SPAWN_CLEARANCE = 1;

// 8-connected walk == cheby on open ground. Extra steps mean the flood wrapped
// around a terrain wall — drop those tiles so the blob cannot jump the barrier.
const EXTENSION_MAX_WRAP = 4;
// v6: per-anchor clearances + spawn apron.
// v7: hub-relative checkerboard (diagonals from hub) + reserved specials ring.
// v8: walk-distance scoring, wrap prune, queue growth (no Chebyshev wall jump).
// v9: exclude committed lab-stamp tiles so the flood cannot cover the hub.
// v10: corridor-parity extensions are invalid (walk is the off-color).
// v11: reserved harvest / upgrade / exit paths are not extension tiles, and a
// short plan is filled from the whole walkable component (swamp included).
// Access repair (planned stamps in the blocked set + relocate 1–2 live
// extensions) does not bump this — a bump would reshuffle every packed blob.
// v12: dual-square fastfill only; hub extras stay seat-reachable or on a
// through road; enclosed-road prune. Skinny rooms fall back to dynamic.
// v13: fill extras on any storage-net road, not the stamp pool / cheby-14
// / 24-candidate cap. Relocate off key paths. Specials take hub extension
// slots; displaced extras land elsewhere.
// v15: never pack extras onto stamp/core/special tiles (rotation overlap and
// special fallback used to leave 59/60 with open road shoulders). Fill any
// placeable storage-net shoulder; persist replaced packs even at length 60.
// v16: last-pass extras stay inside the seal; reserved exit corridors keep
// both lanes; dynamic lab stamp is reserved before fill.
// v17: extras skip 2-wide exit corridors, lab stamp/collar, and spare-link
// seats so skinny dynamic rooms still place 6 links / 10 labs.
const EXTENSION_LAYOUT_VERSION = 21;

/** C4: plan.anchors.hub first, then room.hub / legacy bunkerHub. */
function resolveHubXY(room) {
    try {
        const h = require('planDoc').getHub(room);
        if (h) return h;
    } catch (e) { /* ignore */
    }
    if (room.hub) return {x: room.hub.x, y: room.hub.y};
    return room.memory && room.memory.bunkerHub ? room.memory.bunkerHub : null;
}

/**
 * Plain coordinates for planAccess. Exits are only directions the map
 * actually connects, so a walled map edge is not treated as a lost exit.
 */
function roomAccessSpec(room) {
    const sources = [];
    const list = (room && room.sources) || [];
    for (let i = 0; i < list.length; i++) {
        const pos = list[i] && (list[i].pos || list[i]);
        if (pos && pos.x != null) sources.push({x: pos.x, y: pos.y});
    }
    const minerals = [];
    let mins = [];
    try {
        mins = roomMinerals(room) || [];
    } catch (e) {
        mins = [];
    }
    for (let i = 0; i < mins.length; i++) {
        const pos = mins[i] && (mins[i].pos || mins[i]);
        if (pos && pos.x != null) minerals.push({x: pos.x, y: pos.y});
    }
    const ctrl = room && room.controller && room.controller.pos;
    const exits = {};
    try {
        const described = (Game.map.describeExits(room.name) || {});
        const dirs = Object.keys(described);
        for (let i = 0; i < dirs.length; i++) {
            if (described[dirs[i]]) exits[dirs[i]] = true;
        }
    } catch (e) { /* no map */
    }
    if (!Object.keys(exits).length && room && room.name) {
        try {
            const terrain = Game.map.getRoomTerrain(room.name);
            const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
            for (let i = 0; i < 50; i++) {
                if (terrain.get(i, 0) !== wall) exits[1] = true;
                if (terrain.get(i, 49) !== wall) exits[5] = true;
                if (terrain.get(0, i) !== wall) exits[7] = true;
                if (terrain.get(49, i) !== wall) exits[3] = true;
            }
        } catch (e) { /* no terrain */
        }
    }
    return {
        roomName: room && room.name,
        sources,
        minerals,
        controller: ctrl ? {x: ctrl.x, y: ctrl.y} : null,
        exits,
    };
}

/**
 * Walk tiles reserved for this hub's stamp: one path to each source, mineral,
 * upgrade spot, and exit that open terrain could already reach. Cached per tick.
 * @returns {Set<string>}
 */
function reservedFromMemory(room, cacheKey) {
    const mem = room.memory && room.memory.accessReserve;
    if (!mem || mem.key !== cacheKey || !mem.tiles) return null;
    return new Set(mem.tiles);
}

function reservedAccessKeys(room) {
    if (!room) return new Set();
    const empty = new Set();
    const hub = resolveHubXY(room);
    // Do not cache a miss. Hub search classifies tiles before the hub is
    // committed; an empty cache would hide the paths for the rest of the tick.
    if (!hub || !room.name) return empty;
    const mode = room.memory && room.memory.plan && room.memory.plan.mode;
    // The layout version is part of the key so a bump cannot keep serving
    // reserved walk tiles persisted by an older layout.
    const cacheKey = hub.x + ',' + hub.y + ':' + (mode || '') + ':v' + EXTENSION_LAYOUT_VERSION;
    if (room._reservedAccessHub === cacheKey && room._reservedAccessKeys) {
        return room._reservedAccessKeys;
    }
    const stored = reservedFromMemory(room, cacheKey);
    if (stored) {
        room._reservedAccessKeys = stored;
        room._reservedAccessHub = cacheKey;
        return stored;
    }
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) {
        terrain = null;
    }
    if (!terrain) {
        room._reservedAccessKeys = empty;
        room._reservedAccessHub = cacheKey;
        return empty;
    }
    const spec = roomAccessSpec(room);
    const template = stampForAccessReserve(room);
    const plan = planAccess.cachedAccess(terrain, hub, template, spec);
    const reserved = (plan && plan.reserved) || empty;
    const tiles = [];
    reserved.forEach(function (key) { tiles.push(key); });
    if (room.memory) room.memory.accessReserve = {key: cacheKey, tiles: tiles};
    room._reservedAccessKeys = reserved;
    room._reservedAccessHub = cacheKey;
    return reserved;
}

const DYNAMIC_EXTENSION_TARGET = 60;
/** Cramped rooms keep at least this many extras. Hop 12 and the seal stay hard. */
const DYNAMIC_EXTENSION_FLOOR = 40;
const DYNAMIC_EXTENSION_CANDIDATE_CAP = 240;
/** Live access repair: one cheap BFS most ticks; relocate at most two extensions. */
const DYNAMIC_ACCESS_REPAIR_INTERVAL = 25;
const CARDINALS = [[0, -1], [0, 1], [-1, 0], [1, 0]];
const OCTALS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];

/**
 * While extension deficit is above this, dynamic rooms:
 *  - do not reserve hub tiles for factory/powerSpawn/nuker/observer
 *  - do not place those specials (or destroy extensions for them)
 *  - may cancel idle special construction sites to free the room site cap
 * Energy capacity recovery beats late-game singles after a wipe.
 */
const DYNAMIC_SPECIAL_EXTENSION_DEFICIT_GATE = 5;

/**
 * Late-game singles for dynamic (non-bunker) rooms.
 * Assigned to a reserved Chebyshev ring around the hub (not the closest
 * extension tiles). Order is stable so rebuilds keep the same tiles.
 * Factory is first (RCL 7). Hub collar (0,0) / hub-link (0,1) is excluded.
 */
const DYNAMIC_SPECIAL_STRUCTURES = [
    {structureType: STRUCTURE_FACTORY, minRcl: 7},
    {structureType: STRUCTURE_POWER_SPAWN, minRcl: 8},
    {structureType: STRUCTURE_NUKER, minRcl: 8},
    {structureType: STRUCTURE_OBSERVER, minRcl: 8},
];

const DYNAMIC_SPECIAL_SITE_TYPES = DYNAMIC_SPECIAL_STRUCTURES.map(d => d.structureType);

/** True when wipe/recovery should prefer extensions over dynamic specials. */
function wantsPlannedSpecials(room) {
    const mode = roomLayoutMode(room);
    return mode === 'dynamic' || mode === 'fastfill';
}

function shouldDeferDynamicSpecials(room) {
    if (!wantsPlannedSpecials(room) || !room.controller) return false;
    // RCL 8 must place factory / observer / nuker / powerSpawn. Those take
    // near-hub extension tiles; fillRoadAdjacentExtras puts the displaced
    // extras elsewhere. Low-RCL wipe recovery still prefers energy capacity.
    if (room.controller.level >= 8) return false;
    return getExtensionDeficit(room) > DYNAMIC_SPECIAL_EXTENSION_DEFICIT_GATE;
}

/**
 * Factory, power spawn, nuker, observer and labs wait while a staged rebuild
 * runs, and while the room has no storage or no terminal. Separate from
 * shouldDeferDynamicSpecials on purpose: that one also reshapes the extension
 * plan, and flipping it for a rebuild would re-plan the extension layer twice.
 */
function specialsHeldForCore(room) {
    if (!room || !room.controller) return false;
    if (room.memory && room.memory.rebuild && room.memory.rebuild.on) return true;
    const level = room.controller.level | 0;
    return (level >= 4 && !room.storage) || (level >= 6 && !room.terminal);
}

/**
 * Drop only the extension plan (keep special slot packing stable across deficit swings).
 * C3: also clear plan.layers.extensions / corridors packs.
 */
function clearDynamicExtensionPlanOnly(room) {
    delete room.memory.dynamicExtensionsPacked;
    delete room.memory.dynamicCorridorPacked;
    delete room.memory.dynamicExtensionsVersion;
    delete room.memory.dynamicAccessOk;
    delete room.memory.dynamicAccessFailed;
    delete room.memory.dynamicAccessSkipped;
    try {
        const plan = room.memory && room.memory.plan;
        if (plan && plan.layers) {
            if (plan.layers.extensions) {
                plan.layers.extensions.packed = null;
                plan.layers.extensions.access = null;
            }
            if (plan.layers.corridors) {
                plan.layers.corridors.packed = null;
            }
        }
    } catch (e) { /* ignore */
    }
    delete dynamicLayoutCache[room.name];
    delete extensionPositionCache[room.name];
}

/**
 * When specials are deferred, hub tiles they held must re-enter the extension plan.
 * When deficit recovers, plan must exclude those tiles again. One regen per transition.
 */
function syncDynamicPlanWithSpecialDeferral(room) {
    if (!room.memory.dynamicLayout) return;
    const defer = shouldDeferDynamicSpecials(room);
    const flagged = !!room.memory.dynamicExtPlanAllowsSpecialTiles;
    if (defer && !flagged) {
        clearDynamicExtensionPlanOnly(room);
        room.memory.dynamicExtPlanAllowsSpecialTiles = 1;
    } else if (!defer && flagged) {
        clearDynamicExtensionPlanOnly(room);
        delete room.memory.dynamicExtPlanAllowsSpecialTiles;
    }
}

function unpackPackedTiles(packed) {
    return packed.map(n => ({x: n % 50, y: Math.floor(n / 50)}));
}

function packTiles(tiles) {
    return tiles.map(p => p.x + p.y * 50);
}

function addChebyshevRing(excluded, cx, cy, radius) {
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dy = -radius; dy <= radius; dy++) {
            const x = cx + dx;
            const y = cy + dy;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            excluded.add(`${x},${y}`);
        }
    }
}

function resolveLabHubXY(room) {
    try {
        const res = require('planDoc').getLabHub(room);
        if (res && res.hub) return res.hub;
    } catch (e) { /* ignore */
    }
    return room.memory && room.memory.labHub ? room.memory.labHub : null;
}

function provisionalLabCenter(room) {
    if (!room || !room.memory || !room.memory.dynamicLayout) return null;
    const hub = resolveHubXY(room);
    if (!hub || !labTemplate) return null;
    const cached = room.memory._provLab;
    // A hub move (E44S23 9,37 -> 18,40) used to keep a stale center next to the old bunker.
    if (cached && cached.x != null && cached.hx === hub.x && cached.hy === hub.y) return cached;
    if (cached) delete room.memory._provLab;
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) {
        return null;
    }
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const core = reservedHubTileKeys(hub);
    const ctrl = room.controller && room.controller.pos;
    const openAt = (cx, cy) => {
        for (let i = 0; i < labTemplate.length; i++) {
            const x = cx + labTemplate[i].x;
            const y = cy + labTemplate[i].y;
            if (x < 2 || x > 47 || y < 2 || y > 47) return false;
            if (terrain.get(x, y) === wall) return false;
            if (core.has(x + ',' + y)) return false;
            if (Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)) <= 3) return false;
            if (ctrl && Math.max(Math.abs(x - ctrl.x), Math.abs(y - ctrl.y)) <= 3) return false;
        }
        return true;
    };
    for (let r = 4; r <= 12; r++) {
        for (let dy = -r; dy <= r; dy++) {
            for (let dx = -r; dx <= r; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                const cx = hub.x + dx;
                const cy = hub.y + dy;
                if (!openAt(cx, cy)) continue;
                const found = {x: cx, y: cy, hx: hub.x, hy: hub.y};
                room.memory._provLab = found;
                return found;
            }
        }
    }
    return null;
}

function plannedLabCap(room) {
    const plan = room && room.memory && room.memory.plan;
    if (plan && plan.anchors && plan.anchors.labCap != null) return plan.anchors.labCap | 0;
    if (room && room.memory && room.memory.labCap != null) return room.memory.labCap | 0;
    const cache = room && room.memory && room.memory.labClusterCache;
    if (cache && cache.tiles && cache.tiles.length && cache.tiles.length < 10) {
        return cache.tiles.length | 0;
    }
    return 10;
}

function labStampKeys(room) {
    if (!room) return new Set();
    if (room._labStampKeysTick === Game.time && room._labStampKeys) return room._labStampKeys;
    const keys = new Set();
    const cap = plannedLabCap(room);
    // Cook (cap 10, today's diamond) keeps the template reservation so extras
    // do not sit on the 10-pack. Boost packs reserve the committed tiles.
    if (cap < 10) {
        let tiles = null;
        try {
            const hub = resolveLabHubXY(room);
            if (hub) tiles = require('planAnchors').labPlacementTiles(room, hub);
        } catch (e) { /* optional */ }
        if (tiles && tiles.length) {
            for (let i = 0; i < tiles.length; i++) keys.add(`${tiles[i].x},${tiles[i].y}`);
        }
    } else {
        const hub = resolveLabHubXY(room) || provisionalLabCenter(room);
        if (hub && labTemplate) {
            for (let i = 0; i < labTemplate.length; i++) {
                keys.add(`${hub.x + labTemplate[i].x},${hub.y + labTemplate[i].y}`);
            }
        }
    }
    room._labStampKeys = keys;
    room._labStampKeysTick = Game.time;
    return keys;
}

/** Walk collar around the lab stamp — labTech stands here; extensions must not fill it. */
function labCollarKeys(room) {
    if (!room) return new Set();
    if (room._labCollarKeysTick === Game.time && room._labCollarKeys) return room._labCollarKeys;
    const keys = new Set();
    const cap = plannedLabCap(room);
    if (cap < 10) {
        const stamp = labStampKeys(room);
        stamp.forEach((k) => {
            const comma = k.indexOf(',');
            const lx = +k.slice(0, comma);
            const ly = +k.slice(comma + 1);
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const x = lx + dx;
                    const y = ly + dy;
                    if (fastfillPlannedExtension(room, x, y)) continue;
                    const nk = `${x},${y}`;
                    if (!stamp.has(nk)) keys.add(nk);
                }
            }
        });
    } else {
        const hub = resolveLabHubXY(room) || provisionalLabCenter(room);
        if (hub && labRoadTemplate) {
            for (let i = 0; i < labRoadTemplate.length; i++) {
                const x = hub.x + labRoadTemplate[i].x;
                const y = hub.y + labRoadTemplate[i].y;
                // Stamp extras are the plan. A lab walk that needs those tiles
                // stands on another collar road instead of punching a 1-wide
                // hub-ring hole.
                if (fastfillPlannedExtension(room, x, y)) continue;
                keys.add(`${x},${y}`);
            }
        }
    }
    room._labCollarKeys = keys;
    room._labCollarKeysTick = Game.time;
    return keys;
}

/**
 * Two economy-link seats next to storage. Dynamic rooms stop at hub+sources
 * without these, so extras must not pack them.
 */
function spareLinkKeys(room) {
    const keys = new Set();
    if (!room || !room.memory || !room.memory.dynamicLayout) return keys;
    if (roomLayoutMode(room) === 'fastfill') return keys;
    if (room._spareLinkKeysTick === Game.time && room._spareLinkKeys) return room._spareLinkKeys;
    let have = (room.links || []).length;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i] && sites[i].structureType === STRUCTURE_LINK) have++;
    }
    const sourceN = (room.sources && room.sources.length) || 0;
    const linkWant = Math.min(6, 4 + sourceN);
    const need = Math.max(0, Math.min(2, linkWant - have));
    if (need === 0) {
        room._spareLinkKeys = keys;
        room._spareLinkKeysTick = Game.time;
        return keys;
    }
    const hub = resolveHubXY(room);
    if (!hub) return keys;
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) {
        return keys;
    }
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const skip = reservedHubTileKeys(hub);
    const labs = labStampKeys(room);
    labs.forEach(function (k) { skip.add(k); });
    const core = coreTemplate || [];
    for (let e = 0; e < core.length; e++) {
        const posList = core[e].pos || [];
        for (let p = 0; p < posList.length; p++) {
            skip.add((hub.x + posList[p].x) + ',' + (hub.y + posList[p].y));
        }
    }
    const sx = hub.x + 1;
    const sy = hub.y;
    for (let r = 1; r <= 4 && keys.size < need; r++) {
        for (let dy = -r; dy <= r && keys.size < need; dy++) {
            for (let dx = -r; dx <= r && keys.size < need; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                const x = sx + dx;
                const y = sy + dy;
                if (x < 2 || x > 47 || y < 2 || y > 47) continue;
                if (terrain.get(x, y) === wall) continue;
                const k = x + ',' + y;
                if (skip.has(k) || keys.has(k)) continue;
                keys.add(k);
            }
        }
    }
    room._spareLinkKeys = keys;
    room._spareLinkKeysTick = Game.time;
    return keys;
}

function buildLayoutExcluded(room, hubOverride) {
    const hub = hubOverride || resolveHubXY(room);
    if (!hub || hub.x === undefined) return new Set();
    if (roomLayoutMode(room) === 'fastfill') {
        const excluded = fastfillBlockedKeys(hub.x, hub.y, fastfillRotationOf(room), fastfillVariantOf(room));
        if (!hubOverride) {
            try {
                const towers = require('planDoc').getTowerHubs(room) || [];
                for (let i = 0; i < towers.length; i++) {
                    if (towers[i] && towers[i].x != null) excluded.add(`${towers[i].x},${towers[i].y}`);
                }
            } catch (e) { /* optional */
            }
            const labKeys = labStampKeys(room);
            for (const k of labKeys) excluded.add(k);
            const collar = labCollarKeys(room);
            for (const k of collar) excluded.add(k);
            const spare = spareLinkKeys(room);
            for (const k of spare) excluded.add(k);
        }
        return excluded;
    }
    const tmpl = room.memory.dynamicLayout ? coreTemplate : bunkerTemplate;
    const excluded = room.memory.dynamicLayout ? reservedHubTileKeys(hub) : new Set([`${hub.x},${hub.y}`]);
    for (const entry of tmpl) {
        if (entry.structureType === STRUCTURE_EXTENSION) continue;
        for (const {x, y} of entry.pos) {
            const sx = hub.x + x;
            const sy = hub.y + y;
            excluded.add(`${sx},${sy}`);
            // Spawn stamps: keep apron clear so creeps can spawn (even before spawn exists).
            if (entry.structureType === STRUCTURE_SPAWN && room.memory.dynamicLayout) {
                addChebyshevRing(excluded, sx, sy, EXTENSION_SPAWN_CLEARANCE);
            }
        }
    }
    // Built spawns (any layout): apron for spawn egress.
    if (room.memory.dynamicLayout) {
        for (const spawn of room.spawns || []) {
            addChebyshevRing(excluded, spawn.pos.x, spawn.pos.y, EXTENSION_SPAWN_CLEARANCE);
        }
        for (const site of room.constructionSites || []) {
            if (site.structureType !== STRUCTURE_SPAWN) continue;
            addChebyshevRing(excluded, site.pos.x, site.pos.y, EXTENSION_SPAWN_CLEARANCE);
        }
    }
    // Dynamic rooms: keep special-structure slots free of extensions.
    if (room.memory.dynamicLayout && !hubOverride) {
        for (const key of getDynamicSpecialReservedKeys(room)) excluded.add(key);
    }
    if (!hubOverride) {
        try {
            const towers = require('planDoc').getTowerHubs(room) || [];
            for (let i = 0; i < towers.length; i++) {
                if (towers[i] && towers[i].x != null) excluded.add(`${towers[i].x},${towers[i].y}`);
            }
        } catch (e) { /* ignore */
        }
        const labKeys = labStampKeys(room);
        for (const k of labKeys) excluded.add(k);
        const collar = labCollarKeys(room);
        for (const k of collar) excluded.add(k);
        const spare = spareLinkKeys(room);
        for (const k of spare) excluded.add(k);
    }
    return excluded;
}

function isWithinExitClearance(pos, clearance) {
    const cap = clearance != null ? clearance : EXTENSION_EXIT_CLEARANCE;
    const exit = pos.findClosestByRange(FIND_EXIT);
    return exit && pos.getRangeTo(exit) <= cap;
}

/**
 * @returns {string|null} violation reason, or null if clear of anchors
 */
function getAnchorClearanceViolation(room, pos) {
    if (room.controller && pos.getRangeTo(room.controller) <= EXTENSION_CONTROLLER_CLEARANCE) {
        return 'nearController';
    }
    if (isNearAnyMineral(pos, room, EXTENSION_MINERAL_CLEARANCE)) {
        return 'nearMineral';
    }
    for (const source of room.sources || []) {
        if (pos.getRangeTo(source) <= EXTENSION_SOURCE_CLEARANCE) return 'nearSource';
    }
    for (const spawn of room.spawns || []) {
        if (pos.getRangeTo(spawn) <= EXTENSION_SPAWN_CLEARANCE) return 'nearSpawn';
    }
    for (const site of room.constructionSites || []) {
        if (site.structureType !== STRUCTURE_SPAWN) continue;
        if (pos.getRangeTo(site) <= EXTENSION_SPAWN_CLEARANCE) return 'nearSpawn';
    }
    // Planned spawn stamps (dynamic core) before structure exists.
    const hub = resolveHubXY(room);
    if (hub && room.memory.dynamicLayout) {
        const tmpl = coreTemplate;
        const spawnEntry = tmpl.find(s => s.structureType === STRUCTURE_SPAWN);
        if (spawnEntry) {
            for (const p of spawnEntry.pos) {
                const sx = hub.x + p.x;
                const sy = hub.y + p.y;
                if (Math.max(Math.abs(pos.x - sx), Math.abs(pos.y - sy)) <= EXTENSION_SPAWN_CLEARANCE) {
                    return 'nearSpawn';
                }
            }
        }
    }
    return null;
}

/** @deprecated prefer getAnchorClearanceViolation for reason codes */
function isWithinAnchorClearance(room, pos) {
    return !!getAnchorClearanceViolation(room, pos);
}

function getExtensionClearanceViolation(room, pos, excluded, options) {
    if (!excluded) excluded = buildLayoutExcluded(room);
    if (labStampKeys(room).has(`${pos.x},${pos.y}`)) return 'labStamp';
    if (labCollarKeys(room).has(`${pos.x},${pos.y}`)) return 'labCollar';
    if (spareLinkKeys(room).has(`${pos.x},${pos.y}`)) return 'spareLink';
    if (excluded.has(`${pos.x},${pos.y}`)) return 'bunkerCore';
    if (!room.memory || !room.memory.dynamicLayout) return null;
    const hub = resolveHubXY(room);
    const planned = packedExtensionTile(room, pos.x, pos.y);
    // compact packs use crosses (adjacent arms), so a planned tile is not held to parity
    const parityFree = (options && options.skipParity) || (planned && compactPackEnabled(room));
    if (hub && !parityFree && !isHubRelativeExtensionParity(hub, pos.x, pos.y)) return 'wrongParity';
    const exitClearance = options && options.exitClearance != null
        ? options.exitClearance
        : (planned ? EXTENSION_EXIT_CLEARANCE_MIN : EXTENSION_EXIT_CLEARANCE);
    if (isWithinExitClearance(pos, exitClearance)) return 'nearExit';
    if (!planned && !(options && options.skipWrap) && tileIsWrapAround(room, pos)) return 'wrapBarrier';
    return getAnchorClearanceViolation(room, pos);
}

function fastfillPlannedExtension(room, x, y) {
    if (!room || roomLayoutMode(room) !== 'fastfill') return false;
    const hub = resolveHubXY(room);
    if (!hub) return false;
    const key = tileKey(x, y);
    if (room._ffExtTick === Game.time && room._ffExtHub === (hub.x + ',' + hub.y) && room._ffExtKeys) {
        return room._ffExtKeys.has(key);
    }
    const keys = new Set();
    try {
        const rot = fastfillRotationOf(room);
        const variant = fastfillVariantOf(room);
        let terrain = null;
        try {
            terrain = Game.map.getRoomTerrain(room.name);
        } catch (e) { terrain = null; }
        const tiles = require('planTemplates').fastfillExtensionTiles(hub.x, hub.y, null, rot, terrain, variant);
        for (let i = 0; i < tiles.length; i++) keys.add(tileKey(tiles[i].x, tiles[i].y));
        const packed = room.memory && room.memory.plan && room.memory.plan.layers
            && room.memory.plan.layers.extensions && room.memory.plan.layers.extensions.packed;
        if (packed) {
            for (let i = 0; i < packed.length; i++) {
                const n = packed[i] | 0;
                keys.add(tileKey(n % 50, (n / 50) | 0));
            }
        }
    } catch (e) { /* template optional */
    }
    room._ffExtKeys = keys;
    room._ffExtHub = hub.x + ',' + hub.y;
    room._ffExtTick = Game.time;
    return keys.has(key);
}

function tileIsMineralSourceOrController(room, pos) {
    if (!room || !pos) return false;
    if (room.mineral && room.mineral.pos && room.mineral.pos.x === pos.x && room.mineral.pos.y === pos.y) return true;
    if (room.controller && room.controller.pos && room.controller.pos.x === pos.x && room.controller.pos.y === pos.y) return true;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && (sources[i].pos || sources[i]);
        if (s && s.x === pos.x && s.y === pos.y) return true;
    }
    return false;
}

function packedExtensionTile(room, x, y) {
    const packed = room && room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.extensions && room.memory.plan.layers.extensions.packed;
    if (!packed || !packed.length) return false;
    const n = x + y * 50;
    for (let i = 0; i < packed.length; i++) {
        if ((packed[i] | 0) === n) return true;
    }
    return false;
}

function classifyExtensionTile(room, pos, excluded, options) {
    if (pos.checkForWall()) return 'wall';
    // The extractor has to sit on the mineral. A fill tile here is why several
    // rooms report extractor 0/1.
    if (tileIsMineralSourceOrController(room, pos)) return 'anchor';
    const plannedFastfill = fastfillPlannedExtension(room, pos.x, pos.y)
        || packedExtensionTile(room, pos.x, pos.y);
    // Bunker candidate scoring must not flood the 2-wide trunk per stamp tile.
    // The extension plan applies this veto after commitCoreHub, when the
    // avoid set is tick-cached from a stored hub. Fastfill extras on the stamp
    // list are the plan — a haul trunk that needs those tiles must pick a
    // different hub, not punch a single collar hole through the extra ring.
    // Exit-corridor keys go through rampart floods and stay off the
    // planned-first path (hub search already dropped stamps that wall a side).
    if (!(options && options.skipRoadAvoid) && !plannedFastfill) {
        try {
            if (extensionRoadAvoid(room).has(tileKey(pos.x, pos.y))) return 'protected';
        } catch (e) { /* roads optional */
        }
        if (!(options && options.skipExitCorridor)) try {
            if (require('planGeomRamparts').getExitOwnerCorridorKeys(room).has(tileKey(pos.x, pos.y))) {
                return 'protected';
            }
        } catch (e) { /* optional during hub search */ }
    }
    // The fastfill extension list is the plan. A reserved walk must go around
    // it, not veto the tiles the stamp is supposed to build.
    if (!plannedFastfill && !(options && options.skipReserved)
        && reservedAccessKeys(room).has(tileKey(pos.x, pos.y))) return 'protected';
    // ignoreWall + ignoreCreep — creeps must not block construction planning.
    // A fresh dynamic rebuild may re-choose a tile that already holds an
    // extension (it stays put if chosen, retires if not).
    const liveExt = !!(options && (options.ignoreLive || (options.liveExtOk && tileHoldsExtension(room, pos))));
    if (!liveExt) {
        if (pos.checkForImpassible(true, true)) return 'impassible';
        if (pos.checkForConstructionSites()) return 'site';
        if (pos.checkForAllStructure()) return 'structure';
    }
    const violation = getExtensionClearanceViolation(room, pos, excluded, options);
    if (violation) return violation;
    return 'ok';
}

function tileHoldsExtension(room, pos) {
    if (!pos) return false;
    const structs = (pos.lookFor && pos.lookFor(LOOK_STRUCTURES)) || [];
    for (let i = 0; i < structs.length; i++) {
        if (structs[i].structureType === STRUCTURE_EXTENSION) return true;
    }
    const sites = (pos.lookFor && pos.lookFor(LOOK_CONSTRUCTION_SITES)) || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === STRUCTURE_EXTENSION) return true;
    }
    return false;
}

function classifySourceAccessTile(room, pos) {
    if (pos.checkForWall()) return false;
    if (pos.checkForImpassible()) return false;
    if (pos.checkForConstructionSites()) return false;
    if (pos.checkForAllStructure()) return false;
    return true;
}

function getExtensionDeficit(room) {
    if (!room.controller) return 0;
    if (room._extDeficitTick === Game.time) return room._extDeficit;
    const needed = CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][room.controller.level] || 0;
    const existing = room.extensions.length +
        room.constructionSites.filter(s => s.structureType === STRUCTURE_EXTENSION).length;
    const n = Math.max(0, needed - existing);
    room._extDeficit = n;
    room._extDeficitTick = Game.time;
    return n;
}

const EXTENSION_BATCH_MAX = 3;

function getExtensionBatchMax(room) {
    if (!room || !room.controller) return EXTENSION_BATCH_MAX;
    // RCL 2–4: site the whole remaining cap so drones do not idle on other
    // work between 3-site batches. Placement still mins against room budget.
    if (!room.storage && room.controller.level <= 4) {
        return Math.max(EXTENSION_BATCH_RUSH, getExtensionDeficit(room));
    }
    if (room.storage || room.controller.level > 5) return EXTENSION_BATCH_MAX;
    return getExtensionDeficit(room) > 5 ? EXTENSION_BATCH_RUSH : EXTENSION_BATCH_MAX;
}

function getExtensionPlacementLimit(room) {
    let budget = roomConstructionSiteBudget(room);
    // Leave one room slot for labs once they unlock — otherwise 5 extension
    // sites fill the shardX cap and placeLabs never gets a turn.
    if (budget > 0 && room.controller && room.controller.level >= 6 && room.storage) {
        const rclLab = (typeof CONTROLLER_STRUCTURES !== 'undefined'
            && CONTROLLER_STRUCTURES[STRUCTURE_LAB]
            && CONTROLLER_STRUCTURES[STRUCTURE_LAB][room.controller.level]) || 0;
        let plannedCap = rclLab;
        const plan = room.memory && room.memory.plan;
        if (plan && plan.anchors && plan.anchors.labCap != null) plannedCap = plan.anchors.labCap | 0;
        else if (room.memory && room.memory.labCap != null) plannedCap = room.memory.labCap | 0;
        const labCap = Math.min(rclLab, plannedCap > 0 ? plannedCap : rclLab);
        const builtLabs = room.labs ? room.labs.length : 0;
        let labSites = 0;
        const sites = room.constructionSites || [];
        for (let i = 0; i < sites.length; i++) {
            if (sites[i].structureType === STRUCTURE_LAB) labSites++;
        }
        if (builtLabs + labSites < labCap) budget = Math.max(0, budget - 1);
    }
    return Math.min(getExtensionDeficit(room), budget, getExtensionBatchMax(room));
}

function clearDynamicLayoutMemory(room) {
    clearDynamicExtensionPlanOnly(room);
    delete room.memory.dynamicSpecialPacked;
    delete room.memory.dynamicSpecialVersion;
    try {
        const plan = room.memory && room.memory.plan;
        if (plan && plan.layers && plan.layers.specials) {
            plan.layers.specials.packed = null;
        }
    } catch (e) { /* ignore */
    }
}

/** True for the extension color: diagonals from the hub, never hub cardinals. */
function isHubRelativeExtensionParity(hub, x, y) {
    if (!hub) return ((x + y) & 1) === 0;
    return (((x - hub.x) + (y - hub.y)) & 1) === 0;
}

function countOwnedOrSites(room, structureType) {
    let n = 0;
    for (const s of room.structures) {
        if (s.structureType === structureType) n++;
    }
    for (const s of room.constructionSites) {
        if (s.structureType === structureType) n++;
    }
    return n;
}

function specialsExcludedSet(hub, room) {
    const excluded = reservedHubTileKeys(hub);
    if (room && roomLayoutMode(room) === 'fastfill') {
        const footprint = fastfillInteriorKeys(hub.x, hub.y, fastfillRotationOf(room), fastfillVariantOf(room));
        footprint.forEach(key => excluded.add(key));
        return excluded;
    }
    for (const entry of coreTemplate) {
        if (entry.structureType === STRUCTURE_EXTENSION) continue;
        for (const {x, y} of entry.pos) excluded.add(`${hub.x + x},${hub.y + y}`);
    }
    return excluded;
}

function isUsableSpecialTile(room, x, y, hub, excluded) {
    if (x < 2 || x > 47 || y < 2 || y > 47) return false;
    if (excluded.has(`${x},${y}`)) return false;
    // Fastfill extras are not a checkerboard. Stamp specials that miss their
    // tile (wall at observer (2,2)) still need a hub-ring extra slot.
    if (roomLayoutMode(room) !== 'fastfill' && !isHubRelativeExtensionParity(hub, x, y)) return false;
    const pos = new RoomPosition(x, y, room.name);
    let terrainWall = false;
    try {
        const mask = Game.map.getRoomTerrain(room.name).get(x, y) | 0;
        const wallBit = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
        terrainWall = (mask & wallBit) !== 0;
    } catch (e) {
        terrainWall = !!(pos.checkForWall && pos.checkForWall());
    }
    if (terrainWall || (pos.checkForWall && pos.checkForWall())) return false;
    if (isWithinExitClearance(pos)) return false;
    if (isWithinAnchorClearance(room, pos)) return false;
    const structs = pos.lookFor(LOOK_STRUCTURES) || [];
    for (let i = 0; i < structs.length; i++) {
        const type = structs[i].structureType;
        if (type === STRUCTURE_ROAD || type === STRUCTURE_RAMPART) continue;
        if (type === STRUCTURE_EXTENSION || type === STRUCTURE_CONTAINER) continue;
        if (DYNAMIC_SPECIAL_SITE_TYPES.includes(type)) continue;
        return false;
    }
    return true;
}

function findExistingSpecialPos(room, structureType) {
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        if (structs[i].structureType === structureType) {
            return {x: structs[i].pos.x, y: structs[i].pos.y};
        }
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === structureType) {
            return {x: sites[i].pos.x, y: sites[i].pos.y};
        }
    }
    return null;
}

/**
 * Reserved Chebyshev ring around the hub for factory / power spawn / nuker /
 * observer. Hub-relative extension color only; hub collar and core stamps
 * are never candidates. Returns more tiles than types so a blocked slot
 * can fall through to the next ring tile.
 */
/**
 * Road tiles (planned + built) that give a special an access stand, or null
 * when the layout does not need the check (dynamic checkerboard rooms).
 * @param {Room} room
 * @returns {Set<string>|null}
 */
function specialAccessRoadKeys(room) {
    if (roomLayoutMode(room) !== 'fastfill') return null;
    const keys = new Set();
    const layer = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads;
    const packed = layer && layer.packed;
    if (packed) {
        for (let i = 0; i < packed.length; i++) {
            const n = packed[i] | 0;
            keys.add(`${n % 50},${(n / 50) | 0}`);
        }
    }
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        if (structs[i].structureType === STRUCTURE_ROAD) keys.add(`${structs[i].pos.x},${structs[i].pos.y}`);
    }
    return keys;
}

function touchesKey(keys, x, y) {
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if ((dx || dy) && keys.has(`${x + dx},${y + dy}`)) return true;
        }
    }
    return false;
}

function computeDynamicSpecialSlotTiles(room) {
    if (planBudgetTripped(room, 'specials')) return [];
    const hub = resolveHubXY(room);
    if (!hub || hub.x === undefined) return [];
    const excluded = specialsExcludedSet(hub, room);
    const candidates = [];
    const seen = new Set(excluded);
    seen.add(`${hub.x},${hub.y}`);
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) {
        terrain = null;
    }

    // A special needs a hauler/filler stand. The dynamic checkerboard leaves
    // diagonal lanes, but the fastfill pack does not, so in fastfill rooms a
    // slot must touch a planned or built road. Without a road plan yet, offer
    // nothing (specials are RCL7+; the road layer exists long before).
    const roadKeys = specialAccessRoadKeys(room);
    if (roadKeys && !roadKeys.size) return [];
    for (let r = 1; r <= 8 && candidates.length < 12; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                const x = hub.x + dx;
                const y = hub.y + dy;
                const key = `${x},${y}`;
                if (seen.has(key)) continue;
                seen.add(key);
                // Factory is the first ring tile. A wall here is the W3N5/W4N1
                // site; do not offer it even if a later filter is skipped.
                if (terrain && (terrain.get(x, y) & 1) !== 0) continue;
                if (roadKeys && roadKeys.has(key)) continue;
                if (roadKeys && !touchesKey(roadKeys, x, y)) continue;
                if (!isUsableSpecialTile(room, x, y, hub, excluded)) continue;
                candidates.push({x, y, range: r});
            }
        }
    }
    candidates.sort((a, b) => a.range - b.range || a.y - b.y || a.x - b.x);
    return candidates.map(c => ({x: c.x, y: c.y}));
}

function persistDynamicSpecialPacks(room, packed) {
    try {
        let plan = room.memory.plan;
        if (!plan || !plan.layers) {
            try {
                plan = require('planDoc').ensurePlan(room, {resync: false});
            } catch (e) { /* ignore */
            }
        }
        if (!plan || !plan.layers) return;
        if (!plan.layers.specials) {
            plan.layers.specials = {packed: null, rev: 0, access: null, extra: null};
        }
        plan.layers.specials.packed = packed && packed.length ? packed.slice() : [];
        plan.layers.specials.rev = EXTENSION_LAYOUT_VERSION;
        plan.meta = plan.meta || {};
        plan.meta.layoutVersions = plan.meta.layoutVersions || {};
        plan.meta.layoutVersions.specials = EXTENSION_LAYOUT_VERSION;
    } catch (e) { /* ignore */
    }
}

function dropHubSpecialTiles(room, tiles) {
    const hub = resolveHubXY(room);
    if (!hub || !tiles || !tiles.length) return tiles || [];
    const reserved = reservedHubTileKeys(hub);
    return tiles.filter(t => t && !reserved.has(`${t.x},${t.y}`));
}

function filterUsableSpecialTiles(room, tiles) {
    const hub = resolveHubXY(room);
    if (!hub || !tiles || !tiles.length) return [];
    const excluded = specialsExcludedSet(hub, room);
    return tiles.filter(t => isUsableSpecialTile(room, t.x, t.y, hub, excluded));
}

function getDynamicSpecialSlotTiles(room) {
    if (!wantsPlannedSpecials(room)) return [];
    const plan = room.memory.plan;
    const specials = plan && plan.layers && plan.layers.specials;
    if (specials && specials.packed && specials.packed.length
        && specials.rev === EXTENSION_LAYOUT_VERSION) {
        const tiles = filterUsableSpecialTiles(room, dropHubSpecialTiles(room, unpackPackedTiles(specials.packed)));
        if (tiles.length >= DYNAMIC_SPECIAL_STRUCTURES.length) return tiles;
    }
    if (room.memory.dynamicSpecialPacked && room.memory.dynamicSpecialVersion === EXTENSION_LAYOUT_VERSION) {
        const tiles = filterUsableSpecialTiles(room, dropHubSpecialTiles(room, unpackPackedTiles(room.memory.dynamicSpecialPacked)));
        if (tiles.length >= DYNAMIC_SPECIAL_STRUCTURES.length) return tiles;
    }
    const tiles = filterUsableSpecialTiles(room, dropHubSpecialTiles(room, computeDynamicSpecialSlotTiles(room)));
    if (tiles.length) persistDynamicSpecialPacks(room, packTiles(tiles));
    return tiles;
}

/**
 * Assign each special type to a reserved ring tile. Keep an already-built
 * special on its tile when that tile is valid; otherwise take the next
 * unused ring slot so a blocked power-spawn assignment cannot stall forever.
 */
function getDynamicSpecialAssignments(room) {
    if (!wantsPlannedSpecials(room)) return [];
    const hub = resolveHubXY(room);
    if (!hub) return [];
    const tiles = getDynamicSpecialSlotTiles(room);
    const excluded = specialsExcludedSet(hub, room);
    const reserved = reservedHubTileKeys(hub);
    const used = new Set();
    const assignments = [];

    for (let i = 0; i < DYNAMIC_SPECIAL_STRUCTURES.length; i++) {
        const def = DYNAMIC_SPECIAL_STRUCTURES[i];
        const existing = findExistingSpecialPos(room, def.structureType);
        if (existing) {
            const key = `${existing.x},${existing.y}`;
            if (!reserved.has(key) && !used.has(key)
                && isUsableSpecialTile(room, existing.x, existing.y, hub, excluded)) {
                used.add(key);
                assignments.push({
                    structureType: def.structureType,
                    minRcl: def.minRcl,
                    x: existing.x,
                    y: existing.y,
                });
                continue;
            }
        }
        let picked = null;
        for (let t = 0; t < tiles.length; t++) {
            const key = `${tiles[t].x},${tiles[t].y}`;
            if (used.has(key)) continue;
            if (!isUsableSpecialTile(room, tiles[t].x, tiles[t].y, hub, excluded)) continue;
            picked = tiles[t];
            break;
        }
        if (!picked) continue;
        used.add(`${picked.x},${picked.y}`);
        assignments.push({
            structureType: def.structureType,
            minRcl: def.minRcl,
            x: picked.x,
            y: picked.y,
        });
    }
    return assignments;
}

function getDynamicSpecialReservedKeys(room) {
    const keys = new Set();
    // Same mode rule as placement (dynamic and fastfill both plan specials),
    // so the extension fill cannot eat the special ring in fastfill rooms.
    if (!wantsPlannedSpecials(room)) return keys;
    // Always hold the ring so the RCL8 50→60 extension fill cannot eat
    // power-spawn / nuker / observer tiles. Placement may still refuse to
    // destroy an extension for a special while deficit is high.
    for (const a of getDynamicSpecialAssignments(room)) {
        keys.add(`${a.x},${a.y}`);
    }
    return keys;
}

function countPlaceableBunkerExtensionsAt(room, hubX, hubY) {
    const entry = bunkerTemplate.find(s => s.structureType === STRUCTURE_EXTENSION);
    if (!entry) return {placeable: 0, total: 0, blocked: []};
    const excluded = buildLayoutExcluded(room, {x: hubX, y: hubY});
    let placeable = 0;
    const blocked = [];
    // Terrain / clearance / existing structures only. Ranking candidates
    // must not depend on a per-candidate trunk flood; the 2-wide veto
    // lands in extensionTilesForBunker after the hub is committed.
    const scoreOpts = {skipRoadAvoid: true};
    for (const buildPos of entry.pos) {
        const pos = new RoomPosition(hubX + buildPos.x, hubY + buildPos.y, room.name);
        const reason = classifyExtensionTile(room, pos, excluded, scoreOpts);
        if (reason === 'ok') placeable++;
        else if (blocked.length < 8) blocked.push({x: pos.x, y: pos.y, reason});
    }
    return {placeable, total: entry.pos.length, blocked};
}

function countPlaceableBunkerExtensions(room) {
    const hub = resolveHubXY(room);
    if (!hub || hub.x === undefined) return {placeable: 0, total: 0, blocked: []};
    return countPlaceableBunkerExtensionsAt(room, hub.x, hub.y);
}

/**
 * Bunker extension list: stamp tiles that are still legal, then any other
 * buildable tile (plain or swamp) until 60. Reserved paths are skipped by
 * classifyExtensionTile, so the fill cannot close the last harvest or exit.
 */
function extensionTilesForBunker(room) {
    const hub = resolveHubXY(room);
    if (!hub) return [];
    const cacheKey = hub.x + ',' + hub.y;
    if (room._bunkerExtTilesTick === Game.time && room._bunkerExtHub === cacheKey && room._bunkerExtTiles) {
        return room._bunkerExtTiles;
    }
    const excluded = buildLayoutExcluded(room);
    const preferred = [];
    const entry = bunkerTemplate.find(s => s.structureType === STRUCTURE_EXTENSION);
    const stamp = (entry && entry.pos) || [];
    for (let i = 0; i < stamp.length; i++) {
        preferred.push({x: hub.x + stamp[i].x, y: hub.y + stamp[i].y});
    }
    const legal = [];
    for (let i = 0; i < preferred.length; i++) {
        const t = preferred[i];
        if (t.x < 2 || t.x > 47 || t.y < 2 || t.y > 47) continue;
        if (extensionRoadAvoid(room).has(t.x + ',' + t.y)) continue;
        const pos = new RoomPosition(t.x, t.y, room.name);
        if (classifyExtensionTile(room, pos, excluded) !== 'ok') continue;
        legal.push(t);
    }
    let extras = [];
    if (legal.length < DYNAMIC_EXTENSION_TARGET) {
        extras = walkableFillTiles(room, hub, excluded, false);
        // Cut short on CPU: do not cache a partial list for this tick.
        if (room._fillYieldTick === Game.time) return legal;
    }
    let reserved = reservedAccessKeys(room);
    try {
        const exits = require('planGeomRamparts').getExitOwnerCorridorKeys(room);
        if (exits && exits.size) {
            reserved = new Set(reserved);
            exits.forEach(function (k) { reserved.add(k); });
        }
    } catch (e) { /* optional */ }
    const tiles = planAccess.takeTiles(legal, extras, reserved, DYNAMIC_EXTENSION_TARGET);
    room._bunkerExtTiles = tiles;
    room._bunkerExtHub = cacheKey;
    room._bunkerExtTilesTick = Game.time;
    return tiles;
}

/**
 * Buildable tiles in walk order from the hub. `parity` keeps the dynamic
 * checkerboard; bunker fill uses every open tile. Swamp is included.
 */
/** Bring a short stamp up to 60. Fastfill uses the seal-safe pass only. */
function topUpExtensionTiles(room, tiles) {
    if (!room || !room.controller || room.controller.level < 2) return tiles || [];
    const filled = sealSafeBackfill(room, tiles);
    if (room && roomLayoutMode(room) === 'fastfill') {
        return keepFastfillKeyPaths(room, filled);
    }
    return filled;
}

function pruneExtrasEnclosingRoads(tiles, cluster, roadSet, storage, skipRoads, o) {
    if (!storage || !roadSet || !roadSet.size) return tiles;
    const extraSet = new Set();
    for (let i = 0; i < tiles.length; i++) {
        const k = tiles[i].x + ',' + tiles[i].y;
        if (!cluster.has(k)) extraSet.add(k);
    }
    const skip = skipRoads || new Set();
    const floodRoads = () => {
        const reached = new Set();
        const q = [];
        roadSet.forEach(function (k) {
            const comma = k.indexOf(',');
            const x = +k.slice(0, comma);
            const y = +k.slice(comma + 1);
            if (Math.max(Math.abs(x - storage.x), Math.abs(y - storage.y)) !== 1) return;
            if (reached.has(k)) return;
            reached.add(k);
            q.push(k);
        });
        let qi = 0;
        while (qi < q.length) {
            const k = q[qi++];
            const comma = k.indexOf(',');
            const x = +k.slice(0, comma);
            const y = +k.slice(comma + 1);
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const nk = (x + dx) + ',' + (y + dy);
                    if (!roadSet.has(nk) || reached.has(nk)) continue;
                    reached.add(nk);
                    q.push(nk);
                }
            }
        }
        return reached;
    };
    for (let guard = 0; guard < 8; guard++) {
        const reached = floodRoads();
        const drop = [];
        extraSet.forEach(function (k) {
            // Needs progress: a yield before this tick finishes a road would
            // restart the whole prune on every tick and never complete.
            fillBudgetTick(o, true);
            const comma = k.indexOf(',');
            const x = +k.slice(0, comma);
            const y = +k.slice(comma + 1);
            let encloses = false;
            for (let dy = -1; dy <= 1 && !encloses; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const nk = (x + dx) + ',' + (y + dy);
                    if (skip.has(nk)) continue;
                    if (roadSet.has(nk) && !reached.has(nk)) {
                        encloses = true;
                        break;
                    }
                }
            }
            if (encloses) drop.push(k);
        });
        if (!drop.length) break;
        for (let i = 0; i < drop.length; i++) extraSet.delete(drop[i]);
    }
    const out = [];
    for (let i = 0; i < tiles.length; i++) {
        const k = tiles[i].x + ',' + tiles[i].y;
        if (cluster.has(k) || extraSet.has(k)) out.push(tiles[i]);
    }
    return out;
}

function pruneEnclosedWalkables(extensions, hub, terrain, blockedBase, room) {
    if (!hub || !terrain || !extensions || !extensions.length) return extensions;
    if (room && planBudgetTripped(room, 'prune')) return extensions;
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const extSet = new Set();
    for (let i = 0; i < extensions.length; i++) {
        extSet.add(extensions[i].x + ',' + extensions[i].y);
    }
    const walkable = (x, y) => {
        if (x < 1 || x > 48 || y < 1 || y > 48) return false;
        if (terrain.get(x, y) === wall) return false;
        const k = x + ',' + y;
        if (extSet.has(k) || (blockedBase && blockedBase.has(k))) return false;
        return true;
    };
    const flood = () => {
        const seen = new Set();
        const q = [];
        const tryAdd = (x, y) => {
            if (!walkable(x, y)) return;
            const k = x + ',' + y;
            if (seen.has(k)) return;
            seen.add(k);
            q.push({x, y});
        };
        tryAdd(hub.x, hub.y);
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                tryAdd(hub.x + dx, hub.y + dy);
            }
        }
        let qi = 0;
        while (qi < q.length) {
            const t = q[qi++];
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    tryAdd(t.x + dx, t.y + dy);
                }
            }
        }
        return seen;
    };
    for (let guard = 0; guard < 8; guard++) {
        const reached = flood();
        const next = [];
        let dropped = 0;
        for (let i = 0; i < extensions.length; i++) {
            const t = extensions[i];
            const k = t.x + ',' + t.y;
            if (!extSet.has(k)) continue;
            let encloses = false;
            for (let dy = -1; dy <= 1 && !encloses; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const x = t.x + dx;
                    const y = t.y + dy;
                    if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                    if (terrain.get(x, y) === wall) continue;
                    const nk = x + ',' + y;
                    if (extSet.has(nk) || (blockedBase && blockedBase.has(nk))) continue;
                    if (!reached.has(nk)) {
                        let pocket = 1;
                        const seen = new Set([nk]);
                        const pq = [{x, y}];
                        let pi = 0;
                        while (pi < pq.length && pocket <= 6) {
                            const p = pq[pi++];
                            for (let ey = -1; ey <= 1; ey++) {
                                for (let ex = -1; ex <= 1; ex++) {
                                    if (!ex && !ey) continue;
                                    const px = p.x + ex;
                                    const py = p.y + ey;
                                    const pk = px + ',' + py;
                                    if (seen.has(pk) || reached.has(pk)) continue;
                                    if (!walkable(px, py)) continue;
                                    seen.add(pk);
                                    pocket++;
                                    pq.push({x: px, y: py});
                                }
                            }
                        }
                        if (pocket <= 6) {
                            encloses = true;
                            break;
                        }
                    }
                }
            }
            if (encloses) {
                extSet.delete(k);
                dropped++;
            } else {
                next.push(t);
            }
        }
        extensions = next;
        if (!dropped) break;
    }
    return extensions;
}

function plannedRoadKeysForFill(room, hub, geom) {
    const keys = new Set();
    try {
        extensionRoadAvoid(room).forEach(function (k) { keys.add(k); });
    } catch (e) { /* roads optional */ }
    if (geom && hub) {
        for (let i = 0; i < (geom.roads || []).length; i++) {
            const rx = hub.x + geom.roads[i].x;
            const ry = hub.y + geom.roads[i].y;
            if (rx < 1 || rx > 48 || ry < 1 || ry > 48) continue;
            keys.add(rx + ',' + ry);
        }
    }
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        if (structs[i].structureType === STRUCTURE_ROAD && structs[i].pos) {
            keys.add(structs[i].pos.x + ',' + structs[i].pos.y);
        }
    }
    return keys;
}

function roadHopMap(roadSet, storage) {
    const dist = new Map();
    if (!storage || !roadSet || !roadSet.size) return dist;
    const q = [];
    roadSet.forEach(function (k) {
        const comma = k.indexOf(',');
        const x = +k.slice(0, comma);
        const y = +k.slice(comma + 1);
        if (Math.max(Math.abs(x - storage.x), Math.abs(y - storage.y)) !== 1) return;
        if (dist.has(k)) return;
        dist.set(k, 0);
        q.push(k);
    });
    if (!q.length) {
        roadSet.forEach(function (k) {
            const comma = k.indexOf(',');
            const x = +k.slice(0, comma);
            const y = +k.slice(comma + 1);
            if (Math.max(Math.abs(x - storage.x), Math.abs(y - storage.y)) > 2) return;
            if (dist.has(k)) return;
            dist.set(k, 0);
            q.push(k);
        });
    }
    let qi = 0;
    while (qi < q.length) {
        const k = q[qi++];
        const d = dist.get(k);
        const comma = k.indexOf(',');
        const x = +k.slice(0, comma);
        const y = +k.slice(comma + 1);
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nk = (x + dx) + ',' + (y + dy);
                if (!roadSet.has(nk) || dist.has(nk)) continue;
                dist.set(nk, d + 1);
                q.push(nk);
            }
        }
    }
    return dist;
}

function extraTouchesHopRoad(x, y, hopDist, maxHops) {
    let best = Infinity;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const d = hopDist.get((x + dx) + ',' + (y + dy));
            if (d != null && d < best) best = d;
        }
    }
    return best <= maxHops;
}

/**
 * Fill short plans to 60 from any road-adjacent tile on the storage net.
 * Stamp-only extras, a Chebyshev-14 ring, a 24-candidate backfill, and a
 * hop-map that treated extras as walls were why rooms stopped at 56–59
 * with open road shoulders still empty. Spur roads extend the net when
 * the current roads are packed.
 */
/**
 * Budget-aware wrapper. When the tick CPU budget trips mid-scan it returns the
 * input tiles untouched and sets room._fillYieldTick; the scan checkpoint is
 * kept so the next tick resumes at the same road.
 */
function fillRoadAdjacentExtras(room, tiles, opts) {
    return fillRoadAdjacentExtrasResult(room, tiles, opts).tiles;
}

/**
 * Same as fillRoadAdjacentExtras but always returns {tiles, added, shortfall}.
 * Internal callers use this shape; the exported wrapper returns the tile array.
 */
function fillRoadAdjacentExtrasResult(room, tiles, opts) {
    const budget = (room._roadFillBudgetTick === Game.time && room._roadFillBudget)
        || (room._roadFillBudget = {n: 0, tick: Game.time});
    room._roadFillBudgetTick = Game.time;
    const o = Object.assign({}, opts || {}, {_budget: budget});
    try {
        return {tiles: fillRoadAdjacentExtrasCore(room, tiles, o), added: [], shortfall: null};
    } catch (e) {
        if (e !== FILL_YIELD) throw e;
        room._fillYieldTick = Game.time;
        room._fillYieldHardTick = Game.time;
        noteYield(room, 'roadFill');
        return {tiles: tiles || [], added: [], shortfall: null};
    }
}

function fillRoadAdjacentExtrasCore(room, tiles, opts) {
    const o = opts || {};
    if (room && room._fillYieldHardTick === Game.time) return tiles || [];
    const hub = o.hub || resolveHubXY(room);
    if (!hub || !tiles) return tiles || [];
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) {
        return tiles;
    }
    const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
    const cluster = o.cluster || new Set();
    const emptyPath = o.emptyPath || new Set();
    const harvest = o.harvest || new Set();
    const skipRoads = o.skipRoads || new Set();
    const blocked = o.blocked || new Set();
    const occupied = new Set();
    const haveSet = new Set();
    const geom = o.geom || (roomLayoutMode(room) === 'fastfill' ? geomForRoom(room) : null);
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        const t = s.structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_CONTAINER
            || t === STRUCTURE_EXTENSION) continue;
        occupied.add(s.pos.x + ',' + s.pos.y);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos) continue;
        const t = s.structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_CONTAINER
            || t === STRUCTURE_EXTENSION) continue;
        occupied.add(s.pos.x + ',' + s.pos.y);
    }
    if (geom && hub) {
        const markOff = (list) => {
            if (!list) return;
            for (let i = 0; i < list.length; i++) {
                const p = list[i];
                if (!p || p.x == null) continue;
                occupied.add((hub.x + p.x) + ',' + (hub.y + p.y));
            }
        };
        markOff(geom.core);
        markOff(geom.specials);
        markOff(geom.towers);
        markOff(geom.labs);
        markOff(geom.buffers);
        markOff(geom.seats);
        markOff(geom.squareLinks);
        const required = geom.required || [];
        for (let i = 0; i < required.length; i++) {
            const p = required[i];
            if (!p || p.x == null) continue;
            const kind = p.kind || p.structureType;
            if (!kind || kind === 'ext' || kind === 'extension' || kind === 'road'
                || kind === 'seat' || kind === 'hub') continue;
            occupied.add((hub.x + p.x) + ',' + (hub.y + p.y));
        }
    }
    try {
        getDynamicSpecialReservedKeys(room).forEach(function (k) { occupied.add(k); });
    } catch (e) { /* optional */ }
    try {
        if (room.memory && room.memory.dynamicLayout) {
            labStampKeys(room).forEach(function (k) { occupied.add(k); });
            labCollarKeys(room).forEach(function (k) { occupied.add(k); });
            spareLinkKeys(room).forEach(function (k) { occupied.add(k); });
        }
    } catch (e) { /* optional */ }
    occupied.forEach(function (k) { blocked.add(k); });
    const cleaned = [];
    for (let i = 0; i < tiles.length; i++) {
        const k = tiles[i].x + ',' + tiles[i].y;
        if (occupied.has(k)) continue;
        cleaned.push(tiles[i]);
        haveSet.add(k);
    }
    tiles = cleaned;
    if (tiles.length >= DYNAMIC_EXTENSION_TARGET) return tiles;
    let sx = hub.x + 1;
    let sy = hub.y;
    let tx = hub.x - 1;
    let ty = hub.y;
    if (geom) {
        for (let i = 0; i < (geom.core || []).length; i++) {
            const c = geom.core[i];
            if (c.structureType === STRUCTURE_STORAGE) {
                sx = hub.x + c.x;
                sy = hub.y + c.y;
            }
            if (c.structureType === STRUCTURE_TERMINAL) {
                tx = hub.x + c.x;
                ty = hub.y + c.y;
            }
        }
    }
    const storage = {x: sx, y: sy};
    const interior = o.interior !== undefined ? o.interior : sealInteriorKeySet(room);
    if (room._fillYieldTick === Game.time) return tiles;
    const exitDist = ensureTerrainExitDist(terrain);
    const fastfill = roomLayoutMode(room) === 'fastfill';
    const parity = o.parity != null ? o.parity : !fastfill;
    const baseRoads = o.roadSet || plannedRoadKeysForFill(room, hub, geom);
    const roadSet = new Set(baseRoads);
    const hopCap = o.hopCap != null ? o.hopCap : FASTFILL_HAULER_WALK_MAX;
    // Hop follows geom + live roads, not harvest/avoid tiles that are not
    // on the built storage net. Those inflated hops past 12 (W4N8).
    const hopRoads = new Set();
    if (geom && hub) {
        for (let i = 0; i < (geom.roads || []).length; i++) {
            const rx = hub.x + geom.roads[i].x;
            const ry = hub.y + geom.roads[i].y;
            if (rx < 1 || rx > 48 || ry < 1 || ry > 48) continue;
            hopRoads.add(rx + ',' + ry);
        }
    }
    for (let i = 0; i < structs.length; i++) {
        if (structs[i].structureType === STRUCTURE_ROAD && structs[i].pos) {
            hopRoads.add(structs[i].pos.x + ',' + structs[i].pos.y);
        }
    }
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === STRUCTURE_ROAD && sites[i].pos) {
            hopRoads.add(sites[i].pos.x + ',' + sites[i].pos.y);
        }
    }
    if (!hopRoads.size) {
        baseRoads.forEach(function (k) { hopRoads.add(k); });
    }
    let hopDist = roadHopMap(hopRoads, storage);
    const refreshHop = () => { hopDist = roadHopMap(hopRoads, storage); };
    const reservedWalk = o.reserved !== undefined ? o.reserved : reservedAccessKeys(room);

    const extraLegal = (x, y, ignoreHop, ignoreParity, ignoreInterior) => {
        fillBudgetTick(o);
        if (x < 2 || x > 47 || y < 2 || y > 47) return false;
        const k = x + ',' + y;
        if (haveSet.has(k) || cluster.has(k) || blocked.has(k)) return false;
        if (emptyPath.has(k) || harvest.has(k) || roadSet.has(k)) return false;
        if (reservedWalk && reservedWalk.has(k)) return false;
        if (!parity && pinchesExitCorridor(terrain, x, y, wall)) return false;
        if (!ignoreInterior && interior && interior.size && !interior.has(k)) return false;
        if (terrain.get(x, y) === wall) return false;
        if (!tileStandoffOk(x, y, 'extension', exitDist)) return false;
        if (Math.max(Math.abs(x - sx), Math.abs(y - sy)) <= 1) return false;
        if (Math.max(Math.abs(x - tx), Math.abs(y - ty)) <= 1) return false;
        if (parity && !ignoreParity && hub && !isHubRelativeExtensionParity(hub, x, y)) return false;
        if (skipRoads.size) {
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    if (skipRoads.has((x + dx) + ',' + (y + dy))) {
                        // Hub-collar packing boxed storage roads. Still allow
                        // the tile when another through-road also touches it.
                    }
                }
            }
        }
        let nearRoad = false;
        let nearSkipOnly = true;
        for (let dy = -1; dy <= 1 && !nearRoad; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const rk = (x + dx) + ',' + (y + dy);
                if (!roadSet.has(rk)) continue;
                nearRoad = true;
                if (!skipRoads.has(rk)) nearSkipOnly = false;
            }
        }
        if (!nearRoad) return false;
        if (skipRoads.size && nearSkipOnly) return false;
        if (!ignoreHop && hopDist.size && !extraTouchesHopRoad(x, y, hopDist, hopCap)) return false;
        if (parity) {
            const walk = exitDist && exitDist.length ? (exitDist[y * 50 + x] || 0)
                : Math.min(x, y, 49 - x, 49 - y);
            if (walk <= EXTENSION_EXIT_CLEARANCE) return false;
            if (tileIsWrapAround(room, {x, y})) return false;
        }
        return true;
    };

    // Budget checks are suspended while one road is processed, so a yield
    // only happens between roads and every tick completes at least one.
    const takeAround = (rx, ry, cap) => {
        const b = o._budget;
        if (b) b.hold = (b.hold || 0) + 1;
        try {
            return takeAroundTiles(rx, ry, cap);
        } finally {
            if (b) b.hold--;
        }
    };

    const takeAroundTiles = (rx, ry, cap) => {
        if (skipRoads.has(rx + ',' + ry)) return 0;
        const around = [];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const x = rx + dx;
                const y = ry + dy;
                fillBudgetTick(o, true);
                if (!extraLegal(x, y)) continue;
                around.push({
                    x, y, diag: !!(dx && dy),
                    d: Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)),
                });
            }
        }
        around.sort((a, b) => (a.diag - b.diag) || a.d - b.d || a.y - b.y || a.x - b.x);
        let n = 0;
        const limit = cap || 6;
        for (let i = 0; i < around.length && n < limit && tiles.length < DYNAMIC_EXTENSION_TARGET; i++) {
            const t = around[i];
            if (!extraLegal(t.x, t.y)) continue;
            const k = t.x + ',' + t.y;
            haveSet.add(k);
            blocked.add(k);
            tiles.push({x: t.x, y: t.y});
            n++;
        }
        return n;
    };

    // Checkpointed scan: a yield inside the scan saves (next road, tiles, sets).
    // A later tick with identical inputs restores that state and continues from
    // the same road, so the final layout matches an unbudgeted run.
    const scanRoads = (sig, from) => {
        const list = roadScanList(room, hub, roadSet, skipRoads);
        let i = from || 0;
        try {
            // Finish a road, advance the index, then check the budget. A yield
            // therefore always leaves the checkpoint one road further along.
            while (i < list.length && tiles.length < DYNAMIC_EXTENSION_TARGET) {
                takeAround(list[i].x, list[i].y, 6);
                i++;
                if (o._budget) o._budget.done = (o._budget.done || 0) + 1;
                fillBudgetTick(o);
            }
        } catch (e) {
            if (e === FILL_YIELD && sig) saveFillScan(room, sig, i, tiles, haveSet, blocked);
            throw e;
        }
        if (sig) saveFillScan(room, sig, i, tiles, haveSet, blocked);
    };

    const scanSig = fillScanSignature(hub, tiles, roadSet, blocked, skipRoads);
    let scanFrom = 0;
    const resume = room._fillResume;
    // A checkpoint is only honored for a short window so an abandoned scan
    // cannot pin the room to stale state.
    if (resume && resume.sig === scanSig
        && (resume.tick == null || (Game.time - resume.tick >= 0 && Game.time - resume.tick < 50))) {
        tiles.length = 0;
        for (let i = 0; i < resume.tiles.length; i++) tiles.push(resume.tiles[i]);
        for (let i = 0; i < resume.haveSet.length; i++) haveSet.add(resume.haveSet[i]);
        for (let i = 0; i < resume.blocked.length; i++) blocked.add(resume.blocked[i]);
        scanFrom = resume.next;
    }
    scanRoads(scanSig, scanFrom);

    const CARD = [[0, -1], [0, 1], [-1, 0], [1, 0]];
    let spurGuard = 0;
    while (tiles.length < DYNAMIC_EXTENSION_TARGET && o.allowSpurs !== false && spurGuard++ < 24) {
        fillBudgetTick(o);
        let placed = 0;
        let addedRoad = 0;
        const current = [];
        roadSet.forEach(function (k) {
            if (skipRoads.has(k)) return;
            const comma = k.indexOf(',');
            current.push({x: +k.slice(0, comma), y: +k.slice(comma + 1), d: hopDist.get(k)});
        });
        current.sort((a, b) => (a.d == null ? 99 : a.d) - (b.d == null ? 99 : b.d)
            || a.y - b.y || a.x - b.x);
        for (let i = 0; i < current.length && tiles.length < DYNAMIC_EXTENSION_TARGET; i++) {
            fillBudgetTick(o, true);
            const r = current[i];
            const rd = hopDist.has(r.x + ',' + r.y) ? hopDist.get(r.x + ',' + r.y) : 0;
            if (rd >= hopCap) continue;
            for (let c = 0; c < 4 && tiles.length < DYNAMIC_EXTENSION_TARGET; c++) {
                const sx2 = r.x + CARD[c][0];
                const sy2 = r.y + CARD[c][1];
                const sk = sx2 + ',' + sy2;
                if (sx2 < 2 || sx2 > 47 || sy2 < 2 || sy2 > 47) continue;
                if (blocked.has(sk) || haveSet.has(sk) || emptyPath.has(sk) || harvest.has(sk)) continue;
                if (roadSet.has(sk) || terrain.get(sx2, sy2) === wall) continue;
                if (interior && interior.size && !interior.has(sk)) continue;
                if (!tileStandoffOk(sx2, sy2, 'road', exitDist)) continue;
                roadSet.add(sk);
                addedRoad++;
                placed += takeAround(sx2, sy2, 4);
            }
        }
        if (!placed && !addedRoad) break;
        refreshHop();
        if (!placed) scanRoads();
    }

    if (tiles.length < DYNAMIC_EXTENSION_TARGET && !parity && o.allowLastPass !== false) {
        // Last pass still requires hop 12 and the seal. Ignoring those packed
        // extras past the hauler walk or outside the ring.
        for (let y = 2; y <= 47 && tiles.length < DYNAMIC_EXTENSION_TARGET; y++) {
            fillBudgetTick(o);
            for (let x = 2; x <= 47 && tiles.length < DYNAMIC_EXTENSION_TARGET; x++) {
                fillBudgetTick(o, true);
                if (!extraLegal(x, y, false, true, false)) continue;
                const k = x + ',' + y;
                haveSet.add(k);
                blocked.add(k);
                tiles.push({x, y});
            }
        }
    }
    if (tiles.length < DYNAMIC_EXTENSION_TARGET && o.allowClassified !== false) {
        // Classified fill still has to sit on a hop-12 storage-net road
        // inside the seal. Skipping hop here placed extras at 14–16.
        const excluded = o.excluded || buildLayoutExcluded(room);
        const takeClassified = (x, y) => {
            fillBudgetTick(o);
            const k = x + ',' + y;
            if (haveSet.has(k) || cluster.has(k) || blocked.has(k) || roadSet.has(k)) return false;
            if (emptyPath.has(k) || harvest.has(k)) return false;
            if (reservedWalk && reservedWalk.has(k)) return false;
            if (x < 2 || x > 47 || y < 2 || y > 47) return false;
            if (!parity && pinchesExitCorridor(terrain, x, y, wall)) return false;
            if (interior && interior.size && !interior.has(k)) return false;
            if (terrain.get(x, y) === wall) return false;
            if (hopDist.size && !extraTouchesHopRoad(x, y, hopDist, hopCap)) return false;
            try {
                const classOpts = parity ? {exitClearance: EXTENSION_EXIT_CLEARANCE_MIN} : undefined;
                if (classifyExtensionTile(room, new RoomPosition(x, y, room.name), excluded, classOpts) !== 'ok') {
                    return false;
                }
            } catch (e) {
                return false;
            }
            haveSet.add(k);
            blocked.add(k);
            tiles.push({x, y});
            return true;
        };
        const list = [];
        roadSet.forEach(function (k) {
            const comma = k.indexOf(',');
            list.push({x: +k.slice(0, comma), y: +k.slice(comma + 1)});
        });
        for (let i = 0; i < list.length && tiles.length < DYNAMIC_EXTENSION_TARGET; i++) {
            fillBudgetTick(o, true);
            const r = list[i];
            for (let dy = -1; dy <= 1; dy++) {
                fillBudgetTick(o);
                for (let dx = -1; dx <= 1; dx++) {
                    fillBudgetTick(o);
                    if (!dx && !dy) continue;
                    if (tiles.length >= DYNAMIC_EXTENSION_TARGET) break;
                    takeClassified(r.x + dx, r.y + dy);
                }
            }
        }
    }

    // Fastfill cluster tiles are filled stands. Drop only unfilled extras
    // whose storage-net road hop is past 12. Dynamic has no cluster, so a
    // prune here would wipe the blob.
    if (hopDist.size && cluster.size) {
        const keptHop = [];
        haveSet.clear();
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            const k = t.x + ',' + t.y;
            if (cluster.has(k) || extraTouchesHopRoad(t.x, t.y, hopDist, hopCap)) {
                keptHop.push(t);
                haveSet.add(k);
            }
        }
        if (keptHop.length !== tiles.length) {
            tiles.length = 0;
            for (let i = 0; i < keptHop.length; i++) tiles.push(keptHop[i]);
        }
    }

    const pruned = pruneExtrasEnclosingRoads(tiles, cluster, roadSet, storage, skipRoads, o);
    if (pruned.length !== tiles.length && pruned.length >= DYNAMIC_EXTENSION_TARGET) {
        tiles.length = 0;
        haveSet.clear();
        for (let i = 0; i < pruned.length; i++) {
            tiles.push(pruned[i]);
            haveSet.add(pruned[i].x + ',' + pruned[i].y);
        }
        refreshHop();
        scanRoads();
    }
    return tiles;
}

function isTwoWideCorridorTile(terrain, x, y, wall) {
    if (!terrain || typeof terrain.get !== 'function') return false;
    const walk = (tx, ty) => {
        if (tx < 0 || ty < 0 || tx > 49 || ty > 49) return false;
        return terrain.get(tx, ty) !== wall;
    };
    if (!walk(x, y)) return false;
    let col = 0;
    let row = 0;
    for (let i = -1; i <= 1; i++) {
        if (walk(x + i, y)) col++;
        if (walk(x, y + i)) row++;
    }
    return col === 2 || row === 2;
}

function pinchesExitCorridor(terrain, x, y, wall) {
    if (!terrain || typeof terrain.get !== 'function') return false;
    const walk = (tx, ty) => {
        if (tx < 0 || ty < 0 || tx > 49 || ty > 49) return false;
        return terrain.get(tx, ty) !== wall;
    };
    const pairAt = (ax, ay, horiz) => {
        for (let d = -1; d <= 0; d++) {
            const a = horiz ? ax + d : ax;
            const b = horiz ? ay : ay + d;
            const a2 = horiz ? a + 1 : a;
            const b2 = horiz ? b : b + 1;
            const left = horiz ? walk(a - 1, b) : walk(a, b - 1);
            const right = horiz ? walk(a + 2, b) : walk(a, b + 2);
            if (walk(a, b) && walk(a2, b2) && !left && !right) return horiz ? a : b;
        }
        return -1;
    };
    const runsToEdge = (a, horiz, dir) => {
        if (horiz) {
            const y0 = y + dir;
            const yEdge = dir < 0 ? 1 : 48;
            for (let ty = y0; dir < 0 ? ty >= yEdge : ty <= yEdge; ty += dir) {
                if (!walk(a, ty) || !walk(a + 1, ty)) return false;
            }
            return true;
        }
        const x0 = x + dir;
        const xEdge = dir < 0 ? 1 : 48;
        for (let tx = x0; dir < 0 ? tx >= xEdge : tx <= xEdge; tx += dir) {
            if (!walk(tx, a) || !walk(tx, a + 1)) return false;
        }
        return true;
    };
    if (y <= 16) {
        const a = pairAt(x, y - 1, true);
        if (a >= 0 && runsToEdge(a, true, -1) && (x === a || x === a + 1)) return true;
    }
    if (y >= 33) {
        const a = pairAt(x, y + 1, true);
        if (a >= 0 && runsToEdge(a, true, 1) && (x === a || x === a + 1)) return true;
    }
    if (x <= 16) {
        const a = pairAt(x - 1, y, false);
        if (a >= 0 && runsToEdge(a, false, -1) && (y === a || y === a + 1)) return true;
    }
    if (x >= 33) {
        const a = pairAt(x + 1, y, false);
        if (a >= 0 && runsToEdge(a, false, 1) && (y === a || y === a + 1)) return true;
    }
    return false;
}

function harvestKeysForFill(room, hub) {
    const harvest = new Set();
    const markAdj = (pos, range) => {
        if (!pos || pos.x == null) return;
        const r = range || 1;
        for (let dy = -r; dy <= r; dy++) {
            for (let dx = -r; dx <= r; dx++) {
                harvest.add((pos.x + dx) + ',' + (pos.y + dy));
            }
        }
    };
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && (sources[i].pos || sources[i]);
        if (s) markAdj(s, 1);
    }
    if (room.mineral && room.mineral.pos) markAdj(room.mineral.pos, 1);
    if (room.controller && room.controller.pos) markAdj(room.controller.pos, 3);
    if (hub) harvest.add(hub.x + ',' + hub.y);
    return harvest;
}

/**
 * Dynamic extras can sit one tile off the reserved chain and grow a source
 * walk past slack 12. Relocate only when keyPathsStayOpen actually fails so
 * rooms that already pass keep their packed tiles.
 */
function keepDynamicKeyPaths(room, tiles) {
    if (!tiles || !tiles.length) return tiles || [];
    let mode = '';
    try {
        mode = roomLayoutMode(room);
    } catch (e) {
        return tiles;
    }
    if (mode === 'fastfill') return tiles;
    const hub = resolveHubXY(room);
    if (!hub) return tiles;
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) {
        return tiles;
    }
    if (!terrain) return tiles;
    let sig = tiles.length + ':';
    for (let i = 0; i < tiles.length; i++) sig += tiles[i].x + ',' + tiles[i].y + ';';
    if (room._dynKeepKey === sig && room._dynKeepTick === Game.time && room._dynKeepResult) {
        return room._dynKeepResult;
    }
    const spec = roomAccessSpec(room);
    spec.core = [{x: hub.x, y: hub.y}];
    const obstaclesOf = (list) => {
        const keys = new Set();
        const tpl = stampForAccessReserve(room);
        planAccess.obstacleKeys(terrain, hub, tpl).forEach(function (k) { keys.add(k); });
        const live = room.structures || [];
        for (let i = 0; i < live.length; i++) {
            const s = live[i];
            if (!s || !s.pos) continue;
            const t = s.structureType;
            if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_CONTAINER
                || t === STRUCTURE_EXTENSION) continue;
            keys.add(s.pos.x + ',' + s.pos.y);
        }
        for (let i = 0; i < list.length; i++) keys.add(list[i].x + ',' + list[i].y);
        return keys;
    };
    const score = (list) => planAccess.keyPathsStayOpen(terrain, hub, obstaclesOf(list), spec, FASTFILL_KEY_PATH_SLACK);
    let info = score(tiles);
    if (info.ok) {
        room._dynKeepKey = sig;
        room._dynKeepTick = Game.time;
        room._dynKeepResult = tiles;
        return tiles;
    }
    const harvest = harvestKeysForFill(room, hub);
    const cluster = new Set();
    const widenPath = (set) => {
        const out = new Set(set);
        set.forEach(function (k) {
            const comma = k.indexOf(',');
            const x = +k.slice(0, comma);
            const y = +k.slice(comma + 1);
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) out.add((x + dx) + ',' + (y + dy));
            }
        });
        return out;
    };
    let next = tiles;
    for (let guard = 0; !info.ok && next.length && guard < 3; guard++) {
        const onPath = widenPath(info.plannedPath || info.emptyPath || new Set());
        const relocated = [];
        for (let i = 0; i < next.length; i++) {
            const t = next[i];
            if (!onPath.has(t.x + ',' + t.y)) relocated.push(t);
        }
        if (relocated.length === next.length) break;
        const blocked2 = obstaclesOf([]);
        for (let i = 0; i < relocated.length; i++) blocked2.add(relocated[i].x + ',' + relocated[i].y);
        const filled = fillRoadAdjacentExtrasResult(room, relocated, {
            hub, cluster, emptyPath: onPath, harvest, blocked: blocked2, parity: true,
        });
        if (filled.tiles.length < DYNAMIC_EXTENSION_FLOOR) break;
        next = filled.tiles;
        info = score(next);
    }
    room._dynKeepKey = next.length + ':';
    for (let i = 0; i < next.length; i++) room._dynKeepKey += next[i].x + ',' + next[i].y + ';';
    room._dynKeepTick = Game.time;
    room._dynKeepResult = next;
    return next;
}

/** Displace special slots, then fill remaining extras on the storage road net. */
function applyRoadAdjacentFill(room, extensions, hub, extraBlocked) {
    const specialKeys = getDynamicSpecialReservedKeys(room);
    if (specialKeys.size) {
        extensions = extensions.filter(function (t) {
            return !specialKeys.has(t.x + ',' + t.y);
        });
    }
    if (extensions.length >= DYNAMIC_EXTENSION_TARGET) {
        return keepDynamicKeyPaths(room, extensions);
    }
    const blockedFill = extraBlocked ? new Set(extraBlocked) : new Set();
    for (let i = 0; i < extensions.length; i++) {
        blockedFill.add(extensions[i].x + ',' + extensions[i].y);
    }
    specialKeys.forEach(function (k) { blockedFill.add(k); });
    const filled = fillRoadAdjacentExtrasResult(room, extensions, {
        hub,
        cluster: new Set(),
        harvest: harvestKeysForFill(room, hub),
        blocked: blockedFill,
        parity: true,
    });
    return keepDynamicKeyPaths(room, filled.tiles);
}

/**
 * Keep filled cluster tiles. Move unfilled extras off empty-room key paths
 * onto other walkable tiles within the hauler hop cap, instead of only
 * dropping them. Cluster tiles stay even when they already grow a path;
 * hub pick is what rejects a stamp that walls an exit.
 */
function keepFastfillKeyPaths(room, filled) {
    const have = (filled && filled.tiles) || [];
    const hub = resolveHubXY(room);
    if (!hub) return filled;
    let sig = have.length + ':';
    for (let i = 0; i < have.length; i++) sig += have[i].x + ',' + have[i].y + ';';
    let occ = '';
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        const t = s.structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_CONTAINER
            || t === STRUCTURE_EXTENSION) continue;
        occ += s.pos.x + ',' + s.pos.y + (t ? t[0] : '');
    }
    if (room._ffKeepOcc === occ && room._ffKeepKey === sig && room._ffKeepResult) {
        return room._ffKeepResult;
    }
    const geom = geomForRoom(room);
    const cluster = new Set();
    for (let i = 0; i < geom.cluster.length; i++) {
        cluster.add((hub.x + geom.cluster[i].x) + ',' + (hub.y + geom.cluster[i].y));
    }
    let terrain = null;
    try {
        terrain = Game.map.getRoomTerrain(room.name);
    } catch (e) {
        terrain = null;
    }
    const spec = roomAccessSpec(room);
    spec.core = [];
    const coreTiles = geom.core || [];
    for (let i = 0; i < coreTiles.length; i++) {
        const c = coreTiles[i];
        if (c.structureType === STRUCTURE_STORAGE || c.structureType === STRUCTURE_SPAWN) {
            spec.core.push({x: hub.x + c.x, y: hub.y + c.y});
        }
    }
    const slack = FASTFILL_KEY_PATH_SLACK;
    const obstaclesOf = (tiles) => {
        const keys = new Set();
        const tpl = stampForAccessReserve(room);
        planAccess.obstacleKeys(terrain, hub, tpl).forEach(function (k) { keys.add(k); });
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            if (cluster.has(t.x + ',' + t.y)) continue;
            keys.add(t.x + ',' + t.y);
        }
        return keys;
    };
    const score = (tiles) => {
        if (!terrain) return {ok: true, emptyPath: new Set()};
        return planAccess.keyPathsStayOpen(terrain, hub, obstaclesOf(tiles), spec, slack);
    };
    const clusterTiles = [];
    const extras = [];
    for (let i = 0; i < have.length; i++) {
        if (cluster.has(have[i].x + ',' + have[i].y)) clusterTiles.push(have[i]);
        else extras.push(have[i]);
    }
    // Do not drop extras that sit on the empty-room shortest path. Slack 12
    // still passes for many of those shoulders; blocking them is why rooms
    // stopped at 59 with open road-adjacent tiles left. Relocate only if
    // keyPathsStayOpen actually fails after the fill.
    let tiles = clusterTiles.concat(extras);

    const harvest = new Set();
    const markAdj = (pos, range) => {
        if (!pos || pos.x == null) return;
        const r = range || 1;
        for (let dy = -r; dy <= r; dy++) {
            for (let dx = -r; dx <= r; dx++) {
                harvest.add((pos.x + dx) + ',' + (pos.y + dy));
            }
        }
    };
    const sources = spec.sources || [];
    for (let i = 0; i < sources.length; i++) markAdj(sources[i], 1);
    const mins = spec.minerals || [];
    for (let i = 0; i < mins.length; i++) markAdj(mins[i], 1);
    if (spec.controller) markAdj(spec.controller, 3);
    harvest.add(hub.x + ',' + hub.y);
    for (let i = 0; i < geom.seats.length; i++) {
        harvest.add((hub.x + geom.seats[i].x) + ',' + (hub.y + geom.seats[i].y));
    }
    const hubRoad = new Set();
    if (terrain) {
        const wall = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
        for (let i = 0; i < geom.roads.length; i++) {
            if (geom.roads[i].group !== 'hub') continue;
            const rx = hub.x + geom.roads[i].x;
            const ry = hub.y + geom.roads[i].y;
            if (rx < 1 || rx > 48 || ry < 1 || ry > 48) continue;
            if (terrain.get(rx, ry) === wall) continue;
            hubRoad.add(rx + ',' + ry);
        }
    }
    const blocked = obstaclesOf(clusterTiles);
    for (let i = 0; i < tiles.length; i++) blocked.add(tiles[i].x + ',' + tiles[i].y);
    tiles = fillRoadAdjacentExtrasResult(room, tiles, {
        hub, geom, cluster, harvest, blocked, skipRoads: hubRoad, parity: false,
    }).tiles;
    if (room._fillYieldTick === Game.time) {
        return {tiles, added: [], shortfall: {have: tiles.length, want: DYNAMIC_EXTENSION_TARGET}};
    }
    if (terrain) {
        const wallMask = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;
        const kept = [];
        for (let i = 0; i < tiles.length; i++) {
            if (pinchesExitCorridor(terrain, tiles[i].x, tiles[i].y, wallMask)) continue;
            kept.push(tiles[i]);
        }
        if (kept.length !== tiles.length) {
            const blocked3 = obstaclesOf(clusterTiles);
            for (let i = 0; i < kept.length; i++) blocked3.add(kept[i].x + ',' + kept[i].y);
            tiles = fillRoadAdjacentExtrasResult(room, kept, {
                hub, geom, cluster, harvest, blocked: blocked3, skipRoads: hubRoad, parity: false,
                allowClassified: false,
                allowLastPass: false,
            }).tiles;
            if (room._fillYieldTick === Game.time) {
                return {tiles, added: [], shortfall: {have: tiles.length, want: DYNAMIC_EXTENSION_TARGET}};
            }
        }
    }

    let info = score(tiles);
    const widenPath = (set) => {
        const out = new Set(set);
        set.forEach(function (k) {
            const comma = k.indexOf(',');
            const x = +k.slice(0, comma);
            const y = +k.slice(comma + 1);
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) out.add((x + dx) + ',' + (y + dy));
            }
        });
        return out;
    };
    for (let guard = 0; !info.ok && tiles.length > clusterTiles.length && guard < 3; guard++) {
        const onPath = widenPath(info.plannedPath || info.emptyPath || new Set());
        const relocated = [];
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            if (cluster.has(t.x + ',' + t.y) || !onPath.has(t.x + ',' + t.y)) {
                relocated.push(t);
            }
        }
        if (relocated.length === tiles.length) break;
        const blocked2 = obstaclesOf(clusterTiles);
        for (let i = 0; i < relocated.length; i++) blocked2.add(relocated[i].x + ',' + relocated[i].y);
        tiles = fillRoadAdjacentExtrasResult(room, relocated, {
            hub, geom, cluster, emptyPath: onPath, harvest, blocked: blocked2, skipRoads: hubRoad, parity: false,
        }).tiles;
        if (room._fillYieldTick === Game.time) {
            return {tiles, added: [], shortfall: {have: tiles.length, want: DYNAMIC_EXTENSION_TARGET}};
        }
        info = score(tiles);
    }

    const live = tiles.length;
    const added = (filled.added || []).filter(function (k) {
        return tiles.some(function (t) { return (t.x + ',' + t.y) === k; });
    });
    const result = {
        tiles,
        added,
        shortfall: live < DYNAMIC_EXTENSION_TARGET ? {have: live, want: DYNAMIC_EXTENSION_TARGET} : null,
    };
    if (!result.shortfall) {
        room._ffKeepOcc = occ;
        room._ffKeepKey = sig;
        room._ffKeepResult = result;
    } else {
        room._ffKeepOcc = undefined;
        room._ffKeepKey = undefined;
        room._ffKeepResult = undefined;
    }
    return result;
}

const EXTENSION_OBSTACLE_TYPES = {
    [STRUCTURE_SPAWN]: 1,
    [STRUCTURE_EXTENSION]: 1,
    [STRUCTURE_LINK]: 1,
    [STRUCTURE_STORAGE]: 1,
    [STRUCTURE_OBSERVER]: 1,
    [STRUCTURE_TOWER]: 1,
    [STRUCTURE_POWER_SPAWN]: 1,
    [STRUCTURE_LAB]: 1,
    [STRUCTURE_TERMINAL]: 1,
    [STRUCTURE_FACTORY]: 1,
    [STRUCTURE_NUKER]: 1,
    [STRUCTURE_WALL]: 1,
};

function pushKey(set, x, y) {
    if (x == null || y == null) return;
    set.add(x + ',' + y);
}

/**
 * Tiles the final rampart/wall ring keeps off the exit flood.
 * Null until that ring exists, so backfill waits instead of guessing.
 */
function sealInteriorKeySet(room) {
    if (planBudgetTripped(room, 'seal')) return null;
    const terrain = Game.map.getRoomTerrain(room.name);
    const barriers = new Set();
    const take = (x, y, type) => {
        if (type !== STRUCTURE_RAMPART && type !== STRUCTURE_WALL) return;
        pushKey(barriers, x, y);
    };
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s && s.pos) take(s.pos.x, s.pos.y, s.structureType);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && s.pos) take(s.pos.x, s.pos.y, s.structureType);
    }
    if (barriers.size < 8) return null;
    const outside = new Set();
    const q = [];
    const push = (x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49) return;
        const key = x + ',' + y;
        if (outside.has(key) || barriers.has(key)) return;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) return;
        outside.add(key);
        q.push(x, y);
    };
    for (let i = 0; i < 50; i++) {
        push(i, 0);
        push(i, 49);
        push(0, i);
        push(49, i);
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                push(x + dx, y + dy);
            }
        }
    }
    const interior = new Set();
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            const key = x + ',' + y;
            if (outside.has(key) || barriers.has(key)) continue;
            interior.add(key);
        }
    }
    return interior;
}

function extensionObstacleKeys(room, have) {
    const blocked = new Set();
    const mark = (x, y, type) => {
        if (!EXTENSION_OBSTACLE_TYPES[type]) return;
        pushKey(blocked, x, y);
    };
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s && s.pos) mark(s.pos.x, s.pos.y, s.structureType);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && s.pos) mark(s.pos.x, s.pos.y, s.structureType);
    }
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && (sources[i].pos || sources[i]);
        if (s) pushKey(blocked, s.x, s.y);
    }
    if (room.controller && room.controller.pos) {
        pushKey(blocked, room.controller.pos.x, room.controller.pos.y);
    }
    if (room.mineral && room.mineral.pos) pushKey(blocked, room.mineral.pos.x, room.mineral.pos.y);
    for (let i = 0; i < have.length; i++) pushKey(blocked, have[i].x, have[i].y);
    return blocked;
}

function ownerWalkStarts(room, open) {
    const seeds = [];
    const hub = resolveHubXY(room);
    if (hub) seeds.push(hub);
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        const type = s.structureType;
        if (type === STRUCTURE_STORAGE || type === STRUCTURE_TERMINAL || type === STRUCTURE_SPAWN
            || type === STRUCTURE_LINK) {
            seeds.push(s.pos);
        }
    }
    const starts = [];
    const seen = new Set();
    for (let i = 0; i < seeds.length; i++) {
        const s = seeds[i];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const x = s.x + dx;
                const y = s.y + dy;
                if (!open(x, y)) continue;
                const key = x + ',' + y;
                if (seen.has(key)) continue;
                seen.add(key);
                starts.push({x, y});
            }
        }
    }
    if (!starts.length && hub) starts.push(hub);
    return starts;
}

/**
 * Shortest owner-walk paths from the core to each exit, source, and the
 * controller. Tiles on those paths are not backfill: blocking one would
 * move through-traffic, often onto a filler seat.
 */
function buildThroughPaths(open, starts, room) {
    const goals = [];
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && (sources[i].pos || sources[i]);
        if (!s) continue;
        const tiles = [];
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (open(s.x + dx, s.y + dy)) tiles.push((s.x + dx) + ',' + (s.y + dy));
            }
        }
        if (tiles.length) goals.push(tiles);
    }
    if (room.controller && room.controller.pos) {
        const c = room.controller.pos;
        const tiles = [];
        for (let y = c.y - 3; y <= c.y + 3; y++) {
            for (let x = c.x - 3; x <= c.x + 3; x++) {
                if (x === c.x && y === c.y) continue;
                if (open(x, y)) tiles.push(x + ',' + y);
            }
        }
        if (tiles.length) goals.push(tiles);
    }
    const terrain = Game.map.getRoomTerrain(room.name);
    const sides = [[], [], [], []];
    for (let i = 0; i < 50; i++) {
        if (terrain.get(i, 0) !== TERRAIN_MASK_WALL) sides[0].push(i + ',0');
        if (terrain.get(i, 49) !== TERRAIN_MASK_WALL) sides[1].push(i + ',49');
        if (terrain.get(0, i) !== TERRAIN_MASK_WALL) sides[2].push('0,' + i);
        if (terrain.get(49, i) !== TERRAIN_MASK_WALL) sides[3].push('49,' + i);
    }
    for (let s = 0; s < sides.length; s++) if (sides[s].length) goals.push(sides[s]);

    const onPath = new Set();
    const paths = [];
    if (!starts.length || !goals.length) return {onPath, paths, starts, seen: new Set()};
    const prev = new Map();
    const seen = new Set();
    const q = [];
    for (let i = 0; i < starts.length; i++) {
        const key = starts[i].x + ',' + starts[i].y;
        if (seen.has(key)) continue;
        seen.add(key);
        q.push(starts[i].x, starts[i].y);
    }
    const pending = [];
    for (let g = 0; g < goals.length; g++) pending.push({tiles: new Set(goals[g]), hit: null});
    let left = pending.length;
    let qi = 0;
    while (qi < q.length && left) {
        const x = q[qi++];
        const y = q[qi++];
        const key = x + ',' + y;
        for (let g = 0; g < pending.length; g++) {
            if (!pending[g].hit && pending[g].tiles.has(key)) {
                pending[g].hit = key;
                left--;
            }
        }
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = x + dx;
                const ny = y + dy;
                if (!open(nx, ny)) continue;
                const nk = nx + ',' + ny;
                if (seen.has(nk)) continue;
                seen.add(nk);
                prev.set(nk, key);
                q.push(nx, ny);
            }
        }
    }
    for (let g = 0; g < pending.length; g++) {
        const path = [];
        let key = pending[g].hit;
        const guard = new Set();
        while (key && !guard.has(key)) {
            guard.add(key);
            onPath.add(key);
            path.push(key);
            key = prev.get(key);
        }
        if (path.length) paths.push({tiles: pending[g].tiles, path});
    }
    return {onPath, paths, starts, seen};
}

function exitGapKeys(terrain) {
    const keys = new Set();
    const mark = (x, y) => {
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                const nx = x + dx;
                const ny = y + dy;
                if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
                keys.add(nx + ',' + ny);
            }
        }
    };
    for (let i = 0; i < 50; i++) {
        if (terrain.get(i, 0) !== TERRAIN_MASK_WALL) mark(i, 0);
        if (terrain.get(i, 49) !== TERRAIN_MASK_WALL) mark(i, 49);
        if (terrain.get(0, i) !== TERRAIN_MASK_WALL) mark(0, i);
        if (terrain.get(49, i) !== TERRAIN_MASK_WALL) mark(49, i);
    }
    return keys;
}

function chebyNear(x, y, points, range) {
    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (Math.max(Math.abs(x - p.x), Math.abs(y - p.y)) <= range) return true;
    }
    return false;
}

function backfillResult(tiles, added, achievable) {
    const have = achievable == null ? tiles.length : achievable;
    return {
        tiles,
        added: added || [],
        shortfall: have < DYNAMIC_EXTENSION_TARGET
            ? {have, want: DYNAMIC_EXTENSION_TARGET}
            : null,
    };
}

function towerAnchorList(room) {
    const out = [];
    const seen = new Set();
    const push = (x, y) => {
        if (x == null || y == null || Number.isNaN(x) || Number.isNaN(y)) return;
        const key = x + ',' + y;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({x, y});
    };
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s && s.pos && s.structureType === STRUCTURE_TOWER) push(s.pos.x, s.pos.y);
    }
    try {
        const hubs = require('planDoc').getTowerHubs(room) || [];
        for (let i = 0; i < hubs.length; i++) push(hubs[i] && hubs[i].x, hubs[i] && hubs[i].y);
    } catch (e) { /* towers optional */
    }
    return out;
}

/**
 * True when `x,y` is the only core-reached open neighbor of a tower.
 * `reach` is the owner walk after the road net exists. Roads count.
 * Tiles already chosen in this batch count as closed.
 */
function takesLastTowerNeighbor(reach, towers, x, y, taken) {
    for (let i = 0; i < towers.length; i++) {
        const s = towers[i];
        if (Math.max(Math.abs(s.x - x), Math.abs(s.y - y)) > 1) continue;
        let spare = 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                const nx = s.x + dx;
                const ny = s.y + dy;
                if (nx === x && ny === y) continue;
                const key = nx + ',' + ny;
                if (taken.has(key)) continue;
                if (reach.has(key)) spare++;
            }
        }
        if (spare < 1) return true;
    }
    return false;
}

function collectBackfillCandidates(room, hub, have) {
    const interior = sealInteriorKeySet(room);
    if (!interior) return null;
    const terrain = Game.map.getRoomTerrain(room.name);
    const fastfill = roomLayoutMode(room) === 'fastfill';
    const seen = new Set();
    for (let i = 0; i < have.length; i++) seen.add(have[i].x + ',' + have[i].y);
    const roads = new Set(extensionRoadAvoid(room));
    if (roomLayoutMode(room) === 'fastfill') {
        const roadsOff = geomForRoom(room).roads;
        for (let i = 0; i < roadsOff.length; i++) {
            roads.add((hub.x + roadsOff[i].x) + ',' + (hub.y + roadsOff[i].y));
        }
    }
    const reservedWalk = fastfill ? reservedAccessKeys(room) : null;
    let sx = hub.x + 1;
    let sy = hub.y;
    try {
        const geom = fastfill ? geomForRoom(room) : null;
        const core = geom && geom.core || [];
        for (let i = 0; i < core.length; i++) {
            if (core[i].structureType === STRUCTURE_STORAGE) {
                sx = hub.x + core[i].x;
                sy = hub.y + core[i].y;
            }
        }
    } catch (e) { /* hub+1,0 */
    }
    const hopRoads = new Set();
    try {
        const geom = fastfill ? geomForRoom(room) : null;
        const roadsOff = geom && geom.roads || [];
        for (let i = 0; i < roadsOff.length; i++) {
            hopRoads.add((hub.x + roadsOff[i].x) + ',' + (hub.y + roadsOff[i].y));
        }
    } catch (e) { /* geom optional */
    }
    const live = room.structures || [];
    for (let i = 0; i < live.length; i++) {
        if (live[i].structureType === STRUCTURE_ROAD && live[i].pos) {
            hopRoads.add(live[i].pos.x + ',' + live[i].pos.y);
        }
    }
    const hopDist = roadHopMap(hopRoads.size ? hopRoads : roads, {x: sx, y: sy});
    const shoulder = new Set();
    roads.forEach(function (key) {
        const comma = key.indexOf(',');
        if (comma < 0) return;
        const x = Number(key.slice(0, comma));
        const y = Number(key.slice(comma + 1));
        shoulder.add((x + 1) + ',' + y);
        shoulder.add((x - 1) + ',' + y);
        shoulder.add(x + ',' + (y + 1));
        shoulder.add(x + ',' + (y - 1));
    });
    const stands = [{x: hub.x, y: hub.y}];
    const lane = [];
    if (roomLayoutMode(room) === 'fastfill') {
        const geom = geomForRoom(room);
        for (let i = 0; i < geom.seats.length; i++) {
            stands.push({x: hub.x + geom.seats[i].x, y: hub.y + geom.seats[i].y});
        }
        for (let i = 0; i < geom.roads.length; i++) {
            lane.push({x: hub.x + geom.roads[i].x, y: hub.y + geom.roads[i].y});
        }
    }
    const harvest = [];
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && (sources[i].pos || sources[i]);
        if (s) harvest.push(s);
    }
    if (room.mineral && room.mineral.pos) harvest.push(room.mineral.pos);
    const controller = room.controller && room.controller.pos;
    const exitBand = exitGapKeys(terrain);
    const order = [];
    const consider = (nx, ny, inside) => {
        if (order.length >= 80) return;
        if (nx < 2 || ny < 2 || nx > 47 || ny > 47) return;
        const key = nx + ',' + ny;
        if (seen.has(key)) return;
        if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) return;
        if (Math.max(Math.abs(nx - hub.x), Math.abs(ny - hub.y)) <= (fastfill ? 2 : 4)) return;
        if (!inside && interior.has(key)) return;
        if (inside && !interior.has(key)) return;
        if (roads.has(key) || exitBand.has(key)) return;
        if (reservedWalk && reservedWalk.has(key)) return;
        if (!fastfill && shoulder.has(key)) return;
        if (fastfill) {
            let roadTouch = false;
            for (let dy = -1; dy <= 1 && !roadTouch; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    if (roads.has((nx + dx) + ',' + (ny + dy))) {
                        roadTouch = true;
                        break;
                    }
                }
            }
            if (!roadTouch) return;
        }
        if (hopDist.size && !extraTouchesHopRoad(nx, ny, hopDist, FASTFILL_HAULER_WALK_MAX)) return;
        if (chebyNear(nx, ny, stands, 1) || (!fastfill && chebyNear(nx, ny, lane, 1))) return;
        if (chebyNear(nx, ny, harvest, 1)) return;
        if (controller && Math.max(Math.abs(nx - controller.x), Math.abs(ny - controller.y)) <= 3) return;
        seen.add(key);
        order.push({x: nx, y: ny});
    };
    const visited = new Set();
    const q = [hub.x, hub.y];
    visited.add(hub.x + ',' + hub.y);
    let qi = 0;
    while (qi < q.length && order.length < 80) {
        const x = q[qi++];
        const y = q[qi++];
        for (let i = 0; i < OCTALS.length; i++) {
            const nx = x + OCTALS[i][0];
            const ny = y + OCTALS[i][1];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const key = nx + ',' + ny;
            if (visited.has(key)) continue;
            if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
            visited.add(key);
            q.push(nx, ny);
            consider(nx, ny, true);
        }
    }
    if (order.length < 80 && roomLayoutMode(room) !== 'fastfill') {
        for (let dy = -20; dy <= 20 && order.length < 80; dy++) {
            for (let dx = -20; dx <= 20 && order.length < 80; dx++) {
                consider(hub.x + dx, hub.y + dy, false);
            }
        }
    }
    return order;
}

/**
 * One owner-walk of the stored candidate batch. Reject the whole batch when
 * it sits on a through-path or takes a tower's last reached neighbor.
 * Roads are walkable. No per-tile flood.
 */
function verifyBackfillBatch(room, hub, have, cands) {
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = extensionObstacleKeys(room, have);
    const roads = extensionRoadAvoid(room);
    roads.forEach(function (key) { blocked.delete(key); });
    const open = (x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49) return false;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) return false;
        return !blocked.has(x + ',' + y);
    };
    const pathInfo = buildThroughPaths(open, ownerWalkStarts(room, open), room);
    const reach = pathInfo.seen || pathInfo.onPath;
    const towers = towerAnchorList(room);
    const roadKeys = extensionRoadAvoid(room);
    const taken = new Set();
    const accepted = [];
    for (let i = 0; i < cands.length && accepted.length < 60; i++) {
        const t = cands[i];
        const key = t.x + ',' + t.y;
        if (roadKeys.has(key)) continue;
        if (pathInfo.onPath.has(key)) continue;
        if (takesLastTowerNeighbor(reach, towers, t.x, t.y, taken)) continue;
        taken.add(key);
        accepted.push(t);
    }
    return accepted;
}

/**
 * Tiles still missing after the fastfill template. At most one flood per
 * buildRoom: collect candidates, then on a later tick verify that batch
 * once against the road net. A plan that still cannot build 60 sets shortfall.
 */
function sealSafeBackfill(room, tiles) {
    const have = [];
    const seen = new Set();
    const src = tiles || [];
    for (let i = 0; i < src.length; i++) {
        const t = src[i];
        if (!t || t.x == null) continue;
        const key = t.x + ',' + t.y;
        if (seen.has(key)) continue;
        seen.add(key);
        have.push({x: t.x, y: t.y});
    }
    if (!room) return backfillResult(have, [], have.length);
    const hub = resolveHubXY(room);
    if (!hub) return {tiles: have, added: [], shortfall: have.length < DYNAMIC_EXTENSION_TARGET ? {have: have.length, want: DYNAMIC_EXTENSION_TARGET} : null};
    const root = typeof global !== 'undefined' ? global : {};
    if (!root._extBackfillByRoom) root._extBackfillByRoom = {};
    const stateKey = room.name + ':' + hub.x + ',' + hub.y;
    let state = root._extBackfillByRoom[stateKey];
    if (!state) {
        state = {step: 0, added: []};
        root._extBackfillByRoom[stateKey] = state;
    }
    if (state.step === 3 && state.result) return state.result;
    // A full stamp skips the walk once we know the tiles can actually be
    // built. Short of 60, collect inside-seal replacements (never outside).
    if (have.length >= DYNAMIC_EXTENSION_TARGET && state.step === 0) {
        if (countSealBarriers(room) < 8 || extensionRoadAvoid(room).size < 1) {
            return {tiles: have, added: [], shortfall: null};
        }
        const blocked = stayingExtensionBlockers(room);
        let live = 0;
        for (let i = 0; i < have.length; i++) {
            const t = have[i];
            if (t.x < 2 || t.y < 2 || t.x > 47 || t.y > 47) continue;
            if (!blocked.has(t.x + ',' + t.y)) live++;
        }
        state.live = live;
        if (live >= DYNAMIC_EXTENSION_TARGET) {
            state.step = 3;
            state.result = {tiles: have, added: [], shortfall: null};
            return state.result;
        }
    }
    const roadN = extensionRoadAvoid(room).size;
    if (state.step === 0) {
        if (countSealBarriers(room) < 8) {
            return {tiles: have, added: [], shortfall: {have: have.length, want: DYNAMIC_EXTENSION_TARGET}};
        }
        const cands = collectBackfillCandidates(room, hub, have);
        if (!cands) {
            return {tiles: have, added: [], shortfall: {have: have.length, want: DYNAMIC_EXTENSION_TARGET}};
        }
        state.cands = cands;
        state.step = 1;
        return {tiles: have, added: [], shortfall: {have: have.length, want: DYNAMIC_EXTENSION_TARGET}};
    }
    if (state.step === 1) {
        if (roadN < 1) {
            return {tiles: have, added: [], shortfall: {have: have.length, want: DYNAMIC_EXTENSION_TARGET}};
        }
        state.step = 2;
        return {tiles: have, added: [], shortfall: {have: have.length, want: DYNAMIC_EXTENSION_TARGET}};
    }
    state.added = verifyBackfillBatch(room, hub, have, state.cands || []);
    state.step = 3;
    state.result = mergeBackfill(room, have, seen, state.added);
    return state.result;
}

function mergeBackfill(room, have, seen, extra) {
    const blocked = stayingExtensionBlockers(room);
    const buildable = (x, y) => {
        if (x < 2 || y < 2 || x > 47 || y > 47) return false;
        return !blocked.has(x + ',' + y);
    };
    const merged = have.slice();
    let live = 0;
    for (let i = 0; i < merged.length; i++) {
        if (buildable(merged[i].x, merged[i].y)) live++;
    }
    const added = [];
    for (let i = 0; i < extra.length && live < DYNAMIC_EXTENSION_TARGET && added.length < 60; i++) {
        const key = extra[i].x + ',' + extra[i].y;
        if (seen.has(key) || !buildable(extra[i].x, extra[i].y)) continue;
        if (added.length >= 60) break;
        seen.add(key);
        merged.push(extra[i]);
        added.push(key);
        live++;
    }
    return {
        tiles: merged,
        added,
        shortfall: live < DYNAMIC_EXTENSION_TARGET ? {have: live, want: DYNAMIC_EXTENSION_TARGET} : null,
    };
}

function stayingExtensionBlockers(room) {
    const blocked = new Set();
    const terrain = Game.map.getRoomTerrain(room.name);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) blocked.add(x + ',' + y);
        }
    }
    const stay = {
        [STRUCTURE_LINK]: 1,
        [STRUCTURE_TOWER]: 1,
        [STRUCTURE_SPAWN]: 1,
        [STRUCTURE_STORAGE]: 1,
        [STRUCTURE_TERMINAL]: 1,
        [STRUCTURE_CONTAINER]: 1,
        [STRUCTURE_LAB]: 1,
        [STRUCTURE_FACTORY]: 1,
        [STRUCTURE_OBSERVER]: 1,
        [STRUCTURE_NUKER]: 1,
        [STRUCTURE_POWER_SPAWN]: 1,
        [STRUCTURE_WALL]: 1,
        source: 1,
        mineral: 1,
        controller: 1,
    };
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        const type = s.structureType || s.type;
        if (stay[type]) blocked.add(s.pos.x + ',' + s.pos.y);
    }
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && (sources[i].pos || sources[i]);
        if (s) blocked.add(s.x + ',' + s.y);
    }
    if (room.mineral && room.mineral.pos) blocked.add(room.mineral.pos.x + ',' + room.mineral.pos.y);
    if (room.controller && room.controller.pos) {
        blocked.add(room.controller.pos.x + ',' + room.controller.pos.y);
    }
    const roads = extensionRoadAvoid(room);
    roads.forEach(function (key) { blocked.add(key); });
    return blocked;
}

function countSealBarriers(room) {
    let n = 0;
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s) continue;
        if (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL) n++;
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s) continue;
        if (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL) n++;
    }
    return n;
}

/**
 * Normalise a road key to the "x,y" tile key used everywhere else.
 * Accepts "x,y" (current format) and the legacy "xAxB" form. Returns null
 * when the key cannot be read, so callers skip it instead of guessing.
 */
function roadKeyToTile(key) {
    if (typeof key !== 'string' || !key) return null;
    if (key.indexOf(',') < 0 && key.indexOf('x') < 0) return null;
    if (key.indexOf(',') >= 0) return key;
    const splitAt = key.indexOf('x');
    if (splitAt < 0) return null;
    return key.slice(0, splitAt) + ',' + key.slice(splitAt + 1);
}

/**
 * Road tiles extensions must not occupy. Layout roads, the 2-wide haul
 * trunk, plus the desired set once the road plan exists. Does not call
 * PathFinder — that call from backfill was a second cold road+min-cut
 * plan on tick 1. The trunk set is a cheap flood.
 * Keyed as "x,y".
 */
function extensionRoadAvoid(room) {
    if (!room || room._planningRoads) return new Set();
    const hub = room.hub;
    let mode = '';
    try {
        mode = roomLayoutMode(room);
    } catch (e) { /* ignore */
    }
    // Spawn/origin when the hub is not committed yet, so hub search can
    // reuse the set for the rest of the tick instead of flooding per tile.
    let originKey = '';
    if (hub && hub.x != null) originKey = hub.x + ',' + hub.y;
    else {
        const spawn = room.spawns && room.spawns[0];
        if (spawn && spawn.pos) originKey = spawn.pos.x + ',' + spawn.pos.y;
    }
    const cacheKey = originKey + ':' + mode;
    if (room._extRoadAvoidTick === Game.time
        && room._extRoadAvoidKey === cacheKey
        && room._extRoadAvoid) {
        return room._extRoadAvoid;
    }
    const keys = new Set();
    const addSet = (set) => {
        if (!set || typeof set.forEach !== 'function') return;
        set.forEach(function (key) {
            const tile = roadKeyToTile(key);
            if (tile) keys.add(tile);
        });
    };
    try {
        addSet(require('planGeomRoads').getLayoutRoadTiles(room));
    } catch (e) { /* layout optional */
    }
    try {
        addSet(require('planGeomRoads').getTrunkRoadTiles(room));
    } catch (e) { /* trunk optional */
    }
    addSet(room._roadDesiredPeek);
    try {
        const packed = room.memory && room.memory.plan && room.memory.plan.layers
            && room.memory.plan.layers.roads && room.memory.plan.layers.roads.packed;
        if (packed && packed.length) {
            for (let i = 0; i < packed.length; i++) {
                const n = packed[i];
                keys.add((n % 50) + ',' + Math.floor(n / 50));
            }
        }
    } catch (e) { /* plan optional */
    }
    // Always store, including the no-hub case. Skipping the write used to
    // recompute the trunk on every stamp tile. A later hub commit changes
    // originKey, so this cannot hide a post-commit trunk behind an empty set.
    room._extRoadAvoid = keys;
    room._extRoadAvoidTick = Game.time;
    room._extRoadAvoidKey = cacheKey;
    return keys;
}

function walkableFillTiles(room, hub, excluded, parity) {
    const terrain = Game.map.getRoomTerrain(room.name);
    const roads = extensionRoadAvoid(room);
    const out = [];
    const visited = new Set();
    const start = tileKey(hub.x, hub.y);
    visited.add(start);
    const q = [hub.x, hub.y];
    let qi = 0;
    let work = 0;
    while (qi < q.length) {
        // Whole-room flood with a per-tile classify: yield on a spent tick.
        // Callers see room._fillYieldTick and defer instead of persisting.
        if ((++work & 31) === 0 && planStateMod.cpuBudgetExhausted(planStateMod.CPU_RESERVE_BFS)) {
            room._fillYieldTick = Game.time;
            noteYield(room, 'walkableFill');
            return out;
        }
        const x = q[qi++];
        const y = q[qi++];
        for (let i = 0; i < OCTALS.length; i++) {
            const nx = x + OCTALS[i][0];
            const ny = y + OCTALS[i][1];
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const key = tileKey(nx, ny);
            if (visited.has(key)) continue;
            if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
            visited.add(key);
            q.push(nx, ny);
            if (nx < 2 || nx > 47 || ny < 2 || ny > 47) continue;
            if (roads.has(key)) continue;
            // Keep one open shoulder beside fastfill roads. Filling it made
            // the road column a cut and pulled the shortest path onto a seat.
            if (roomLayoutMode(room) === 'fastfill') {
                let besideRoad = false;
                if (roads.has((nx + 1) + ',' + ny) || roads.has((nx - 1) + ',' + ny)
                    || roads.has(nx + ',' + (ny + 1)) || roads.has(nx + ',' + (ny - 1))) {
                    besideRoad = true;
                }
                if (besideRoad) continue;
            }
            if (parity && !isHubRelativeExtensionParity(hub, nx, ny)) continue;
            const pos = new RoomPosition(nx, ny, room.name);
            if (classifyExtensionTile(room, pos, excluded) !== 'ok') continue;
            out.push({x: nx, y: ny});
            if (out.length >= DYNAMIC_EXTENSION_TARGET * 3) return out;
        }
    }
    return out;
}

function assessHubExtensionCapacity(room) {
    const deficit = getExtensionDeficit(room);
    if (deficit <= 0 || room.memory.dynamicLayout || !resolveHubXY(room)) {
        return {sufficient: true, placeable: 0, fallback: 0, deficit};
    }
    const placeable = countPlaceableBunkerExtensions(room).placeable;
    const fallback = findExtensionCandidatesNearHub(room).length;
    return {
        sufficient: placeable >= deficit || (placeable + fallback) >= deficit,
        placeable,
        fallback,
        deficit,
    };
}

function auditExtensionClearance(room) {
    const excluded = buildLayoutExcluded(room);
    const invalid = [];

    for (const ext of room.extensions) {
        const reason = getExtensionClearanceViolation(room, ext.pos, excluded);
        if (reason) invalid.push({x: ext.pos.x, y: ext.pos.y, kind: 'built', reason});
    }
    for (const site of room.constructionSites) {
        if (site.structureType !== STRUCTURE_EXTENSION) continue;
        const reason = getExtensionClearanceViolation(room, site.pos, excluded);
        if (reason) invalid.push({x: site.pos.x, y: site.pos.y, kind: 'site', reason});
    }

    let rampartSpots = null;
    if (typeof ROOM_RAMPART_SPOTS !== 'undefined' && ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name]) {
        try {
            rampartSpots = JSON.parse(ROOM_RAMPART_SPOTS[room.name]);
        } catch (e) {
            console.log('auditExtensionClearance', room.name, 'reason=bad ROOM_RAMPART_SPOTS json');
        }
    }

    return {
        roomName: room.name,
        clearancePending: room.memory.extensionClearanceVersion !== EXTENSION_LAYOUT_VERSION,
        extensionClearanceVersion: room.memory.extensionClearanceVersion,
        targetVersion: EXTENSION_LAYOUT_VERSION,
        dynamicExtensionsVersion: room.memory.dynamicExtensionsVersion,
        dynamicLayout: !!room.memory.dynamicLayout,
        hasBunkerHub: !!resolveHubXY(room),
        invalidExtensions: invalid,
        invalidCount: invalid.length,
        rampartSpotsCached: !!rampartSpots,
        rampartSpotCount: rampartSpots ? rampartSpots.length : 0,
    };
}

function auditExtensionPlacement(room) {
    const spawn = room.spawns.find(s => s.name !== 'auto') || room.spawns[0];
    const hub = resolveHubXY(room);
    const bunkerSlots = countPlaceableBunkerExtensions(room);
    const hubCandidates = room.memory.dynamicLayout ? [] : findExtensionCandidatesNearHub(room);
    return {
        spawn: spawn && {x: spawn.pos.x, y: spawn.pos.y, name: spawn.name},
        controller: room.controller && {x: room.controller.pos.x, y: room.controller.pos.y},
        hubToController: hub && room.controller
            ? new RoomPosition(hub.x, hub.y, room.name).getRangeTo(room.controller)
            : undefined,
        hubAlignedToSpawn: !!(spawn && hub && spawn.pos.x + 1 === hub.x && spawn.pos.y + 1 === hub.y),
        bunkerSlots,
        fallbackCandidates: hubCandidates.length,
        sampleFallback: hubCandidates.slice(0, 5).map(p => `${p.x},${p.y}`),
        hubCapacity: assessHubExtensionCapacity(room),
        batchLimit: getExtensionPlacementLimit(room),
    };
}

function findExtensionCandidatesNearHub(room) {
    const hub = room.hub;
    if (!hub) return [];
    const excluded = buildLayoutExcluded(room);
    const flood = getExtensionWalkFlood(room);
    const relax = !!room.memory.dynamicLayout;
    return collectHubComponentExtensionCandidates(
        room, hub, excluded, flood, 100, relax);
}

function filterValidExtensionTiles(room, tiles) {
    const excluded = buildLayoutExcluded(room);
    return tiles.filter(({x, y}) => {
        const pos = new RoomPosition(x, y, room.name);
        const reason = classifyExtensionTile(room, pos, excluded);
        if (reason === 'ok') return true;
        // Built / sited extensions are impassible, but they still belong in the
        // packed plan. Dropping them used to shrink the pack every place tick.
        if (reason === 'impassible' || reason === 'structure' || reason === 'site') {
            // During a fresh dynamic rebuild a planned tile may still hold a
            // retiring structure; it stays in the plan.
            return (tileHoldsExtension(room, pos) || freshDynamicRebuild(room))
                && !getExtensionClearanceViolation(room, pos, excluded);
        }
        return false;
    });
}

function tileKey(x, y) {
    return x + ',' + y;
}

function chebyDelta(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

/**
 * 8-connected flood from the hub through non-terrain-wall tiles.
 * Drops mountain-wrap: walk > cheby + EXTENSION_MAX_WRAP means the path went
 * around a barrier, so those tiles are not the hub's extension component.
 */
function floodHubWalk(room, hub, terrain) {
    const set = new Set();
    const dist = Object.create(null);
    const tiles = [];
    if (!hub || hub.x == null || !terrain) return {set, dist, tiles};
    const hx = hub.x;
    const hy = hub.y;
    const origin = tileKey(hx, hy);
    set.add(origin);
    dist[origin] = 0;
    tiles.push({x: hx, y: hy, d: 0});
    const q = [hx, hy];
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        const d = dist[tileKey(x, y)];
        for (let i = 0; i < OCTALS.length; i++) {
            const nx = x + OCTALS[i][0];
            const ny = y + OCTALS[i][1];
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const key = tileKey(nx, ny);
            if (set.has(key)) continue;
            if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
            const nd = d + 1;
            if (nd > chebyDelta(nx, ny, hx, hy) + EXTENSION_MAX_WRAP) continue;
            set.add(key);
            dist[key] = nd;
            tiles.push({x: nx, y: ny, d: nd});
            q.push(nx, ny);
        }
    }
    return {set, dist, tiles};
}

function getExtensionWalkFlood(room) {
    if (!room) return {set: new Set(), dist: Object.create(null), tiles: []};
    if (room._extWalkTick === Game.time && room._extWalkFlood) return room._extWalkFlood;
    const hub = room.hub || resolveHubXY(room);
    const terrain = room.name ? Game.map.getRoomTerrain(room.name) : null;
    const flood = floodHubWalk(room, hub, terrain);
    room._extWalkFlood = flood;
    room._extWalkTick = Game.time;
    return flood;
}

function tileIsWrapAround(room, pos) {
    if (!room || !pos || !room.memory || !room.memory.dynamicLayout) return false;
    const hub = room.hub || resolveHubXY(room);
    if (!hub) return false;
    const flood = getExtensionWalkFlood(room);
    if (!flood.set.size) return false;
    const walk = flood.dist[tileKey(pos.x, pos.y)];
    if (walk == null) return true;
    return walk > chebyDelta(pos.x, pos.y, hub.x, hub.y) + EXTENSION_MAX_WRAP;
}

function collectHubComponentExtensionCandidates(room, hub, excluded, flood, cap, relaxExit) {
    const candidates = [];
    const seen = new Set();
    const addFrom = (exitClearance) => {
        const tiles = flood.tiles || [];
        const opts = {exitClearance, skipWrap: true, liveExtOk: freshDynamicRebuild(room)};
        for (let i = 0; i < tiles.length && candidates.length < cap; i++) {
            const t = tiles[i];
            const key = tileKey(t.x, t.y);
            if (seen.has(key)) continue;
            if (t.x < 2 || t.x > 47 || t.y < 2 || t.y > 47) continue;
            if (excluded.has(key)) continue;
            if (!isHubRelativeExtensionParity(hub, t.x, t.y)) continue;
            const pos = new RoomPosition(t.x, t.y, room.name);
            if (classifyExtensionTile(room, pos, excluded, opts) !== 'ok') continue;
            seen.add(key);
            candidates.push({
                x: t.x,
                y: t.y,
                key,
                walk: t.d,
                cheby: chebyDelta(t.x, t.y, hub.x, hub.y),
            });
        }
    };
    addFrom(EXTENSION_EXIT_CLEARANCE);
    if (relaxExit && candidates.length < DYNAMIC_EXTENSION_TARGET) {
        addFrom(EXTENSION_EXIT_CLEARANCE_MIN);
    }
    return candidates;
}

function addPlannedObstacleTiles(room, blocked) {
    const hub = resolveHubXY(room);
    if (hub && room.memory && room.memory.dynamicLayout && coreTemplate) {
        for (let e = 0; e < coreTemplate.length; e++) {
            const entry = coreTemplate[e];
            if (!entry || !OBSTACLE_OBJECT_TYPES.includes(entry.structureType)) continue;
            const pos = entry.pos || [];
            for (let i = 0; i < pos.length; i++) {
                blocked.add(tileKey(hub.x + pos[i].x, hub.y + pos[i].y));
            }
        }
    }
    const labKeys = labStampKeys(room);
    for (const k of labKeys) blocked.add(k);
    try {
        const towers = require('planDoc').getTowerHubs(room) || [];
        for (let i = 0; i < towers.length; i++) {
            if (towers[i] && towers[i].x != null) blocked.add(tileKey(towers[i].x, towers[i].y));
        }
    } catch (e) { /* ignore */
    }
    if (room.memory && room.memory.dynamicLayout) {
        const assignments = getDynamicSpecialAssignments(room) || [];
        for (let i = 0; i < assignments.length; i++) {
            blocked.add(tileKey(assignments[i].x, assignments[i].y));
        }
    }
}

/**
 * Static blocked tiles for layout *pathing* only.
 * - Terrain walls + real obstacle buildings + planned obstacle stamps
 *   (core / lab / towers / specials). Walking through a future lab or spawn
 *   is what later seals a checkerboard corridor.
 * - NOT constructed walls/ramparts (perimeter seal would make exits/sources look
 *   "already unreachable" and force a 0-extension plan)
 * - NOT the extension excluded set (spawn apron must stay walkable for path checks)
 */
function buildLayoutBlockedSet(room, terrain) {
    const blocked = new Set();
    for (let x = 0; x < 50; x++) {
        for (let y = 0; y < 50; y++) {
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) blocked.add(tileKey(x, y));
        }
    }
    // A fresh dynamic rebuild plans as if the room were empty: the old core
    // is retiring, so its tiles are not obstacles (planned tiles still are).
    const fresh = freshDynamicRebuild(room);
    const structs = fresh ? [] : (room.structures || []);
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        const t = s.structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_CONTAINER) continue;
        if (t === STRUCTURE_WALL) continue; // perimeter barriers — not layout path blocks
        if (t === STRUCTURE_EXTENSION) continue;
        if (OBSTACLE_OBJECT_TYPES.includes(t)) {
            blocked.add(tileKey(s.pos.x, s.pos.y));
        }
    }
    const sites = fresh ? [] : (room.constructionSites || []);
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos) continue;
        const t = s.structureType;
        if (t === STRUCTURE_ROAD || t === STRUCTURE_RAMPART || t === STRUCTURE_CONTAINER) continue;
        if (t === STRUCTURE_WALL || t === STRUCTURE_EXTENSION) continue;
        if (OBSTACLE_OBJECT_TYPES.includes(t)) {
            blocked.add(tileKey(s.pos.x, s.pos.y));
        }
    }
    addPlannedObstacleTiles(room, blocked);
    return blocked;
}

function addTilesInRange(targets, terrain, blocked, x, y, range) {
    for (let dy = -range; dy <= range; dy++) {
        for (let dx = -range; dx <= range; dx++) {
            if (!dx && !dy) continue;
            if (Math.max(Math.abs(dx), Math.abs(dy)) > range) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const key = tileKey(nx, ny);
            if (blocked.has(key)) continue;
            if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
            targets.push({x: nx, y: ny, key});
        }
    }
}

function addWalkableAdjacents(targets, terrain, blocked, x, y) {
    for (const [dx, dy] of OCTALS) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        const key = tileKey(nx, ny);
        if (blocked.has(key)) continue;
        if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;
        targets.push({x: nx, y: ny, key});
    }
}

/**
 * Access groups that must stay pathable from the base after extensions are placed.
 * Each group needs ≥1 reachable tile (controller/sources/mineral use open adj tiles;
 * each exit edge needs ≥1 exit tile for that neighbour room).
 */
function collectCriticalAccessGroups(room, terrain, blocked) {
    const groups = [];

    if (room.controller) {
        // Upgraders work at range 3. A controller against a wall often has no
        // adjacent tile; the stand is further out and must stay reachable.
        const tiles = [];
        addTilesInRange(tiles, terrain, blocked, room.controller.pos.x, room.controller.pos.y, 3);
        if (tiles.length) groups.push({id: 'controller', tiles});
    }

    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        const tiles = [];
        addWalkableAdjacents(tiles, terrain, blocked, s.pos.x, s.pos.y);
        if (tiles.length) groups.push({id: 'source:' + s.id, tiles});
    }

    const minerals = roomMinerals(room);
    for (let i = 0; i < minerals.length; i++) {
        const m = minerals[i];
        const tiles = [];
        addWalkableAdjacents(tiles, terrain, blocked, m.pos.x, m.pos.y);
        if (tiles.length) groups.push({id: 'mineral:' + (m.id || i), tiles});
    }

    // One group per open exit edge so every neighbouring room stays reachable.
    const exits = Game.map.describeExits(room.name) || {};
    const edgeTiles = {
        [TOP]: [],
        [RIGHT]: [],
        [BOTTOM]: [],
        [LEFT]: [],
    };
    for (let i = 0; i < 50; i++) {
        if (terrain.get(i, 0) !== TERRAIN_MASK_WALL) edgeTiles[TOP].push({x: i, y: 0, key: tileKey(i, 0)});
        if (terrain.get(i, 49) !== TERRAIN_MASK_WALL) edgeTiles[BOTTOM].push({x: i, y: 49, key: tileKey(i, 49)});
        if (terrain.get(0, i) !== TERRAIN_MASK_WALL) edgeTiles[LEFT].push({x: 0, y: i, key: tileKey(0, i)});
        if (terrain.get(49, i) !== TERRAIN_MASK_WALL) edgeTiles[RIGHT].push({x: 49, y: i, key: tileKey(49, i)});
    }
    for (const dir of [TOP, RIGHT, BOTTOM, LEFT]) {
        if (!exits[dir]) continue;
        const tiles = edgeTiles[dir].filter(t => !blocked.has(t.key));
        if (tiles.length) groups.push({id: 'exit:' + dir + ':' + exits[dir], tiles});
    }

    const labHub = resolveLabHubXY(room);
    if (labHub && labRoadTemplate) {
        const tiles = [];
        for (let i = 0; i < labRoadTemplate.length; i++) {
            const x = labHub.x + labRoadTemplate[i].x;
            const y = labHub.y + labRoadTemplate[i].y;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            const key = tileKey(x, y);
            if (blocked.has(key)) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            tiles.push({x, y, key});
        }
        if (tiles.length) groups.push({id: 'lab', tiles});
    }

    return groups;
}

/** Walk seeds: open tiles at/near hub and core stamps (hub may be an obstacle observer). */
function collectLayoutPathSeeds(room, terrain, blocked) {
    const seeds = [];
    const seen = new Set();
    const trySeed = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const key = tileKey(x, y);
        if (seen.has(key) || blocked.has(key)) return;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) return;
        seen.add(key);
        seeds.push({x, y, key});
    };
    const seedAround = (x, y) => {
        trySeed(x, y);
        for (const [dx, dy] of OCTALS) trySeed(x + dx, y + dy);
    };

    const hub = resolveHubXY(room);
    if (hub) seedAround(hub.x, hub.y);

    const tmpl = room.memory.dynamicLayout ? coreTemplate : bunkerTemplate;
    if (hub && tmpl) {
        for (const entry of tmpl) {
            for (const p of entry.pos) seedAround(hub.x + p.x, hub.y + p.y);
        }
    }
    for (const spawn of room.spawns || []) {
        seedAround(spawn.pos.x, spawn.pos.y);
    }
    return seeds;
}

/**
 * BFS from seeds (8-connected, matching creep movement). Full flood — callers
 * that also need refill-stand reachability cannot early-exit.
 */
function floodWalkReached(seeds, blocked, extraSet) {
    const extra = extraSet || new Set();
    const reached = new Set();
    const q = [];
    for (let i = 0; i < seeds.length; i++) {
        const s = seeds[i];
        if (blocked.has(s.key) || extra.has(s.key) || reached.has(s.key)) continue;
        reached.add(s.key);
        q.push(s.x, s.y);
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (const [dx, dy] of OCTALS) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const key = tileKey(nx, ny);
            if (reached.has(key) || blocked.has(key) || extra.has(key)) continue;
            reached.add(key);
            q.push(nx, ny);
        }
    }
    return reached;
}

function groupsHitFromReached(reached, groups) {
    if (!groups.length) return true;
    for (let g = 0; g < groups.length; g++) {
        const tiles = groups[g].tiles;
        let hit = false;
        for (let t = 0; t < tiles.length; t++) {
            if (reached.has(tiles[t].key)) {
                hit = true;
                break;
            }
        }
        if (!hit) return false;
    }
    return true;
}

function accessGroupsReachable(seeds, blocked, extensionSet, groups) {
    if (!groups.length) return true;
    return groupsHitFromReached(floodWalkReached(seeds, blocked, extensionSet), groups);
}

function listFailedAccessGroups(seeds, blocked, extensionSet, groups) {
    const failed = [];
    const reached = floodWalkReached(seeds, blocked, extensionSet);
    for (let g = 0; g < groups.length; g++) {
        if (!groups[g].tiles.some(t => reached.has(t.key))) failed.push(groups[g].id);
    }
    return failed;
}

/**
 * Compact dynamic packing (E9S9 style): extensions go into the open tiles
 * nearest the hub in walk order, as plus-shaped crosses first (centre + 4
 * arms, fillers stand on the diagonals), then hub-parity checkerboard, then
 * any tile. The access rules are the ones selectConnectivitySafeExtensions
 * enforces (critical groups stay reachable, every extension keeps a reached
 * stand), and haul-road/reserved-walk tiles keep their veto. The exit-owner
 * corridor keys are not a veto here: they routed straight through small
 * cores and pushed the whole pack down long corridors, and inside a seal
 * nobody walks them. Candidate area grows only when the nearer tiles
 * cannot hold the target, so there are no long runs.
 */
const COMPACT_PACK = true;
const COMPACT_AREA_STEPS = [200, 280, 400];

/**
 * Compact packing is used by dynamic staged rebuilds and by rooms whose hub
 * the shared scorer moved for compactness (room.memory.compactPack, kept so a
 * later replan does not re-sprawl). A room whose economy-best hub stood keeps
 * the wide fill: there the compact pack cost CPU and crowded the lab stamp
 * (shard0-W8N3).
 */
function compactPackEnabled(room) {
    if (!COMPACT_PACK || !room || !room.memory || !room.memory.dynamicLayout) return false;
    return !!room.memory.compactPack || freshDynamicRebuild(room);
}

/**
 * #338 pattern (planGeomRamparts seal): a long pass checks the tick CPU
 * budget every 128 iterations. cpuBudgetExhausted is a no-op on
 * construction-direct runs (constructionLayoutRun), so harness layouts stay
 * deterministic.
 */
function compactCpuTripped() {
    return planStateMod.cpuBudgetExhausted(planStateMod.CPU_RESERVE_BFS);
}

function selectCompactExtensions(room, hub, seeds, groups, blocked, excluded, keep) {
    if (!hub) return [];
    // Returns null when the tick CPU budget cut the pass short. The caller
    // keeps the previous complete layout; nothing partial is cached or persisted.
    let work = 0;
    let deferred = false;
    const activeGroups = filterCurrentlyReachableGroups(seeds, blocked, groups);
    const fresh = freshDynamicRebuild(room);
    // Haul roads and reserved hub/source/controller walks keep their veto;
    // the exit-owner corridors do not (inside a seal they are not walked).
    // A staged dynamic rebuild replaces the whole layout, and the planned road
    // net still follows the old extensions (it is replanned around the new
    // ones). Honouring it locked the rebuild pack into the old checkerboard's
    // holes, so no cross fit. Keep the trunk lanes (hub to sources/controller/
    // mineral) and the reserved walks. A normal room and a top-up (keep) still
    // honour the whole road plan: those roads stay.
    const freshPack = fresh && !keep;
    const opts = {skipWrap: true, skipExitCorridor: true, skipParity: true,
        liveExtOk: true, ignoreLive: fresh, skipRoadAvoid: freshPack};
    let trunkKeys = null;
    if (freshPack) {
        trunkKeys = new Set();
        try {
            const lanes = require('planGeomRoads').getTrunkRoadTiles(room);
            if (lanes && lanes.forEach) {
                lanes.forEach(function (key) {
                    const tile = roadKeyToTile(key);
                    if (tile) trunkKeys.add(tile);
                });
            }
        } catch (e) { /* trunk optional */ }
    }
    // walk order from the hub through tiles the layout leaves open
    const dist = new Map();
    const order = [];
    const k0 = tileKey(hub.x, hub.y);
    dist.set(k0, 0);
    const q = [{x: hub.x, y: hub.y, key: k0}];
    for (let qi = 0; qi < q.length; qi++) {
        if ((++work & 127) === 0 && compactCpuTripped()) return null;
        const c = q[qi];
        const d = dist.get(c.key);
        for (const [dx, dy] of OCTALS) {
            const nx = c.x + dx;
            const ny = c.y + dy;
            if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
            const key = tileKey(nx, ny);
            if (dist.has(key)) continue;
            // the core block around the hub is planned solid; walk out of it
            const core = Math.max(Math.abs(nx - hub.x), Math.abs(ny - hub.y)) <= 2;
            if (blocked.has(key) && (!core || Game.map.getRoomTerrain(room.name).get(nx, ny) === TERRAIN_MASK_WALL)) continue;
            dist.set(key, d + 1);
            const t = {x: nx, y: ny, key, walk: d + 1};
            q.push(t);
            if (!blocked.has(key)) order.push(t);
        }
    }
    const validCache = new Map();
    const valid = (t) => {
        if (!t || deferred) return false;
        if (validCache.has(t.key)) return validCache.get(t.key);
        let ok = t.x >= 2 && t.x <= 47 && t.y >= 2 && t.y <= 47 && !excluded.has(t.key)
            && !(trunkKeys && trunkKeys.has(t.key));
        if (ok) ok = classifyExtensionTile(room, new RoomPosition(t.x, t.y, room.name), excluded, opts) === 'ok';
        validCache.set(t.key, ok);
        return ok;
    };
    let fails = 0;
    const byKey = new Map(order.map((t) => [t.key, t]));
    const chosenSet = new Set();
    const chosen = [];
    // A top-up keeps the tiles it is given and adds the missing ones.
    if (keep) {
        for (let i = 0; i < keep.length; i++) {
            const kt = {x: keep[i].x, y: keep[i].y, key: tileKey(keep[i].x, keep[i].y)};
            chosenSet.add(kt.key);
            chosen.push({x: kt.x, y: kt.y});
        }
    }
    // Stands must be reachable from the core without leaving the compact
    // area: a room-wide flood let a stand count as reached by a walk out of
    // the base and back in through the (future) seal.
    let areaKeys = null;
    // One root on the core ring: a flood from every ring tile would count a
    // pocket sealed off from the core as reached through its own ring tile.
    // The hub collar (cheby <= 2) is left to links, towers and specials that
    // are placed after the extensions, so the flood treats it as solid and
    // roots on the cheby-3 ring.
    const cheb = (t) => Math.max(Math.abs(t.x - hub.x), Math.abs(t.y - hub.y));
    const coreSeeds = order.filter((t) => cheb(t) === 3);
    const root = coreSeeds[0] || null;
    const inner = (ext) => {
        const seen = new Set();
        const qq = [];
        if (root && !ext.has(root.key)) {
            seen.add(root.key);
            qq.push(root);
        }
        for (let qi = 0; qi < qq.length; qi++) {
            const c = qq[qi];
            for (const [dx, dy] of OCTALS) {
                const n = byKey.get(tileKey(c.x + dx, c.y + dy));
                if (!n || seen.has(n.key) || ext.has(n.key) || cheb(n) <= 2 || (areaKeys && !areaKeys.has(n.key))) continue;
                seen.add(n.key);
                qq.push(n);
            }
        }
        return seen;
    };
    const ringKeys = (function () {
        const first = inner(new Set());
        return coreSeeds.filter((t) => first.has(t.key)).map((t) => t.key);
    })();
    let reached = floodWalkReached(seeds, blocked, chosenSet);
    const tryAdd = (tiles) => {
        if (!deferred && (++work & 7) === 0 && compactCpuTripped()) deferred = true;
        if (deferred) return false;
        for (let i = 0; i < tiles.length; i++) chosenSet.add(tiles[i].key);
        let ok = true;
        for (let i = 0; i < tiles.length && ok; i++) {
            if (!extensionHasWalkAccess(tiles[i].x, tiles[i].y, blocked, chosenSet)) ok = false;
        }
        let next = null;
        if (ok) {
            next = floodWalkReached(seeds, blocked, chosenSet);
            if (activeGroups.length && !groupsHitFromReached(next, activeGroups)) ok = false;
        }
        if (ok) {
            // every extension placed so far keeps a stand on the core-side walk
            // and the ring around the core stays one connected walk
            const core = inner(chosenSet);
            for (let i = 0; i < ringKeys.length && ok; i++) {
                if (!core.has(ringKeys[i]) && !chosenSet.has(ringKeys[i])) ok = false;
            }
            for (let i = 0; i < chosen.length && ok; i++) {
                if (!extensionHasReachedStand(chosen[i].x, chosen[i].y, core)) ok = false;
            }
            for (let i = 0; i < tiles.length && ok; i++) {
                if (!extensionHasReachedStand(tiles[i].x, tiles[i].y, core)) ok = false;
            }
        }
        if (!ok) {
            fails++;
            for (let i = 0; i < tiles.length; i++) chosenSet.delete(tiles[i].key);
            return false;
        }
        reached = next;
        for (let i = 0; i < tiles.length; i++) chosen.push({x: tiles[i].x, y: tiles[i].y});
        return true;
    };
    const TARGET = DYNAMIC_EXTENSION_TARGET;
    const ARMS = [[0, -1], [-1, 0], [1, 0], [0, 1]];
    const armOf = (c) => {
        const arm = [c];
        for (const [dx, dy] of ARMS) arm.push(byKey.get(tileKey(c.x + dx, c.y + dy)));
        return arm;
    };
    const crossFits = (c, inArea) => {
        if (chosenSet.has(c.key)) return null;
        const arm = armOf(c);
        return arm.every((t) => t && inArea.has(t.key) && !chosenSet.has(t.key) && valid(t)) ? arm : null;
    };
    // Tiles cardinally next to a placed cross are its road ring: fillers stand
    // there. Checkerboard and loose tiles keep off the ring while there is
    // other room, so leftovers go to strips too narrow for a cross.
    const ringOf = new Set();
    const crossCenters = [];
    const markRing = (arm) => {
        const own = new Set(arm.map((t) => t.key));
        for (let i = 0; i < arm.length; i++) {
            for (const [dx, dy] of ARMS) {
                const k = tileKey(arm[i].x + dx, arm[i].y + dy);
                if (!own.has(k)) ringOf.add(k);
            }
        }
    };
    const addCross = (c, inArea) => {
        if (chosen.length + 5 > TARGET) return false;
        const arm = crossFits(c, inArea);
        if (!arm || arm.some((t) => ringOf.has(t.key))) return false;
        if (!tryAdd(arm)) return false;
        markRing(arm);
        crossCenters.push({x: c.x, y: c.y});
        return true;
    };
    // Crosses tile the floor on a lattice (centre steps (3,1) and (-1,3), or
    // its mirror): every cross keeps a one-tile road ring that the next one
    // shares. Pick the phase that fits the most crosses near the hub, then
    // place any other cross that still fits.
    const LATTICES = [[[3, 1], [-1, 3]], [[3, -1], [1, 3]]];
    const latticeIdx = (b, x, y) => {
        // index of (x,y) mod the lattice b (determinant 10)
        const det = b[0][0] * b[1][1] - b[0][1] * b[1][0];
        // coordinates in the basis, times det; phase = residue class
        const u = ((x * b[1][1] - y * b[1][0]) % det + det) % det;
        const v = ((-x * b[0][1] + y * b[0][0]) % det + det) % det;
        return u + ':' + v;
    };
    const pickLattice = (area, inArea) => {
        let best = null;
        for (let li = 0; li < LATTICES.length; li++) {
            const tally = new Map();
            for (let i = 0; i < area.length; i++) {
                const c = area[i];
                if (!deferred && (++work & 127) === 0 && compactCpuTripped()) deferred = true;
                if (deferred) return best;
                if (!crossFits(c, inArea)) continue;
                const ph = latticeIdx(LATTICES[li], c.x - hub.x, c.y - hub.y);
                const cur = tally.get(ph) || {n: 0, walk: 0};
                cur.n++;
                cur.walk += c.walk;
                tally.set(ph, cur);
            }
            tally.forEach((v, ph) => {
                if (!best || v.n > best.n || (v.n === best.n && v.walk < best.walk)) {
                    best = {li, ph, n: v.n, walk: v.walk};
                }
            });
        }
        return best;
    };
    for (let step = 0; step < COMPACT_AREA_STEPS.length && chosen.length < TARGET; step++) {
        const area = order.slice(0, COMPACT_AREA_STEPS[step]);
        const inArea = new Set(area.map((t) => t.key));
        areaKeys = new Set(order.slice(0, COMPACT_AREA_STEPS[step] + 60).map((t) => t.key));
        // crosses on the best lattice phase, then any cross that still fits
        const lat = pickLattice(area, inArea);
        if (lat) {
            for (let i = 0; i < area.length && chosen.length + 5 <= TARGET; i++) {
                const c = area[i];
                if (latticeIdx(LATTICES[lat.li], c.x - hub.x, c.y - hub.y) !== lat.ph) continue;
                addCross(c, inArea);
            }
        }
        for (let i = 0; i < area.length && chosen.length + 5 <= TARGET; i++) addCross(area[i], inArea);
        // hub-parity checkerboard, then any tile, off the cross road rings
        for (let i = 0; i < area.length && chosen.length < TARGET; i++) {
            const t = area[i];
            if (chosenSet.has(t.key) || ringOf.has(t.key) || !isHubRelativeExtensionParity(hub, t.x, t.y) || !valid(t)) continue;
            tryAdd([t]);
        }
        for (let i = 0; i < area.length && chosen.length < TARGET; i++) {
            const t = area[i];
            if (chosenSet.has(t.key) || ringOf.has(t.key) || !valid(t)) continue;
            tryAdd([t]);
        }
    }
    // Still short: the rings are the only room left, so use them.
    if (chosen.length < TARGET && ringOf.size) {
        const last = COMPACT_AREA_STEPS[COMPACT_AREA_STEPS.length - 1];
        const area = order.slice(0, last);
        areaKeys = new Set(order.slice(0, last + 60).map((t) => t.key));
        for (let i = 0; i < area.length && chosen.length < TARGET; i++) {
            const t = area[i];
            if (chosenSet.has(t.key) || !isHubRelativeExtensionParity(hub, t.x, t.y) || !valid(t)) continue;
            tryAdd([t]);
        }
        for (let i = 0; i < area.length && chosen.length < TARGET; i++) {
            const t = area[i];
            if (chosenSet.has(t.key) || !valid(t)) continue;
            tryAdd([t]);
        }
    }
    if (deferred) return null;
    return chosen;
}

/**
 * Add compact tiles to a plan that fell short (see computeDynamicLayoutTiles).
 * Guarded to one pass per lab hub so a plan that cannot reach the target does
 * not repeat the search every planner visit.
 */
function compactTopUp(room, extensions) {
    const lab = room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.lab;
    const key = (lab ? lab.x + ',' + lab.y : 'none') + ':' + extensions.length;
    if (room.memory.compactTopUp === key) return extensions;
    room.memory.compactTopUp = key;
    const hub = room.hub;
    const excluded = buildLayoutExcluded(room);
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = buildLayoutBlockedSet(room, terrain);
    const groups = collectCriticalAccessGroups(room, terrain, blocked);
    const seeds = collectLayoutPathSeeds(room, terrain, blocked);
    const out = selectCompactExtensions(room, hub, seeds, groups, blocked, excluded, extensions);
    if (out === null) {
        // Deferred on tick CPU: retry on a later tick, not under this key.
        room.memory.compactTopUp = undefined;
        return null;
    }
    return out.length > extensions.length ? out : extensions;
}

/** Staged dynamic rebuild: plan extensions as if the room were empty. */
function freshDynamicRebuild(room) {
    const rb = room && room.memory && room.memory.rebuild;
    return !!(rb && rb.on && rb.mode === 'dynamic');
}

function existingExtensionTiles(room) {
    const out = [];
    const seen = new Set();
    const add = (x, y) => {
        const key = tileKey(x, y);
        if (seen.has(key)) return;
        seen.add(key);
        out.push({x, y, key});
    };
    const exts = room.extensions || [];
    for (let i = 0; i < exts.length; i++) {
        if (exts[i] && exts[i].pos) add(exts[i].pos.x, exts[i].pos.y);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && s.structureType === STRUCTURE_EXTENSION && s.pos) add(s.pos.x, s.pos.y);
    }
    return out;
}

function liveExtensionSet(room) {
    const set = new Set();
    const tiles = existingExtensionTiles(room);
    for (let i = 0; i < tiles.length; i++) set.add(tiles[i].key);
    return set;
}

/**
 * Extension must keep at least one walkable neighbour for refill creeps.
 * Transfer range is 1 in all eight directions, so a diagonal stand counts: a
 * cross (plus of five extensions) fills its centre from the four diagonals.
 * A cardinal-only test rejected every cross centre, which left compact packs
 * as pure checkerboard.
 */
function extensionHasWalkAccess(x, y, blocked, extensionSet) {
    for (const [dx, dy] of OCTALS) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        const key = tileKey(nx, ny);
        if (!blocked.has(key) && !extensionSet.has(key)) return true;
    }
    return false;
}

/** Neighbour (any of eight) that is on the hub-reachable walk (refill stand). */
function extensionHasReachedStand(x, y, reached) {
    for (const [dx, dy] of OCTALS) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        if (reached.has(tileKey(nx, ny))) return true;
    }
    return false;
}

/**
 * Only enforce access groups that are already reachable with the static blocked set.
 * Groups sealed by existing walls/terrain (outside the base) must not zero the plan.
 */
function filterCurrentlyReachableGroups(seeds, blocked, groups) {
    if (!groups.length) return [];
    const empty = new Set();
    const failed = listFailedAccessGroups(seeds, blocked, empty, groups);
    if (!failed.length) return groups;
    const failSet = new Set(failed);
    return groups.filter(g => !failSet.has(g.id));
}

/**
 * Compact grow by walk distance from the hub. Candidates are already wrap-pruned
 * so pass 2 cannot jump a terrain wall; it only fills holes on the hub side.
 */
function selectConnectivitySafeExtensions(room, candidates, seeds, groups, blocked) {
    const hub = room.hub;
    const extensionSet = new Set();
    const chosen = [];

    const activeGroups = filterCurrentlyReachableGroups(seeds, blocked, groups);
    if (!activeGroups.length && groups.length) {
        log.w(`${room.name} dynamic layout: no access groups reachable via terrain/buildings (placing near hub only)`);
    } else if (activeGroups.length < groups.length) {
        const skipped = groups.filter(g => !activeGroups.some(a => a.id === g.id)).map(g => g.id);
        if (Game.time % 100 === 0) {
            log.a(`${room.name} dynamic layout: protecting ${activeGroups.length}/${groups.length} access groups; skip ${JSON.stringify(skipped)}`, 'PLANNER');
        }
    }

    const byKey = Object.create(null);
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (!c.key) c.key = tileKey(c.x, c.y);
        if (c.walk == null) {
            c.cheby = chebyDelta(c.x, c.y, hub.x, hub.y);
            c.walk = c.cheby;
        }
        byKey[c.key] = c;
    }
    const ordered = candidates.slice().sort((a, b) =>
        a.walk - b.walk || a.cheby - b.cheby || a.y - b.y || a.x - b.x);

    let reached = null;
    const tryChoose = (c) => {
        if (!c || extensionSet.has(c.key) || blocked.has(c.key)) return false;
        // Collar/stamp are excluded from candidates but live extensions can still
        // sit there from an older pack — do not seed them back into the blob.
        if (labStampKeys(room).has(c.key) || labCollarKeys(room).has(c.key)) return false;
        if (hub && !isHubRelativeExtensionParity(hub, c.x, c.y)) return false;
        extensionSet.add(c.key);
        if (!extensionHasWalkAccess(c.x, c.y, blocked, extensionSet)) {
            extensionSet.delete(c.key);
            return false;
        }
        const prev = reached;
        reached = floodWalkReached(seeds, blocked, extensionSet);
        if (activeGroups.length && !groupsHitFromReached(reached, activeGroups)) {
            extensionSet.delete(c.key);
            reached = prev;
            return false;
        }
        if (!extensionHasReachedStand(c.x, c.y, reached)) {
            extensionSet.delete(c.key);
            reached = prev;
            return false;
        }
        chosen.push({x: c.x, y: c.y});
        return true;
    };

    const queued = new Set();
    const q = [];
    const enqueue = (c) => {
        if (!c || queued.has(c.key) || extensionSet.has(c.key)) return;
        queued.add(c.key);
        q.push(c);
    };
    const enqueueNeighbors = (c) => {
        for (let i = 0; i < OCTALS.length; i++) {
            enqueue(byKey[tileKey(c.x + OCTALS[i][0], c.y + OCTALS[i][1])]);
        }
    };

    // Keep what is already built so regen does not pretend those tiles are walkable.
    // Seed them all, then flood once — per-tile floods here were ~130 CPU.
    // A dynamic staged rebuild plans fresh: built extensions are not seeds, so
    // the ones the new layout does not choose become off-plan and retire.
    const existing = freshDynamicRebuild(room) ? [] : existingExtensionTiles(room);
    for (let i = 0; i < existing.length; i++) {
        const e = existing[i];
        if (!e.key) e.key = tileKey(e.x, e.y);
        if (extensionSet.has(e.key) || blocked.has(e.key)) continue;
        if (labStampKeys(room).has(e.key) || labCollarKeys(room).has(e.key)) continue;
        if (hub && !isHubRelativeExtensionParity(hub, e.x, e.y)) continue;
        extensionSet.add(e.key);
        chosen.push({x: e.x, y: e.y});
        enqueueNeighbors(e);
    }
    reached = floodWalkReached(seeds, blocked, extensionSet);

    for (let i = 0; i < ordered.length && !chosen.length; i++) {
        if (tryChoose(ordered[i])) enqueueNeighbors(ordered[i]);
    }
    while (q.length && chosen.length < DYNAMIC_EXTENSION_TARGET) {
        q.sort((a, b) => a.walk - b.walk || a.cheby - b.cheby || a.y - b.y || a.x - b.x);
        const c = q.shift();
        if (extensionSet.has(c.key)) continue;
        if (tryChoose(c)) enqueueNeighbors(c);
    }

    for (let i = 0; i < ordered.length && chosen.length < DYNAMIC_EXTENSION_TARGET; i++) {
        tryChoose(ordered[i]);
    }
    return chosen;
}

function liveAccessContext(room) {
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = buildLayoutBlockedSet(room, terrain);
    const groups = collectCriticalAccessGroups(room, terrain, blocked);
    const seeds = collectLayoutPathSeeds(room, terrain, blocked);
    const activeGroups = filterCurrentlyReachableGroups(seeds, blocked, groups);
    const extensionSet = liveExtensionSet(room);
    return {blocked, seeds, groups, activeGroups, extensionSet};
}

function extensionTouchesBlocked(x, y, blocked) {
    for (let i = 0; i < OCTALS.length; i++) {
        const nx = x + OCTALS[i][0];
        const ny = y + OCTALS[i][1];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        if (blocked.has(tileKey(nx, ny))) return true;
    }
    return false;
}

/**
 * If current extensions + live/planned obstacles seal an access group, pick
 * 1–2 extensions whose removal restores a walk. Pure — caller destroys.
 * @param {Room} room
 * @returns {{ok: boolean, tiles: {x:number,y:number,key:string}[], failed?: string[]}}
 */
function pickDynamicAccessRepair(room) {
    if (!room || !room.memory || !room.memory.dynamicLayout || !room.controller) {
        return {ok: true, tiles: []};
    }
    const ctx = liveAccessContext(room);
    const reached = floodWalkReached(ctx.seeds, ctx.blocked, ctx.extensionSet);
    const groupsOk = !ctx.activeGroups.length || groupsHitFromReached(reached, ctx.activeGroups);
    const tiles = existingExtensionTiles(room);
    if (groupsOk) {
        const collar = labCollarKeys(room);
        const stamp = labStampKeys(room);
        const stranded = [];
        let labHit = false;
        let strandHit = false;
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            const onLab = collar.has(t.key) || stamp.has(t.key);
            if (onLab || !extensionHasReachedStand(t.x, t.y, reached)) {
                stranded.push(t);
                if (onLab) labHit = true;
                else strandHit = true;
            }
        }
        if (!stranded.length) return {ok: true, tiles: []};
        const hub = resolveHubXY(room);
        if (hub) {
            stranded.sort((a, b) => chebyDelta(b.x, b.y, hub.x, hub.y) - chebyDelta(a.x, a.y, hub.x, hub.y)
                || b.y - a.y || b.x - a.x);
        }
        const failed = [];
        if (labHit) failed.push('lab-collar');
        if (strandHit) failed.push('stranded-extension');
        return {ok: false, tiles: stranded.slice(0, 2), failed};
    }

    const hub = resolveHubXY(room);
    const blockedNeighbors = [];
    for (let i = 0; i < tiles.length; i++) {
        if (extensionTouchesBlocked(tiles[i].x, tiles[i].y, ctx.blocked)) blockedNeighbors.push(tiles[i]);
    }
    const order = (blockedNeighbors.length ? blockedNeighbors : tiles).slice();
    if (hub) {
        order.sort((a, b) => chebyDelta(b.x, b.y, hub.x, hub.y) - chebyDelta(a.x, a.y, hub.x, hub.y)
            || b.y - a.y || b.x - a.x);
    }

    const tryDrop = (keys) => {
        const next = new Set(ctx.extensionSet);
        for (let i = 0; i < keys.length; i++) next.delete(keys[i]);
        return accessGroupsReachable(ctx.seeds, ctx.blocked, next, ctx.activeGroups);
    };

    const singles = order.length > 16 ? order.slice(0, 16) : order;
    for (let i = 0; i < singles.length; i++) {
        if (tryDrop([singles[i].key])) return {ok: false, tiles: [singles[i]]};
    }
    const pairSrc = singles.length > 10 ? singles.slice(0, 10) : singles;
    for (let i = 0; i < pairSrc.length; i++) {
        for (let j = i + 1; j < pairSrc.length; j++) {
            if (tryDrop([pairSrc[i].key, pairSrc[j].key])) {
                return {ok: false, tiles: [pairSrc[i], pairSrc[j]]};
            }
        }
    }
    const failed = listFailedAccessGroups(ctx.seeds, ctx.blocked, ctx.extensionSet, ctx.activeGroups);
    const labKeys = labStampKeys(room);
    if (labKeys.size) {
        const blockedNoLab = new Set();
        ctx.blocked.forEach(function (key) {
            if (!labKeys.has(key)) blockedNoLab.add(key);
        });
        if (accessGroupsReachable(ctx.seeds, blockedNoLab, ctx.extensionSet, ctx.activeGroups)) {
            failed.push('lab-stamp-seal');
        }
    }
    return {
        ok: false,
        tiles: [],
        failed,
    };
}

/**
 * Resolve stored dynamic extension packs (C3: plan first, legacy fallback).
 * @param {Room} room
 * @returns {{extPacked: number[], corrPacked: number[], version: number, source: string}|null}
 */
function resolveStoredDynamicPacks(room) {
    const mem = room.memory;
    // Plan-first when rev matches current layout version.
    try {
        const plan = mem && mem.plan;
        const extLayer = plan && plan.layers && plan.layers.extensions;
        const corrLayer = plan && plan.layers && plan.layers.corridors;
        const planRev = extLayer && (extLayer.rev
            || (plan.meta && plan.meta.layoutVersions && plan.meta.layoutVersions.extensions));
        if (extLayer && extLayer.packed && extLayer.packed.length
            && planRev === EXTENSION_LAYOUT_VERSION) {
            return {
                extPacked: extLayer.packed,
                corrPacked: (corrLayer && corrLayer.packed) || [],
                version: planRev,
                source: 'plan',
                access: extLayer.access || null,
            };
        }
        // Stale plan packs (wrong rev) — ignore and fall through to legacy / regen.
    } catch (e) { /* ignore */
    }

    if (mem.dynamicExtensionsPacked && mem.dynamicExtensionsPacked.length
        && mem.dynamicExtensionsVersion === EXTENSION_LAYOUT_VERSION) {
        return {
            extPacked: mem.dynamicExtensionsPacked,
            corrPacked: mem.dynamicCorridorPacked || [],
            version: mem.dynamicExtensionsVersion,
            source: 'legacy',
            access: null,
        };
    }
    return null;
}

/**
 * Persist generated packs to plan only.
 * @param {Room} room
 * @param {number[]} extPacked
 * @param {number[]} corrPacked
 * @param {object|null} access
 */
function persistDynamicExtensionPacks(room, extPacked, corrPacked, access) {
    try {
        let plan = room.memory.plan;
        if (!plan || !plan.layers) {
            try {
                plan = require('planDoc').ensurePlan(room, {resync: false});
            } catch (e) { /* ignore */
            }
        }
        if (!plan || !plan.layers) return false;
        if (!plan.layers.extensions) {
            plan.layers.extensions = {packed: null, rev: 0, access: null, extra: null};
        }
        if (!plan.layers.corridors) {
            plan.layers.corridors = {packed: null, rev: 0, access: null, extra: null};
        }
        const prev = plan.layers.extensions.packed;
        let same = !!(prev && extPacked && prev.length === extPacked.length);
        if (same) {
            for (let i = 0; i < prev.length; i++) {
                if (prev[i] !== extPacked[i]) {
                    same = false;
                    break;
                }
            }
        }
        plan.layers.extensions.packed = extPacked && extPacked.length ? extPacked.slice() : [];
        plan.layers.extensions.rev = EXTENSION_LAYOUT_VERSION;
        plan.layers.extensions.access = access || null;
        plan.layers.corridors.packed = corrPacked && corrPacked.length ? corrPacked.slice() : [];
        plan.layers.corridors.rev = EXTENSION_LAYOUT_VERSION;
        const hub = room.hub || resolveHubXY(room);
        if (hub) {
            plan.layers.extensions.access = plan.layers.extensions.access || {};
            plan.layers.extensions.access.hub = {x: hub.x, y: hub.y};
            if (access) access.hub = {x: hub.x, y: hub.y};
        }
        plan.meta = plan.meta || {};
        plan.meta.layoutVersions = plan.meta.layoutVersions || {};
        plan.meta.layoutVersions.extensions = EXTENSION_LAYOUT_VERSION;
        return !same;
    } catch (e) { /* ignore */
    }
    return false;
}

/**
 * A pass cut short by the tick CPU budget keeps the last complete layout
 * (the #338 pattern). Nothing is persisted and nothing is cached this tick,
 * so the next tick retries the full pass.
 */
function deferredLayout(room) {
    room._extensionDeferred = Game.time;
    noteYield(room, 'layoutDeferred');
    // Shared yield flag: the road planner holds its last plan on a deferred
    // tick instead of solving against an empty/stale extension list.
    room._fillYieldTick = Game.time;
    const prev = dynamicLayoutCache[room.name];
    if (prev && prev.extensions) return prev;
    const stored = resolveStoredDynamicPacks(room);
    if (stored) {
        return {
            extensions: unpackPackedTiles(stored.extPacked),
            corridors: unpackPackedTiles(stored.corrPacked),
            access: stored.access,
            tick: Game.time,
            packSource: stored.source,
            deferred: true,
        };
    }
    return {extensions: [], corridors: [], access: null, tick: Game.time, deferred: true};
}

function computeDynamicLayoutTiles(room) {
    // Same-tick only — never reuse a filtered free-tile list across ticks (tiles free up).
    const heapHit = dynamicLayoutCache[room.name];
    if (heapHit && heapHit.tick === Game.time) return heapHit;
    // Already cut short by the CPU budget this tick: do not repeat the pass.
    if (room._extensionDeferred === Game.time) return deferredLayout(room);

    // When specials are deferred / un-deferred, regen so hub special tiles enter or leave the plan.
    syncDynamicPlanWithSpecialDeferral(room);

    const hub = room.hub;
    if (!hub) {
        // Tick-scoped only so a missing hub does not permanently zero the plan.
        const empty = {extensions: [], corridors: [], access: null, tick: Game.time};
        dynamicLayoutCache[room.name] = empty;
        extensionPositionCache[room.name] = empty.extensions;
        return empty;
    }

    // C3: plan.layers first, then legacy dynamic* packs.
    const stored = resolveStoredDynamicPacks(room);
    if (stored) {
        const packedHub = stored.access && stored.access.hub;
        // Missing access.hub is an old pack, not a moved hub. Wiping it
        // regenerated connectivity (~130 CPU) on every layout tick.
        const hubMoved = packedHub && (packedHub.x !== hub.x || packedHub.y !== hub.y);
        const raw = unpackPackedTiles(stored.extPacked);
        if (hubMoved) {
            clearDynamicExtensionPlanOnly(room);
        } else {
            let extensions = filterValidExtensionTiles(room, raw);
            if (extensions.length < DYNAMIC_EXTENSION_TARGET && compactPackEnabled(room)) {
                // The lab pack landed on some of the compact tiles. Keep the
                // rest of the plan (so the seal does not move) and pack the
                // missing ones from the hub outward, once per lab hub.
                const topped = compactTopUp(room, extensions);
                if (topped === null) return deferredLayout(room);
                extensions = topped;
            }
            if (extensions.length < DYNAMIC_EXTENSION_TARGET) {
                const excludedFill = buildLayoutExcluded(room);
                extensions = applyRoadAdjacentFill(room, extensions, hub, excludedFill);
                if (room._fillYieldTick === Game.time) return deferredLayout(room);
            } else {
                extensions = keepDynamicKeyPaths(room, extensions);
            }
            const nextPacked = packTiles(extensions);
            let same = nextPacked.length === stored.extPacked.length;
            if (same) {
                for (let i = 0; i < nextPacked.length; i++) {
                    if (nextPacked[i] !== stored.extPacked[i]) {
                        same = false;
                        break;
                    }
                }
            }
            if (!same) {
                persistDynamicExtensionPacks(room, nextPacked, stored.corrPacked, stored.access);
            }
            // Keep the packed plan even when every tile is currently occupied
            // or blocked. Wiping it regenerated connectivity every planner
            // visit (~150 CPU) while the room still had a deficit.
            const layout = {
                extensions,
                corridors: unpackPackedTiles(stored.corrPacked),
                access: stored.access,
                tick: Game.time,
                packSource: stored.source,
            };
            dynamicLayoutCache[room.name] = layout;
            extensionPositionCache[room.name] = layout.extensions;
            return layout;
        }
    } else if ((room.memory.plan && room.memory.plan.layers
            && room.memory.plan.layers.extensions
            && room.memory.plan.layers.extensions.packed
            && room.memory.plan.layers.extensions.packed.length)
        || room.memory.dynamicExtensionsPacked) {
        // Stale wrong-version packs — wipe plan + leftover legacy so we regenerate.
        clearDynamicExtensionPlanOnly(room);
    }

    const excluded = buildLayoutExcluded(room);
    const terrain = Game.map.getRoomTerrain(room.name);
    const blocked = buildLayoutBlockedSet(room, terrain);
    const groups = collectCriticalAccessGroups(room, terrain, blocked);
    const seeds = collectLayoutPathSeeds(room, terrain, blocked);
    const activeGroups = filterCurrentlyReachableGroups(seeds, blocked, groups);

    const flood = getExtensionWalkFlood(room);
    const candidates = collectHubComponentExtensionCandidates(
        room, hub, excluded, flood, DYNAMIC_EXTENSION_CANDIDATE_CAP, true);

    let extensions = null;
    let compact = false;
    if (compactPackEnabled(room)) {
        const picked = selectCompactExtensions(room, hub, seeds, groups, blocked, excluded);
        // null = deferred on tick CPU: keep the previous layout, persist nothing.
        if (picked === null) return deferredLayout(room);
        extensions = picked;
        compact = extensions.length >= DYNAMIC_EXTENSION_TARGET;
        if (!compact) extensions = null;
    }
    if (!extensions) extensions = selectConnectivitySafeExtensions(room, candidates, seeds, groups, blocked);
    // The wrap-pruned blob can run out of tiles in a maze or a swamp. Fill from
    // the real connected component; reserved paths are already excluded by classify.
    if (!compact && extensions.length < DYNAMIC_EXTENSION_TARGET) {
        const wide = walkableFillTiles(room, hub, excluded, true);
        let reserved = reservedAccessKeys(room);
        try {
            const exits = require('planGeomRamparts').getExitOwnerCorridorKeys(room);
            if (exits && exits.size) {
                reserved = new Set(reserved);
                exits.forEach(function (k) { reserved.add(k); });
            }
        } catch (e) { /* optional */ }
        const more = planAccess.takeTiles(extensions, wide, reserved, DYNAMIC_EXTENSION_TARGET);
        if (more.length > extensions.length) extensions = more;
    }
    if (!compact) {
        extensions = pruneEnclosedWalkables(extensions, hub, terrain, blocked, room);
        const blockedFill = new Set(blocked);
        excluded.forEach(function (k) { blockedFill.add(k); });
        extensions = applyRoadAdjacentFill(room, extensions, hub, blockedFill);
        if (room._fillYieldTick === Game.time) return deferredLayout(room);
    }
    const extensionSet = new Set(extensions.map(p => tileKey(p.x, p.y)));

    const corridors = [];
    const floodTiles = flood.tiles || [];
    for (let i = 0; i < floodTiles.length; i++) {
        const t = floodTiles[i];
        const key = tileKey(t.x, t.y);
        if (extensionSet.has(key) || excluded.has(key)) continue;
        if (t.x < 1 || t.x > 48 || t.y < 1 || t.y > 48) continue;
        corridors.push({x: t.x, y: t.y});
    }

    // Audit only groups we tried to protect (reachable at baseline).
    const failed = activeGroups.length
        ? listFailedAccessGroups(seeds, blocked, extensionSet, activeGroups)
        : [];
    const access = {
        groups: groups.length,
        activeGroups: activeGroups.length,
        ok: failed.length === 0,
        failed,
        skippedUnreachable: groups.filter(g => !activeGroups.some(a => a.id === g.id)).map(g => g.id),
        extensions: extensions.length,
        candidates: candidates.length,
    };

    const layout = {extensions, corridors, access, tick: Game.time, packSource: 'generated'};
    dynamicLayoutCache[room.name] = layout;
    extensionPositionCache[room.name] = extensions;
    // C3: dual-write plan.layers + legacy dynamic* packs.
    const packChanged = persistDynamicExtensionPacks(room, packTiles(extensions), packTiles(corridors), access);
    if (room.memory.dynamicExtensions) room.memory.dynamicExtensions = undefined;
    if (packChanged) {
        try {
            require('planGeomRamparts').invalidateRampartSpots(room, {soft: true});
        } catch (e) { /* ignore */
        }
    }
    log.a(
        `${room.name} dynamic layout: ${extensions.length} ext, ${corridors.length} corridors, ` +
        `access=${access.ok ? 'OK' : 'FAIL ' + JSON.stringify(access.failed)}` +
        (access.skippedUnreachable.length ? ` skip=${JSON.stringify(access.skippedUnreachable)}` : ''),
        'PLANNER'
    );
    return layout;
}

function diagnoseExtensionBlockers(room) {
    const {tickTracker} = require('planState');
    const needed = CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION][room.controller.level] || 0;
    const built = room.extensions.length;
    const sites = room.constructionSites.filter(s => s.structureType === STRUCTURE_EXTENSION).length;
    const deficit = getExtensionDeficit(room);
    const budget = roomConstructionSiteBudget(room);
    const batchMax = getExtensionBatchMax(room);
    const siteBreakdown = {};
    for (const s of room.constructionSites) {
        siteBreakdown[s.structureType] = (siteBreakdown[s.structureType] || 0) + 1;
    }

    const gates = [];
    if (!room.controller || !room.controller.my) gates.push({gate: 'not-owned', blocks: true});
    if (room.controller.level < 2) gates.push({gate: 'rcl-too-low', blocks: true, rcl: room.controller.level});
    if (!resolveHubXY(room)) {
        gates.push({gate: 'no-hub', blocks: true});
    }
    const hasSpawn = !!(room.spawns && room.spawns.length);
    const hasSpawnSite = room.constructionSites.some(s => s.structureType === STRUCTURE_SPAWN);
    if (!hasSpawn && !hasSpawnSite) gates.push({gate: 'no-spawn-or-site', blocks: true});
    if (deficit <= 0) gates.push({gate: 'no-deficit', blocks: true, needed, built, sites});
    if (budget <= 0 && deficit > 0) {
        gates.push({
            gate: 'no-site-budget',
            blocks: true,
            budget,
            roomCap: typeof MAX_CONSTRUCTION_SITES_PER_ROOM !== 'undefined' ? MAX_CONSTRUCTION_SITES_PER_ROOM : 10,
            siteBreakdown,
            hint: 'Idle road/wall/rampart sites fill the room cap; freeSiteSlotsForExtensions should clear them on place.',
        });
    }
    if (deficit > 0 && budget > 0 && Math.min(deficit, budget, batchMax) <= 0) {
        gates.push({gate: 'batch-zero', blocks: true, batchMax});
    }

    let planTiles = 0;
    let placeablePlan = 0;
    let bunker = null;
    let fallback = 0;
    if (room.memory.dynamicLayout) {
        const positions = getExtensionPositions(room);
        planTiles = positions.length;
        const excluded = buildLayoutExcluded(room);
        for (const p of positions) {
            if (classifyExtensionTile(room, new RoomPosition(p.x, p.y, room.name), excluded) === 'ok') placeablePlan++;
        }
        if (planTiles === 0 && deficit > 0) {
            gates.push({gate: 'empty-dynamic-plan', blocks: true, accessFailed: room.memory.dynamicAccessFailed});
        } else if (placeablePlan === 0 && deficit > 0) {
            gates.push({
                gate: 'no-placeable-plan-tiles',
                blocks: true,
                planTiles,
                accessFailed: room.memory.dynamicAccessFailed
            });
        }
    } else if (resolveHubXY(room)) {
        bunker = countPlaceableBunkerExtensions(room);
        fallback = findExtensionCandidatesNearHub(room).length;
        if (bunker.placeable === 0 && fallback === 0 && deficit > 0) {
            gates.push({
                gate: 'no-placeable-tiles',
                blocks: true,
                bunkerPlaceable: bunker.placeable,
                bunkerBlockedSample: bunker.blocked,
                fallbackCandidates: fallback,
            });
        }
    }

    // Cross-room scheduler visibility (why this room may never get a layout tick).
    const rooms = [];
    if (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) {
        for (const name of MY_ROOMS) if (Game.rooms[name]) rooms.push(Game.rooms[name]);
    }
    let empireTowerDeficitRooms = 0;
    let empireExtDeficitRooms = 0;
    let empireSpawnSiteRooms = 0;
    for (const r of rooms) {
        if (!r.controller || !r.controller.my) continue;
        try {
            const {getTowerDeficit} = require('planAnchors');
            if (getTowerDeficit(r) > 0) empireTowerDeficitRooms++;
        } catch (e) { /* ignore */
        }
        if (r.controller.level >= 2 && getExtensionDeficit(r) > 0) empireExtDeficitRooms++;
        if (!(r.spawns && r.spawns.length) &&
            !r.constructionSites.some(s => s.structureType === STRUCTURE_SPAWN) &&
            resolveHubXY(r)) {
            empireSpawnSiteRooms++;
        }
    }

    const blocking = gates.filter(g => g.blocks);
    return {
        roomName: room.name,
        rcl: room.controller.level,
        needed,
        built,
        sites,
        deficit,
        budget,
        batchMax,
        limit: Math.min(deficit, budget, batchMax),
        dynamicLayout: !!room.memory.dynamicLayout,
        planTiles,
        placeablePlan,
        bunker,
        fallbackCandidates: fallback || findExtensionCandidatesNearHub(room).length,
        siteBreakdown,
        gates,
        primaryBlocker: blocking.length ? blocking[0].gate : null,
        blocked: blocking.length > 0,
        lastSkip: room.memory.plannerExtensionSkip,
        lastPlace: room.memory.plannerExtensionLast,
        lastSiteError: room.memory.plannerLastSiteError,
        planner: tickTracker[room.name],
        lastPlannerRoom: tickTracker.lastRoom,
        empire: {
            towerDeficitRooms: empireTowerDeficitRooms,
            extensionDeficitRooms: empireExtDeficitRooms,
            spawnSiteRooms: empireSpawnSiteRooms,
            note: 'Tower/extension rooms now share soft-priority RR (spawn site still hard-priority).',
        },
    };
}

function getExtensionPositions(room) {
    return computeDynamicLayoutTiles(room).extensions;
}

function getCorridorPositions(room) {
    return computeDynamicLayoutTiles(room).corridors;
}

module.exports = {
    EXTENSION_LAYOUT_VERSION,
    EXTENSION_EXIT_CLEARANCE,
    EXTENSION_MAX_WRAP,
    EXTENSION_SOURCE_CLEARANCE,
    EXTENSION_CONTROLLER_CLEARANCE,
    EXTENSION_MINERAL_CLEARANCE,
    EXTENSION_SPAWN_CLEARANCE,
    DYNAMIC_SPECIAL_STRUCTURES,
    DYNAMIC_SPECIAL_SITE_TYPES,
    DYNAMIC_EXTENSION_TARGET,
    DYNAMIC_EXTENSION_FLOOR,
    DYNAMIC_SPECIAL_EXTENSION_DEFICIT_GATE,
    wantsPlannedSpecials,
    DYNAMIC_ACCESS_REPAIR_INTERVAL,
    isHubRelativeExtensionParity,

    resolveHubXY,
    roomAccessSpec,
    reservedAccessKeys,
    extensionTilesForBunker,
    topUpExtensionTiles,
    buildLayoutExcluded,
    getExtensionClearanceViolation,
    classifySourceAccessTile,
    findExtensionCandidatesNearHub,
    countOwnedOrSites,

    getExtensionPositions,
    getCorridorPositions,
    fillRoadAdjacentExtras,
    getExtensionDeficit,
    getExtensionBatchMax,
    getExtensionPlacementLimit,
    classifyExtensionTile,
    compactPackEnabled,
    extensionHasWalkAccess,
    extensionHasReachedStand,
    fastfillPlannedExtension,
    extensionRoadAvoid,
    countPlaceableBunkerExtensions,
    countPlaceableBunkerExtensionsAt,
    assessHubExtensionCapacity,
    shouldDeferDynamicSpecials,
    specialsHeldForCore,
    getDynamicSpecialAssignments,
    collectCriticalAccessGroups,
    provisionalLabCenter,
    spareLinkKeys,
    pickDynamicAccessRepair,
    clearDynamicExtensionPlanOnly,
    auditExtensionClearance,
    auditExtensionPlacement,
    diagnoseExtensionBlockers,
    clearDynamicLayoutMemory,
};
