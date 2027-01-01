/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Rampart / perimeter GEOMETRY library.
 *
 * Perimeter is the whole-room min-cut of hub protect tiles (stamp, labs,
 * nearby towers/extensions) to the exits. Terrain walls are free; the seal
 * sits at chokes instead of boxing the hub. Floodfill contour is fallback
 * if min-cut fails. Placement stays in planRamparts.
 *
 * RCL5–7 seal: checkerboard wall/rampart.
 * Cut tiles on a shortest owner path from the hub to an exit (one path per
 * side) are always rampart, never wall, so remotes can leave through the seal.
 * RCL8 fighting layer (not stored in ROOM_RAMPART_SPOTS):
 *  - seal tiles are all rampart so defenders can walk the line
 *  - inner walkway ramparts on interior tiles 8-adjacent to the contour
 *  - constructed walls live on outer quad-trap teeth; combat faces get full HP
 *
 * Protect targets: hub + primary hub structures + towers, and (dynamic rooms)
 * planned/built extension tiles. Includes built, sites, and planned
 * stamps/anchors so a recompute does not shrink past work already in progress.
 */

// Load-order note: planValidate must not lazy-require this module from its
// fingerprint path. Keep planValidate -> planGeomRamparts out of the require graph.
const {
    extensionPositionCache,
    quadTraps,
    walkwayCache,
    canAffordMinCut,
    noteMinCut,
    plannerShouldStop
} = require('planState');

const {
    bunkerTemplate,
    coreTemplate,
    labTemplate,
    roomLayoutMode,
    fastfillProtectSeeds,
    fastfillRotationOf,
    fastfillVariantOf,
    FASTFILL_STANDOFF_CORE,
    geomForRoom,
    stampForRoom,
} = require('planTemplates');
const mincut = require('util.minCut');

const {
    canPlaceConstructionSite, tryCreateConstructionSite, canPlaceConstructedWall,
    filterPerimeterBarrierSpots, isPerimeterPlanTile, roomConstructionSiteBudget,
    isNaturalUnbuildableTile, isNaturalUnbuildableXY, isSiteDenylisted, isBarrierLegalXY,
    isExtraClaimRoom, roomHasHostileNeighbor,
} = require('planUtils');

const PERIMETER_ORPHAN_EXIT_CLEARANCE = 5;
// Heavy seal work (min-cut, leak plugging, audit) defers to a later tick when the
// tick is already expensive. Same spirit as planAnchors / planOrchestrator guards.
const RAMPART_CPU_HOT_FRACTION = 0.6;
const RAMPART_CPU_HOT_BUCKET = 3000;
const PERIMETER_BUILD_INSET = 3;
const PERIMETER_EDGE = 2;
// Interior (walkable tiles) above which a whole-room cut is treated as an exit
// wall rather than a core seal. A 50x50 room has at most ~2300 walkable tiles.
const SEAL_MAX_INTERIOR = 2000;
// The seal solver and leak plug use planUtils.isBarrierLegalXY (official
// rule), not PERIMETER_EDGE, so a cut on the x/y 1 or 48 line is kept.
const barrierLegalXY = isBarrierLegalXY;
const PERIMETER_PAD = 1;

function perimeterPadFor(room) {
    return PERIMETER_PAD;
}
const PERIMETER_MAX_CHEBY = 14;
const PERIMETER_MAX_PATH = 20;
// 8-connected path == cheby on open ground. Extra steps mean the flood wrapped
// around a terrain wall — drop those seeds so the blob cannot balloon.
const PERIMETER_MAX_WRAP = 4;
const PERIMETER_SPOT_HUB_MARGIN = 4;
const TOWER_BUNKER_RING = 5;
const TOWER_CORRIDOR_MAX_STEPS = 4;
const QUAD_TRAP_TRIPWIRE_HITS = 20000;

const CARDINALS = [[0, -1], [0, 1], [-1, 0], [1, 0]];
const OCTALS = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];

const PRIMARY_HUB_TYPES = [
    STRUCTURE_SPAWN,
    STRUCTURE_STORAGE,
    STRUCTURE_TERMINAL,
    STRUCTURE_FACTORY,
    STRUCTURE_POWER_SPAWN,
    STRUCTURE_NUKER,
    STRUCTURE_OBSERVER,
    STRUCTURE_LAB,
    STRUCTURE_LINK,
    STRUCTURE_TOWER,
];

/** C4: plan.anchors.towers first, legacy towerHubs fallback. */
function resolveTowerHubList(room) {
    if (room && room._towerHubListTick === Game.time && room._towerHubList) return room._towerHubList;
    let list;
    try {
        list = require('planDoc').getTowerHubs(room) || [];
    } catch (e) {
        list = (room && room.memory && room.memory.towerHubs) || [];
    }
    if (room) {
        room._towerHubList = list;
        room._towerHubListTick = Game.time;
    }
    return list;
}

/** C4: plan.anchors.lab first. */
function resolveLabHubXY(room) {
    try {
        const res = require('planDoc').getLabHub(room);
        return res && res.hub ? res.hub : null;
    } catch (e) {
        return room.memory && room.memory.labHub ? room.memory.labHub : null;
    }
}

/**
 * Bump when the perimeter algorithm changes so owned rooms replan.
 */
const PERIMETER_PLAN_REV = 15;

function chebyDistance(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

/**
 * True when this tick has already spent a large share of its CPU limit, or the
 * bucket is low. Heavy rampart recalculation must defer to a later tick instead
 * of running into the script timeout.
 * @returns {boolean}
 */
function rampartCpuHigh() {
    const state = require('planState');
    if (state.constructionLayoutRun()) return false;
    if (typeof Game === 'undefined' || !Game.cpu || !Game.cpu.getUsed) return false;
    const bucket = Game.cpu.bucket != null ? Game.cpu.bucket : 10000;
    if (bucket < RAMPART_CPU_HOT_BUCKET) return true;
    // Hard gate against the tickLimit abort, with room for one more heavy pass.
    if (state.cpuBudgetExhausted(state.CPU_RESERVE_MINCUT)) return true;
    // Soft gate: do not start a heavy pass past this share of the tick ceiling.
    return Game.cpu.getUsed() > state.cpuTickLimit() * RAMPART_CPU_HOT_FRACTION;
}

function xyKey(x, y) {
    return x + ',' + y;
}

function isTerrainWall(terrain, x, y) {
    return !!(terrain.get(x, y) & TERRAIN_MASK_WALL);
}

function isPrimaryHubType(structureType) {
    for (let i = 0; i < PRIMARY_HUB_TYPES.length; i++) {
        if (PRIMARY_HUB_TYPES[i] === structureType) return true;
    }
    return false;
}

function getTowerCorridorPathSteps(fromPos, hub) {
    const path = fromPos.findPathTo(hub, {ignoreCreeps: true, maxOps: 4000});
    const steps = [];
    for (let i = 0; i < path.length && i < TOWER_CORRIDOR_MAX_STEPS; i++) {
        const step = path[i];
        if (chebyDistance(step.x, step.y, hub.x, hub.y) <= TOWER_BUNKER_RING) break;
        steps.push(step);
    }
    return steps;
}

function invalidateRampartSpots(room, options) {
    if (options && options.soft) {
        if (room && room.memory) room.memory._perimeterDirty = 1;
        return;
    }
    if (ROOM_RAMPART_SPOTS) ROOM_RAMPART_SPOTS[room.name] = undefined;
    quadTraps[room.name] = undefined;
    if (walkwayCache) walkwayCache[room.name] = undefined;
    if (room && room.memory) {
        delete room.memory._perimeterDirty;
        delete room.memory.perimeterSeedFp;
    }
}

/**
 * 8-connected flood from origin through non-terrain-wall tiles.
 * Drops mountain-wrap: on open ground 8-connected steps == cheby, so extra
 * length means the path went around a wall. Those tiles are not "reachable
 * from the hub" for seal / builder purposes.
 */
function floodWalkableFrom(terrain, origin, maxDist) {
    const cap = maxDist != null ? maxDist : PERIMETER_MAX_PATH + PERIMETER_PAD + 2;
    const set = new Set();
    const dist = Object.create(null);
    if (!origin || origin.x == null || origin.y == null || !terrain) return {set, dist};
    const ox = origin.x;
    const oy = origin.y;
    const q = [ox, oy];
    const originKey = xyKey(ox, oy);
    set.add(originKey);
    dist[originKey] = 0;
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        // Mid-flood CPU gate, checked every 64 pops. Uses the same budget as
        // sealBudgetSpent without touching room state. Construction-direct runs
        // bypass it inside cpuBudgetExhausted, so layout stays deterministic.
        if ((qi & 127) === 0 && require('planState').cpuBudgetExhausted(require('planState').CPU_RESERVE_MINCUT)) break;
        const d = dist[xyKey(x, y)];
        if (d >= cap) continue;
        for (let i = 0; i < 8; i++) {
            const nx = x + OCTALS[i][0];
            const ny = y + OCTALS[i][1];
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const key = xyKey(nx, ny);
            if (set.has(key)) continue;
            if (isTerrainWall(terrain, nx, ny)) continue;
            const nd = d + 1;
            if (nd > chebyDistance(nx, ny, ox, oy) + PERIMETER_MAX_WRAP) continue;
            set.add(key);
            dist[key] = nd;
            q.push(nx, ny);
        }
    }
    // partial: the walk stopped on the CPU gate before its queue drained.
    return {set, dist, partial: qi < q.length};
}

function getHubWalkableFlood(room, maxDist) {
    const cap = maxDist != null ? maxDist : PERIMETER_MAX_PATH + PERIMETER_PAD + 2;
    const cacheKey = '_hubWalk8nw_' + cap;
    if (room._hubWalkTick === Game.time && room[cacheKey]) return room[cacheKey];
    const hub = room.hub;
    if (!hub) {
        const empty = {set: new Set(), dist: Object.create(null)};
        room[cacheKey] = empty;
        room._hubWalkTick = Game.time;
        return empty;
    }
    const result = floodWalkableFrom(Game.map.getRoomTerrain(room.name), hub, cap);
    if (result.partial) {
        // CPU ran out mid-flood. Never cache a partial walk set; mark the seal deferred
        // so the caller keeps the last complete ring.
        sealBudgetSpent(room);
        return result;
    }
    room[cacheKey] = result;
    room._hubWalkTick = Game.time;
    return result;
}

/** Cheby radius of non-road stamp tiles. Bunker is 5, compact core is 1. */
function templateStampRadius(template) {
    let r = 0;
    if (!template) return 4;
    for (let i = 0; i < template.length; i++) {
        const structure = template[i];
        if (!structure || structure.structureType === STRUCTURE_ROAD) continue;
        const pos = structure.pos || [];
        for (let j = 0; j < pos.length; j++) {
            const cr = chebyDistance(0, 0, pos[j].x, pos[j].y);
            if (cr > r) r = cr;
        }
    }
    return r || 4;
}

/**
 * How many of the 8 octants can walk from the hub to a room edge without
 * hitting terrain. Dead-end pockets have 1–3; open field has 8.
 */
function countOpenExitSectors(terrain, hx, hy) {
    let open = 0;
    for (let i = 0; i < 8; i++) {
        let x = hx;
        let y = hy;
        let hitEdge = false;
        const dx = OCTALS[i][0];
        const dy = OCTALS[i][1];
        for (let step = 0; step < 48; step++) {
            x += dx;
            y += dy;
            if (x <= 0 || x >= 49 || y <= 0 || y >= 49) {
                hitEdge = true;
                break;
            }
            if (isTerrainWall(terrain, x, y)) break;
        }
        if (hitEdge) open++;
    }
    return open;
}

/**
 * Walkable tiles on the cheby ring just outside a stamp. Cheap dead-end
 * proxy: a pocket backed by terrain has many ring tiles as walls.
 */
function countOpenStampRing(terrain, hx, hy, radius) {
    const r = (radius || 4) + 1;
    let open = 0;
    for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
            const x = hx + dx;
            const y = hy + dy;
            if (x < PERIMETER_EDGE || x > 49 - PERIMETER_EDGE
                || y < PERIMETER_EDGE || y > 49 - PERIMETER_EDGE) {
                open++;
                continue;
            }
            if (!isTerrainWall(terrain, x, y)) open++;
        }
    }
    return open;
}

function collectTemplateSeeds(hub, template) {
    const seeds = [];
    const seen = new Set();
    if (!hub) return seeds;
    addSeed(seeds, seen, hub.x, hub.y);
    if (!template) return seeds;
    for (let i = 0; i < template.length; i++) {
        const structure = template[i];
        if (!structure || structure.structureType === STRUCTURE_ROAD) continue;
        const pos = structure.pos || [];
        for (let j = 0; j < pos.length; j++) {
            addSeed(seeds, seen, hub.x + pos[j].x, hub.y + pos[j].y);
        }
    }
    return seeds;
}

function filterSeedsWithFlood(hub, seeds, flood) {
    const valid = [];
    if (!hub) return valid;
    for (let i = 0; i < seeds.length; i++) {
        const s = seeds[i];
        // Wrap-around extensions are dropped at addDynamicExtensionSeeds.
        // Labs / towers / core stamps must not use the stricter flood.set
        // membership (cardinal-only) — minPathDistNear is octal and is how
        // a lab cluster 8–14 from the hub stays inside the seal.
        const cheby = chebyDistance(s.x, s.y, hub.x, hub.y);
        if (cheby > PERIMETER_MAX_CHEBY) continue;
        const pathD = minPathDistNear(flood.dist, s.x, s.y);
        if (pathD === Infinity || pathD > PERIMETER_MAX_PATH) continue;
        if (pathD > cheby + PERIMETER_MAX_WRAP) continue;
        valid.push(s);
    }
    return valid;
}

function filterHubReachableSpots(spots, flood) {
    if (!spots || !spots.length) return spots || [];
    if (!flood || !flood.set) return [];
    const out = [];
    for (let i = 0; i < spots.length; i++) {
        const p = spots[i];
        if (touchesHubWalkable(flood.set, p.x, p.y)) out.push(p);
    }
    return out;
}

function getHubWalkableSet(room) {
    return getHubWalkableFlood(room).set;
}

/** True if (x,y) is walkable-from-hub or cardinally adjacent to that set. */
function touchesHubWalkable(hubWalkable, x, y) {
    if (!hubWalkable) return false;
    const key = xyKey(x, y);
    if (hubWalkable.has(key)) return true;
    for (let i = 0; i < 4; i++) {
        if (hubWalkable.has(xyKey(x + CARDINALS[i][0], y + CARDINALS[i][1]))) return true;
    }
    return false;
}

function isHubReachableTile(room, x, y) {
    if (!room || !room.hub) return false;
    return touchesHubWalkable(getHubWalkableSet(room), x, y);
}

function minPathDistNear(distMap, x, y) {
    let best = Infinity;
    const self = distMap[xyKey(x, y)];
    if (self != null) best = self;
    for (let i = 0; i < 8; i++) {
        const d = distMap[xyKey(x + OCTALS[i][0], y + OCTALS[i][1])];
        if (d != null && d < best) best = d;
    }
    return best;
}

