'use strict';
/**
 * Extra construction checks approved for the dojo checker:
 * hub stamp/paths/determinism/fallback, RCL build order, ramparts over
 * key structures, traffic chokes, upgrader area, links, labs, plus
 * helpers for nuke/replan and CPU scoring (those need the harness).
 *
 * Official constants: @screeps/common CONTROLLER_STRUCTURES, NUKE_DAMAGE
 * {0: 10M, 2: 5M}, PathFinder-style tile costs (road 1, plain 2, swamp 10),
 * LAB_RANGE=2, owner-walkable ramparts/roads/containers.
 */
const checks = require('./checks');
const rules = require('./officialRules');

const DIRS8 = [];
for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
        if (dx || dy) DIRS8.push([dx, dy]);
    }
}

function key(x, y) { return (y << 8) | x; }
function xy(k) { return {x: k & 0xff, y: k >> 8}; }
function cheb(ax, ay, bx, by) { return Math.max(Math.abs(ax - bx), Math.abs(ay - by)); }

const HUB_LINK_OFFSET = {x: 0, y: 1};
const STANDOFF_CORE = 4;
const STANDOFF_OUTER = 3;
const HAULER_WALK_MAX = 12;
const KEY_PATH_SLACK = 12;
const CORE_STANDOFF_TYPES = ['spawn', 'storage', 'terminal', 'factory', 'nuker', 'lab', 'observer', 'link'];
const OUTER_STANDOFF_TYPES = ['tower', 'powerSpawn', 'extension'];

let _ffTemplates = null;
function fastfillTemplates() {
    if (_ffTemplates) return _ffTemplates;
    try {
        if (typeof STRUCTURE_SPAWN === 'undefined') {
            global.STRUCTURE_SPAWN = 'spawn';
            global.STRUCTURE_STORAGE = 'storage';
            global.STRUCTURE_TERMINAL = 'terminal';
            global.STRUCTURE_TOWER = 'tower';
            global.STRUCTURE_EXTENSION = 'extension';
            global.STRUCTURE_ROAD = 'road';
            global.STRUCTURE_LINK = 'link';
            global.STRUCTURE_CONTAINER = 'container';
            global.STRUCTURE_OBSERVER = 'observer';
            global.STRUCTURE_FACTORY = 'factory';
            global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
            global.STRUCTURE_NUKER = 'nuker';
            global.STRUCTURE_LAB = 'lab';
            global.STRUCTURE_RAMPART = 'rampart';
            global.STRUCTURE_WALL = 'constructedWall';
            global.TERRAIN_MASK_WALL = 1;
        }
        _ffTemplates = require('../../../default/modules/roomPlanner/planTemplates.js');
    } catch (e) {
        _ffTemplates = null;
    }
    return _ffTemplates;
}

function fastfillGeom(plan) {
    const t = fastfillTemplates();
    if (!t || !t.geomFor) return null;
    const rot = plan && plan.anchors && plan.anchors.fastfillRot;
    const variant = plan && plan.anchors && plan.anchors.fastfillVariant;
    return t.geomFor(rot, variant);
}

function FASTFILL_SEAT_OFFSETS_OF(plan) {
    const geom = fastfillGeom(plan);
    if (geom) return geom.seats;
    if (plan && plan.anchors && plan.anchors.seats && plan.anchors.hub) {
        const hub = plan.anchors.hub;
        return plan.anchors.seats.map((s) => ({x: s.x - hub.x, y: s.y - hub.y}));
    }
    return [];
}

function FASTFILL_BUFFER_OFFSETS_OF(plan) {
    const geom = fastfillGeom(plan);
    if (geom) return geom.buffers;
    return (plan && plan.anchors && plan.anchors.buffers) || [];
}

function FASTFILL_CORE_OFFSETS_OF(plan) {
    const geom = fastfillGeom(plan);
    if (geom) return geom.core;
    return [
        {x: -1, y: -1, structureType: 'storage'},
        {x: -1, y: 0, structureType: 'link'},
        {x: -1, y: 1, structureType: 'terminal'},
        {x: 1, y: 0, structureType: 'factory'},
        {x: 1, y: 1, structureType: 'spawn'},
    ];
}
const BUNKER_CORE_OFFSETS = [
    {x: -1, y: -1, structureType: 'spawn'},
    {x: 0, y: -1, structureType: 'spawn'},
    {x: 1, y: -1, structureType: 'spawn'},
    {x: -1, y: 0, structureType: 'terminal'},
    {x: 1, y: 0, structureType: 'storage'},
    {x: 0, y: 1, structureType: 'link'},
    {x: -1, y: 1, structureType: 'powerSpawn'},
    {x: 1, y: 1, structureType: 'nuker'},
    {x: 0, y: 2, structureType: 'factory'},
];

// Official engine fallback if w.C is missing (copied from @screeps/common).
const CONTROLLER_STRUCTURES = {
    spawn: {1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 2, 8: 3},
    extension: {1: 0, 2: 5, 3: 10, 4: 20, 5: 30, 6: 40, 7: 50, 8: 60},
    link: {1: 0, 2: 0, 3: 0, 4: 0, 5: 2, 6: 3, 7: 4, 8: 6},
    road: {1: 2500, 2: 2500, 3: 2500, 4: 2500, 5: 2500, 6: 2500, 7: 2500, 8: 2500},
    constructedWall: {1: 0, 2: 2500, 3: 2500, 4: 2500, 5: 2500, 6: 2500, 7: 2500, 8: 2500},
    rampart: {1: 0, 2: 2500, 3: 2500, 4: 2500, 5: 2500, 6: 2500, 7: 2500, 8: 2500},
    storage: {1: 0, 2: 0, 3: 0, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1},
    tower: {1: 0, 2: 0, 3: 1, 4: 1, 5: 2, 6: 2, 7: 3, 8: 6},
    observer: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 1},
    powerSpawn: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 1},
    extractor: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 1, 7: 1, 8: 1},
    terminal: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 1, 7: 1, 8: 1},
    lab: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 3, 7: 6, 8: 10},
    container: {1: 5, 2: 5, 3: 5, 4: 5, 5: 5, 6: 5, 7: 5, 8: 5},
    nuker: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 1},
    factory: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 1, 8: 1},
};

const NUKE_DAMAGE = {0: 10000000, 2: 5000000};
const TICK_LIMIT_OFFICIAL = 500;
const CPU_FLAG = 400;
const CPU_ABSOLUTE_FAIL = 5000;

function structTable(C) {
    return (C && C.CONTROLLER_STRUCTURES) || CONTROLLER_STRUCTURES;
}

function capAt(table, type, rcl) {
    const row = table[type];
    if (!row) return 0;
    if (typeof row[rcl] === 'number') return row[rcl];
    return 0;
}

function minRclForNth(table, type, n /* 1-based */) {
    for (let r = 1; r <= 8; r++) {
        if (capAt(table, type, r) >= n) return r;
    }
    return 9;
}

function isTerrainWall(terrain, x, y) { return rules.isTerrainWall(terrain, x, y); }
function isSwamp(terrain, x, y) {
    if (typeof rules.isTerrainSwamp === 'function') return rules.isTerrainSwamp(terrain, x, y);
    const code = rules.terrainCodeAt ? rules.terrainCodeAt(terrain, x, y) : 0;
    return (code & 2) === 2;
}

function tileCost(terrain, tileObjs, x, y) {
    if (isTerrainWall(terrain, x, y)) {
        const list = tileObjs.get(key(x, y)) || [];
        if (list.some((o) => o.type === 'road')) return 1;
        return Infinity;
    }
    const list = tileObjs.get(key(x, y)) || [];
    if (list.some((o) => o.type === 'road')) return 1;
    if (isSwamp(terrain, x, y)) return 10;
    return 2;
}

function inferHub(plan, objects) {
    if (plan && plan.anchors && plan.anchors.hub && plan.anchors.hub.x != null) {
        return {x: plan.anchors.hub.x, y: plan.anchors.hub.y, source: 'plan'};
    }
    const by = checks.indexByType(objects || []);
    const st = (by.storage || [])[0];
    const tm = (by.terminal || [])[0];
    if (st && tm && cheb(st.x, st.y, tm.x, tm.y) === 2 && st.y === tm.y) {
        return {x: (st.x + tm.x) / 2, y: st.y, source: 'storage-terminal'};
    }
    if (st) return {x: st.x - 1, y: st.y, source: 'storage-guess'};
    return null;
}


function coreWalkableStarts(terrain, tileObjs, hub, objects) {
    // Pathability starts from walkable tiles adjacent to core structures
    // because the 8 tiles around the hub are usually occupied by
    // storage/terminal/spawns/link. A hub-only ring cannot leave the stand.
    const by = checks.indexByType(objects || []);
    const seeds = [];
    if (hub && hub.x != null) seeds.push(hub);
    for (const typ of ['storage', 'terminal', 'spawn', 'link', 'factory', 'powerSpawn', 'nuker']) {
        for (const o of by[typ] || []) seeds.push(o);
    }
    const starts = [];
    const seen = new Set();
    const walk = checks.isOwnerWalkable;
    for (const s of seeds) {
        if (!s || s.x == null) continue;
        for (const [dx, dy] of DIRS8) {
            const x = s.x + dx, y = s.y + dy;
            if (!walk(terrain, tileObjs, x, y)) continue;
            const k = key(x, y);
            if (seen.has(k)) continue;
            seen.add(k);
            starts.push({x, y});
        }
    }
    if (hub && walk(terrain, tileObjs, hub.x, hub.y)) {
        const k = key(hub.x, hub.y);
        if (!seen.has(k)) starts.push({x: hub.x, y: hub.y});
    }
    if (!starts.length && hub) starts.push({x: hub.x, y: hub.y});
    return starts;
}

function planMode(plan) {
    return (plan && (plan.mode || (plan.anchors && plan.anchors.mode))) || null;
}

function fillerSeats(plan, objects) {
    const hub = inferHub(plan, objects);
    const seats = [];
    if (hub) {
        seats.push({x: hub.x, y: hub.y});
        for (const o of FASTFILL_SEAT_OFFSETS_OF(plan)) {
            seats.push({x: hub.x + o.x, y: hub.y + o.y});
        }
        if (plan && plan.anchors && plan.anchors.seats) {
            for (const s of plan.anchors.seats) {
                if (s && s.x != null) seats.push({x: s.x, y: s.y});
            }
        }
    }
    return seats;
}

function adjToSeat(x, y, seats) {
    for (const s of seats) {
        if (cheb(x, y, s.x, s.y) <= 1) return true;
    }
    return false;
}

function distFlood(terrain, tileObjs, starts, walkableFn) {
    const dist = new Map();
    const q = [];
    for (const s of starts) {
        if (!s || s.x == null) continue;
        if (!walkableFn(terrain, tileObjs, s.x, s.y)) continue;
        const k = key(s.x, s.y);
        if (dist.has(k)) continue;
        dist.set(k, 0);
        q.push(k);
    }
    let qi = 0;
    while (qi < q.length) {
        const k = q[qi++];
        const d = dist.get(k);
        const {x, y} = xy(k);
        for (const [dx, dy] of DIRS8) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            if (!walkableFn(terrain, tileObjs, nx, ny)) continue;
            const nk = key(nx, ny);
            if (dist.has(nk)) continue;
            dist.set(nk, d + 1);
            q.push(nk);
        }
    }
    return dist;
}