function addSeed(seeds, seen, x, y) {
    if (x < 0 || x > 49 || y < 0 || y > 49) return;
    const key = xyKey(x, y);
    if (seen.has(key)) return;
    seen.add(key);
    seeds.push({x, y});
}

function dilateProtectSeeds(seeds, seen, pad) {
    if (!(pad > 0) || !seeds || !seeds.length) return;
    const origin = seeds.slice();
    for (let i = 0; i < origin.length; i++) {
        const s = origin[i];
        for (let dy = -pad; dy <= pad; dy++) {
            for (let dx = -pad; dx <= pad; dx++) {
                if (!dx && !dy) continue;
                const x = s.x + dx;
                const y = s.y + dy;
                if (x < 2 || y < 2 || x > 47 || y > 47) continue;
                addSeed(seeds, seen, x, y);
            }
        }
    }
}

function unpackPackedXY(packed) {
    if (!packed || !packed.length) return [];
    const tiles = [];
    for (let i = 0; i < packed.length; i++) {
        const n = packed[i];
        tiles.push({x: n % 50, y: Math.floor(n / 50)});
    }
    return tiles;
}

/**
 * Planned dynamic-extension tiles (packed plan, unfiltered).
 * getExtensionPositions drops occupied tiles, so the packed layer is the
 * authority for "where extensions belong" — including already-built ones.
 */
function getDynamicExtensionProtectTiles(room) {
    if (!room || !room.memory || !room.memory.dynamicLayout) return [];
    if (room._dynExtProtectTick === Game.time && room._dynExtProtectTiles) {
        return room._dynExtProtectTiles;
    }
    let tiles = [];
    try {
        const packed = require('planDoc').getLayerPacked(room, 'extensions');
        if (packed && packed.length) tiles = unpackPackedXY(packed);
    } catch (e) { /* ignore */
    }
    if (!tiles.length) {
        const cached = extensionPositionCache[room.name];
        if (cached && cached.length) tiles = cached;
    }
    if (!tiles.length) {
        try {
            tiles = require('planGeomExtensions').getExtensionPositions(room) || [];
        } catch (e) {
            tiles = [];
        }
    }
    const hub = room.hub;
    const flood = hub ? getHubWalkableFlood(room) : null;
    if (flood && flood.set && flood.set.size && tiles.length) {
        const kept = [];
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            if (flood.set.has(xyKey(t.x, t.y)) || touchesHubWalkable(flood.set, t.x, t.y)) {
                kept.push(t);
            }
        }
        tiles = kept;
    }
    room._dynExtProtectTiles = tiles;
    room._dynExtProtectTick = Game.time;
    return tiles;
}

function getDynamicExtensionKeySet(room) {
    if (!room || !room.memory || !room.memory.dynamicLayout) return null;
    if (room._dynExtKeySetTick === Game.time && room._dynExtKeySet) return room._dynExtKeySet;
    const set = new Set();
    const tiles = getDynamicExtensionProtectTiles(room);
    for (let i = 0; i < tiles.length; i++) set.add(xyKey(tiles[i].x, tiles[i].y));
    const exts = room.extensions || [];
    for (let i = 0; i < exts.length; i++) {
        const e = exts[i];
        if (e && e.pos) set.add(xyKey(e.pos.x, e.pos.y));
    }
    room._dynExtKeySet = set;
    room._dynExtKeySetTick = Game.time;
    return set;
}

function addHubComponentSeed(seeds, seen, x, y, flood) {
    if (flood && flood.set && flood.set.size) {
        if (!flood.set.has(xyKey(x, y)) && !touchesHubWalkable(flood.set, x, y)) return;
    }
    addSeed(seeds, seen, x, y);
}

function addDynamicExtensionSeeds(room, seeds, seen) {
    if (!room.memory || !room.memory.dynamicLayout) return;
    const flood = room.hub ? getHubWalkableFlood(room) : null;
    const hub = room.hub;
    // Compact packs are bounded by walk order (selectCompactExtensions), so
    // the whole planned pack goes inside the seal. The older sprawling packs
    // keep the cheby-6 cap that stopped them dragging the seal down corridors.
    let compact = false;
    try {
        compact = require('planGeomExtensions').compactPackEnabled(room);
    } catch (e) { compact = false; }
    const nearHub = (x, y) => !hub || compact || chebyDistance(x, y, hub.x, hub.y) <= 6;
    const planned = getDynamicExtensionProtectTiles(room);
    for (let i = 0; i < planned.length; i++) {
        if (!nearHub(planned[i].x, planned[i].y)) continue;
        addHubComponentSeed(seeds, seen, planned[i].x, planned[i].y, flood);
    }
    // a staged rebuild seals the new pack, not the retiring extensions
    if (room.memory.rebuild && room.memory.rebuild.on) return;
    const exts = room.extensions || [];
    for (let i = 0; i < exts.length; i++) {
        const e = exts[i];
        if (e && e.pos && nearHub(e.pos.x, e.pos.y)) addHubComponentSeed(seeds, seen, e.pos.x, e.pos.y, flood);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (s && s.pos && s.structureType === STRUCTURE_EXTENSION && nearHub(s.pos.x, s.pos.y)) {
            addHubComponentSeed(seeds, seen, s.pos.x, s.pos.y, flood);
        }
    }
}

/**
 * Tiles the seal must enclose. Includes built, sites, and planned positions
 * so recomputing cannot ignore work already placed or queued.
 * Dynamic rooms have no extension stamps on coreTemplate — seed the packed
 * extension plan (and live extensions/sites) the way bunkerTemplate already
 * seeds its stamp.
 */
function collectProtectSeeds(room, layout) {
    const seeds = [];
    const seen = new Set();
    const hub = room.hub;
    if (!hub) return seeds;
    addSeed(seeds, seen, hub.x, hub.y);

    if (roomLayoutMode(room) === 'fastfill') {
        const rot = fastfillRotationOf(room);
        const variant = fastfillVariantOf(room);
        const footprint = fastfillProtectSeeds(hub.x, hub.y, rot, variant);
        const extraCap = PERIMETER_MAX_CHEBY - FASTFILL_STANDOFF_CORE;
        for (let i = 0; i < footprint.length; i++) {
            const t = footprint[i];
            const kind = t.kind;
            if ((kind === 'ext' || kind === 'extension' || kind === STRUCTURE_EXTENSION)
                && chebyDistance(t.x, t.y, hub.x, hub.y) > extraCap) continue;
            addSeed(seeds, seen, t.x, t.y);
        }
        // Only the fastfill template extensions. Backfill tiles inside the
        // same chebyshev still pulled the seal out (E8N1, E12S5).
        try {
            const terrain = typeof Game !== 'undefined' && Game.map && Game.map.getRoomTerrain
                ? Game.map.getRoomTerrain(room.name) : null;
            const planned = require('planTemplates').fastfillExtensionTiles(hub.x, hub.y, null, rot, terrain, variant) || [];
            const allowed = new Set();
            for (let i = 0; i < planned.length; i++) {
                allowed.add(planned[i].x + ',' + planned[i].y);
            }
            const packed = require('planDoc').getLayerPacked(room, 'extensions');
            const extraCap = PERIMETER_MAX_CHEBY - FASTFILL_STANDOFF_CORE;
            if (packed && packed.length) {
                for (let i = 0; i < packed.length; i++) {
                    const n = packed[i];
                    const x = n % 50;
                    const y = Math.floor(n / 50);
                    if (!allowed.has(x + ',' + y)) continue;
                    if (chebyDistance(x, y, hub.x, hub.y) > extraCap) continue;
                    addSeed(seeds, seen, x, y);
                }
            }
        } catch (e) { /* plan doc optional */
        }
    } else {
        const tmpl = layout || (room.memory.dynamicLayout ? coreTemplate : bunkerTemplate);
        if (tmpl) {
            for (let i = 0; i < tmpl.length; i++) {
                const structure = tmpl[i];
                if (!structure || structure.structureType === STRUCTURE_ROAD) continue;
                const pos = structure.pos || [];
                for (let j = 0; j < pos.length; j++) {
                    addSeed(seeds, seen, hub.x + pos[j].x, hub.y + pos[j].y);
                }
            }
        }
        addDynamicExtensionSeeds(room, seeds, seen);
    }

    const labCache = room.memory && room.memory.labClusterCache;
    const baseLabs = !!(labCache && labCache.base && labCache.tiles && labCache.tiles.length);
    if (!baseLabs && !room._protectSkipLabs) {
        if (labCache && labCache.tiles && labCache.tiles.length) {
            for (let i = 0; i < labCache.tiles.length; i++) {
                const t = labCache.tiles[i] | 0;
                addSeed(seeds, seen, t % 50, (t / 50) | 0);
            }
        } else {
            const labHub = resolveLabHubXY(room);
            let cap = 10;
            const plan = room.memory && room.memory.plan;
            if (plan && plan.anchors && plan.anchors.labCap != null) cap = plan.anchors.labCap | 0;
            else if (room.memory && room.memory.labCap != null) cap = room.memory.labCap | 0;
            if (labHub && labTemplate && cap >= 10) {
                for (let i = 0; i < labTemplate.length; i++) {
                    addSeed(seeds, seen, labHub.x + labTemplate[i].x, labHub.y + labTemplate[i].y);
                }
            }
        }
    }

    const towers = resolveTowerHubList(room);
    for (let i = 0; i < towers.length; i++) {
        // A tower in the exit pocket must not drag the seal out to it.
        if (chebyDistance(towers[i].x, towers[i].y, hub.x, hub.y) > 8) continue;
        addSeed(seeds, seen, towers[i].x, towers[i].y);
    }

    // A staged rebuild seals the new layout: retiring off-plan structures do
    // not pull the min-cut out to the old core.
    let offPlan = null;
    try {
        const pd = require('planDoc');
        if (pd.rebuildActive(room)) offPlan = (s) => pd.rebuildOnPlan(room, s.structureType, s.pos) === false;
    } catch (e) { offPlan = null; }
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos || !isPrimaryHubType(s.structureType)) continue;
        if (baseLabs && s.structureType === STRUCTURE_LAB) continue;
        if (offPlan && offPlan(s)) continue;
        if (s.structureType === STRUCTURE_LINK && chebyDistance(s.pos.x, s.pos.y, hub.x, hub.y) > 4) continue;
        addSeed(seeds, seen, s.pos.x, s.pos.y);
    }

    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos || !isPrimaryHubType(s.structureType)) continue;
        if (baseLabs && s.structureType === STRUCTURE_LAB) continue;
        if (s.structureType === STRUCTURE_LINK && chebyDistance(s.pos.x, s.pos.y, hub.x, hub.y) > 4) continue;
        addSeed(seeds, seen, s.pos.x, s.pos.y);
    }

    if (roomLayoutMode(room) === 'fastfill') {
        // Grow the hub blob so core/towers/extensions sit behind the seal,
        // but never seed the exit strip — that is how open maps ballooned
        // to a room-sized interior and tight maps walled remotes in.
        const kept = [];
        const keptSeen = new Set();
        for (let i = 0; i < seeds.length; i++) {
            const s = seeds[i];
            if (Math.min(s.x, s.y, 49 - s.x, 49 - s.y) < PERIMETER_EDGE + 1) continue;
            addSeed(kept, keptSeen, s.x, s.y);
        }
        seeds.length = 0;
        seen.clear();
        for (let i = 0; i < kept.length; i++) addSeed(seeds, seen, kept[i].x, kept[i].y);
        dilateProtectSeeds(seeds, seen, FASTFILL_STANDOFF_CORE);
        for (let i = seeds.length - 1; i >= 0; i--) {
            const s = seeds[i];
            if (Math.min(s.x, s.y, 49 - s.x, 49 - s.y) >= PERIMETER_EDGE + 1) continue;
            seen.delete(xyKey(s.x, s.y));
            seeds.splice(i, 1);
        }
    }

    return seeds;
}

function hashProtectSeeds(seeds) {
    const keys = [];
    for (let i = 0; i < seeds.length; i++) keys.push(xyKey(seeds[i].x, seeds[i].y));
    keys.sort();
    let h = 0;
    const s = keys.join('|');
    for (let i = 0; i < s.length; i++) {
        h = ((h << 5) - h) + s.charCodeAt(i);
        h |= 0;
    }
    return (h >>> 0).toString(36) + ':' + keys.length;
}

function protectSeedFingerprint(room, layout) {
    if (!room) return '';
    const layoutMode = roomLayoutMode(room);
    const kind = layoutMode === 'fastfill' ? 'f' : (layoutMode === 'dynamic' ? 'd' : 'b');
    if (room._protectFpTick === Game.time && room._protectFpKind === kind && room._protectFp) {
        return room._protectFp;
    }
    const fp = PERIMETER_PLAN_REV + ':' + hashProtectSeeds(collectProtectSeeds(room, layout));
    room._protectFp = fp;
    room._protectFpTick = Game.time;
    room._protectFpKind = kind;
    return fp;
}

function coreSealTiles(room) {
    const tiles = [];
    const hub = room && room.hub;
    if (!hub) return tiles;
    tiles.push({x: hub.x, y: hub.y});
    const mode = roomLayoutMode(room);
    if (mode === 'fastfill') {
        const core = geomForRoom(room).core || [];
        for (let i = 0; i < core.length; i++) {
            const o = core[i];
            if (!o) continue;
            if (o.structureType !== STRUCTURE_SPAWN && o.structureType !== STRUCTURE_STORAGE
                && o.structureType !== STRUCTURE_TERMINAL) continue;
            tiles.push({x: hub.x + o.x, y: hub.y + o.y});
        }
    } else {
        const tmpl = mode === 'dynamic' ? coreTemplate : bunkerTemplate;
        if (tmpl) {
            for (let i = 0; i < tmpl.length; i++) {
                const entry = tmpl[i];
                if (!entry || (entry.structureType !== STRUCTURE_SPAWN
                    && entry.structureType !== STRUCTURE_STORAGE
                    && entry.structureType !== STRUCTURE_TERMINAL)) continue;
                const pos = entry.pos || [];
                for (let j = 0; j < pos.length; j++) {
                    tiles.push({x: hub.x + pos[j].x, y: hub.y + pos[j].y});
                }
            }
        }
    }
    return tiles;
}

function sealHoldsCore(room, result) {
    if (!room || !result || !result.spots) return false;
    const interior = result.interior;
    const spots = new Set();
    for (let i = 0; i < result.spots.length; i++) {
        const p = result.spots[i];
        if (p) spots.add(xyKey(p.x, p.y));
    }
    const tiles = coreSealTiles(room);
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (t.x < 0 || t.x > 49 || t.y < 0 || t.y > 49) continue;
        const key = xyKey(t.x, t.y);
        if (interior && interior.has && interior.has(key)) continue;
        if (spots.has(key)) continue;
        return false;
    }
    return tiles.length > 0;
}

function coreSealFingerprint(room) {
    const tiles = coreSealTiles(room);
    const seen = {};
    const keys = [];
    const structs = (room && room.structures) || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        if (s.structureType !== STRUCTURE_SPAWN && s.structureType !== STRUCTURE_STORAGE
            && s.structureType !== STRUCTURE_TERMINAL) continue;
        tiles.push({x: s.pos.x, y: s.pos.y});
    }
    for (let i = 0; i < tiles.length; i++) {
        const key = xyKey(tiles[i].x, tiles[i].y);
        if (seen[key]) continue;
        seen[key] = 1;
        keys.push(key);
    }
    keys.sort();
    return keys.join('|');
}