/** Empty-room shortest paths to sources / mineral / controller — extras stay off these. */
function emptyHarvestPathKeys(layout, objects, plan) {
    const reserved = new Set();
    const terrain = layout && layout.terrain;
    if (!terrain) return reserved;
    const hub = inferHub(plan, objects);
    const by = checks.indexByType(objects || []);
    const seeds = [];
    if (hub) seeds.push(hub);
    for (const o of (by.storage || []).concat(by.spawn || [])) seeds.push(o);
    const starts = [];
    const seen = new Set();
    for (const s of seeds) {
        if (!s || s.x == null) continue;
        for (const [dx, dy] of DIRS8) {
            const x = s.x + dx, y = s.y + dy;
            if (!emptyWalkable(terrain, null, x, y)) continue;
            const k = key(x, y);
            if (seen.has(k)) continue;
            seen.add(k);
            starts.push({x, y});
        }
    }
    const parent = new Map();
    const dist = new Map();
    const q = [];
    for (const s of starts) {
        const k = key(s.x, s.y);
        dist.set(k, 0);
        q.push(k);
    }
    let qi = 0;
    while (qi < q.length) {
        const k = q[qi++];
        const d = dist.get(k);
        const {x, y} = xy(k);
        for (const [dx, dy] of DIRS8) {
            const nx = x + dx, ny = y + dy;
            if (!emptyWalkable(terrain, null, nx, ny)) continue;
            const nk = key(nx, ny);
            if (dist.has(nk)) continue;
            dist.set(nk, d + 1);
            parent.set(nk, k);
            q.push(nk);
        }
    }
    const markPathTo = (tiles) => {
        let best = Infinity;
        let bestK = null;
        for (const t of tiles) {
            if (!t || t.x == null) continue;
            const k = key(t.x, t.y);
            const d = dist.get(k);
            if (d != null && d < best) {
                best = d;
                bestK = k;
            }
        }
        let k = bestK;
        while (k != null) {
            reserved.add(k);
            k = parent.get(k);
        }
    };
    for (const s of layout.sources || []) {
        const tiles = [];
        for (const [dx, dy] of DIRS8) tiles.push({x: s.x + dx, y: s.y + dy});
        markPathTo(tiles);
    }
    if (layout.mineral) {
        const m = layout.mineral;
        const tiles = [];
        for (const [dx, dy] of DIRS8) tiles.push({x: m.x + dx, y: m.y + dy});
        markPathTo(tiles);
    }
    if (layout.controller) {
        const c = layout.controller;
        const tiles = [];
        for (let y = c.y - 3; y <= c.y + 3; y++) {
            for (let x = c.x - 3; x <= c.x + 3; x++) {
                if (x === c.x && y === c.y) continue;
                tiles.push({x, y});
            }
        }
        markPathTo(tiles);
    }
    return reserved;
}

function emptyWalkable(_terrain, _tileObjs, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return false;
    return !rules.isTerrainWall(_terrain, x, y);
}

function bfsPath(terrain, tileObjs, starts, goals, walkableFn, blocked) {
    const goalSet = new Set();
    for (const g of goals) {
        if (g && g.x != null) goalSet.add(key(g.x, g.y));
    }
    const q = [];
    const seen = new Set();
    const parent = new Map();
    for (const s of starts) {
        if (!s || s.x == null) continue;
        const k = key(s.x, s.y);
        if (seen.has(k)) continue;
        if (blocked && blocked.has(k)) continue;
        if (!walkableFn(terrain, tileObjs, s.x, s.y) && !goalSet.has(k)) continue;
        seen.add(k);
        q.push(k);
        if (goalSet.has(k)) return [{x: s.x, y: s.y}];
    }
    let qi = 0;
    while (qi < q.length) {
        const k = q[qi++];
        const {x, y} = xy(k);
        for (const [dx, dy] of DIRS8) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const nk = key(nx, ny);
            if (seen.has(nk) || (blocked && blocked.has(nk))) continue;
            if (!walkableFn(terrain, tileObjs, nx, ny) && !goalSet.has(nk)) continue;
            seen.add(nk);
            parent.set(nk, k);
            if (goalSet.has(nk)) {
                const path = [{x: nx, y: ny}];
                let at = nk;
                while (parent.has(at)) {
                    at = parent.get(at);
                    const p = xy(at);
                    path.push(p);
                }
                return path;
            }
            if (!walkableFn(terrain, tileObjs, nx, ny)) continue;
            q.push(nk);
        }
    }
    return null;
}

function disjointPathCount(terrain, tileObjs, starts, goals, walkableFn, want) {
    const blocked = new Set();
    const startSet = new Set();
    for (const s of starts) {
        if (s && s.x != null) startSet.add(key(s.x, s.y));
    }
    const goalSet = new Set();
    for (const g of goals) {
        if (g && g.x != null) goalSet.add(key(g.x, g.y));
    }
    let n = 0;
    const cap = want || 2;
    for (let i = 0; i < cap; i++) {
        const path = bfsPath(terrain, tileObjs, starts, goals, walkableFn, blocked);
        if (!path) break;
        n++;
        for (const t of path) {
            const k = key(t.x, t.y);
            if (startSet.has(k) || goalSet.has(k)) continue;
            blocked.add(k);
        }
    }
    return n;
}

function exitApproachWidth(terrain, tileObjs, starts, exitTiles, walkFn, side) {
    const fromCore = checks.flood(terrain, tileObjs, starts, walkFn);
    const fromExit = checks.flood(terrain, tileObjs, exitTiles, walkFn);
    let min = 99;
    const onPath = (x, y) => {
        const k = key(x, y);
        return fromCore.has(k) && fromExit.has(k);
    };
    if (side === 'N' || side === 'S') {
        const y0 = side === 'N' ? 1 : 33;
        const y1 = side === 'N' ? 16 : 48;
        for (let y = y0; y <= y1; y++) {
            let w = 0;
            for (let x = 1; x <= 48; x++) if (onPath(x, y)) w++;
            if (w > 0 && w < min) min = w;
        }
    } else {
        const x0 = side === 'W' ? 1 : 33;
        const x1 = side === 'W' ? 16 : 48;
        for (let x = x0; x <= x1; x++) {
            let w = 0;
            for (let y = 1; y <= 48; y++) if (onPath(x, y)) w++;
            if (w > 0 && w < min) min = w;
        }
    }
    return min === 99 ? 0 : min;
}

function minAdjDist(dist, x, y, extra) {
    let best = Infinity;
    if (dist.has(key(x, y))) best = dist.get(key(x, y));
    for (const [dx, dy] of DIRS8) {
        const d = dist.get(key(x + dx, y + dy));
        if (d != null && d < best) best = d;
    }
    if (extra) {
        for (const t of extra) {
            const d = dist.get(key(t.x, t.y));
            if (d != null && d < best) best = d;
        }
    }
    return best;
}

function stampOffsets(mode, plan) {
    if (mode === 'fastfill') {
        const geom = fastfillGeom(plan);
        const req = geom && (geom.requiredFit || geom.required);
        if (req) {
            return req.map((t) => ({
                x: t.x, y: t.y,
                structureType: t.kind === 'extension' ? 'extension' : t.kind,
            }));
        }
        return FASTFILL_CORE_OFFSETS_OF(plan).concat(
            FASTFILL_SEAT_OFFSETS_OF(plan).map((o) => ({x: o.x, y: o.y, structureType: 'seat'})),
            FASTFILL_BUFFER_OFFSETS_OF(plan)
        );
    }
    // bunker and dynamic share the compact core; bunker also needs the cheby-5 extension field
    return BUNKER_CORE_OFFSETS;
}

function bunkerFits(terrain, hub) {
    // Obstacle tiles of the bunker template (not roads) must not sit on walls
    // or off the 1..48 interior (exit band is not a valid stamp seat).
    const needed = BUNKER_CORE_OFFSETS.concat([
        {x: 5, y: 5, structureType: 'observer'},
    ]);
    const misses = [];
    for (const o of needed) {
        const x = hub.x + o.x, y = hub.y + o.y;
        if (x < 1 || y < 1 || x > 48 || y > 48 || isTerrainWall(terrain, x, y)) {
            misses.push({x, y, structureType: o.structureType});
        }
    }
    return {ok: misses.length === 0, misses};
}

function fastfillFits(terrain, hub, plan) {
    const t = fastfillTemplates();
    if (t && t.fastfillStampFits && hub) {
        const rot = plan && plan.anchors && plan.anchors.fastfillRot;
        const variant = plan && plan.anchors && plan.anchors.fastfillVariant;
        const ok = t.fastfillStampFits(terrain, hub.x, hub.y, null, rot, null, true, variant, true);
        return {ok, misses: ok ? [] : [{x: hub.x, y: hub.y, structureType: 'stamp'}]};
    }
    const offs = stampOffsets('fastfill', plan);
    const misses = [];
    for (const o of offs) {
        const x = hub.x + o.x, y = hub.y + o.y;
        if (x < 1 || y < 1 || x > 48 || y > 48 || isTerrainWall(terrain, x, y)) {
            misses.push({x, y, structureType: o.structureType});
        }
    }
    if (hub.x < 1 || hub.y < 1 || hub.x > 48 || hub.y > 48 || isTerrainWall(terrain, hub.x, hub.y)) {
        misses.push({x: hub.x, y: hub.y, structureType: 'hub-stand'});
    }
    return {ok: misses.length === 0, misses};
}

function dijkstra(terrain, tileObjs, starts, walkableFn) {
    const dist = new Map();
    const q = [];
    for (const s of starts) {
        if (!s || s.x == null) continue;
        const k = key(s.x, s.y);
        dist.set(k, 0);
        q.push({k, d: 0});
    }
    while (q.length) {
        // linear pop-min (50x50 is fine)
        let mi = 0;
        for (let i = 1; i < q.length; i++) if (q[i].d < q[mi].d) mi = i;
        const cur = q.splice(mi, 1)[0];
        if (cur.d !== dist.get(cur.k)) continue;
        const {x, y} = xy(cur.k);
        for (const [dx, dy] of DIRS8) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            if (!walkableFn(terrain, tileObjs, nx, ny) && !starts.some((s) => s.x === nx && s.y === ny)) continue;
            const cost = tileCost(terrain, tileObjs, nx, ny);
            if (!isFinite(cost)) continue;
            const nk = key(nx, ny);
            const nd = cur.d + cost;
            if (!dist.has(nk) || nd < dist.get(nk)) {
                dist.set(nk, nd);
                q.push({k: nk, d: nd});
            }
        }
    }
    return dist;
}