function storePerimeterSeedFp(room, layout) {
    if (!room || !room.memory) return;
    room.memory.perimeterSeedFp = protectSeedFingerprint(room, layout);
    room.memory.perimeterCoreFp = coreSealFingerprint(room);
    room.memory.perimeterPlanRev = PERIMETER_PLAN_REV;
    delete room.memory.perimeterFailFp;
    delete room.memory.perimeterFailTick;
}

const PERIMETER_FAIL_RETRY = 1500;

function storePerimeterFail(room, layout) {
    if (!room || !room.memory) return;
    room.memory.perimeterFailFp = protectSeedFingerprint(room, layout);
    room.memory.perimeterFailTick = Game.time;
}

function perimeterFailIsCurrent(room, layout) {
    if (!room || !room.memory) return false;
    const fp = room.memory.perimeterFailFp;
    const tick = room.memory.perimeterFailTick;
    if (!fp || tick == null) return false;
    if (Game.time - tick > PERIMETER_FAIL_RETRY) return false;
    return fp === protectSeedFingerprint(room, layout);
}

function perimeterCacheValid(room, layout) {
    if (!room || !hasPerimeterSpots(room.name)) return false;
    if (!room.memory) return false;
    if (room.memory.perimeterPlanRev !== PERIMETER_PLAN_REV) return false;
    return room.memory.perimeterSeedFp === protectSeedFingerprint(room, layout);
}

function filterValidSeeds(room, seeds, flood) {
    // Labs past the hub distance cap stay outside the seal. A second ring
    // around them grew gen-controller-corner from 62 ramparts to 276.
    return filterSeedsWithFlood(room.hub, seeds, flood);
}

/**
 * Walkable tiles that can reach a room edge without stepping on interior.
 * Used so the contour only sits on the exit-facing frontier — not the back
 * wall of a dead-end pocket that only leads back through the hub.
 */
function floodExteriorFromExits(terrain, interior) {
    const exterior = new Set();
    const q = [];
    const seed = (x, y) => {
        const k = xyKey(x, y);
        if (interior.has(k) || exterior.has(k)) return;
        if (isTerrainWall(terrain, x, y)) return;
        exterior.add(k);
        q.push(x, y);
    };
    for (let i = 0; i < 50; i++) {
        seed(i, 0);
        seed(i, 49);
        seed(0, i);
        seed(49, i);
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let i = 0; i < 8; i++) {
            const nx = x + OCTALS[i][0];
            const ny = y + OCTALS[i][1];
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const k = xyKey(nx, ny);
            if (exterior.has(k) || interior.has(k)) continue;
            if (isTerrainWall(terrain, nx, ny)) continue;
            exterior.add(k);
            q.push(nx, ny);
        }
    }
    return exterior;
}

function touchesInterior(interior, x, y) {
    for (let i = 0; i < 8; i++) {
        if (interior.has(xyKey(x + OCTALS[i][0], y + OCTALS[i][1]))) return true;
    }
    return false;
}

function isValidContourTile(x, y, interior, terrain, exterior) {
    if (x < PERIMETER_EDGE || x > 49 - PERIMETER_EDGE || y < PERIMETER_EDGE || y > 49 - PERIMETER_EDGE) {
        return false;
    }
    const k = xyKey(x, y);
    if (interior.has(k)) return false;
    if (isTerrainWall(terrain, x, y)) return false;
    if (exterior && !exterior.has(k)) return false;
    return touchesInterior(interior, x, y);
}

function computeContourSpots(interior, terrain, exterior) {
    if (!exterior) exterior = floodExteriorFromExits(terrain, interior);
    const spots = [];
    const seen = new Set();
    const edgeMax = 49 - PERIMETER_EDGE;
    for (const key of interior) {
        const comma = key.indexOf(',');
        const x = Number(key.slice(0, comma));
        const y = Number(key.slice(comma + 1));
        for (let i = 0; i < 8; i++) {
            const nx = x + OCTALS[i][0];
            const ny = y + OCTALS[i][1];
            if (nx < PERIMETER_EDGE || nx > edgeMax || ny < PERIMETER_EDGE || ny > edgeMax) continue;
            const nkey = xyKey(nx, ny);
            if (interior.has(nkey) || seen.has(nkey)) continue;
            if (isTerrainWall(terrain, nx, ny)) continue;
            // Enclosed pocket: reachable from hub-side only. Not a real hole.
            if (!exterior.has(nkey)) continue;
            seen.add(nkey);
            spots.push({x: nx, y: ny});
        }
    }
    return spots;
}

/** Built + site barrier tiles. Plan cache is cleared before recompute, so world is the snap source. */
function collectExistingBarrierKeys(room) {
    const set = new Set();
    const barriers = room.barriers || [];
    for (let i = 0; i < barriers.length; i++) {
        const b = barriers[i];
        if (b && b.pos) set.add(xyKey(b.pos.x, b.pos.y));
    }
    if (!set.size) {
        const ramparts = room.ramparts || [];
        for (let i = 0; i < ramparts.length; i++) {
            if (ramparts[i] && ramparts[i].pos) set.add(xyKey(ramparts[i].pos.x, ramparts[i].pos.y));
        }
        const walls = room.constructedWalls || [];
        for (let i = 0; i < walls.length; i++) {
            if (walls[i] && walls[i].pos) set.add(xyKey(walls[i].pos.x, walls[i].pos.y));
        }
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos) continue;
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) continue;
        set.add(xyKey(s.pos.x, s.pos.y));
    }
    return set;
}

/**
 * If the ideal contour shifted one tile, keep an existing exit-facing barrier
 * instead of abandoning a built/site tile and opening a hole.
 * Never drop a still-buildable contour tile — replacing P with neighbor N
 * punched 1-tile holes once any adjacent wall existed.
 */
function snapSpotsToExisting(room, spots, interior, terrain, exterior, hubWalkable) {
    if (!spots || !spots.length) return spots || [];
    // The old ring must not pin a staged rebuild's new seal.
    if (room && room.memory && room.memory.rebuild && room.memory.rebuild.on) return spots;
    const existing = collectExistingBarrierKeys(room);
    if (!existing.size) return spots;

    const reachable = (x, y) => !hubWalkable || touchesHubWalkable(hubWalkable, x, y);
    const snapped = [];
    const used = new Set();
    const push = (x, y) => {
        const k = xyKey(x, y);
        if (used.has(k)) return;
        used.add(k);
        snapped.push({x, y});
    };

    for (let i = 0; i < spots.length; i++) {
        const p = spots[i];
        // Keep P only when it is still a valid hub-reachable contour tile.
        // Existing off-contour barriers must not pin the plan to an old ring.
        if (isValidContourTile(p.x, p.y, interior, terrain, exterior) && reachable(p.x, p.y)) {
            push(p.x, p.y);
            continue;
        }
        // P is unbuildable — substitute an adjacent existing contour barrier if one exists.
        for (let j = 0; j < 8; j++) {
            const nx = p.x + OCTALS[j][0];
            const ny = p.y + OCTALS[j][1];
            if (!existing.has(xyKey(nx, ny))) continue;
            if (!isValidContourTile(nx, ny, interior, terrain, exterior)) continue;
            if (!reachable(nx, ny)) continue;
            push(nx, ny);
            break;
        }
    }
    return snapped;
}

/**
 * Interior must stay inside [3,46] so the exit-facing contour can sit on
 * buildable tiles at 2/47. Plan filter rejects x/y <= 1 and >= 49; placing
 * on 0/1/48/49 is invalid, so an interior that reaches the strip leaves a gap.
 */
function perimeterInteriorInset() {
    return PERIMETER_EDGE + 1;
}

/**
 * Interior = hub-walkable tiles inside the padded bounding box of protect seeds.
 * Grows only as far as the seeds, not a full radius ball in empty directions.
 */
function computeSeedWrapInterior(hub, valid, flood, pad) {
    const interior = new Set();
    let x1 = hub.x;
    let y1 = hub.y;
    let x2 = hub.x;
    let y2 = hub.y;
    const pts = valid && valid.length ? valid : [{x: hub.x, y: hub.y}];
    for (let i = 0; i < pts.length; i++) {
        const s = pts[i];
        if (s.x < x1) x1 = s.x;
        if (s.y < y1) y1 = s.y;
        if (s.x > x2) x2 = s.x;
        if (s.y > y2) y2 = s.y;
    }
    const inset = perimeterInteriorInset();
    x1 = Math.max(inset, x1 - pad);
    y1 = Math.max(inset, y1 - pad);
    x2 = Math.min(49 - inset, x2 + pad);
    y2 = Math.min(49 - inset, y2 + pad);
    if (x1 > x2) {
        x1 = inset;
        x2 = 49 - inset;
    }
    if (y1 > y2) {
        y1 = inset;
        y2 = 49 - inset;
    }

    for (const key of flood.set) {
        const comma = key.indexOf(',');
        const x = Number(key.slice(0, comma));
        const y = Number(key.slice(comma + 1));
        if (x >= x1 && x <= x2 && y >= y1 && y <= y2) interior.add(key);
    }
    interior.add(xyKey(hub.x, hub.y));
    stripEdgeInterior(interior, inset, xyKey(hub.x, hub.y));
    return {
        interior,
        bounds: {x1, y1, x2, y2},
        radius: Math.max(x2 - x1, y2 - y1),
    };
}

function stripEdgeInterior(interior, inset, keepKey) {
    const drop = [];
    for (const key of interior) {
        if (key === keepKey) continue;
        const comma = key.indexOf(',');
        const x = Number(key.slice(0, comma));
        const y = Number(key.slice(comma + 1));
        if (structureDistToEdge(x, y) < inset) drop.push(key);
    }
    for (let i = 0; i < drop.length; i++) interior.delete(drop[i]);
}

/**
 * @param {string} roomName
 * @param {Array<{x:number,y:number}>} protectTiles
 * @param {Set<string>} [region] 'x,y' keys the seal must stay inside (hub
 *   walk flood). Tiles outside act as exits, so an open room gets a core ring
 *   instead of a whole-room exit wall that drags tower hubs across the room.
 */
function computeMinCutSpots(roomName, protectTiles, region) {
    if (!roomName || !protectTiles || !protectTiles.length) return [];
    const tiles = [];
    const seen = new Set();
    for (let i = 0; i < protectTiles.length; i++) {
        const t = protectTiles[i];
        if (!t) continue;
        if (t.x < 2 || t.x > 47 || t.y < 2 || t.y > 47) continue;
        const k = xyKey(t.x, t.y);
        if (seen.has(k)) continue;
        seen.add(k);
        tiles.push({x: t.x, y: t.y});
    }
    if (!tiles.length) return [];
    try {
        const ps = require('planState');
        if (!ps.constructionLayoutRun() && typeof ps.plannerTickBudgetExhausted === 'function'
            && ps.plannerTickBudgetExhausted()) {
            return {pending: true};
        }
    } catch (e) { /* isolated tests */ }
    noteMinCut();
    const cutRoom = typeof Game !== 'undefined' && Game.rooms && Game.rooms[roomName];
    if (cutRoom) cutRoom._heavyPlan = Game.time;
    let positions;
    // The seal may only use tiles a barrier can legally go on. Tell the
    // solver up front instead of dropping illegal tiles after the solve:
    // dropping the old PERIMETER_EDGE margin tiles (x/y 1 and 48) and
    // source/controller/mineral tiles left holes beside exits that the leak
    // plug could not close either, so leaking 'mincut-tiles-plugged' seals were
    // cached. Natural tiles stay walkable in the model so the solver agrees with
    // findHubLeakPath / floodInteriorFromHub.
    const room = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[roomName] : null;
    const terrain = Game.map.getRoomTerrain(roomName);
    const cutOpts = {
        noCut: (x, y) => !barrierLegalXY(terrain, x, y) || !!(room && isNaturalUnbuildableXY(room, x, y)),
        sink: region && region.size ? (x, y) => !region.has(xyKey(x, y)) : null,
        shouldYield: () => {
            try {
                const ps = require('planState');
                if (ps.constructionLayoutRun()) return false;
                return typeof ps.plannerTickBudgetExhausted === 'function'
                    && ps.plannerTickBudgetExhausted();
            } catch (e) {
                return false;
            }
        },
    };
    try {
        positions = mincut.GetCutTilesFromTiles(roomName, tiles, undefined, cutOpts);
    } catch (e) {
        return null;
    }
    if (positions && positions.pending) return {pending: true};
    if (!positions) return null;
    const spots = [];
    const used = new Set();
    for (let i = 0; i < positions.length; i++) {
        const p = positions[i];
        if (!p) continue;
        if (!barrierLegalXY(terrain, p.x, p.y)) continue;
        const k = xyKey(p.x, p.y);
        if (used.has(k)) continue;
        used.add(k);
        spots.push({x: p.x, y: p.y});
    }
    return spots;
}

function floodInteriorFromHub(terrain, hub, cutSet) {
    const interior = new Set();
    if (!hub || !terrain) return interior;
    const hubKey = xyKey(hub.x, hub.y);
    if (cutSet && cutSet.has(hubKey)) {
        interior.add(hubKey);
        return interior;
    }
    interior.add(hubKey);
    const q = [hub.x, hub.y];
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let i = 0; i < 8; i++) {
            const nx = x + OCTALS[i][0];
            const ny = y + OCTALS[i][1];
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const key = xyKey(nx, ny);
            if (interior.has(key) || (cutSet && cutSet.has(key))) continue;
            if (isTerrainWall(terrain, nx, ny)) continue;
            interior.add(key);
            q.push(nx, ny);
        }
    }
    return interior;
}

/**
 * Hard CPU gate for seal work. True when the tick cannot afford one more heavy
 * BFS or min-cut before tickLimit. Marks room._sealDeferred so callers never
 * cache a half-finished ring as the plan.
 */
function sealBudgetSpent(room, reserve) {
    if (room && room._sealDeferred === Game.time) return true;
    const state = require('planState');
    const spent = state.cpuBudgetExhausted(reserve != null ? reserve : state.CPU_RESERVE_MINCUT);
    if (spent && room) room._sealDeferred = Game.time;
    return spent;
}

function findHubLeakPath(terrain, hub, spotSet) {
    if (!hub || !terrain) return null;
    const hubKey = xyKey(hub.x, hub.y);
    const seen = new Set([hubKey]);
    const q = [hub.x, hub.y];
    const parent = Object.create(null);
    let qi = 0;
    let leakKey = null;
    while (qi < q.length && !leakKey) {
        const x = q[qi++];
        const y = q[qi++];
        // Mid-BFS CPU gate. An abort is unknown, not "sealed", so return undefined.
        // Callers treat undefined as an incomplete check and defer the seal.
        if ((qi & 127) === 0) {
            const state = require('planState');
            if (state.cpuBudgetExhausted(state.CPU_RESERVE_MINCUT)) return undefined;
        }
        if (x === 0 || y === 0 || x === 49 || y === 49) {
            leakKey = xyKey(x, y);
            break;
        }
        for (let i = 0; i < 8; i++) {
            const nx = x + OCTALS[i][0];
            const ny = y + OCTALS[i][1];
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const key = xyKey(nx, ny);
            if (seen.has(key) || (spotSet && spotSet.has(key))) continue;
            if (isTerrainWall(terrain, nx, ny)) continue;
            seen.add(key);
            parent[key] = xyKey(x, y);
            if (nx === 0 || ny === 0 || nx === 49 || ny === 49) {
                leakKey = key;
                break;
            }
            q.push(nx, ny);
        }
    }
    if (!leakKey) return null;
    const path = [];
    let cur = leakKey;
    let guard = 0;
    while (cur && guard++ < 2500) {
        const comma = cur.indexOf(',');
        path.push({x: Number(cur.slice(0, comma)), y: Number(cur.slice(comma + 1))});
        if (cur === hubKey) break;
        cur = parent[cur];
    }
    return path;
}

function hubLeaksToExit(terrain, hub, spotSet) {
    return !!findHubLeakPath(terrain, hub, spotSet);
}

function plugHubLeaks(terrain, hub, spots, room) {
    const out = spots ? spots.slice() : [];
    const spotSet = new Set();
    for (let i = 0; i < out.length; i++) spotSet.add(xyKey(out[i].x, out[i].y));
    const hubKey = hub ? xyKey(hub.x, hub.y) : '';
    for (let n = 0; n < 24; n++) {
        // Hard gate before every BFS, including the first. A stop leaves the leak
        // check incomplete; the caller defers instead of caching a half-sealed ring.
        if (sealBudgetSpent(room, require('planState').CPU_RESERVE_BFS)) {
            if (room) room._sealDeferred = Game.time;
            break;
        }
        const path = findHubLeakPath(terrain, hub, spotSet);
        if (path === undefined) {
            // CPU ran out mid-BFS. Keep the spots placed so far and defer the seal.
            if (room) room._sealDeferred = Game.time;
            return out;
        }
        if (!path) return out;
        // path is exit → hub. First buildable tile closes the hole even if it
        // currently sits in the flooded interior (that is the leak).
        let added = false;
        for (let i = 0; i < path.length; i++) {
            const t = path[i];
            if (!barrierLegalXY(terrain, t.x, t.y)) continue;
            const k = xyKey(t.x, t.y);
            if (spotSet.has(k) || k === hubKey) continue;
            if (isTerrainWall(terrain, t.x, t.y)) continue;
            if (room) {
                const pos = new RoomPosition(t.x, t.y, room.name);
                if (!isPerimeterPlanTile(pos)) continue;
            }
            spotSet.add(k);
            out.push({x: t.x, y: t.y});
            added = true;
            break;
        }
        if (!added) break;
    }
    return out;
}

function interiorBounds(interior, hub) {
    let x1 = hub ? hub.x : 49;
    let y1 = hub ? hub.y : 49;
    let x2 = hub ? hub.x : 0;
    let y2 = hub ? hub.y : 0;
    for (const key of interior) {
        const comma = key.indexOf(',');
        const x = Number(key.slice(0, comma));
        const y = Number(key.slice(comma + 1));
        if (x < x1) x1 = x;
        if (y < y1) y1 = y;
        if (x > x2) x2 = x;
        if (y > y2) y2 = y;
    }
    return {x1, y1, x2, y2};
}

function contourFallbackPerimeter(room, hub, valid, flood, terrain) {
    const wrap = computeSeedWrapInterior(hub, valid, flood, perimeterPadFor(room));
    const interior = wrap.interior;
    const exterior = floodExteriorFromExits(terrain, interior);
    let spots = computeContourSpots(interior, terrain, exterior);
    spots = filterHubReachableSpots(spots, flood);
    spots = snapSpotsToExisting(room, spots, interior, terrain, exterior, flood.set);
    spots = filterPerimeterBarrierSpots(room, spots);
    spots = plugHubLeaks(terrain, hub, spots, room);
    spots = filterPerimeterBarrierSpots(room, spots);
    spots = filterHubReachableSpots(spots, flood);
    return {spots, interior, bounds: wrap.bounds, radius: wrap.radius, algorithm: 'hub-floodfill-nowrap'};
}

/**
 * Whole-room min-cut of protect seeds → hub-side interior → walkway.
 * Floodfill contour is fallback when min-cut fails or leaks.
 */
function computeFloodfillPerimeter(room, layout) {
    const hub = room.hub;
    const empty = {spots: [], interior: new Set(), radius: 0, seeds: 0, validSeeds: 0, bounds: null};
    if (!hub) return empty;
    // Hard tickLimit gate. _sealForce does not bypass it; forced work spreads across ticks.
    if (sealBudgetSpent(room)) {
        empty.aborted = true;
        empty.deferred = 'cpu';
        return empty;
    }
    if (!room._sealForce && (plannerShouldStop() || !canAffordMinCut())) {
        empty.aborted = true;
        return empty;
    }
    // Hot tick: do not start min-cut + leak plugging. Retry on a later tick.
    if (!room._sealForce && rampartCpuHigh()) {
        empty.aborted = true;
        empty.deferred = 'cpu';
        return empty;
    }

    const terrain = Game.map.getRoomTerrain(room.name);
    const flood = getHubWalkableFlood(room, PERIMETER_MAX_PATH + perimeterPadFor(room) + 2);
    const seeds = collectProtectSeeds(room, layout);
    const valid = filterValidSeeds(room, seeds, flood);
    const protect = valid.length ? valid : [{x: hub.x, y: hub.y}];

    if (sealBudgetSpent(room)) {
        empty.aborted = true;
        empty.deferred = 'cpu';
        return empty;
    }
    // Whole-room cut first so the seal can use natural chokes. If that cut
    // only closes the exits (open room, interior ~ whole room), redo it inside
    // the hub walk region so the seal is a core ring. A whole-room wall drags
    // tower hubs out to the exits and leaves the core towers/labs unplaced.
    let spots = computeMinCutSpots(room.name, protect);
    if (spots && spots.pending) {
        empty.aborted = true;
        empty.deferred = 'cpu';
        return empty;
    }
    if (spots && spots.length) {
        const wholeCut = new Set();
        for (let i = 0; i < spots.length; i++) wholeCut.add(xyKey(spots[i].x, spots[i].y));
        const wholeInterior = floodInteriorFromHub(terrain, hub, wholeCut);
        if (sealBudgetSpent(room)) {
            empty.aborted = true;
            empty.deferred = 'cpu';
            return empty;
        }
        if (wholeInterior.size > SEAL_MAX_INTERIOR) {
            let x1 = 50, y1 = 50, x2 = 0, y2 = 0;
            for (let i = 0; i < protect.length; i++) {
                const s = protect[i];
                if (s.x < x1) x1 = s.x;
                if (s.y < y1) y1 = s.y;
                if (s.x > x2) x2 = s.x;
                if (s.y > y2) y2 = s.y;
            }
            const span = Math.max(x2 - x1, y2 - y1);
            const hubEdge = Math.min(hub.x, hub.y, 49 - hub.x, 49 - hub.y);
            const wrap = computeSeedWrapInterior(hub, protect, flood, PERIMETER_PAD);
            let bounded = null;
            if (hubEdge >= 16 && span <= 28 && wrap.interior && wrap.interior.size) {
                bounded = computeMinCutSpots(room.name, protect, wrap.interior);
            }
            if (bounded && bounded.pending) {
                empty.aborted = true;
                empty.deferred = 'cpu';
                return empty;
            }
            if (!bounded || !bounded.length) {
                bounded = computeMinCutSpots(room.name, protect, flood.set);
            }
            if (bounded && bounded.pending) {
                empty.aborted = true;
                empty.deferred = 'cpu';
                return empty;
            }
            if (sealBudgetSpent(room)) {
                empty.aborted = true;
                empty.deferred = 'cpu';
                return empty;
            }
            if (bounded && bounded.length) {
                const boundCut = new Set();
                for (let i = 0; i < bounded.length; i++) boundCut.add(xyKey(bounded[i].x, bounded[i].y));
                const boundInterior = floodInteriorFromHub(terrain, hub, boundCut);
                if (boundInterior.size <= SEAL_MAX_INTERIOR
                    && boundInterior.size >= 40
                    && !hubLeaksToExit(terrain, hub, boundCut)) {
                    spots = bounded;
                } else {
                    spots = null;
                }
            } else {
                spots = null;
            }
        }
    }
    let interior = new Set();
    let bounds = null;
    let radius = 0;
    let algorithm = 'mincut-tiles';

    if (spots && spots.length) {
        for (let round = 0; round < 4; round++) {
            if (sealBudgetSpent(room)) {
                empty.aborted = true;
                empty.deferred = 'cpu';
                return empty;
            }
            const cutSet = new Set();
            for (let i = 0; i < spots.length; i++) cutSet.add(xyKey(spots[i].x, spots[i].y));
            interior = floodInteriorFromHub(terrain, hub, cutSet);
            spots = spots.filter(p => touchesInterior(interior, p.x, p.y));
            spots = filterPerimeterBarrierSpots(room, spots);
            const before = spots.length;
            spots = plugHubLeaks(terrain, hub, spots, room);
            spots = filterPerimeterBarrierSpots(room, spots);
            const sealed = new Set();
            for (let i = 0; i < spots.length; i++) sealed.add(xyKey(spots[i].x, spots[i].y));
            if (!hubLeaksToExit(terrain, hub, sealed)) break;
            if (spots.length === before) break;
        }
        const cutSet = new Set();
        for (let i = 0; i < spots.length; i++) cutSet.add(xyKey(spots[i].x, spots[i].y));
        interior = floodInteriorFromHub(terrain, hub, cutSet);
        const exterior = floodExteriorFromExits(terrain, interior);
        // Snapping to existing barriers is a reuse optimisation; it must not
        // open the ring. Keep the closed ring so a snap/plug pass that leaks
        // never replaces it (that is how 'mincut-tiles-plugged' seals with
        // holes got cached).
        const closedBeforeSnap = hubLeaksToExit(terrain, hub, cutSet) ? null : spots.slice();
        spots = snapSpotsToExisting(room, spots, interior, terrain, exterior, null);
        spots = filterPerimeterBarrierSpots(room, spots);
        spots = plugHubLeaks(terrain, hub, spots, room);
        spots = filterPerimeterBarrierSpots(room, spots);
        let sealed = new Set();
        for (let i = 0; i < spots.length; i++) sealed.add(xyKey(spots[i].x, spots[i].y));
        if (closedBeforeSnap && hubLeaksToExit(terrain, hub, sealed)) {
            spots = closedBeforeSnap;
            sealed = new Set();
            for (let i = 0; i < spots.length; i++) sealed.add(xyKey(spots[i].x, spots[i].y));
        }
        if (sealBudgetSpent(room)) {
            empty.aborted = true;
            empty.deferred = 'cpu';
            return empty;
        }
        if (spots.length) {
            if (hubLeaksToExit(terrain, hub, sealed)) algorithm = 'mincut-tiles-plugged';
            bounds = interiorBounds(interior, hub);
            radius = Math.max(bounds.x2 - bounds.x1, bounds.y2 - bounds.y1);
        } else {
            spots = null;
        }
    }

    if (spots && !spots.length && hubLeaksToExit(terrain, hub, new Set())) {
        spots = null;
    }
    // A leak check that aborted mid-BFS reads as "not leaking". Do not trust it.
    if (sealBudgetSpent(room)) {
        empty.aborted = true;
        empty.deferred = 'cpu';
        return empty;
    }
    if (!spots) {
        if (sealBudgetSpent(room)) {
            empty.aborted = true;
            empty.deferred = 'cpu';
            return empty;
        }
        if (!room._sealForce && plannerShouldStop()) {
            empty.aborted = true;
            return empty;
        }
        const fb = contourFallbackPerimeter(room, hub, valid, flood, terrain);
        if (sealBudgetSpent(room)) {
            empty.aborted = true;
            empty.deferred = 'cpu';
            return empty;
        }
        spots = fb.spots;
        interior = fb.interior;
        bounds = fb.bounds;
        radius = fb.radius;
        algorithm = fb.algorithm;
    }

    const walkway = computeWalkwayTiles(interior, spots, terrain);
    return {
        spots,
        walkway,
        interior,
        radius,
        bounds,
        seeds: seeds.length,
        validSeeds: valid.length,
        algorithm,
    };
}

/**
 * First interior ring: walkable interior tiles 8-adjacent to the seal.
 * Stored separately from ROOM_RAMPART_SPOTS so isInBunker / leak BFS still
 * treat the contour as the only ring.
 */
function computeWalkwayTiles(interior, spots, terrain) {
    const walkway = [];
    if (!interior || !interior.size || !spots || !spots.length) return walkway;
    const seal = new Set();
    for (let i = 0; i < spots.length; i++) {
        seal.add(xyKey(spots[i].x, spots[i].y));
    }
    const seen = new Set();
    for (let i = 0; i < spots.length; i++) {
        const p = spots[i];
        for (let j = 0; j < 8; j++) {
            const nx = p.x + OCTALS[j][0];
            const ny = p.y + OCTALS[j][1];
            if (nx < PERIMETER_EDGE || nx > 49 - PERIMETER_EDGE || ny < PERIMETER_EDGE || ny > 49 - PERIMETER_EDGE) {
                continue;
            }
            const k = xyKey(nx, ny);
            if (seen.has(k) || seal.has(k)) continue;
            if (!interior.has(k)) continue;
            if (isTerrainWall(terrain, nx, ny)) continue;
            seen.add(k);
            walkway.push({x: nx, y: ny});
        }
    }
    return walkway;
}

function storeWalkwaySpots(roomName, spotsStr, walkway) {
    walkwayCache[roomName] = {
        spotsStr: spotsStr || '',
        spots: walkway && walkway.length ? walkway : [],
    };
}

function computeWalkwayFromSpots(room, spots) {
    const walkway = [];
    if (!room || !spots || !spots.length) return walkway;
    const hub = room.hub;
    const terrain = Game.map.getRoomTerrain(room.name);
    const seal = new Set();
    for (let i = 0; i < spots.length; i++) seal.add(xyKey(spots[i].x, spots[i].y));
    const seen = new Set();
    for (let i = 0; i < spots.length; i++) {
        const p = spots[i];
        for (let j = 0; j < 8; j++) {
            const nx = p.x + OCTALS[j][0];
            const ny = p.y + OCTALS[j][1];
            if (nx < PERIMETER_EDGE || nx > 49 - PERIMETER_EDGE || ny < PERIMETER_EDGE || ny > 49 - PERIMETER_EDGE) {
                continue;
            }
            const k = xyKey(nx, ny);
            if (seen.has(k) || seal.has(k)) continue;
            if (isTerrainWall(terrain, nx, ny)) continue;
            if (hub) {
                const sealCheby = chebyDistance(p.x, p.y, hub.x, hub.y);
                const tileCheby = chebyDistance(nx, ny, hub.x, hub.y);
                if (tileCheby > sealCheby) continue;
            }
            seen.add(k);
            walkway.push({x: nx, y: ny});
        }
    }
    return walkway;
}