function shortestPathTiles(terrain, tileObjs, start, goalAdj, walkableFn) {
    // BFS parents for a hop path (not cost-weighted) to score chokes.
    const seen = new Set();
    const prev = new Map();
    const q = [];
    const sk = key(start.x, start.y);
    seen.add(sk);
    q.push(sk);
    const goals = new Set(goalAdj.map((t) => key(t.x, t.y)));
    let hit = null;
    let qi = 0;
    while (qi < q.length) {
        const k = q[qi++];
        if (goals.has(k)) { hit = k; break; }
        const {x, y} = xy(k);
        for (const [dx, dy] of DIRS8) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const nk = key(nx, ny);
            if (seen.has(nk)) continue;
            if (!walkableFn(terrain, tileObjs, nx, ny) && !goals.has(nk)) continue;
            seen.add(nk);
            prev.set(nk, k);
            q.push(nk);
        }
    }
    if (hit == null) return null;
    const path = [];
    for (let k = hit; k != null; k = prev.get(k)) path.push(xy(k));
    path.reverse();
    return path;
}

function checkHub(layout, objects, plan, extra) {
    const failures = [];
    const metrics = {};
    const terrain = layout.terrain;
    const tileObjs = (function () {
        const m = new Map();
        for (const o of objects || []) {
            if (!o || o.x == null) continue;
            const k = key(o.x, o.y);
            if (!m.has(k)) m.set(k, []);
            m.get(k).push(o);
        }
        return m;
    })();
    const hub = inferHub(plan, objects);
    metrics.hub = hub;
    metrics.mode = planMode(plan);
    if (!hub) {
        return {
            name: 'hub',
            ok: false,
            failures: [{reason: 'no hub committed in plan.anchors and none could be inferred from storage/terminal', x: null, y: null}],
            metrics,
        };
    }
    if (hub.x < 1 || hub.y < 1 || hub.x > 48 || hub.y > 48 || isTerrainWall(terrain, hub.x, hub.y)) {
        failures.push({reason: 'hub/core stand is not on buildable interior terrain', x: hub.x, y: hub.y});
    }
    // Filler / 0-MOVE hub-manager stand must stay empty (road/rampart ok).
    const onHub = tileObjs.get(key(hub.x, hub.y)) || [];
    const blocking = onHub.filter((o) => rules.OBSTACLE_STRUCTURE_TYPES.has(o.type) ||
        (o.type === 'constructionSite' && rules.OBSTACLE_STRUCTURE_TYPES.has(o.structureType)));
    if (blocking.length) {
        failures.push({reason: `hub filler stand is occupied by ${blocking[0].type}`, x: hub.x, y: hub.y});
    }

    const mode = metrics.mode;
    const bunker = bunkerFits(terrain, hub);
    const ff = fastfillFits(terrain, hub, plan);
    metrics.bunkerFits = bunker.ok;
    metrics.fastfillFits = ff.ok;
    if (mode && mode !== 'dynamic') {
        const stamp = stampOffsets(mode === 'fastfill' ? 'fastfill' : 'bunker', plan);
        const stampMiss = [];
        for (const o of stamp) {
            const x = hub.x + o.x, y = hub.y + o.y;
            if (x < 1 || y < 1 || x > 48 || y > 48 || isTerrainWall(terrain, x, y)) {
                stampMiss.push({x, y, structureType: o.structureType});
            }
        }
        if (stampMiss.length) {
            failures.push({
                reason: `hub/core stamp (${mode}) has ${stampMiss.length} tile(s) off buildable terrain (e.g. ${stampMiss[0].structureType} @ ${stampMiss[0].x},${stampMiss[0].y})`,
                x: stampMiss[0].x, y: stampMiss[0].y,
            });
        }
    }
    if (!bunker.ok && mode === 'bunker') {
        failures.push({
            reason: 'bunker stamp does not fit, but plan.mode is still bunker (expected fastfill or dynamic fallback)',
            x: hub.x, y: hub.y,
        });
    }
    if (bunker.ok && mode === 'fastfill') {
        // Not necessarily wrong (fresh-claim preference), note only in metrics.
        metrics.fastfillDespiteBunkerFit = true;
    }

    const walk = checks.isOwnerWalkable;
    const starts = coreWalkableStarts(terrain, tileObjs, hub, objects);
    const reach = (function () {
        // local flood using checks.flood if exported — otherwise inline BFS
        const seen = new Set();
        const q = [];
        for (const s of starts) {
            const k = key(s.x, s.y);
            if (seen.has(k)) continue;
            seen.add(k); q.push(k);
        }
        let qi = 0;
        while (qi < q.length) {
            const {x, y} = xy(q[qi++]);
            for (const [dx, dy] of DIRS8) {
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
                const nk = key(nx, ny);
                if (seen.has(nk)) continue;
                if (!walk(terrain, tileObjs, nx, ny)) continue;
                seen.add(nk); q.push(nk);
            }
        }
        return seen;
    })();
    function reachableAdj(x, y) {
        for (const [dx, dy] of DIRS8) {
            const nx = x + dx, ny = y + dy;
            if (reach.has(key(nx, ny))) return true;
        }
        return reach.has(key(x, y));
    }

    const by = checks.indexByType(objects || []);
    for (const typ of ['storage', 'terminal', 'spawn']) {
        const list = by[typ] || [];
        if (!list.length) failures.push({reason: `no ${typ} to reach from the hub`, x: hub.x, y: hub.y});
        for (const o of list) {
            if (!reachableAdj(o.x, o.y)) {
                failures.push({reason: `${typ} at (${o.x},${o.y}) is not reachable from the hub`, x: o.x, y: o.y});
            }
        }
    }
    const links = by.link || [];
    const storage = (by.storage || [])[0];
    const hubLink = storage
        ? links.find((l) => cheb(l.x, l.y, storage.x, storage.y) <= 1) ||
          links.find((l) => l.x === hub.x + HUB_LINK_OFFSET.x && l.y === hub.y + HUB_LINK_OFFSET.y)
        : links.find((l) => l.x === hub.x + HUB_LINK_OFFSET.x && l.y === hub.y + HUB_LINK_OFFSET.y);
    if (!hubLink) {
        failures.push({reason: 'no hub link adjacent to storage / at the stamp (0,1) seat', x: storage ? storage.x : hub.x, y: storage ? storage.y : hub.y});
    } else if (!reachableAdj(hubLink.x, hubLink.y)) {
        failures.push({reason: 'hub link is not reachable from the hub', x: hubLink.x, y: hubLink.y});
    }
    if (!reachableAdj(hub.x, hub.y) && !reach.has(key(hub.x, hub.y))) {
        failures.push({reason: 'hub filler stand is not reachable', x: hub.x, y: hub.y});
    }

    // Paths to sources, mineral, controller, exits from the hub.
    const targets = [];
    for (const s of layout.sources || []) targets.push({kind: 'source', x: s.x, y: s.y});
    if (layout.mineral) targets.push({kind: 'mineral', x: layout.mineral.x, y: layout.mineral.y});
    if (layout.controller) targets.push({kind: 'controller', x: layout.controller.x, y: layout.controller.y});
    const exits = checks.exitTiles(terrain);
    for (const side of ['N', 'S', 'W', 'E']) {
        if (exits[side].length) targets.push({kind: 'exit-' + side, x: exits[side][0].x, y: exits[side][0].y, group: exits[side]});
    }
    const dist = dijkstra(terrain, tileObjs, starts, walk);
    const costs = [];
    for (const t of targets) {
        const tiles = t.group || [{x: t.x, y: t.y}];
        let best = Infinity;
        for (const p of tiles) {
            for (const [dx, dy] of DIRS8.concat([[0, 0]])) {
                const nx = p.x + dx, ny = p.y + dy;
                const d = dist.get(key(nx, ny));
                if (d != null && d < best) best = d;
            }
        }
        if (!isFinite(best)) {
            failures.push({reason: `hub has no owner-walkable path to ${t.kind} (stamp blocks access)`, x: t.x, y: t.y});
        } else {
            costs.push({kind: t.kind, cost: best, x: t.x, y: t.y});
        }
    }
    metrics.pathCosts = costs;
    const finite = costs.map((c) => c.cost).sort((a, b) => a - b);
    if (finite.length) {
        const mid = finite[Math.floor(finite.length / 2)];
        for (const c of costs) {
            if (c.kind.startsWith('exit-')) continue;
            if (c.cost > Math.max(80, mid * 2.5)) {
                failures.push({reason: `hub path cost to ${c.kind} is an outlier (${c.cost} vs median ${mid})`, x: c.x, y: c.y});
            }
        }
    }

    // Determinism / stability from extra harness data.
    const hist = (extra && extra.hubTimeline) || [];
    metrics.hubTimelineCount = hist.length;
    const committed = hist.filter((h) => h && h.x != null);
    if (committed.length) {
        const first = committed[0];
        const moved = committed.filter((h) => h.x !== first.x || h.y !== first.y);
        if (moved.length) {
            failures.push({
                reason: `hub moved as structures were added (first ${first.x},${first.y} then ${moved[0].x},${moved[0].y} at t${moved[0].tick})`,
                x: moved[0].x, y: moved[0].y,
            });
        }
        metrics.firstHub = first;
        metrics.lastHub = committed[committed.length - 1];
    }
    if (extra && extra.secondHub) {
        metrics.secondHub = extra.secondHub;
        if (extra.secondHub.x !== hub.x || extra.secondHub.y !== hub.y) {
            failures.push({
                reason: `replan on the same terrain chose a different hub (${extra.secondHub.x},${extra.secondHub.y} vs ${hub.x},${hub.y})`,
                x: extra.secondHub.x, y: extra.secondHub.y,
            });
        }
    }

    return {name: 'hub', ok: failures.length === 0, failures, metrics};
}