function getWalkwaySpots(room) {
    if (!room || !room.name) return [];
    const spotsStr = (ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name]) || '';
    const cached = walkwayCache[room.name];
    if (cached && cached.spotsStr === spotsStr && cached.spots) return cached.spots;

    const spots = getPerimeterSpots(room.name);
    const walkway = spots.length ? computeWalkwayFromSpots(room, spots) : [];
    storeWalkwaySpots(room.name, spotsStr, walkway);
    return walkway;
}

function getWalkwayKeySet(room) {
    if (room._walkwayKeySetTick === Game.time && room._walkwayKeySet) return room._walkwayKeySet;
    const set = new Set();
    const spots = getWalkwaySpots(room);
    for (let i = 0; i < spots.length; i++) {
        const p = spots[i];
        if (p) set.add(xyKey(p.x, p.y));
    }
    room._walkwayKeySet = set;
    room._walkwayKeySetTick = Game.time;
    return set;
}

function isWalkwayTile(pos, room) {
    if (!pos || !room) return false;
    return getWalkwayKeySet(room).has(xyKey(pos.x, pos.y));
}

function roomControllerLevel(room) {
    return room && room.controller && room.controller.level != null ? room.controller.level : 0;
}

/** RCL8 extra layer (walkway, seal-wall conversion, outer teeth). Sites are cheap; wallers spend energy. */
function roomAllowsRcl8DefenseLayer(room) {
    return roomControllerLevel(room) >= 8;
}

function roomSafeForSealConversion(room) {
    if (!room) return false;
    if (room.memory && room.memory.dangerousAttack) return false;
    const intel = typeof INTEL !== 'undefined' ? INTEL[room.name] : null;
    if (intel && intel.threatLevel) return false;
    const hostiles = room.hostileCreeps || [];
    for (let i = 0; i < hostiles.length; i++) {
        const c = hostiles[i];
        if (!c) continue;
        if (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK) || c.hasActiveBodyparts(WORK)) {
            return false;
        }
    }
    return true;
}

function structureDistToEdge(x, y) {
    return Math.min(x, y, 49 - x, 49 - y);
}

function minDistToRoomExit(room, x, y) {
    const terrain = Game.map.getRoomTerrain(room.name);
    let min = Infinity;
    for (let i = 0; i < 50; i++) {
        if (!(terrain.get(i, 0) & TERRAIN_MASK_WALL)) {
            const d = chebyDistance(x, y, i, 0);
            if (d < min) min = d;
        }
        if (!(terrain.get(i, 49) & TERRAIN_MASK_WALL)) {
            const d = chebyDistance(x, y, i, 49);
            if (d < min) min = d;
        }
        if (!(terrain.get(0, i) & TERRAIN_MASK_WALL)) {
            const d = chebyDistance(x, y, 0, i);
            if (d < min) min = d;
        }
        if (!(terrain.get(49, i) & TERRAIN_MASK_WALL)) {
            const d = chebyDistance(x, y, 49, i);
            if (d < min) min = d;
        }
    }
    return min;
}

function nearPlannedSeal(room, x, y, dist) {
    const spots = getPerimeterSpots(room.name);
    if (!spots || !spots.length) return false;
    const max = dist != null ? dist : 1;
    for (let i = 0; i < spots.length; i++) {
        if (chebyDistance(x, y, spots[i].x, spots[i].y) <= max) return true;
    }
    return false;
}

/** Fighting-line structures only — not every tile near a terrain-backed map edge. */
function isBorderMinCutStructure(room, x, y) {
    if (nearPlannedSeal(room, x, y, 1)) return true;
    if (hasPerimeterSpots(room.name)) return false;
    return minDistToRoomExit(room, x, y) <= PERIMETER_BUILD_INSET;
}

function getBorderRampartTiles(room, layout) {
    const tiles = [];
    const seen = new Set();
    const add = (x, y) => {
        if (!isBorderMinCutStructure(room, x, y)) return;
        const key = xyKey(x, y);
        if (seen.has(key)) return;
        seen.add(key);
        tiles.push({x, y});
    };

    const plannedExt = getDynamicExtensionProtectTiles(room);
    for (let i = 0; i < plannedExt.length; i++) add(plannedExt[i].x, plannedExt[i].y);
    if (extensionPositionCache[room.name]) {
        for (const {x, y} of extensionPositionCache[room.name]) add(x, y);
    }
    for (const ext of room.extensions) add(ext.pos.x, ext.pos.y);
    for (const site of room.constructionSites) {
        if (site.structureType === STRUCTURE_EXTENSION) add(site.pos.x, site.pos.y);
    }
    // Fastfill/dynamic specials are placed after the seal freezes. A nuker
    // or factory on that line with no rampart is a melee-reachable hole.
    const specialTypes = {};
    specialTypes[STRUCTURE_FACTORY] = 1;
    specialTypes[STRUCTURE_NUKER] = 1;
    specialTypes[STRUCTURE_POWER_SPAWN] = 1;
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        if (specialTypes[structs[i].structureType]) add(structs[i].pos.x, structs[i].pos.y);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (specialTypes[sites[i].structureType]) add(sites[i].pos.x, sites[i].pos.y);
    }
    try {
        const assignments = require('planGeomExtensions').getDynamicSpecialAssignments(room) || [];
        for (let i = 0; i < assignments.length; i++) {
            if (specialTypes[assignments[i].structureType]) add(assignments[i].x, assignments[i].y);
        }
    } catch (e) { /* optional */ }

    const hub = room.hub;
    if (layout && hub) {
        for (const structure of layout) {
            for (const buildPos of structure.pos) {
                add(hub.x + buildPos.x, hub.y + buildPos.y);
            }
        }
    }

    for (const source of room.sources) {
        const container = Game.getObjectById(source.memory.container);
        if (container) add(container.pos.x, container.pos.y);
        const link = source.memory.link && Game.getObjectById(source.memory.link);
        if (link) add(link.pos.x, link.pos.y);
    }

    for (const tower of room.towers) add(tower.pos.x, tower.pos.y);
    for (const {x, y} of resolveTowerHubList(room)) add(x, y);

    return tiles;
}

// Tick-local corridor cache — findPathTo per source every ensure was a CPU bomb.
const rampartCorridorCache = Object.create(null);
const rampartExitCorridorCache = Object.create(null);
const rampartCorridorTick = Object.create(null);

function getRampartWalkCorridors(room) {
    const name = room.name;
    if (rampartCorridorTick[name] === Game.time && rampartCorridorCache[name]) {
        return rampartCorridorCache[name];
    }
    const keys = new Set();
    const hub = room.hub;
    if (!hub) {
        rampartCorridorCache[name] = keys;
        rampartExitCorridorCache[name] = new Set();
        rampartCorridorTick[name] = Game.time;
        return keys;
    }
    const addFullPath = (from) => {
        const path = from.findPathTo(hub, {ignoreCreeps: true, maxOps: 500, maxRooms: 1});
        for (const step of path) keys.add(xyKey(step.x, step.y));
    };
    const addTowerPath = (from) => {
        for (const step of getTowerCorridorPathSteps(from, hub)) {
            keys.add(xyKey(step.x, step.y));
        }
    };
    for (const tower of room.towers) addTowerPath(tower.pos);
    for (const {x, y} of resolveTowerHubList(room)) {
        addTowerPath(new RoomPosition(x, y, room.name));
    }
    for (const source of room.sources) {
        const container = source.memory && source.memory.container
            ? Game.getObjectById(source.memory.container)
            : null;
        if (!container) continue;
        addFullPath(container.pos);
        if (source.memory.accessReserved) {
            keys.add(xyKey(source.memory.accessReserved.x, source.memory.accessReserved.y));
        }
    }
    // Checkerboard walls on these paths seal the bunker from the inside.
    if (room.controller) addFullPath(room.controller.pos);
    if (room.thorium) addFullPath(room.thorium.pos);
    if (room.mineral) addFullPath(room.mineral.pos);
    addExitOwnerCorridors(room, keys);
    rampartCorridorCache[name] = keys;
    rampartCorridorTick[name] = Game.time;
    return keys;
}

/**
 * Natural tiles owners cannot stand on. Structures are ignored so the
 * intended remote path is the open-terrain walk; cut tiles on it become
 * ramparts, and the stamp must not put an extension on it.
 */
function exitPathNaturalBlocked(room) {
    const blocked = new Set();
    const add = (p) => {
        if (!p || p.x == null) return;
        blocked.add(xyKey(p.x, p.y));
    };
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) add(sources[i] && sources[i].pos);
    if (room.mineral) add(room.mineral.pos);
    if (room.controller) add(room.controller.pos);
    if (room.thorium) add(room.thorium.pos);
    return blocked;
}

/** Harvest stands are not a remote through-path. */
function exitPathHarvestBlocked(room) {
    const blocked = new Set();
    const addRing = (p) => {
        if (!p || p.x == null) return;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                blocked.add(xyKey(p.x + dx, p.y + dy));
            }
        }
    };
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) addRing(sources[i] && sources[i].pos);
    if (room.mineral) addRing(room.mineral.pos);
    return blocked;
}

/**
 * One shortest 8-connected open-terrain path from the hub to each exit side.
 * Cut tiles on these paths are ramparts (see choosePerimeterBarrierType).
 * Prefer a walk that already exists in the fastfill stamp (roads, not
 * cluster tiles). Only punch an extension hole when that walk cannot
 * reach the exit. A 1-tile terrain gate gets a shoulder so it is not
 * a traffic choke. Filler seats are never the path.
 */
function addExitOwnerCorridors(room, keys) {
    const exitKeys = new Set();
    rampartExitCorridorCache[room.name] = exitKeys;
    const hub = room.hub;
    if (!hub || !keys) return;
    const terrain = Game.map.getRoomTerrain(room.name);
    const want = {N: 0, S: 0, W: 0, E: 0};
    for (let i = 0; i < 50; i++) {
        if (!isTerrainWall(terrain, i, 0)) want.N = 1;
        if (!isTerrainWall(terrain, i, 49)) want.S = 1;
        if (!isTerrainWall(terrain, 0, i)) want.W = 1;
        if (!isTerrainWall(terrain, 49, i)) want.E = 1;
    }
    if (!(want.N + want.S + want.W + want.E)) return;
    const blocked = exitPathNaturalBlocked(room);
    const harvestKeys = exitPathHarvestBlocked(room);
    const seatKeys = new Set();
    const geom = geomForRoom(room);
    const seats = geom.seats || [];
    for (let i = 0; i < seats.length; i++) {
        seatKeys.add(xyKey(hub.x + seats[i].x, hub.y + seats[i].y));
    }
    const stampExtKeys = new Set();
    const stampExt = (geom.cluster || []).concat(geom.outer || []);
    for (let i = 0; i < stampExt.length; i++) {
        stampExtKeys.add(xyKey(hub.x + stampExt[i].x, hub.y + stampExt[i].y));
    }
    const hubKey = xyKey(hub.x, hub.y);
    const flood = (extraAvoid) => {
        const seen = new Set([hubKey]);
        const parent = Object.create(null);
        const found = Object.create(null);
        let remaining = want.N + want.S + want.W + want.E;
        const q = [hub.x, hub.y];
        let qi = 0;
        const markSide = (side, key) => {
            if (!side || !want[side] || found[side]) return;
            found[side] = key;
            remaining--;
        };
        while (qi < q.length && remaining) {
            const x = q[qi++];
            const y = q[qi++];
            const key = xyKey(x, y);
            if (y === 0) markSide('N', key);
            if (y === 49) markSide('S', key);
            if (x === 0) markSide('W', key);
            if (x === 49) markSide('E', key);
            if (!remaining) break;
            for (let i = 0; i < 8; i++) {
                const nx = x + OCTALS[i][0];
                const ny = y + OCTALS[i][1];
                if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
                const nkey = xyKey(nx, ny);
                if (seen.has(nkey) || extraAvoid.has(nkey)) continue;
                if (isTerrainWall(terrain, nx, ny)) continue;
                if (blocked.has(nkey)) continue;
                seen.add(nkey);
                parent[nkey] = key;
                q.push(nx, ny);
            }
        }
        return {found, parent};
    };
    const avoidStamp = new Set(seatKeys);
    for (const k of stampExtKeys) avoidStamp.add(k);
    for (const k of harvestKeys) avoidStamp.add(k);
    const preferred = flood(avoidStamp);
    const sides = ['N', 'S', 'W', 'E'];
    let missing = false;
    for (let s = 0; s < sides.length; s++) {
        if (want[sides[s]] && !preferred.found[sides[s]]) missing = true;
    }
    const avoidHarvest = new Set(seatKeys);
    for (const k of harvestKeys) avoidHarvest.add(k);
    const viaStamp = missing ? flood(avoidHarvest) : null;
    if (viaStamp) {
        missing = false;
        for (let s = 0; s < sides.length; s++) {
            if (want[sides[s]] && !preferred.found[sides[s]] && !viaStamp.found[sides[s]]) missing = true;
        }
    }
    const fallback = missing ? flood(new Set()) : null;
    const walkable = (x, y, allowStamp) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return false;
        if (isTerrainWall(terrain, x, y)) return false;
        const k = xyKey(x, y);
        if (blocked.has(k) || seatKeys.has(k)) return false;
        if (!allowStamp && stampExtKeys.has(k)) return false;
        return true;
    };
    const addExit = (key) => {
        if (!key || seatKeys.has(key)) return;
        keys.add(key);
        exitKeys.add(key);
    };
    // Same 2-wide shoulder as planAccess.reserveChain. Stamp cluster
    // tiles are only used when the remote path has to punch the stamp.
    const addShoulder = (key, prev, allowStamp) => {
        if (!prev) return;
        const comma = key.indexOf(',');
        const x = +key.slice(0, comma);
        const y = +key.slice(comma + 1);
        const pc = prev.indexOf(',');
        const px = +prev.slice(0, pc);
        const py = +prev.slice(pc + 1);
        const dx = x - px;
        const dy = y - py;
        if (dx && dy) {
            if (walkable(px, y, allowStamp)) addExit(xyKey(px, y));
            if (walkable(x, py, allowStamp)) addExit(xyKey(x, py));
            return;
        }
        const perps = dx ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]];
        for (let p = 0; p < perps.length; p++) {
            const sx = x + perps[p][0];
            const sy = y + perps[p][1];
            if (!walkable(sx, sy, allowStamp)) continue;
            addExit(xyKey(sx, sy));
            break;
        }
    };
    for (let s = 0; s < sides.length; s++) {
        const side = sides[s];
        let layer = preferred;
        if (!layer.found[side] && viaStamp && viaStamp.found[side]) layer = viaStamp;
        if (!layer.found[side] && fallback && fallback.found[side]) layer = fallback;
        let cur = layer.found[side];
        const parent = layer.parent;
        const allowStamp = layer !== preferred;
        if (!cur) continue;
        let guard = 0;
        while (cur && guard++ < 2500) {
            keys.add(cur);
            addExit(cur);
            const prev = parent[cur];
            addShoulder(cur, prev, allowStamp);
            if (cur === hubKey) break;
            cur = prev;
        }
    }
}