function checkBuildOrder(layout, objects, plan, C) {
    const failures = [];
    const table = structTable(C);
    const by = checks.indexByType(objects || []);
    const metrics = {byRcl: {}};
    const assigned = [];
    const skip = new Set(['controller', 'source', 'mineral', 'extractor', 'constructionSite', 'tombstone', 'ruin', 'creep']);
    const counts = {};
    for (const o of objects || []) {
        const typ = o.type === 'constructedWall' ? 'constructedWall' : o.type;
        if (!table[typ] || skip.has(typ)) continue;
        counts[typ] = (counts[typ] || 0) + 1;
        const rcl = minRclForNth(table, typ, counts[typ]);
        assigned.push({type: typ, x: o.x, y: o.y, rcl, n: counts[typ]});
        if (rcl > 8) {
            failures.push({reason: `${typ} #${counts[typ]} is not legal under CONTROLLER_STRUCTURES at any RCL`, x: o.x, y: o.y});
        } else if (capAt(table, typ, 8) < counts[typ]) {
            failures.push({reason: `${typ} count ${counts[typ]} exceeds RCL 8 cap ${capAt(table, typ, 8)}`, x: o.x, y: o.y});
        }
    }
    for (let r = 1; r <= 8; r++) {
        const at = assigned.filter((a) => a.rcl === r);
        metrics.byRcl[r] = at.reduce((m, a) => { m[a.type] = (m[a.type] || 0) + 1; return m; }, {});
        // At this RCL, everything placed so far must be legal.
        const soFar = assigned.filter((a) => a.rcl <= r);
        const seen = {};
        for (const a of soFar) {
            seen[a.type] = (seen[a.type] || 0) + 1;
            if (seen[a.type] > capAt(table, a.type, r)) {
                failures.push({reason: `${a.type} #${seen[a.type]} would be illegal at RCL ${r} (cap ${capAt(table, a.type, r)})`, x: a.x, y: a.y});
            }
        }
    }
    // Spawn / storage / towers come first among their unlock RCL.
    function firstRcl(type) { return assigned.filter((a) => a.type === type).reduce((m, a) => Math.min(m, a.rcl), 9); }
    const spawnR = firstRcl('spawn');
    const storR = firstRcl('storage');
    const towerR = firstRcl('tower');
    if (spawnR !== 9 && spawnR > 1) {
        failures.push({reason: `first spawn is scheduled at RCL ${spawnR}, expected RCL 1`, x: (by.spawn || [])[0] && (by.spawn || [])[0].x, y: (by.spawn || [])[0] && (by.spawn || [])[0].y});
    }
    if (storR !== 9 && storR > 4) {
        failures.push({reason: `storage is scheduled at RCL ${storR}, official unlock is RCL 4`, x: (by.storage || [])[0] && (by.storage || [])[0].x, y: (by.storage || [])[0] && (by.storage || [])[0].y});
    }
    if (towerR !== 9 && towerR > 3) {
        failures.push({reason: `first tower is scheduled at RCL ${towerR}, official unlock is RCL 3`, x: (by.tower || [])[0] && (by.tower || [])[0].x, y: (by.tower || [])[0] && (by.tower || [])[0].y});
    }

    // Simulate placing in RCL order (spawn/storage/tower first, walls last) and
    // ensure sources/controller stay reachable — walls must not cut them off.
    const terrain = layout.terrain;
    for (let r = 1; r <= 8; r++) {
        const present = assigned.filter((a) => a.rcl <= r && a.type !== 'road' && a.type !== 'rampart' && a.type !== 'container');
        // walls last: include walls/constructedWall only after checking without them? We include them at their RCL but also require a path treating ramparts as walkable.
        const tileObjs = new Map();
        function add(o) {
            const k = key(o.x, o.y);
            if (!tileObjs.has(k)) tileObjs.set(k, []);
            tileObjs.get(k).push(o);
        }
        for (const a of present) add({type: a.type, x: a.x, y: a.y});
        const walk = checks.isOwnerWalkable;
        const seeds = present.filter((a) => a.type === 'spawn' || a.type === 'storage');
        if (!seeds.length) continue;
        const starts = [];
        for (const s of seeds) {
            for (const [dx, dy] of DIRS8) {
                const x = s.x + dx, y = s.y + dy;
                if (walk(terrain, tileObjs, x, y)) starts.push({x, y});
            }
        }
        const seen = new Set();
        const q = [];
        for (const s of starts) { const k = key(s.x, s.y); if (!seen.has(k)) { seen.add(k); q.push(k); } }
        let qi = 0;
        while (qi < q.length) {
            const p = xy(q[qi++]);
            for (const [dx, dy] of DIRS8) {
                const nx = p.x + dx, ny = p.y + dy;
                const nk = key(nx, ny);
                if (nx < 0 || ny < 0 || nx > 49 || ny > 49 || seen.has(nk)) continue;
                if (!walk(terrain, tileObjs, nx, ny)) continue;
                seen.add(nk); q.push(nk);
            }
        }
        function reachAdj(x, y) {
            for (const [dx, dy] of DIRS8) if (seen.has(key(x + dx, y + dy))) return true;
            return seen.has(key(x, y));
        }
        for (const s of layout.sources || []) {
            if (!reachAdj(s.x, s.y)) {
                failures.push({reason: `source access is blocked behind roads/walls already legal at RCL ${r}`, x: s.x, y: s.y});
            }
        }
        if (layout.controller && !reachAdj(layout.controller.x, layout.controller.y)) {
            failures.push({reason: `controller access is blocked behind roads/walls already legal at RCL ${r}`, x: layout.controller.x, y: layout.controller.y});
        }
        for (const s of seeds) {
            if (!reachAdj(s.x, s.y)) {
                failures.push({reason: `${s.type} is boxed in by structures/walls at RCL ${r}`, x: s.x, y: s.y});
            }
        }
    }
    return {name: 'build-order', ok: failures.length === 0, failures, metrics};
}

function interiorFromExits(layout, objects) {
    const terrain = layout.terrain;
    const tileObjs = new Map();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
    }
    const exits = checks.exitTiles(terrain).all;
    // Flood from exits, cannot cross wall or rampart (seal).
    const seen = new Set();
    const q = [];
    function blocked(x, y) {
        if (isTerrainWall(terrain, x, y)) return true;
        const list = tileObjs.get(key(x, y)) || [];
        return list.some((o) => o.type === 'constructedWall' || o.type === 'rampart');
    }
    for (const e of exits) {
        if (blocked(e.x, e.y)) continue;
        const k = key(e.x, e.y);
        if (!seen.has(k)) { seen.add(k); q.push(k); }
    }
    let qi = 0;
    while (qi < q.length) {
        const {x, y} = xy(q[qi++]);
        for (const [dx, dy] of DIRS8) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const nk = key(nx, ny);
            if (seen.has(nk) || blocked(nx, ny)) continue;
            // still must be walkable terrain (plain/swamp / road-on-wall already handled)
            if (isTerrainWall(terrain, nx, ny)) continue;
            seen.add(nk); q.push(nk);
        }
    }
    return {outside: seen, tileObjs, terrain};
}

function checkRampartsKey(layout, objects) {
    const failures = [];
    const {outside, tileObjs, terrain} = interiorFromExits(layout, objects);
    const by = checks.indexByType(objects || []);
    const keyTypes = ['spawn', 'storage', 'terminal', 'tower', 'lab'];
    const metrics = {protected: 0, total: 0, viaRampart: 0, viaSeal: 0};
    for (const typ of keyTypes) {
        for (const o of by[typ] || []) {
            metrics.total++;
            const here = tileObjs.get(key(o.x, o.y)) || [];
            const hasRamp = here.some((x) => x.type === 'rampart');
            const inside = !outside.has(key(o.x, o.y));
            if (hasRamp) { metrics.viaRampart++; metrics.protected++; }
            else if (inside) { metrics.viaSeal++; metrics.protected++; }
            else {
                failures.push({reason: `${typ} at (${o.x},${o.y}) has no rampart and is not inside the seal`, x: o.x, y: o.y});
            }
        }
    }
    // Once ramparts are up (owner-walkable), interior must stay reachable from the core.
    const walk = checks.isOwnerWalkable;
    const seeds = []
        .concat(by.spawn || [], by.storage || [], by.terminal || []);
    const starts = [];
    for (const s of seeds) {
        for (const [dx, dy] of DIRS8) {
            const x = s.x + dx, y = s.y + dy;
            if (walk(terrain, tileObjs, x, y)) starts.push({x, y});
        }
    }
    const seen = new Set();
    const q = [];
    for (const s of starts) { const k = key(s.x, s.y); if (!seen.has(k)) { seen.add(k); q.push(k); } }
    let qi = 0;
    while (qi < q.length) {
        const p = xy(q[qi++]);
        for (const [dx, dy] of DIRS8) {
            const nx = p.x + dx, ny = p.y + dy;
            const nk = key(nx, ny);
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49 || seen.has(nk)) continue;
            if (!walk(terrain, tileObjs, nx, ny)) continue;
            seen.add(nk); q.push(nk);
        }
    }
    function reachAdj(x, y) {
        for (const [dx, dy] of DIRS8) if (seen.has(key(x + dx, y + dy))) return true;
        return seen.has(key(x, y));
    }
    for (const typ of keyTypes.concat(['factory', 'link', 'nuker', 'powerSpawn', 'observer'])) {
        for (const o of by[typ] || []) {
            if (!outside.has(key(o.x, o.y)) && !reachAdj(o.x, o.y)) {
                failures.push({reason: `${typ} inside the seal is not reachable once ramparts are up`, x: o.x, y: o.y});
            }
        }
    }
    return {name: 'ramparts-key', ok: failures.length === 0, failures, metrics};
}

// Key structures the seal must cover. ramparts-key only checks the tile itself;
// this also fails a structure with no rampart that sits on the seal line, where
// a melee/dismantle creep can stand next to it without crossing the seal. It
// catches structures planned after the seal froze (labs, late towers, specials).
const SEAL_EXPOSURE_TYPES = ['spawn', 'storage', 'terminal', 'tower', 'lab',
    'factory', 'nuker', 'powerSpawn'];

function checkSealExposure(layout, objects) {
    const failures = [];
    const {outside, tileObjs} = interiorFromExits(layout, objects);
    const by = checks.indexByType(objects || []);
    const metrics = {total: 0, exposed: 0, byType: {}};
    for (const typ of SEAL_EXPOSURE_TYPES) {
        for (const o of by[typ] || []) {
            metrics.total++;
            const here = tileObjs.get(key(o.x, o.y)) || [];
            if (here.some((x) => x.type === 'rampart')) continue;
            let touch = outside.has(key(o.x, o.y));
            for (const [dx, dy] of DIRS8) {
                if (touch) break;
                const nx = o.x + dx, ny = o.y + dy;
                if (nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49 && outside.has(key(nx, ny))) touch = true;
            }
            if (!touch) continue;
            metrics.exposed++;
            metrics.byType[typ] = (metrics.byType[typ] || 0) + 1;
            failures.push({reason: `${typ} at (${o.x},${o.y}) has no rampart and touches the outside of the seal`, x: o.x, y: o.y});
        }
    }
    return {name: 'seal-exposure', ok: failures.length === 0, failures, metrics};
}

function checkTraffic(layout, objects, plan) {
    const failures = [];
    const terrain = layout.terrain;
    const tileObjs = new Map();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
    }
    const hub = inferHub(plan, objects);
    const walk = checks.isOwnerWalkable;
    const metrics = {chokes: [], standHits: []};
    if (!hub) {
        return {name: 'traffic', ok: false, failures: [{reason: 'no hub to score traffic from', x: null, y: null}], metrics};
    }
    const seatKeys = new Set();
    if (planMode(plan) === 'fastfill') {
        const seats = (plan && plan.anchors && plan.anchors.seats) || [];
        if (seats.length) {
            for (const s of seats) seatKeys.add(key(s.x, s.y));
        } else {
            for (const o of FASTFILL_SEAT_OFFSETS_OF(plan)) {
                seatKeys.add(key(hub.x + o.x, hub.y + o.y));
            }
        }
    }
    const walkAroundSeats = (t, objs, x, y) => {
        if (seatKeys.has(key(x, y))) return false;
        return walk(t, objs, x, y);
    };
    const pathWalk = seatKeys.size ? walkAroundSeats : walk;
    const coreStarts = coreWalkableStarts(terrain, tileObjs, hub, objects);
    const start = coreStarts[0] || {x: hub.x, y: hub.y};
    const goals = [];
    for (const s of layout.sources || []) goals.push({kind: 'source', x: s.x, y: s.y});
    if (layout.controller) goals.push({kind: 'controller', x: layout.controller.x, y: layout.controller.y});
    const mainTiles = new Set();
    for (const g of goals) {
        const adj = [];
        for (const [dx, dy] of DIRS8) {
            const x = g.x + dx, y = g.y + dy;
            if (walk(terrain, tileObjs, x, y)) adj.push({x, y});
        }
        // Prefer a haul that bypasses filler seats. Fall back to walking
        // through them only when that is the remaining corridor, so those
        // seats still fail the stand-on-through-traffic check.
        let path = shortestPathTiles(terrain, tileObjs, start, adj, pathWalk);
        if (!path || path.length < 3) {
            path = shortestPathTiles(terrain, tileObjs, start, adj, walk);
        }
        if (!path || path.length < 3) continue;
        // Skip endpoints (hub and harvest/upgrade tile).
        for (let i = 1; i < path.length - 1; i++) {
            const p = path[i];
            mainTiles.add(key(p.x, p.y));
            // Is this a cut vertex? Remove it and see if a path still exists.
            const blockedWalk = (t, objs, x, y) => {
                if (x === p.x && y === p.y) return false;
                return walk(t, objs, x, y);
            };
            const alt = shortestPathTiles(terrain, tileObjs, start, adj, blockedWalk);
            if (!alt) {
                metrics.chokes.push({x: p.x, y: p.y, kind: g.kind});
                failures.push({reason: `single-tile choke on hub-to-${g.kind} road at (${p.x},${p.y})`, x: p.x, y: p.y});
            }
        }
    }
    // Filler stands should not sit on unique through-tiles. The road to the
    // controller naturally occupies some range-3 upgrade tiles, so we only
    // fail upgraders if too few off-path stands remain (need 3).
    const stands = [{x: hub.x, y: hub.y, kind: 'hub-filler'}];
    const mode = planMode(plan);
    if (mode === 'fastfill') {
        const seats = (plan && plan.anchors && plan.anchors.seats) || [];
        if (seats.length) {
            for (const s of seats) stands.push({x: s.x, y: s.y, kind: 'filler-seat'});
        } else {
            for (const o of FASTFILL_SEAT_OFFSETS_OF(plan)) {
                stands.push({x: hub.x + o.x, y: hub.y + o.y, kind: 'filler-seat'});
            }
        }
    }
    const flagged = new Set();
    for (const s of stands) {
        const k = key(s.x, s.y);
        if (mainTiles.has(k) && !flagged.has(k)) {
            flagged.add(k);
            metrics.standHits.push(s);
            failures.push({reason: `${s.kind} at (${s.x},${s.y}) sits on a hub through-traffic tile`, x: s.x, y: s.y});
        }
    }
    if (layout.controller) {
        let offRoad = 0;
        const onRoad = [];
        for (let y = layout.controller.y - 3; y <= layout.controller.y + 3; y++) {
            for (let x = layout.controller.x - 3; x <= layout.controller.x + 3; x++) {
                if (x === layout.controller.x && y === layout.controller.y) continue;
                if (!walk(terrain, tileObjs, x, y)) continue;
                if (mainTiles.has(key(x, y))) onRoad.push({x, y});
                else offRoad++;
            }
        }
        metrics.upgraderOffPath = offRoad;
        metrics.upgraderOnPath = onRoad.length;
        if (offRoad < 3) {
            const at = onRoad[0] || layout.controller;
            failures.push({
                reason: `only ${offRoad} upgrader tiles in range 3 are off the hub through-path (need 3)`,
                x: at.x, y: at.y,
            });
        }
    }
    return {name: 'traffic', ok: failures.length === 0, failures, metrics};
}

function checkUpgraderArea(layout, objects) {
    const failures = [];
    const ctrl = layout.controller;
    const metrics = {};
    if (!ctrl) {
        return {name: 'upgrader-area', ok: false, failures: [{reason: 'layout has no controller', x: null, y: null}], metrics};
    }
    const by = checks.indexByType(objects || []);
    const terrain = layout.terrain;
    const tileObjs = new Map();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
    }
    const links = (by.link || []).filter((l) => cheb(l.x, l.y, ctrl.x, ctrl.y) <= 4);
    const containers = (by.container || []).filter((c) => cheb(c.x, c.y, ctrl.x, ctrl.y) <= 3);
    metrics.controllerLinks = links.length;
    metrics.controllerContainers = containers.length;
    if (!links.length && !containers.length) {
        failures.push({reason: 'no link (range ≤4) or container (range ≤3) near the controller', x: ctrl.x, y: ctrl.y});
    }
    let open = 0;
    for (let y = ctrl.y - 3; y <= ctrl.y + 3; y++) {
        for (let x = ctrl.x - 3; x <= ctrl.x + 3; x++) {
            if (x === ctrl.x && y === ctrl.y) continue;
            if (checks.isOwnerWalkable(terrain, tileObjs, x, y)) open++;
        }
    }
    metrics.openUpgradeTiles = open;
    if (open < 4) {
        failures.push({reason: `only ${open} open upgrade tiles in range 3 of the controller (want ≥4)`, x: ctrl.x, y: ctrl.y});
    }
    return {name: 'upgrader-area', ok: failures.length === 0, failures, metrics};
}

function checkLinks(layout, objects, plan) {
    const failures = [];
    const by = checks.indexByType(objects || []);
    const links = by.link || [];
    const storage = (by.storage || [])[0];
    const metrics = {links: links.length};
    const hub = inferHub(plan, objects);
    if (!links.length) {
        return {name: 'links', ok: false, failures: [{reason: 'no links planned', x: null, y: null}], metrics};
    }
    if (storage) {
        const adj = links.filter((l) => cheb(l.x, l.y, storage.x, storage.y) <= 1);
        metrics.hubLinkAdjacent = adj.length;
        if (!adj.length) {
            failures.push({reason: 'hub link is not adjacent to storage (Chebyshev > 1)', x: storage.x, y: storage.y});
        }
    } else {
        failures.push({reason: 'no storage to anchor a hub link', x: hub && hub.x, y: hub && hub.y});
    }
    const tileObjs = new Map();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
    }
    const terrain = layout.terrain;
    const containers = by.container || [];
    metrics.containers = containers.length;
    const cap = capAt(structTable(typeof global !== 'undefined' && global.C), 'container', 8) || 5;
    if (containers.length > cap) {
        failures.push({reason: `${containers.length} containers planned, over the RCL8 cap of ${cap}`, x: null, y: null});
    }
    for (const s of layout.sources || []) {
        const near = links.filter((l) => cheb(l.x, l.y, s.x, s.y) <= 2);
        if (!near.length) {
            failures.push({reason: `no source link within range 2 of source at (${s.x},${s.y})`, x: s.x, y: s.y});
            continue;
        }
        const pad = containers.filter((c) => cheb(c.x, c.y, s.x, s.y) <= 1);
        const dumpCands = near.filter((l) => !(storage && cheb(l.x, l.y, storage.x, storage.y) <= 1));
        const dumpLinks = dumpCands.length ? dumpCands : near;
        let stand = false;
        for (const l of dumpLinks) {
            for (const [dx, dy] of DIRS8) {
                const x = s.x + dx;
                const y = s.y + dy;
                if (x === l.x && y === l.y) continue;
                if (cheb(x, y, l.x, l.y) > 1) continue;
                if (checks.isOwnerWalkable(terrain, tileObjs, x, y)
                    || pad.some((c) => c.x === x && c.y === y)) {
                    stand = true;
                    break;
                }
            }
            if (stand) break;
        }
        metrics.harvestStands = (metrics.harvestStands || 0) + (stand ? 1 : 0);
        if (!stand) {
            failures.push({
                reason: `no walkable harvest stand adjacent to source (${s.x},${s.y}) and its dump link`,
                x: s.x, y: s.y,
            });
        }
    }
    if (plan && plan.mode === 'fastfill') {
        const geom = fastfillGeom(plan);
        const hub = plan.anchors && plan.anchors.hub;
        if (geom && hub && geom.buffers) {
            const groups = {};
            for (const b of geom.buffers) {
                if ((b.structureType || b.kind) !== 'container') continue;
                const g = b.group || 'sq';
                if (!groups[g]) groups[g] = [];
                groups[g].push({x: hub.x + b.x, y: hub.y + b.y});
            }
            const squareGroups = Object.keys(groups);
            metrics.squareContainerGroups = squareGroups.length;
            if (squareGroups.length >= 2) {
                for (let i = 0; i < squareGroups.length; i++) {
                    const g = squareGroups[i];
                    const tiles = groups[g];
                    let have = 0;
                    for (const t of tiles) {
                        if (containers.some((c) => c.x === t.x && c.y === t.y)) have++;
                    }
                    if (have < 2) {
                        const miss = tiles[0];
                        failures.push({
                            reason: `fastfill square ${g} has ${have}/2 containers at RCL8`,
                            x: miss && miss.x, y: miss && miss.y,
                        });
                    }
                }
            }
        }
    }
    if (layout.controller) {
        const near = links.filter((l) => cheb(l.x, l.y, layout.controller.x, layout.controller.y) <= 4);
        if (!near.length) {
            failures.push({reason: 'no controller link within range 4 of the controller', x: layout.controller.x, y: layout.controller.y});
        }
    }
    return {name: 'links', ok: failures.length === 0, failures, metrics};
}

function checkLabs(layout, objects, plan) {
    const failures = [];
    const labs = (checks.indexByType(objects || []).lab) || [];
    const labCap = plan && plan.anchors && plan.anchors.labCap != null ? (plan.anchors.labCap | 0) : 10;
    const labRole = (plan && plan.anchors && plan.anchors.labRole) || (labCap < 10 ? 'boost' : 'cook');
    const metrics = {labs: labs.length, labCap: labCap, labRole: labRole};
    if (labRole === 'boost') {
        if (labs.length < 4 || (labCap > 0 && labs.length !== labCap && labs.length < labCap)) {
            failures.push({reason: `labs ${labs.length}/${labCap} (boost pack)`, x: labs[0] && labs[0].x, y: labs[0] && labs[0].y});
        }
        return {name: 'labs', ok: failures.length === 0, failures, metrics};
    }
    if (labs.length < labCap) {
        failures.push({reason: `labs ${labs.length}/${labCap} (need ${labCap} to score the input-pair range-2 rule)`, x: labs[0] && labs[0].x, y: labs[0] && labs[0].y});
        return {name: 'labs', ok: false, failures, metrics};
    }
    let best = {n: -1, a: 0, b: 1};
    for (let i = 0; i < labs.length; i++) {
        for (let j = i + 1; j < labs.length; j++) {
            let n = 0;
            for (const lab of labs) {
                if (cheb(lab.x, lab.y, labs[i].x, labs[i].y) <= 2 &&
                    cheb(lab.x, lab.y, labs[j].x, labs[j].y) <= 2) n++;
            }
            if (n > best.n) best = {n, a: i, b: j};
        }
    }
    metrics.bestInputPair = {
        a: labs[best.a], b: labs[best.b], covered: best.n,
    };
    if (best.n < labs.length) {
        const miss = labs.find((lab) =>
            cheb(lab.x, lab.y, labs[best.a].x, labs[best.a].y) > 2 ||
            cheb(lab.x, lab.y, labs[best.b].x, labs[best.b].y) > 2);
        failures.push({
            reason: `no input-lab pair covers all ${labs.length} labs in range 2 of both (best covers ${best.n})`,
            x: miss ? miss.x : labs[0].x, y: miss ? miss.y : labs[0].y,
        });
    }
    return {name: 'labs', ok: failures.length === 0, failures, metrics};
}