function getExitOwnerCorridorKeys(room) {
    if (!room || !room.name) return new Set();
    getRampartWalkCorridors(room);
    return rampartExitCorridorCache[room.name] || new Set();
}

function isLiveBarrier(s) {
    if (!s || !s.pos) return false;
    if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) return false;
    return s.hits > 0;
}

/** Built barrier keys for a room — one structure scan, reused for incomplete checks. */
function getBuiltBarrierKeySet(room) {
    if (room._barrierKeySetTick === Game.time && room._barrierKeySet) return room._barrierKeySet;
    const set = new Set();
    const addList = (list) => {
        if (!list) return;
        for (let i = 0; i < list.length; i++) {
            const b = list[i];
            if (!isLiveBarrier(b)) continue;
            set.add(xyKey(b.pos.x, b.pos.y));
        }
    };
    addList(room.ramparts);
    addList(room.constructedWalls || room.walls);
    room._barrierKeySet = set;
    room._barrierKeySetTick = Game.time;
    return set;
}

function isOnPerimeterPlanTile(room, x, y) {
    if (!room) return true;
    // Heap cache is empty after a global reset — do not treat every barrier as stray.
    if (!hasPerimeterSpots(room.name)) return true;
    const key = xyKey(x, y);
    const spots = getPerimeterSpots(room.name);
    for (let i = 0; i < spots.length; i++) {
        if (spots[i].x === x && spots[i].y === y) return true;
    }
    try {
        return getWalkwayKeySet(room).has(key);
    } catch (e) {
        return true;
    }
}

/**
 * True when this planned hole can take a barrier site this tick.
 * An idle non-barrier site on the tile counts as placeable: ensurePerimeterSites
 * clears it first, so the seal is never held hostage by a foreign site.
 */
// Churn guard shared with planRamparts.ensurePerimeterSites: a seal tile whose
// foreign site was cleared this many times in the window is not offered again.
const SEAL_SITE_CLEAR_MAX = 3;
const SEAL_SITE_CLEAR_WINDOW = 1500;

function sealSiteClearsExhausted(room, x, y) {
    const clears = room.memory && room.memory._sealSiteClears;
    const entry = clears && clears[x + ',' + y];
    if (!entry) return false;
    if (Game.time - entry.tick >= SEAL_SITE_CLEAR_WINDOW) return false;
    return entry.n >= SEAL_SITE_CLEAR_MAX;
}

/** A foreign site we may clear: not a barrier and no build progress yet. */
function isRemovableForeignSite(site) {
    if (!site) return false;
    if (site.structureType === STRUCTURE_RAMPART || site.structureType === STRUCTURE_WALL) return false;
    return !site.progress;
}

function isPerimeterHolePlaceable(room, pos) {
    if (shouldBuildPerimeterTile(pos, room) !== true) return false;
    const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES);
    if (!sites.length) return true;
    // A tile holds at most one construction site; it must be a clearable foreign
    // one (never a barrier site, never one with build progress).
    if (!isRemovableForeignSite(sites[0])) return false;
    return !sealSiteClearsExhausted(room, pos.x, pos.y);
}

function perimeterBarrierSiteKeySet(room) {
    if (room._barrierSiteKeyTick === Game.time && room._barrierSiteKeys) return room._barrierSiteKeys;
    const set = new Set();
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || !s.pos) continue;
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) continue;
        set.add(xyKey(s.pos.x, s.pos.y));
    }
    room._barrierSiteKeys = set;
    room._barrierSiteKeyTick = Game.time;
    return set;
}

function perimeterSealFingerprint(room, spots) {
    const ramp = (room.ramparts && room.ramparts.length) || 0;
    const walls = ((room.constructedWalls && room.constructedWalls.length)
        || (room.walls && room.walls.length) || 0);
    const sites = (room.constructionSites && room.constructionSites.length) || 0;
    return (spots.length || 0) + ':' + ramp + ':' + walls + ':' + sites;
}

function perimeterHasMissingBuilt(room) {
    if (room._missingSealTick === Game.time && room._missingSeal !== undefined) return room._missingSeal;
    const spots = getPerimeterSpots(room.name);
    const fp = perimeterSealFingerprint(room, spots);
    if (room._missingSealFp === fp && room._missingSealCached !== undefined
        && room._missingSealFpTick && Game.time - room._missingSealFpTick < 25) {
        room._missingSeal = room._missingSealCached;
        room._missingSealTick = Game.time;
        return room._missingSeal;
    }
    let missing = false;
    if (spots.length) {
        const built = getBuiltBarrierKeySet(room);
        const sites = perimeterBarrierSiteKeySet(room);
        const towerHubs = resolveTowerHubList(room);
        const terrain = Game.map.getRoomTerrain(room.name);
        const hubSet = new Set();
        for (let i = 0; i < towerHubs.length; i++) {
            const h = towerHubs[i];
            if (h) hubSet.add(xyKey(h.x, h.y));
        }
        for (let i = 0; i < spots.length; i++) {
            const p = spots[i];
            const key = xyKey(p.x, p.y);
            if (built.has(key) || sites.has(key) || hubSet.has(key)) continue;
            if (terrain.get(p.x, p.y) === TERRAIN_MASK_WALL) continue;
            if (isSiteDenylisted(room, p.x, p.y)) continue;
            if (isNaturalUnbuildableXY(room, p.x, p.y)) continue;
            missing = true;
            break;
        }
    }
    room._missingSealTick = Game.time;
    room._missingSeal = missing;
    room._missingSealFp = fp;
    room._missingSealFpTick = Game.time;
    room._missingSealCached = missing;
    return missing;
}

/**
 * True when a planned perimeter spot is neither a built owned barrier nor a
 * natural wall. Construction sites do not count: melee on a paper seal is
 * still kited in the open.
 */
function perimeterHasMissingBarrier(room) {
    if (room._missingBarrierTick === Game.time && room._missingBarrier !== undefined) {
        return room._missingBarrier;
    }
    const spots = getPerimeterSpots(room.name);
    let missing = false;
    if (spots.length) {
        const built = getBuiltBarrierKeySet(room);
        const towerHubs = resolveTowerHubList(room);
        const terrain = Game.map.getRoomTerrain(room.name);
        const hubSet = new Set();
        for (let i = 0; i < towerHubs.length; i++) {
            const h = towerHubs[i];
            if (h) hubSet.add(xyKey(h.x, h.y));
        }
        for (let i = 0; i < spots.length; i++) {
            const p = spots[i];
            const key = xyKey(p.x, p.y);
            if (built.has(key) || hubSet.has(key)) continue;
            if (terrain.get(p.x, p.y) === TERRAIN_MASK_WALL) continue;
            if (isSiteDenylisted(room, p.x, p.y)) continue;
            if (isNaturalUnbuildableXY(room, p.x, p.y)) continue;
            missing = true;
            break;
        }
    }
    room._missingBarrierTick = Game.time;
    room._missingBarrier = missing;
    return missing;
}

/** True when at least one seal hole can actually be sited this tick. */
function perimeterHasPlaceableMissing(room) {
    const spots = getPerimeterSpots(room.name);
    if (!spots.length) return false;
    const built = getBuiltBarrierKeySet(room);
    for (let i = 0; i < spots.length; i++) {
        const p = spots[i];
        if (built.has(xyKey(p.x, p.y))) continue;
        const pos = new RoomPosition(p.x, p.y, room.name);
        if (isPerimeterHolePlaceable(room, pos)) return true;
    }
    return false;
}

function isOnSourcePad(pos, room) {
    for (const source of room.sources) {
        const container = Game.getObjectById(source.memory.container);
        const anchor = container ? container.pos : source.pos;
        if (pos.getRangeTo(anchor) <= 2) return true;
    }
    return false;
}

const PROTECTIVE_UNDERLAY = {
    [STRUCTURE_SPAWN]: 1,
    [STRUCTURE_STORAGE]: 1,
    [STRUCTURE_TERMINAL]: 1,
    [STRUCTURE_TOWER]: 1,
    [STRUCTURE_LINK]: 1,
    [STRUCTURE_LAB]: 1,
    [STRUCTURE_FACTORY]: 1,
    [STRUCTURE_NUKER]: 1,
    [STRUCTURE_OBSERVER]: 1,
    [STRUCTURE_POWER_SPAWN]: 1,
    [STRUCTURE_EXTRACTOR]: 1,
    [STRUCTURE_CONTAINER]: 1,
};

function hasBarrierUnderlay(pos) {
    const structs = pos.lookFor(LOOK_STRUCTURES);
    for (let i = 0; i < structs.length; i++) {
        if (PROTECTIVE_UNDERLAY[structs[i].structureType]) return true;
    }
    return false;
}

function isNearNewPerimeterSpot(pos, newSpotSet) {
    for (const key of newSpotSet) {
        const comma = key.indexOf(',');
        const nx = Number(key.slice(0, comma));
        const ny = Number(key.slice(comma + 1));
        if (Math.max(Math.abs(pos.x - nx), Math.abs(pos.y - ny)) <= 1) return true;
    }
    return false;
}

function getQuadTrapKeySet(room) {
    if (room._quadTrapKeySetTick === Game.time && room._quadTrapKeySet) return room._quadTrapKeySet;
    const set = new Set();
    const live = quadTraps[room.name];
    if (live) {
        for (let i = 0; i < live.length; i++) {
            const p = live[i];
            if (p) set.add(xyKey(p.x, p.y));
        }
        room._quadTrapKeySet = set;
        room._quadTrapKeySetTick = Game.time;
        return set;
    }
    const mem = room.memory && room.memory.quadTrapWalls;
    const spots = getPerimeterSpots(room.name);
    if (mem) {
        for (let i = 0; i < mem.length; i++) {
            const p = mem[i];
            if (!p) continue;
            let nearSeal = !spots.length;
            for (let s = 0; s < spots.length && !nearSeal; s++) {
                if (chebyDistance(p.x, p.y, spots[s].x, spots[s].y) <= 1) nearSeal = true;
            }
            if (nearSeal) set.add(xyKey(p.x, p.y));
        }
    }
    room._quadTrapKeySet = set;
    room._quadTrapKeySetTick = Game.time;
    return set;
}

function isQuadTrapTile(pos, room) {
    return getQuadTrapKeySet(room).has(xyKey(pos.x, pos.y));
}

/**
 * Staged rebuild: the new seal is up when every planned perimeter spot holds
 * a built rampart or wall. Old barriers retire only after that.
 */
function rebuildSealState(room) {
    const spots = getPerimeterSpots(room.name) || [];
    if (!spots.length) return {complete: false, spots: 0, built: 0, set: new Set()};
    const set = new Set(spots.map((p) => p.x + ',' + p.y));
    const have = new Set();
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) continue;
        const k = s.pos.x + ',' + s.pos.y;
        if (set.has(k)) have.add(k);
    }
    return {complete: have.size === set.size, spots: set.size, built: have.size, set};
}

function isRemovableStrayBarrier(pos, room, perimeterSpotSet) {
    // No seal planned (or the stored spots are momentarily empty): nothing is a
    // stray, because every barrier would read as off the seal.
    if (!perimeterSpotSet || !perimeterSpotSet.size) return false;
    if (perimeterSpotSet.has(`${pos.x},${pos.y}`)) return false;
    if (hasBarrierUnderlay(pos)) return false;
    if (isOnSourcePad(pos, room)) return false;
    if (isQuadTrapTile(pos, room)) return false;
    if (isWalkwayTile(pos, room)) return false;
    if (room.controller && pos.isNearTo(room.controller) && nearPlannedSeal(room, pos.x, pos.y, 2)) return false;
    if (room.mineral && pos.isNearTo(room.mineral) && nearPlannedSeal(room, pos.x, pos.y, 2)) return false;
    if (room.thorium && pos.isNearTo(room.thorium) && nearPlannedSeal(room, pos.x, pos.y, 2)) return false;
    return true;
}

function auditStrayBarriers(room, spots) {
    let perimeterSpots = spots;
    if (!perimeterSpots) {
        perimeterSpots = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name]
            ? JSON.parse(ROOM_RAMPART_SPOTS[room.name])
            : null;
    }
    if (!perimeterSpots || !perimeterSpots.length) {
        return {count: 0, strays: [], reason: 'no perimeter spots (run recalculateRamparts first)'};
    }
    const perimeterSpotSet = new Set(perimeterSpots.map(p => `${p.x},${p.y}`));
    const strays = [];
    for (const s of room.structures) {
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) continue;
        if (!isRemovableStrayBarrier(s.pos, room, perimeterSpotSet)) continue;
        strays.push({x: s.pos.x, y: s.pos.y, kind: 'built', type: s.structureType});
    }
    for (const site of room.constructionSites) {
        if (site.structureType !== STRUCTURE_RAMPART && site.structureType !== STRUCTURE_WALL) continue;
        if (!isRemovableStrayBarrier(site.pos, room, perimeterSpotSet)) continue;
        strays.push({x: site.pos.x, y: site.pos.y, kind: 'site', type: site.structureType});
    }
    return {count: strays.length, strays, perimeterSpots: perimeterSpots.length};
}

function previewRampartCleanup(room, layout) {
    const tmpl = layout || (room.memory.dynamicLayout ? coreTemplate : bunkerTemplate);
    const saved = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name];
    if (!shouldComputeBunkerRampartSpots(room)) {
        return {spots: 0, strayBarriers: auditStrayBarriers(room), reason: 'cannot compute'};
    }
    initializeRampartSpots(room, tmpl, false);
    const spots = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name]
        ? JSON.parse(ROOM_RAMPART_SPOTS[room.name])
        : [];
    const strayBarriers = auditStrayBarriers(room, spots);
    if (!saved) delete ROOM_RAMPART_SPOTS[room.name];
    return {spots: spots.length, strayBarriers};
}

function buildOrphanContext(room, newSpotSet) {
    const hub = room.hub || null;
    const planHubDist = Object.create(null);
    const nearPlan = new Set();
    let maxPlan = 0;
    for (const key of newSpotSet) {
        const comma = key.indexOf(',');
        const nx = Number(key.slice(0, comma));
        const ny = Number(key.slice(comma + 1));
        const hd = hub ? chebyDistance(nx, ny, hub.x, hub.y) : 0;
        planHubDist[key] = hd;
        if (hd > maxPlan) maxPlan = hd;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                nearPlan.add(xyKey(nx + dx, ny + dy));
            }
        }
    }
    return {
        newSpotSet,
        nearPlan,
        planHubDist,
        maxPlan,
        hub,
        hubWalkable: hub ? getHubWalkableSet(room) : null,
    };
}