function checkCpu(cpuProbe, errors, replanProbe) {
    const failures = [];
    const used = [];
    function collect(probe, label) {
        if (!probe) return;
        const samples = [];
        if (Array.isArray(probe)) {
            for (const p of probe) {
                const u = p.used != null ? p.used : (p.after && p.after.used);
                if (typeof u === 'number') samples.push({tick: p.tick || p.t, used: u, label});
            }
        } else {
            if (typeof probe.firstUsed === 'number') samples.push({tick: 1, used: probe.firstUsed, label});
            if (probe.lastAfter && typeof probe.lastAfter.used === 'number') {
                samples.push({tick: probe.lastAfter.t, used: probe.lastAfter.used, label});
            }
            if (Array.isArray(probe.samples)) {
                for (const p of probe.samples) {
                    if (typeof p.used === 'number') samples.push({tick: p.tick, used: p.used, label});
                }
            }
        }
        return samples;
    }
    used.push(...(collect(cpuProbe, 'plan') || []));
    used.push(...(collect(replanProbe, 'replan') || []));
    const max = used.reduce((m, s) => s.used > m.used ? s : m, {used: 0, tick: null, label: null});
    const timeouts = (errors || []).filter((e) => /timed out/i.test((e && e.text) || e || ''));
    const planMs = (cpuProbe && typeof cpuProbe.planMs === 'number') ? cpuProbe.planMs : null;
    const replanMs = (cpuProbe && typeof cpuProbe.replanMs === 'number') ? cpuProbe.replanMs
        : (replanProbe && typeof replanProbe.firstUsed === 'number') ? replanProbe.firstUsed
        : max.used;
    const maxTickCpu = (cpuProbe && typeof cpuProbe.maxTickCpu === 'number') ? cpuProbe.maxTickCpu : null;
    const metrics = {
        maxUsed: max.used, maxTick: max.tick, maxLabel: max.label,
        planMs, replanMs, maxTickCpu,
        officialTickLimit: TICK_LIMIT_OFFICIAL, flagAt: CPU_FLAG,
        absoluteFailAt: CPU_ABSOLUTE_FAIL,
        timeoutCount: timeouts.length,
    };
    if (timeouts.length) {
        failures.push({reason: `script execution timed out ${timeouts.length} time(s) (first t${timeouts[0].tick})`, x: null, y: null});
    }
    // Absolute cap only here. PR-vs-baseline 1.5x is applied by the matrix
    // runner after every SHA has a fresh-process measurement.
    if (typeof replanMs === 'number' && replanMs >= CPU_ABSOLUTE_FAIL) {
        failures.push({reason: `replan CPU ${replanMs.toFixed(1)} ms exceeds the ${CPU_ABSOLUTE_FAIL} ms absolute cap`, x: null, y: null});
    }
    return {name: 'cpu', ok: failures.length === 0, failures, metrics};
}

function fingerprint(objects) {
    const rows = (objects || [])
        .filter((o) => o && o.x != null && !['creep', 'tombstone', 'ruin', 'source', 'mineral', 'controller', 'constructionSite'].includes(o.type))
        .filter((o) => !['road', 'rampart', 'constructedWall'].includes(o.type))
        .map((o) => `${o.type}@${o.x},${o.y}`)
        .sort();
    return rows;
}

function checkNukeReplan(extra) {
    const failures = [];
    const metrics = extra && extra.nuke || {};
    if (!extra || !extra.nuke) {
        return {name: 'nuke-replan', ok: false, failures: [{reason: 'harness did not run a destroy/nuke replan', x: null, y: null}], metrics};
    }
    const n = extra.nuke;
    if (n.firstHub && n.afterHub && (n.firstHub.x !== n.afterHub.x || n.firstHub.y !== n.afterHub.y)) {
        failures.push({reason: `hub moved after the nuke replan (${n.firstHub.x},${n.firstHub.y} → ${n.afterHub.x},${n.afterHub.y})`, x: n.afterHub.x, y: n.afterHub.y});
    }
    if (n.firstHub && !n.afterHub) {
        failures.push({reason: 'hub was lost after the nuke replan', x: n.firstHub.x, y: n.firstHub.y});
    }
    const before = new Set(n.beforeFp || []);
    const after = new Set(n.afterFp || []);
    const planAfter = new Set(n.afterPlanFp || []);
    let missing = [];
    for (const id of before) {
        if (!after.has(id) && !planAfter.has(id)) missing.push(id);
    }
    metrics.missingAfter = missing.length;
    metrics.restored = (n.beforeFp || []).length - missing.length;
    // Allow a replan window that has not yet finished rebuilding every
    // extension, but core seats must come back (or stay in the plan doc).
    const coreMissing = missing.filter((id) => /^(spawn|storage|terminal|link)@/.test(id));
    if (coreMissing.length) {
        const m = coreMissing[0];
        const xy = m.split('@')[1].split(',');
        failures.push({reason: `nuke replan did not restore core ${coreMissing.length} seat(s), e.g. ${m}`, x: +xy[0], y: +xy[1]});
    }
    return {name: 'nuke-replan', ok: failures.length === 0, failures, metrics};
}

function isSourceAdjacent(layout, x, y) {
    for (const s of layout.sources || []) {
        if (cheb(x, y, s.x, s.y) <= 2) return true;
    }
    return false;
}

function isControllerLink(layout, o) {
    return o && o.type === 'link' && layout.controller && cheb(o.x, o.y, layout.controller.x, layout.controller.y) <= 4;
}

function isSourceLink(layout, o) {
    return o && o.type === 'link' && isSourceAdjacent(layout, o.x, o.y);
}

function documentedSealException(layout, o) {
    if (!o) return false;
    if (o.type === 'link' && (isControllerLink(layout, o) || isSourceLink(layout, o))) return true;
    if ((o.type === 'container' || o.type === 'extension') && isSourceAdjacent(layout, o.x, o.y)) return true;
    return false;
}

function sealRampartTiles(layout, objects, outside) {
    const tileObjs = new Map();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
    }
    const line = [];
    for (const o of objects || []) {
        if (!o || (o.type !== 'rampart' && o.type !== 'constructedWall')) continue;
        let touch = outside.has(key(o.x, o.y));
        for (const [dx, dy] of DIRS8) {
            if (touch) break;
            const nx = o.x + dx, ny = o.y + dy;
            if (nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49 && outside.has(key(nx, ny))) touch = true;
        }
        if (touch) line.push(o);
    }
    return line;
}

function checkInsideSeal(layout, objects, plan) {
    const failures = [];
    const metrics = {checked: 0, outside: 0, skipped: 0};
    if (planMode(plan) !== 'fastfill') {
        return {name: 'inside-seal', ok: true, failures, metrics: Object.assign(metrics, {skippedMode: true})};
    }
    const {outside} = interiorFromExits(layout, objects);
    const types = CORE_STANDOFF_TYPES.concat(OUTER_STANDOFF_TYPES);
    for (const o of objects || []) {
        if (!o || types.indexOf(o.type) < 0) continue;
        if (documentedSealException(layout, o)) { metrics.skipped++; continue; }
        metrics.checked++;
        if (outside.has(key(o.x, o.y))) {
            metrics.outside++;
            failures.push({reason: `${o.type} at (${o.x},${o.y}) is outside the seal`, x: o.x, y: o.y});
        }
    }
    return {name: 'inside-seal', ok: failures.length === 0, failures, metrics};
}

function checkRampartStandoff(layout, objects, plan) {
    const failures = [];
    const metrics = {byType: {}, skipped: 0};
    if (planMode(plan) !== 'fastfill') {
        return {name: 'rampart-standoff', ok: true, failures, metrics: Object.assign(metrics, {skippedMode: true})};
    }
    const {outside} = interiorFromExits(layout, objects);
    const line = sealRampartTiles(layout, objects, outside);
    metrics.line = line.length;
    if (!line.length) {
        return {name: 'rampart-standoff', ok: true, failures, metrics};
    }
    const minFor = (type) => CORE_STANDOFF_TYPES.indexOf(type) >= 0 ? STANDOFF_CORE : STANDOFF_OUTER;
    const types = CORE_STANDOFF_TYPES.concat(OUTER_STANDOFF_TYPES);
    for (const o of objects || []) {
        if (!o || types.indexOf(o.type) < 0) continue;
        if (documentedSealException(layout, o)) { metrics.skipped++; continue; }
        let best = 99;
        for (const p of line) {
            const d = cheb(o.x, o.y, p.x, p.y);
            if (d < best) best = d;
        }
        const need = minFor(o.type);
        if (!metrics.byType[o.type]) metrics.byType[o.type] = {min: best, n: 0};
        metrics.byType[o.type].n++;
        if (best < metrics.byType[o.type].min) metrics.byType[o.type].min = best;
        if (best < need) {
            failures.push({
                reason: `${o.type} at (${o.x},${o.y}) is ${best} from the outer rampart line (need ≥${need})`,
                x: o.x, y: o.y,
            });
        }
    }
    return {name: 'rampart-standoff', ok: failures.length === 0, failures, metrics};
}

const EXTENSION_FLOOR = 40;
const EXTENSION_CAP = 60;

/**
 * Remaining hop-12, in-seal, road-adjacent tiles an extra could still take.
 * Used so 40–59 extras pass only when the room is genuinely packed.
 */
function legalExtraVacancies(layout, objects, plan) {
    const by = checks.indexByType(objects || []);
    const storage = (by.storage || [])[0];
    const hub = inferHub(plan, objects) || storage;
    const terminal = (by.terminal || [])[0];
    if (!storage || !layout || !layout.terrain) return [];
    const {outside, tileObjs, terrain} = interiorFromExits(layout, objects);
    const barriers = ((by.rampart || []).length) + ((by.constructedWall || []).length);
    const requireInterior = barriers >= 8;
    const walk = checks.isOwnerWalkable;
    const roadKeys = new Set();
    for (const o of objects || []) {
        if (o && o.type === 'road') roadKeys.add(key(o.x, o.y));
    }
    const roadWalk = (t, objs, x, y) => roadKeys.has(key(x, y)) && walk(t, objs, x, y);
    const roadStarts = [];
    for (const [dx, dy] of DIRS8) {
        const x = storage.x + dx, y = storage.y + dy;
        if (roadKeys.has(key(x, y))) roadStarts.push({x, y});
    }
    const roadDist = distFlood(terrain, tileObjs, roadStarts, roadWalk);
    const blocked = new Set();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        // Ramparts can share a tile with an extra. Everything else is taken.
        if (o.type === 'rampart') continue;
        blocked.add(key(o.x, o.y));
    }
    const harvest = new Set();
    const markAdj = (pos, range) => {
        if (!pos || pos.x == null) return;
        for (let dy = -range; dy <= range; dy++) {
            for (let dx = -range; dx <= range; dx++) harvest.add(key(pos.x + dx, pos.y + dy));
        }
    };
    for (const s of layout.sources || []) markAdj(s, 1);
    if (layout.mineral) markAdj(layout.mineral, 1);
    if (layout.controller) markAdj(layout.controller, 3);
    const seats = fillerSeats(plan, objects);
    for (const s of seats) harvest.add(key(s.x, s.y));
    emptyHarvestPathKeys(layout, objects, plan).forEach(function (k) { harvest.add(k); });
    for (const lab of by.lab || []) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) harvest.add(key(lab.x + dx, lab.y + dy));
        }
    }
    const fastfill = planMode(plan) === 'fastfill';
    const vacancies = [];
    for (let y = 2; y <= 47 && vacancies.length < 8; y++) {
        for (let x = 2; x <= 47 && vacancies.length < 8; x++) {
            const k = key(x, y);
            if (blocked.has(k) || harvest.has(k)) continue;
            if (isTerrainWall(terrain, x, y)) continue;
            if (requireInterior && outside.has(k)) continue;
            if (Math.min(x, y, 49 - x, 49 - y) < 5) continue;
            if (cheb(x, y, storage.x, storage.y) <= 1) continue;
            if (terminal && cheb(x, y, terminal.x, terminal.y) <= 1) continue;
            if (hub && cheb(x, y, hub.x, hub.y) <= 1) continue;
            if (!fastfill && hub && ((((x - hub.x) + (y - hub.y)) & 1) !== 0)) continue;
            let best = Infinity;
            for (const [dx, dy] of DIRS8) {
                const nk = key(x + dx, y + dy);
                if (!roadKeys.has(nk)) continue;
                const dRoad = roadDist.has(nk) ? roadDist.get(nk) : Infinity;
                if (dRoad < best) best = dRoad;
            }
            if (!isFinite(best) || best > HAULER_WALK_MAX) continue;
            vacancies.push({x, y});
        }
    }
    return vacancies;
}

function checkExtensionFit(layout, objects, plan) {
    const failures = [];
    const by = checks.indexByType(objects || []);
    const n = (by.extension || []).length;
    const metrics = {extensionCount: n, legalRemaining: 0};
    if (n < EXTENSION_FLOOR) {
        failures.push({
            reason: `extension count ${n} is below the cramped-room floor of ${EXTENSION_FLOOR}`,
            x: null, y: null,
        });
        return {name: 'extension-fit', ok: false, failures, metrics};
    }
    if (n >= EXTENSION_CAP) {
        return {name: 'extension-fit', ok: true, failures, metrics};
    }
    const free = legalExtraVacancies(layout, objects, plan);
    metrics.legalRemaining = free.length;
    if (free.length) {
        const t = free[0];
        failures.push({
            reason: `${n}/${EXTENSION_CAP} extensions but a legal hop-${HAULER_WALK_MAX} in-seal tile remains at (${t.x},${t.y})`,
            x: t.x, y: t.y,
        });
    }
    return {name: 'extension-fit', ok: failures.length === 0, failures, metrics};
}

function checkHaulerAccess(layout, objects, plan) {
    const failures = [];
    const metrics = {maxHops: 0, unreachable: 0, extensions: 0, filled: 0};
    if (planMode(plan) !== 'fastfill') {
        return {name: 'hauler-access', ok: true, failures, metrics: Object.assign(metrics, {skippedMode: true})};
    }
    const by = checks.indexByType(objects || []);
    const storage = (by.storage || [])[0];
    const exts = by.extension || [];
    metrics.extensions = exts.length;
    if (!storage) {
        return {name: 'hauler-access', ok: false, failures: [{reason: 'no storage to score hauler walk', x: null, y: null}], metrics};
    }
    const terrain = layout.terrain;
    const tileObjs = new Map();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
    }
    const seats = fillerSeats(plan, objects);
    const walk = checks.isOwnerWalkable;
    const starts = [];
    for (const [dx, dy] of DIRS8) {
        starts.push({x: storage.x + dx, y: storage.y + dy});
    }
    const dist = distFlood(terrain, tileObjs, starts, walk);
    function hopsTo(x, y) {
        return minAdjDist(dist, x, y);
    }
    for (const e of exts) {
        if (isSourceAdjacent(layout, e.x, e.y)) {
            metrics.skipped = (metrics.skipped || 0) + 1;
            continue;
        }
        if (adjToSeat(e.x, e.y, seats)) {
            metrics.filled++;
            continue;
        }
        const h = hopsTo(e.x, e.y);
        if (!isFinite(h)) {
            metrics.unreachable++;
            failures.push({reason: `extension at (${e.x},${e.y}) is unreachable from storage`, x: e.x, y: e.y});
            continue;
        }
        if (h > metrics.maxHops) metrics.maxHops = h;
        if (h > HAULER_WALK_MAX) {
            failures.push({reason: `extension at (${e.x},${e.y}) is ${h} hops from storage (max ${HAULER_WALK_MAX})`, x: e.x, y: e.y});
        }
    }
    return {name: 'hauler-access', ok: failures.length === 0, failures, metrics};
}

function checkUnfilledHaulerAccess(layout, objects, plan) {
    const failures = [];
    const metrics = {checked: 0, maxHops: 0, noRoad: 0, unreachable: 0};
    if (planMode(plan) !== 'fastfill') {
        return {name: 'unfilled-hauler-access', ok: true, failures, metrics: Object.assign(metrics, {skippedMode: true})};
    }
    const by = checks.indexByType(objects || []);
    const storage = (by.storage || [])[0];
    if (!storage) {
        return {name: 'unfilled-hauler-access', ok: false, failures: [{reason: 'no storage to score hauler walk', x: null, y: null}], metrics};
    }
    const terrain = layout.terrain;
    const tileObjs = new Map();
    const roadKeys = new Set();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
        if (o.type === 'road') roadKeys.add(k);
    }
    const seats = fillerSeats(plan, objects);
    const walk = checks.isOwnerWalkable;
    const starts = [];
    for (const [dx, dy] of DIRS8) {
        starts.push({x: storage.x + dx, y: storage.y + dy});
    }
    const dist = distFlood(terrain, tileObjs, starts, walk);
    const roadWalk = (t, objs, x, y) => roadKeys.has(key(x, y)) && walk(t, objs, x, y);
    const roadStarts = [];
    for (const [dx, dy] of DIRS8) {
        const x = storage.x + dx, y = storage.y + dy;
        if (roadKeys.has(key(x, y))) roadStarts.push({x, y});
    }
    const roadDist = distFlood(terrain, tileObjs, roadStarts, roadWalk);
    const targets = (by.extension || []).concat(by.spawn || []);
    for (const e of targets) {
        if (!e || e.x == null) continue;
        if (isSourceAdjacent(layout, e.x, e.y)) continue;
        if (adjToSeat(e.x, e.y, seats)) continue;
        metrics.checked++;
        let roadNeighbor = null;
        let best = Infinity;
        for (const [dx, dy] of DIRS8) {
            const nx = e.x + dx, ny = e.y + dy;
            const nk = key(nx, ny);
            if (!roadKeys.has(nk)) continue;
            const dRoad = roadDist.has(nk) ? roadDist.get(nk) : Infinity;
            const dWalk = dist.has(nk) ? dist.get(nk) : Infinity;
            const d = Math.min(dRoad, dWalk);
            if (d < best) {
                best = d;
                roadNeighbor = {x: nx, y: ny};
            }
        }
        if (!roadNeighbor) {
            metrics.noRoad++;
            failures.push({
                reason: `${e.type || 'structure'} at (${e.x},${e.y}) has no road neighbor on the storage net`,
                x: e.x, y: e.y,
            });
            continue;
        }
        if (!isFinite(best)) {
            metrics.unreachable++;
            failures.push({
                reason: `${e.type || 'structure'} at (${e.x},${e.y}) road neighbor (${roadNeighbor.x},${roadNeighbor.y}) is off the storage road net`,
                x: e.x, y: e.y,
            });
            continue;
        }
        if (best > metrics.maxHops) metrics.maxHops = best;
        if (best > HAULER_WALK_MAX) {
            failures.push({
                reason: `${e.type || 'structure'} at (${e.x},${e.y}) is ${best} road hops from storage (max ${HAULER_WALK_MAX})`,
                x: e.x, y: e.y,
            });
        }
    }
    return {name: 'unfilled-hauler-access', ok: failures.length === 0, failures, metrics};
}

function storageNetRoadDist(layout, objects) {
    const by = checks.indexByType(objects || []);
    const storage = (by.storage || [])[0];
    if (!storage) {
        return {storage: null, roadKeys: new Set(), roadDist: new Map(), walkDist: new Map()};
    }
    const terrain = layout.terrain;
    const tileObjs = new Map();
    const roadKeys = new Set();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
        if (o.type === 'road') roadKeys.add(k);
    }
    const walk = checks.isOwnerWalkable;
    const roadWalk = (t, objs, x, y) => roadKeys.has(key(x, y)) && walk(t, objs, x, y);
    const walkStarts = [];
    const roadStarts = [];
    for (const [dx, dy] of DIRS8) {
        const x = storage.x + dx, y = storage.y + dy;
        walkStarts.push({x, y});
        if (roadKeys.has(key(x, y))) roadStarts.push({x, y});
    }
    if (!roadStarts.length) {
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== 2) continue;
                const x = storage.x + dx, y = storage.y + dy;
                if (roadKeys.has(key(x, y))) roadStarts.push({x, y});
            }
        }
    }
    return {
        storage,
        roadKeys,
        roadDist: distFlood(terrain, tileObjs, roadStarts, roadWalk),
        walkDist: distFlood(terrain, tileObjs, walkStarts, walk),
    };
}

function exitSideHasStorageRoad(exitTiles, roadKeys, roadDist, walkDist) {
    for (const t of exitTiles || []) {
        for (const [dx, dy] of DIRS8) {
            const nx = t.x + dx, ny = t.y + dy;
            const nk = key(nx, ny);
            if (!roadKeys.has(nk)) continue;
            if (roadDist && roadDist.has(nk)) return true;
            if (walkDist && walkDist.has(nk)) return true;
        }
    }
    return false;
}