function isOrphanedUncachedBarrier(pos, room, newSpotSet, ctx) {
    const key = xyKey(pos.x, pos.y);
    if (newSpotSet.has(key)) return false;
    if (isOnSourcePad(pos, room)) return false;
    if (hasBarrierUnderlay(pos)) return false;
    if (isQuadTrapTile(pos, room)) return false;
    if (isWalkwayTile(pos, room)) return false;
    if (room.controller && pos.isNearTo(room.controller)) return false;
    if (room.mineral && pos.isNearTo(room.mineral)) return false;
    if (room.thorium && pos.isNearTo(room.thorium)) return false;

    const edgeClear = Math.max(PERIMETER_ORPHAN_EXIT_CLEARANCE, PERIMETER_BUILD_INSET + 2);
    if (structureDistToEdge(pos.x, pos.y) <= edgeClear) return true;

    const hub = (ctx && ctx.hub) || room.hub;
    const nearPlan = ctx
        ? ctx.nearPlan.has(key)
        : isNearNewPerimeterSpot(pos, newSpotSet);

    if (hub && pos.getRangeTo(hub) > 4 && nearPlan) {
        let nearestPlan = Infinity;
        if (ctx && ctx.planHubDist) {
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    const pk = xyKey(pos.x + dx, pos.y + dy);
                    if (!newSpotSet.has(pk)) continue;
                    const d = ctx.planHubDist[pk];
                    if (d < nearestPlan) nearestPlan = d;
                }
            }
        } else {
            for (const pKey of newSpotSet) {
                const comma = pKey.indexOf(',');
                const nx = Number(pKey.slice(0, comma));
                const ny = Number(pKey.slice(comma + 1));
                const d = Math.max(Math.abs(pos.x - nx), Math.abs(pos.y - ny));
                if (d <= 1) {
                    const planHub = chebyDistance(nx, ny, hub.x, hub.y);
                    if (planHub < nearestPlan) nearestPlan = planHub;
                }
            }
        }
        if (nearestPlan < Infinity && chebyDistance(pos.x, pos.y, hub.x, hub.y) > nearestPlan) {
            return true;
        }
    }

    if (hub) {
        const hubWalkable = (ctx && ctx.hubWalkable) || getHubWalkableSet(room);
        if (!touchesHubWalkable(hubWalkable, pos.x, pos.y)) return true;
        let maxPlan = ctx ? ctx.maxPlan : 0;
        if (!ctx) {
            for (const pKey of newSpotSet) {
                const comma = pKey.indexOf(',');
                const nx = Number(pKey.slice(0, comma));
                const ny = Number(pKey.slice(comma + 1));
                maxPlan = Math.max(maxPlan, chebyDistance(nx, ny, hub.x, hub.y));
            }
        }
        if (maxPlan > 0 && chebyDistance(pos.x, pos.y, hub.x, hub.y) > maxPlan + PERIMETER_SPOT_HUB_MARGIN) {
            return true;
        }
    }
    return false;
}

function shouldComputeBunkerRampartSpots(room) {
    return roomAllowsBunkerPerimeter(room);
}

const parsedSpotsCache = {};

function parsedPerimeterSpots(roomName) {
    const raw = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[roomName];
    if (raw == null || raw === '') return null;
    const cached = parsedSpotsCache[roomName];
    if (cached && cached.raw === raw) return cached.spots;
    try {
        const spots = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!Array.isArray(spots)) return null;
        parsedSpotsCache[roomName] = {raw: raw, spots: spots};
        return spots;
    } catch (e) {
        return null;
    }
}

function hasPerimeterSpots(roomName) {
    return parsedPerimeterSpots(roomName) != null;
}

function getPerimeterSpots(roomName) {
    return parsedPerimeterSpots(roomName) || [];
}

function auditRampartRecalc(room, layout) {
    // Audit recomputes the whole seal. Skip it on hot ticks; it is diagnostics only.
    if (rampartCpuHigh()) {
        return {roomName: room.name, deferred: 'cpu', planRev: PERIMETER_PLAN_REV};
    }
    const tmpl = layout || (room.memory.dynamicLayout ? coreTemplate : bunkerTemplate);
    const cached = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name]
        ? JSON.parse(ROOM_RAMPART_SPOTS[room.name])
        : [];
    const computed = room.hub ? computeFloodfillPerimeter(room, tmpl) : null;
    if (computed && computed.aborted) {
        return {roomName: room.name, deferred: 'cpu', planRev: PERIMETER_PLAN_REV};
    }
    return {
        roomName: room.name,
        controllerLevel: room.controller && room.controller.level,
        roomLevel: room.level,
        energyCapacity: room.energyCapacityAvailable,
        allowsPerimeter: roomAllowsBunkerPerimeter(room),
        hasHub: !!room.hub,
        bunkerHub: room.memory.bunkerHub,
        canCompute: shouldComputeBunkerRampartSpots(room),
        algorithm: computed && computed.algorithm ? computed.algorithm : 'mincut-tiles',
        seeds: computed ? computed.seeds : 0,
        validSeeds: computed ? computed.validSeeds : 0,
        radius: computed ? computed.radius : 0,
        bounds: computed ? computed.bounds : null,
        interior: computed ? computed.interior.size : 0,
        computedSpots: computed ? computed.spots.length : 0,
        cachedSpots: cached.length,
        planRev: PERIMETER_PLAN_REV,
    };
}

function initializeRampartSpots(room, layout, count) {
    if (perimeterCacheValid(room, layout)) {
        room._perimeterComputeOk = true;
        return count ? getPerimeterSpots(room.name).length : undefined;
    }
    if (perimeterFailIsCurrent(room, layout)) {
        room._perimeterComputeOk = false;
        return count ? 0 : undefined;
    }
    if (plannerShouldStop() || !canAffordMinCut() || sealBudgetSpent(room)) {
        return count ? 0 : undefined;
    }
    ROOM_RAMPART_SPOTS[room.name] = undefined;
    storeWalkwaySpots(room.name, '', []);
    room._perimeterComputeOk = false;
    room._perimeterInteriorSize = 0;
    if (!room.hub) {
        log.w(`${room.name} rampart init skipped: no hub`);
        return count ? 0 : undefined;
    }
    const tmpl = layout || stampForRoom(room);
    try {
        let result = computeFloodfillPerimeter(room, tmpl);
        // Lab seeds can pull the ring off the spawn. Cut again without them
        // so the stored seal still holds the final core, on whatever tick
        // this pass landed.
        if (result && !result.aborted && !sealHoldsCore(room, result) && !room._protectSkipLabs) {
            room._protectSkipLabs = 1;
            room._sealForce = 1;
            result = computeFloodfillPerimeter(room, tmpl);
            room._sealForce = 0;
            room._protectSkipLabs = 0;
        }
        if (result && result.aborted) {
            room._perimeterComputeOk = false;
            return count ? 0 : undefined;
        }
        if (result && !sealHoldsCore(room, result)) {
            // Keep a previous ring that still held the core. A cut that
            // leaves the spawn outside is not a finished seal.
            room._perimeterComputeOk = false;
            if (!hasPerimeterSpots(room.name)) storePerimeterFail(room, tmpl);
            return count ? 0 : undefined;
        }
        const spots = result.spots || [];
        room._perimeterComputeOk = true;
        room._perimeterInteriorSize = result.interior ? result.interior.size : 0;
        // Cache even when empty — a terrain-sealed pocket needs 0 ramparts.
        ROOM_RAMPART_SPOTS[room.name] = JSON.stringify(spots);
        storeWalkwaySpots(room.name, ROOM_RAMPART_SPOTS[room.name], result.walkway);
        if (!spots.length && room._perimeterInteriorSize < 3) {
            log.w(`${room.name} rampart flood produced 0 spots (seeds=${result.seeds} valid=${result.validSeeds} r=${result.radius} interior=${room._perimeterInteriorSize}); will retry`);
            ROOM_RAMPART_SPOTS[room.name] = undefined;
            storeWalkwaySpots(room.name, '', []);
            room._perimeterComputeOk = false;
            if (room.memory) delete room.memory.perimeterSeedFp;
            storePerimeterFail(room, tmpl);
        } else {
            storePerimeterSeedFp(room, tmpl);
            if (Game.time % 100 === 0) {
                const b = result.bounds;
                const box = b ? `${b.x1},${b.y1}-${b.x2},${b.y2}` : '?';
                const walkN = result.walkway ? result.walkway.length : 0;
                log.a(`${room.name} ${result.algorithm || 'mincut'} seal: spots=${spots.length} walkway=${walkN} seeds=${result.validSeeds}/${result.seeds} box=${box}`, 'PLANNER');
            }
        }
    } catch (e) {
        log.e('Floodfill perimeter error in room ' + room.name + ': ' + (e && e.message || e));
        if (e && e.stack) log.d(e.stack);
        ROOM_RAMPART_SPOTS[room.name] = undefined;
        room._perimeterComputeOk = false;
        if (room.memory) delete room.memory.perimeterSeedFp;
    }

    if (count) {
        return getPerimeterSpots(room.name).length;
    }
}

function auditOrphanBarriers(room) {
    const newSpots = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name]
        ? JSON.parse(ROOM_RAMPART_SPOTS[room.name])
        : null;
    if (!newSpots || !newSpots.length) {
        return {count: 0, orphans: [], reason: 'no cached perimeter spots'};
    }
    const newSpotSet = new Set(newSpots.map(p => `${p.x},${p.y}`));
    const ctx = buildOrphanContext(room, newSpotSet);
    const orphans = [];

    for (const s of room.structures) {
        if (s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL) continue;
        if (!isOrphanedUncachedBarrier(s.pos, room, newSpotSet, ctx)) continue;
        orphans.push({x: s.pos.x, y: s.pos.y, kind: 'built', type: s.structureType});
    }
    for (const site of room.constructionSites) {
        if (site.structureType !== STRUCTURE_RAMPART && site.structureType !== STRUCTURE_WALL) continue;
        if (!isOrphanedUncachedBarrier(site.pos, room, newSpotSet, ctx)) continue;
        orphans.push({x: site.pos.x, y: site.pos.y, kind: 'site', type: site.structureType});
    }
    return {count: orphans.length, orphans, perimeterSpots: newSpots.length};
}

/**
 * Seal when we can defend it. Quiet first room waits until RCL6; extra claims
 * start at 5; a hostile neighbor or player-scale threat starts at 4.
 */
function roomAllowsBunkerPerimeter(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (!(room.spawns && room.spawns.length)) return false;
    if (!(room.towers && room.towers.length)) return false;
    let hub = room.hub;
    if (!hub) {
        try {
            hub = require('planDoc').getHub(room);
        } catch (e) {
            hub = room.memory && room.memory.bunkerHub;
        }
    }
    if (!hub) return false;
    const rcl = room.controller.level || 0;
    if (rcl < 4) return false;
    if (roomHasHostileNeighbor(room)) return true;
    if (isExtraClaimRoom()) return rcl >= 5;
    return rcl >= 6;
}

function bunkerLevelAllowsPerimeter(room) {
    return roomAllowsBunkerPerimeter(room);
}

function shouldBuildPerimeterTile(pos, room) {
    if (resolveTowerHubList(room).some(h => h.x === pos.x && h.y === pos.y)) {
        return 'towerHub';
    }
    if (pos.checkForWall()) return 'terrainWall';
    if (isNaturalUnbuildableTile(pos, room)) return 'unbuildable';
    if (isSiteDenylisted(room, pos.x, pos.y)) return 'denylist';
    if (pos.checkForRampart()) return 'hasRampart';
    if (pos.checkForBarrierStructure && pos.checkForBarrierStructure()) return 'hasBarrier';
    if (pos.lookFor(LOOK_CONSTRUCTION_SITES).some(s =>
        s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL)) {
        return 'hasBarrierSite';
    }
    // Ruins occupy the tile for ~500 ticks after destroy/decay; skip so we do
    // not denylist the wall tile or spend the seal's site slot on a doomed place.
    if (typeof LOOK_RUINS !== 'undefined' && pos.lookFor(LOOK_RUINS).length) return 'hasRuin';
    return true;
}

/** True when a wall here would seal a 1–2-wide pass (friendlies cannot walk a wall). */
function isSingletonChoke(pos) {
    const terrain = Game.map.getRoomTerrain(pos.roomName);
    let walkable = 0;
    for (let i = 0; i < 8; i++) {
        const nx = pos.x + OCTALS[i][0];
        const ny = pos.y + OCTALS[i][1];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        if (isTerrainWall(terrain, nx, ny)) continue;
        walkable++;
        if (walkable >= 3) return false;
    }
    return true;
}

/**
 * Classic perimeter checkerboard (RCL5–7):
 *  - (x+y) even → constructed wall (when tile allows)
 *  - (x+y) odd  → rampart
 * Wall tiles that sit on roads, walk corridors (including the hub-to-exit
 * owner paths), structures, chokes, or otherwise can't take a wall get a
 * rampart instead so the seal stays continuous and remotes can leave.
 *
 * RCL8: always rampart. Constructed walls move to outer quad-trap teeth so
 * defenders can walk the fighting line without dropping cover.
 */
function choosePerimeterBarrierType(pos, corridors, room) {
    const rm = room || (pos && Game.rooms[pos.roomName]);
    if (roomControllerLevel(rm) >= 8) return STRUCTURE_RAMPART;
    if (pos.checkForImpassible(true, true)) return STRUCTURE_RAMPART;
    if (pos.checkForConstructionSites()) return STRUCTURE_RAMPART;
    const isWallTile = ((pos.x + pos.y) & 1) === 0;
    if (!isWallTile) return STRUCTURE_RAMPART;
    if (pos.checkForRoad()) return STRUCTURE_RAMPART;
    if (corridors && corridors.has(pos.x + ',' + pos.y)) return STRUCTURE_RAMPART;
    const extKeys = getDynamicExtensionKeySet(rm);
    if (extKeys && extKeys.has(xyKey(pos.x, pos.y))) return STRUCTURE_RAMPART;
    if (isSingletonChoke(pos)) return STRUCTURE_RAMPART;
    if (!canPlaceConstructedWall(pos)) return STRUCTURE_RAMPART;
    return STRUCTURE_WALL;
}

/**
 * Wide exterior approaches (2+ walkable non-seal, non-interior neighbors).
 * Mountain-backed chokes stay tripwire HP.
 */
function isCombatFaceTrapPos(pos, room, sealSet) {
    if (!pos || !room) return false;
    const terrain = Game.map.getRoomTerrain(room.name);
    let open = 0;
    for (let i = 0; i < 8; i++) {
        const nx = pos.x + OCTALS[i][0];
        const ny = pos.y + OCTALS[i][1];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        if (isTerrainWall(terrain, nx, ny)) continue;
        if (sealSet && sealSet.has(xyKey(nx, ny))) continue;
        const neighbor = new RoomPosition(nx, ny, room.name);
        if (neighbor.isInBunker && neighbor.isInBunker()) continue;
        open++;
        if (open >= 2) return true;
    }
    return false;
}

function collectCombatFaceTraps(room, trapLocations) {
    const faces = [];
    if (!trapLocations || !trapLocations.length) return faces;
    const sealSet = new Set();
    const spots = getPerimeterSpots(room.name);
    for (let i = 0; i < spots.length; i++) {
        sealSet.add(xyKey(spots[i].x, spots[i].y));
    }
    for (let i = 0; i < trapLocations.length; i++) {
        const p = trapLocations[i];
        if (!p) continue;
        const pos = p instanceof RoomPosition ? p : new RoomPosition(p.x, p.y, room.name);
        if (isCombatFaceTrapPos(pos, room, sealSet)) faces.push({x: pos.x, y: pos.y});
    }
    return faces;
}