function checkExitRoads(layout, objects, plan) {
    const failures = [];
    const metrics = {sides: 0, paved: 0};
    const terrain = layout.terrain;
    const hub = inferHub(plan, objects);
    const net = storageNetRoadDist(layout, objects);
    if (!hub || !net.storage) {
        return {name: 'exit-roads', ok: true, failures, metrics: Object.assign(metrics, {skipped: 'no-hub'})};
    }
    const emptyStarts = [];
    const seenEmpty = new Set();
    const seeds = [hub];
    const by = checks.indexByType(objects || []);
    for (const o of (by.storage || []).concat(by.spawn || [])) seeds.push(o);
    for (const s of seeds) {
        if (!s || s.x == null) continue;
        for (const [dx, dy] of DIRS8) {
            const x = s.x + dx, y = s.y + dy;
            if (!emptyWalkable(terrain, null, x, y)) continue;
            const k = key(x, y);
            if (seenEmpty.has(k)) continue;
            seenEmpty.add(k);
            emptyStarts.push({x, y});
        }
    }
    const emptyDist = distFlood(terrain, new Map(), emptyStarts, emptyWalkable);
    const exits = checks.exitTiles(terrain);
    for (const side of ['N', 'S', 'W', 'E']) {
        if (!exits[side].length) continue;
        let emptyBest = Infinity;
        for (const t of exits[side]) {
            const d = emptyDist.get(key(t.x, t.y));
            if (d != null && d < emptyBest) emptyBest = d;
        }
        if (!isFinite(emptyBest)) continue;
        metrics.sides++;
        if (exitSideHasStorageRoad(exits[side], net.roadKeys, net.roadDist, net.walkDist)) {
            metrics.paved++;
            continue;
        }
        failures.push({
            reason: `${side} exit has a key path but no storage-net road`,
            x: exits[side][0].x,
            y: exits[side][0].y,
        });
    }
    return {name: 'exit-roads', ok: failures.length === 0, failures, metrics};
}

function checkNoEnclosedRoads(layout, objects, plan) {
    const failures = [];
    const metrics = {roads: 0, enclosed: 0};
    const by = checks.indexByType(objects || []);
    const storage = (by.storage || [])[0];
    const roads = by.road || [];
    metrics.roads = roads.length;
    if (!storage || !roads.length) {
        return {name: 'no-enclosed-roads', ok: true, failures, metrics};
    }
    const terrain = layout.terrain;
    const tileObjs = new Map();
    const roadKeys = new Set();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
        if (o.type === 'road') roadKeys.add(k);
    }
    const starts = [];
    for (const [dx, dy] of DIRS8) {
        const x = storage.x + dx, y = storage.y + dy;
        if (checks.isOwnerWalkable(terrain, tileObjs, x, y)) starts.push({x, y});
    }
    if (!starts.length) {
        return {name: 'no-enclosed-roads', ok: true, failures, metrics: Object.assign(metrics, {skipped: 'no-storage-walk'})};
    }
    const dist = distFlood(terrain, tileObjs, starts, checks.isOwnerWalkable);
    for (const r of roads) {
        if (dist.has(key(r.x, r.y))) continue;
        metrics.enclosed++;
        if (metrics.enclosed <= 12) {
            failures.push({
                reason: `road at (${r.x},${r.y}) is off the storage road network (enclosed pocket)`,
                x: r.x, y: r.y,
            });
        }
    }
    if (metrics.enclosed > 12) {
        failures.push({
            reason: `${metrics.enclosed} roads off the storage road network`,
            x: null, y: null,
        });
    }
    return {name: 'no-enclosed-roads', ok: failures.length === 0, failures, metrics};
}

function checkKeyPathsOpen(layout, objects, plan) {
    const failures = [];
    const metrics = {checked: 0, maxGrowth: 0, slack: KEY_PATH_SLACK};
    const terrain = layout.terrain;
    const tileObjs = new Map();
    for (const o of objects || []) {
        if (!o || o.x == null) continue;
        const k = key(o.x, o.y);
        if (!tileObjs.has(k)) tileObjs.set(k, []);
        tileObjs.get(k).push(o);
    }
    const by = checks.indexByType(objects || []);
    const hub = inferHub(plan, objects);
    const seeds = [];
    if (hub) seeds.push(hub);
    for (const t of ['storage', 'spawn']) {
        for (const o of by[t] || []) seeds.push(o);
    }
    const starts = [];
    const seenStart = new Set();
    const pushAdj = (s, walkableFn) => {
        if (!s || s.x == null) return;
        for (const [dx, dy] of DIRS8) {
            const x = s.x + dx, y = s.y + dy;
            if (!walkableFn(terrain, tileObjs, x, y)) continue;
            const k = key(x, y);
            if (seenStart.has(k)) continue;
            seenStart.add(k);
            starts.push({x, y});
        }
    };
    const emptyStarts = [];
    const seenEmpty = new Set();
    const pushEmpty = (s) => {
        if (!s || s.x == null) return;
        for (const [dx, dy] of DIRS8) {
            const x = s.x + dx, y = s.y + dy;
            if (!emptyWalkable(terrain, tileObjs, x, y)) continue;
            const k = key(x, y);
            if (seenEmpty.has(k)) continue;
            seenEmpty.add(k);
            emptyStarts.push({x, y});
        }
    };
    for (const s of seeds) {
        pushAdj(s, checks.isOwnerWalkable);
        pushEmpty(s);
    }
    if (hub && checks.isOwnerWalkable(terrain, tileObjs, hub.x, hub.y)) {
        const k = key(hub.x, hub.y);
        if (!seenStart.has(k)) {
            seenStart.add(k);
            starts.push({x: hub.x, y: hub.y});
        }
    }
    if (hub && emptyWalkable(terrain, tileObjs, hub.x, hub.y)) {
        const k = key(hub.x, hub.y);
        if (!seenEmpty.has(k)) {
            seenEmpty.add(k);
            emptyStarts.push({x: hub.x, y: hub.y});
        }
    }
    const emptyDist = distFlood(terrain, tileObjs, emptyStarts, emptyWalkable);
    const plannedDist = distFlood(terrain, tileObjs, starts, checks.isOwnerWalkable);

    function destGroup(label, tiles, x, y) {
        metrics.checked++;
        let emptyBest = Infinity;
        let plannedBest = Infinity;
        for (const t of tiles) {
            const ed = emptyDist.get(key(t.x, t.y));
            const pd = plannedDist.get(key(t.x, t.y));
            if (ed != null && ed < emptyBest) emptyBest = ed;
            if (pd != null && pd < plannedBest) plannedBest = pd;
        }
        if (!isFinite(emptyBest)) return;
        if (!isFinite(plannedBest)) {
            failures.push({reason: `${label} is unreachable from the core after extensions`, x, y});
            return;
        }
        const growth = plannedBest - emptyBest;
        if (growth > metrics.maxGrowth) metrics.maxGrowth = growth;
        if (growth > KEY_PATH_SLACK) {
            failures.push({
                reason: `${label} path grew by ${growth} hops vs empty-room (max ${KEY_PATH_SLACK}; empty ${emptyBest} planned ${plannedBest})`,
                x, y,
            });
        }
    }

    for (const s of layout.sources || []) {
        const tiles = [];
        for (const [dx, dy] of DIRS8) tiles.push({x: s.x + dx, y: s.y + dy});
        destGroup(`source at (${s.x},${s.y})`, tiles, s.x, s.y);
    }
    if (layout.mineral) {
        const m = layout.mineral;
        const tiles = [];
        for (const [dx, dy] of DIRS8) tiles.push({x: m.x + dx, y: m.y + dy});
        destGroup(`mineral at (${m.x},${m.y})`, tiles, m.x, m.y);
    }
    if (layout.controller) {
        const c = layout.controller;
        const tiles = [];
        for (let y = c.y - 3; y <= c.y + 3; y++) {
            for (let x = c.x - 3; x <= c.x + 3; x++) {
                if (x === c.x && y === c.y) continue;
                if (x < 0 || y < 0 || x > 49 || y > 49) continue;
                tiles.push({x, y});
            }
        }
        destGroup('controller', tiles, c.x, c.y);
    }
    const exits = checks.exitTiles(terrain);
    metrics.exitWidth = {};
    const net = storageNetRoadDist(layout, objects);
    for (const side of ['N', 'S', 'W', 'E']) {
        if (!exits[side].length) continue;
        if (exitSideHasStorageRoad(exits[side], net.roadKeys, net.roadDist, net.walkDist)) {
            metrics.checked++;
        } else {
            destGroup(`${side} exit`, exits[side], exits[side][0].x, exits[side][0].y);
        }
        const emptyN = exitApproachWidth(terrain, tileObjs, emptyStarts, exits[side], emptyWalkable, side);
        const plannedN = exitApproachWidth(terrain, tileObjs, starts, exits[side], checks.isOwnerWalkable, side);
        metrics.exitWidth[side] = {empty: emptyN, planned: plannedN};
        if (emptyN >= 2 && plannedN < 2) {
            failures.push({
                reason: `${side} exit corridor is ${plannedN}-wide (empty-room had ${emptyN})`,
                x: exits[side][0].x,
                y: exits[side][0].y,
            });
        }
    }
    return {name: 'key-paths-open', ok: failures.length === 0, failures, metrics};
}

function runExtended(layout, objects, plan, C, extra) {
    const list = [
        checkHub(layout, objects, plan, extra),
        checkBuildOrder(layout, objects, plan, C),
        checkRampartsKey(layout, objects),
        checkSealExposure(layout, objects),
        checkTraffic(layout, objects, plan),
        checkUpgraderArea(layout, objects),
        checkLinks(layout, objects, plan),
        checkLabs(layout, objects, plan),
        checkInsideSeal(layout, objects, plan),
        checkRampartStandoff(layout, objects, plan),
        checkHaulerAccess(layout, objects, plan),
        checkUnfilledHaulerAccess(layout, objects, plan),
        checkExtensionFit(layout, objects, plan),
        checkKeyPathsOpen(layout, objects, plan),
        checkExitRoads(layout, objects, plan),
        checkNoEnclosedRoads(layout, objects, plan),
        checkCpu(extra && extra.cpuProbe, extra && extra.errors, extra && extra.replanCpuProbe),
        checkNukeReplan(extra),
    ];
    const ok = list.every((c) => c.ok);
    const failureCount = list.reduce((n, c) => n + c.failures.length, 0);
    return {ok, failureCount, checks: list};
}

module.exports = {
    runExtended,
    checkHub, checkBuildOrder, checkRampartsKey, checkSealExposure, checkTraffic,
    checkUpgraderArea, checkLinks, checkLabs, checkCpu, checkNukeReplan,
    checkInsideSeal, checkRampartStandoff, checkHaulerAccess,
    checkUnfilledHaulerAccess, checkExtensionFit, checkKeyPathsOpen, checkExitRoads, checkNoEnclosedRoads,
    inferHub, fingerprint, NUKE_DAMAGE, CONTROLLER_STRUCTURES,
    TICK_LIMIT_OFFICIAL, bunkerFits, fastfillFits,
    STANDOFF_CORE, STANDOFF_OUTER, HAULER_WALK_MAX, KEY_PATH_SLACK,
};