function diagnosePerimeter(room, options = {}) {
    const draw = options.draw !== false;
    const hub = room.hub;
    const rawCache = ROOM_RAMPART_SPOTS && ROOM_RAMPART_SPOTS[room.name];
    let rawSpots = getPerimeterSpots(room.name);

    if ((!rawSpots.length || options.recompute) && hub && shouldComputeBunkerRampartSpots(room)) {
        const tmpl = room.memory.dynamicLayout ? coreTemplate : bunkerTemplate;
        initializeRampartSpots(room, tmpl, false);
        rawSpots = getPerimeterSpots(room.name);
    }

    const spots = rawSpots.length
        ? filterPerimeterBarrierSpots(room, rawSpots.slice())
        : [];
    const spotSet = new Set(spots.map(p => `${p.x},${p.y}`));

    const summary = {
        roomName: room.name,
        energyState: room.energyState,
        level: room.level,
        hasHub: !!hub,
        bunkerHub: room.memory.bunkerHub,
        cacheRaw: rawCache === undefined ? 'undefined'
            : rawCache === null ? 'null'
                : (typeof rawCache === 'string' ? `string(len=${rawCache.length})` : typeof rawCache),
        cacheEmptyArray: rawCache === '[]' || rawCache === 'null',
        canCompute: shouldComputeBunkerRampartSpots(room),
        planned: spots.length,
        unreachable: 0,
        built: 0,
        sites: 0,
        missing: 0,
        blocked: 0,
        sealed: null,
        leakExit: null,
        leakPathLen: null,
        tiles: [],
        blockers: [],
        missingTiles: [],
        walkwayPlanned: 0,
        walkwayBuilt: 0,
        walkwayMissing: 0,
        rcl8Layer: roomControllerLevel(room) >= 8,
    };

    if (!spots.length) {
        summary.error = 'no planned perimeter spots (ROOM_RAMPART_SPOTS empty or [])';
        summary.hint = 'Call recalculateRamparts(room) or debugBarriers(room,{recompute:true}). '
            + 'Check hasHub / canCompute / floodfill logs.';
        if (draw && room.visual) {
            room.visual.text(
                'NO PERIMETER SPOTS — cache empty',
                1, 1,
                {align: 'left', color: '#f66', font: 0.5, backgroundColor: 'rgba(0,0,0,0.6)', backgroundPadding: 0.15}
            );
        }
        return summary;
    }

    for (const {x, y} of spots) {
        if (hub && !isHubReachableTile(room, x, y)) summary.unreachable++;
        const pos = new RoomPosition(x, y, room.name);
        const structs = pos.lookFor(LOOK_STRUCTURES);
        const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES);
        const hasRampart = structs.some(s => s.structureType === STRUCTURE_RAMPART);
        const hasWall = structs.some(s => s.structureType === STRUCTURE_WALL);
        const barrierSite = sites.find(s =>
            s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL);
        const obstacle = structs.find(s =>
            s.structureType !== STRUCTURE_RAMPART &&
            s.structureType !== STRUCTURE_WALL &&
            s.structureType !== STRUCTURE_ROAD &&
            s.structureType !== STRUCTURE_CONTAINER &&
            OBSTACLE_OBJECT_TYPES.includes(s.structureType));

        let status;
        let note;
        if (hasRampart || hasWall) {
            status = 'built';
            summary.built++;
            note = hasWall ? 'wall' : 'rampart';
        } else if (barrierSite) {
            status = 'site';
            summary.sites++;
            note = barrierSite.structureType;
        } else if (pos.checkForWall() || pos.checkForImpassible(true) || obstacle) {
            status = 'blocked';
            summary.blocked++;
            note = obstacle ? obstacle.structureType : 'impassible/terrain';
            summary.blockers.push({x, y, note});
        } else {
            status = 'missing';
            summary.missing++;
            summary.missingTiles.push({x, y});
        }
        summary.tiles.push({x, y, status, note});
    }

    if (hub) {
        const terrain = Game.map.getRoomTerrain(room.name);
        const blocked = new Set(spotSet);
        for (const s of room.structures) {
            if (s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART) {
                blocked.add(`${s.pos.x},${s.pos.y}`);
            } else if (OBSTACLE_OBJECT_TYPES.includes(s.structureType)) {
                blocked.add(`${s.pos.x},${s.pos.y}`);
            }
        }

        const walkable = (x, y) => {
            if (x < 0 || x > 49 || y < 0 || y > 49) return false;
            if (terrain.get(x, y) & TERRAIN_MASK_WALL) return false;
            if (blocked.has(`${x},${y}`)) return false;
            return true;
        };

        const isExitEdge = (x, y) => x === 0 || y === 0 || x === 49 || y === 49;
        const q = [{x: hub.x, y: hub.y}];
        const seen = new Set([`${hub.x},${hub.y}`]);
        const parent = Object.create(null);
        let leak = null;

        while (q.length && !leak) {
            const cur = q.shift();
            if (isExitEdge(cur.x, cur.y)) {
                leak = cur;
                break;
            }
            for (const [dx, dy] of CARDINALS) {
                const nx = cur.x + dx;
                const ny = cur.y + dy;
                const key = `${nx},${ny}`;
                if (seen.has(key) || !walkable(nx, ny)) continue;
                if (isExitEdge(nx, ny)) {
                    leak = {x: nx, y: ny};
                    parent[key] = cur;
                    seen.add(key);
                    break;
                }
                seen.add(key);
                parent[key] = cur;
                q.push({x: nx, y: ny});
            }
        }

        if (leak) {
            summary.sealed = false;
            summary.leakExit = leak;
            let len = 0;
            let node = leak;
            const path = [leak];
            while (node && !(node.x === hub.x && node.y === hub.y)) {
                const p = parent[`${node.x},${node.y}`];
                if (!p) break;
                path.push(p);
                node = p;
                len++;
                if (len > 2500) break;
            }
            summary.leakPathLen = len;
            summary.leakPath = path.reverse().slice(0, 40);
            if (draw && room.visual) {
                for (let i = 1; i < path.length; i++) {
                    room.visual.line(path[i - 1].x, path[i - 1].y, path[i].x, path[i].y, {
                        color: '#ff0000', width: 0.15, opacity: 0.9,
                    });
                }
                room.visual.circle(leak.x, leak.y, {radius: 0.45, fill: '#f00', opacity: 0.9});
                room.visual.text('LEAK', leak.x, leak.y - 0.6, {color: '#f88', font: 0.4});
            }
        } else {
            summary.sealed = true;
        }
    } else {
        summary.sealed = null;
        summary.error = summary.error || 'no hub — cannot run seal BFS';
    }

    const walkway = getWalkwaySpots(room);
    summary.walkwayPlanned = walkway.length;
    for (let i = 0; i < walkway.length; i++) {
        const w = walkway[i];
        const pos = new RoomPosition(w.x, w.y, room.name);
        const hasR = pos.checkForRampart();
        if (hasR) summary.walkwayBuilt++;
        else summary.walkwayMissing++;
    }

    if (draw && room.visual) {
        const colors = {
            built: '#00ff66',
            site: '#ffee00',
            missing: '#ff3333',
            blocked: '#ff8800',
        };
        for (const t of summary.tiles) {
            room.visual.circle(t.x, t.y, {
                radius: 0.35,
                fill: colors[t.status] || '#fff',
                opacity: 0.75,
            });
        }
        for (let i = 0; i < walkway.length; i++) {
            const w = walkway[i];
            const hasR = new RoomPosition(w.x, w.y, room.name).checkForRampart();
            room.visual.rect(w.x - 0.45, w.y - 0.45, 0.9, 0.9, {
                fill: hasR ? '#44ddcc' : '#226677',
                opacity: 0.35,
                stroke: '#44ddcc',
                strokeWidth: 0.05,
            });
        }
        if (hub) {
            room.visual.circle(hub.x, hub.y, {radius: 0.5, fill: '#00aaff', opacity: 0.5});
            room.visual.text('HUB', hub.x, hub.y - 0.55, {color: '#8cf', font: 0.35});
        }
        const sealTxt = summary.sealed === true ? 'SEALED'
            : summary.sealed === false ? 'OPEN' : 'n/a';
        room.visual.text(
            `plan ${summary.planned} | built ${summary.built} | site ${summary.sites} | miss ${summary.missing} | blk ${summary.blocked} | unreach ${summary.unreachable} | ${sealTxt}`,
            1, 1, {
                align: 'left',
                color: '#fff',
                font: 0.45,
                backgroundColor: 'rgba(0,0,0,0.55)',
                backgroundPadding: 0.15
            }
        );
        if (summary.walkwayPlanned) {
            room.visual.text(
                `walkway ${summary.walkwayPlanned} | built ${summary.walkwayBuilt} | miss ${summary.walkwayMissing}`,
                1, 1.55, {
                    align: 'left',
                    color: '#8ef',
                    font: 0.4,
                    backgroundColor: 'rgba(0,0,0,0.45)',
                    backgroundPadding: 0.12
                }
            );
        }
    }

    return summary;
}

function debugBarriers(room, options = {}) {
    let placeResult;
    if (options.place) {
        placeResult = require('planRamparts').ensurePerimeterSites(room, {
            maxPlace: options.maxPlace != null ? options.maxPlace : 5,
            bridge: false,
            allowInit: false,
            recordStatus: true,
        });
    }

    let d = diagnosePerimeter(room, options);

    let probe;
    if (options.probe !== false && d.missing > 0 && d.sites === 0) {
        probe = [];
        const tiles = (d.missingTiles || []).slice(0, 3);
        for (const t of tiles) {
            const pos = new RoomPosition(t.x, t.y, room.name);
            const buildOk = shouldBuildPerimeterTile(pos, room);
            const entry = {
                x: t.x, y: t.y,
                shouldBuild: buildOk,
                canPlace: canPlaceConstructionSite(room),
                siteBudget: roomConstructionSiteBudget(room),
                structures: pos.lookFor(LOOK_STRUCTURES).map(s => s.structureType),
                sites: pos.lookFor(LOOK_CONSTRUCTION_SITES).map(s => s.structureType),
            };
            if (buildOk === true && canPlaceConstructionSite(room)) {
                const corridors = getRampartWalkCorridors(room);
                const wantType = choosePerimeterBarrierType(pos, corridors, room);
                entry.wantType = wantType;
                entry.createResult = tryCreateConstructionSite(pos, wantType);
                if (entry.createResult !== OK && wantType === STRUCTURE_WALL) {
                    entry.createResult = tryCreateConstructionSite(pos, STRUCTURE_RAMPART);
                    entry.fallback = STRUCTURE_RAMPART;
                }
                entry.placed = entry.createResult === OK;
            }
            probe.push(entry);
            if (entry.placed) break;
        }
        if (probe.some(p => p.placed)) {
            d = diagnosePerimeter(room, {draw: options.draw !== false, recompute: false});
        }
    }

    const allSites = room.constructionSites || [];
    const barrierSites = allSites.filter(s =>
        s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL);
    const otherSites = allSites.filter(s =>
        s.structureType !== STRUCTURE_RAMPART && s.structureType !== STRUCTURE_WALL);

    const placeFails = room.memory._perimeterPlaceFails;
    let hint;
    if (d.missing > 0 && d.sites === 0 && !(probe && probe.some(p => p.placed))) {
        if (placeFails && placeFails.reason === 'budget') {
            hint = 'Site budget blocked placement — free room/global construction sites or raise MAX_CONSTRUCTION_SITES_PER_ROOM';
        } else if (placeFails && placeFails.fails && placeFails.fails.length) {
            hint = 'Placement attempted but createConstructionSite failed — see placeFails';
        } else if (placeFails && placeFails.reason === 'exception') {
            hint = 'ensurePerimeterSites threw — see placeFails.error';
        } else {
            hint = 'Run debugBarriers(room,{place:true}) or rebuildBarriers(room) to force place this tick';
        }
    }

    return {
        room: d.roomName,
        energyState: d.energyState,
        level: d.level,
        planned: d.planned,
        unreachable: d.unreachable,
        built: d.built,
        sites: d.sites,
        missing: d.missing,
        blocked: d.blocked,
        walkwayPlanned: d.walkwayPlanned,
        walkwayBuilt: d.walkwayBuilt,
        walkwayMissing: d.walkwayMissing,
        rcl8Layer: d.rcl8Layer,
        sealed: d.sealed,
        leakExit: d.leakExit,
        leakPathLen: d.leakPathLen,
        siteBudget: roomConstructionSiteBudget(room),
        canPlace: canPlaceConstructionSite(room),
        barrierSites: barrierSites.length,
        otherSites: otherSites.length,
        otherSiteTypes: _.countBy(otherSites, 'structureType'),
        missingTiles: (d.missingTiles || []).slice(0, 25),
        blockers: (d.blockers || []).slice(0, 15),
        leakPathSample: d.leakPath,
        error: d.error,
        placeResult,
        placeFails,
        probe,
        lastSiteError: room.memory.plannerLastSiteError,
        hint,
        legend: 'visual: green=built yellow=site red=missing orange=blocked blue=hub cyan=walkway red line=leak',
    };
}

module.exports = {
    computeMinCutSpots,
    rebuildSealState,
    isRemovableStrayBarrier,
    PERIMETER_PLAN_REV,
    QUAD_TRAP_TRIPWIRE_HITS,
    rampartCpuHigh,
    hasPerimeterSpots,
    getPerimeterSpots,
    getWalkwaySpots,
    getWalkwayKeySet,
    isWalkwayTile,
    roomAllowsRcl8DefenseLayer,
    roomSafeForSealConversion,
    collectCombatFaceTraps,
    isCombatFaceTrapPos,
    perimeterHasMissingBuilt,
    perimeterHasMissingBarrier,
    perimeterHasPlaceableMissing,
    isOnPerimeterPlanTile,
    isPerimeterHolePlaceable,
    bunkerLevelAllowsPerimeter,
    roomAllowsBunkerPerimeter,
    shouldComputeBunkerRampartSpots,
    getBuiltBarrierKeySet,
    invalidateRampartSpots,
    perimeterCacheValid,
    perimeterFailIsCurrent,
    coreSealFingerprint,
    protectSeedFingerprint,
    getDynamicExtensionProtectTiles,
    initializeRampartSpots,
    computeFloodfillPerimeter,
    auditOrphanBarriers,
    auditStrayBarriers,
    auditRampartRecalc,
    previewRampartCleanup,
    diagnosePerimeter,
    debugBarriers,
    isRemovableStrayBarrier,
    buildOrphanContext,
    isOrphanedUncachedBarrier,
    hasBarrierUnderlay,
    isOnSourcePad,
    getBorderRampartTiles,
    nearPlannedSeal,
    minDistToRoomExit,
    shouldBuildPerimeterTile,
    choosePerimeterBarrierType,
    getRampartWalkCorridors,
    getExitOwnerCorridorKeys,
    resolveTowerHubList,
    resolveLabHubXY,
    floodExteriorFromExits,
    countOpenStampRing,
    countOpenExitSectors,
    templateStampRadius,
    floodWalkableFrom,
    isHubReachableTile,
    roomControllerLevel,
};
