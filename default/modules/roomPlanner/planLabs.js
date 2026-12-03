/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Lab cluster packs and the path/traffic trial the planner owns.
 * Search must not key off absolute Game.time, and must not require('checker.bundle').
 */

const {labTemplate, FASTFILL_SEAT_OFFSETS} = require('planTemplates');
const {cpuBudgetExhausted} = require('planState');

// Same floor other optional planner work uses (rampart hygiene, road verify).
const LAB_BUCKET_MIN = 2000;
const LAB_CPU_RESERVE = 10;

const DIRS8 = [];
for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
        if (dx || dy) DIRS8.push([dx, dy]);
    }
}

const OBSTACLE_STRUCTURE_TYPES = {
    spawn: 1, extension: 1, link: 1, storage: 1, observer: 1, tower: 1,
    powerSpawn: 1, powerBank: 1, lab: 1, terminal: 1, factory: 1, nuker: 1,
    constructedWall: 1, invaderCore: 1,
};
const NATURAL_OBSTACLES = {source: 1, mineral: 1, deposit: 1, controller: 1};

// Identity, then the other three rotations, then the four mirrors.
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

const COOK_NEED = 10;
const BOOST_NEED = 4;

/**
 * 10-lab packs whose two input labs cover every tile in Chebyshev 2.
 * Diamond is the existing stamp. 2x5 is the compact rectangle. L is a 3x3
 * plus one extra on the base.
 */
const LAB_PACKS = [
    {
        name: 'diamond',
        tiles: labTemplate,
        inputs: [0, 1],
        need: COOK_NEED,
    },
    {
        name: '2x5',
        tiles: [
            {x: 0, y: 0}, {x: 1, y: 0}, {x: 2, y: 0}, {x: 3, y: 0}, {x: 4, y: 0},
            {x: 0, y: 1}, {x: 1, y: 1}, {x: 2, y: 1}, {x: 3, y: 1}, {x: 4, y: 1},
        ],
        inputs: [2, 7],
        need: COOK_NEED,
    },
    {
        name: 'L',
        tiles: [
            {x: 0, y: 0}, {x: 1, y: 0}, {x: 2, y: 0},
            {x: 0, y: 1}, {x: 1, y: 1}, {x: 2, y: 1},
            {x: 0, y: 2}, {x: 1, y: 2}, {x: 2, y: 2}, {x: 3, y: 2},
        ],
        inputs: [4, 7],
        need: COOK_NEED,
    },
];

/**
 * 4-lab boost packs. No range-2 input pair: boost labs only need a walkable
 * stand ring. Used when a 10-pack will not fit the seal.
 */
const BOOST_PACKS = [
    {
        name: '2x2',
        tiles: [
            {x: 0, y: 0}, {x: 1, y: 0},
            {x: 0, y: 1}, {x: 1, y: 1},
        ],
        need: BOOST_NEED,
    },
    {
        name: 'line4',
        tiles: [
            {x: 0, y: 0}, {x: 1, y: 0}, {x: 2, y: 0}, {x: 3, y: 0},
        ],
        need: BOOST_NEED,
    },
    {
        name: 'L4',
        tiles: [
            {x: 0, y: 0}, {x: 1, y: 0}, {x: 2, y: 0},
            {x: 0, y: 1},
        ],
        need: BOOST_NEED,
    },
];

function packNeed(pack) {
    if (pack && pack.need) return pack.need;
    return (pack && pack.tiles && pack.tiles.length) || COOK_NEED;
}

function packsForNeed(need) {
    return (need | 0) < COOK_NEED ? BOOST_PACKS : LAB_PACKS;
}

function rotOff(m, x, y) {
    return [m[0] * x + m[1] * y, m[2] * x + m[3] * y];
}

function cheb(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function tileKey(x, y) {
    return (y << 8) | x;
}

function xyOf(k) {
    return {x: k & 0xff, y: k >> 8};
}

function range2Covers(tiles, a, b) {
    if (!tiles || !tiles.length || !a || !b) return false;
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (cheb(t.x, t.y, a.x, a.y) > 2 || cheb(t.x, t.y, b.x, b.y) > 2) return false;
    }
    return true;
}

function orderInputsFirst(tiles, a, b) {
    const out = [{x: a.x, y: a.y}, {x: b.x, y: b.y}];
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if ((t.x === a.x && t.y === a.y) || (t.x === b.x && t.y === b.y)) continue;
        out.push({x: t.x, y: t.y});
    }
    return out;
}

function packSignature(tiles) {
    const packed = [];
    for (let i = 0; i < tiles.length; i++) packed.push(tiles[i].x + tiles[i].y * 50);
    packed.sort(function (p, q) { return p - q; });
    return packed.join(',');
}

function scoreTiles(tiles, hub) {
    let d = 0;
    let sum = 0;
    for (let i = 0; i < tiles.length; i++) {
        const td = cheb(tiles[i].x, tiles[i].y, hub.x, hub.y);
        if (td > d) d = td;
        sum += tiles[i].x + tiles[i].y * 50;
    }
    return d * 10000 + (sum % 10000);
}

function placePack(pack, m, ox, oy, tileOk) {
    const n = packNeed(pack);
    const tiles = [];
    const seen = {};
    for (let i = 0; i < pack.tiles.length; i++) {
        const off = rotOff(m, pack.tiles[i].x, pack.tiles[i].y);
        const x = ox + off[0];
        const y = oy + off[1];
        if (!tileOk(x, y)) return null;
        const k = x + y * 50;
        if (seen[k]) return null;
        seen[k] = 1;
        tiles.push({x: x, y: y});
    }
    if (tiles.length !== n) return null;
    if (pack.inputs && pack.inputs.length >= 2) {
        const ia = pack.inputs[0];
        const ib = pack.inputs[1];
        const aOff = rotOff(m, pack.tiles[ia].x, pack.tiles[ia].y);
        const bOff = rotOff(m, pack.tiles[ib].x, pack.tiles[ib].y);
        const a = {x: ox + aOff[0], y: oy + aOff[1]};
        const b = {x: ox + bOff[0], y: oy + bOff[1]};
        if (!range2Covers(tiles, a, b)) return null;
        return orderInputsFirst(tiles, a, b);
    }
    return tiles;
}

function fitPackToPair(pack, ax, ay, bx, by, tileOk) {
    const i0 = pack.tiles[pack.inputs[0]];
    const i1 = pack.tiles[pack.inputs[1]];
    const wantDx = bx - ax;
    const wantDy = by - ay;
    for (let r = 0; r < LAB_ROT.length; r++) {
        const m = LAB_ROT[r];
        const p0 = rotOff(m, i0.x, i0.y);
        const p1 = rotOff(m, i1.x, i1.y);
        const gotDx = p1[0] - p0[0];
        const gotDy = p1[1] - p0[1];
        if (gotDx === wantDx && gotDy === wantDy) {
            const tiles = placePack(pack, m, ax - p0[0], ay - p0[1], tileOk);
            if (tiles) return tiles;
        }
        if (gotDx === -wantDx && gotDy === -wantDy) {
            const tiles = placePack(pack, m, bx - p0[0], by - p0[1], tileOk);
            if (tiles) return tiles;
        }
    }
    return null;
}

/**
 * Every rigid pack that seats on this input pair, plus a caller-supplied
 * free fill (greedy extras) when it still obeys the range-2 input rule.
 * Cook packs stay size 10. Boost packs (need < 10) skip range-2.
 */
function variantsForPair(ax, ay, bx, by, tileOk, extras, need) {
    const want = need != null ? (need | 0) : COOK_NEED;
    const packs = packsForNeed(want);
    const cook = want >= COOK_NEED;
    const out = [];
    const seen = {};
    const push = (kind, tiles) => {
        if (!tiles || tiles.length !== want) return;
        if (cook) {
            const a = tiles[0];
            const b = tiles[1];
            if (!range2Covers(tiles, a, b)) return;
        }
        const sig = packSignature(tiles);
        if (seen[sig]) return;
        seen[sig] = 1;
        out.push({kind: kind, tiles: tiles, x: tiles[0].x, y: tiles[0].y});
    };
    for (let p = 0; p < packs.length; p++) {
        if (cook && packs[p].inputs) {
            const tiles = fitPackToPair(packs[p], ax, ay, bx, by, tileOk);
            if (tiles) push(packs[p].name, tiles);
        }
    }
    if (cook && typeof extras === 'function') {
        const free = extras(ax, ay, bx, by);
        if (free) push('free', orderInputsFirst(free, {x: bx, y: by}, {x: ax, y: ay}));
    }
    return out;
}

function variantsForBoost(ox, oy, tileOk) {
    const out = [];
    const seen = {};
    const push = (kind, tiles) => {
        if (!tiles || tiles.length < BOOST_NEED) return;
        const sig = packSignature(tiles);
        if (seen[sig]) return;
        seen[sig] = 1;
        out.push({kind: kind, tiles: tiles, x: tiles[0].x, y: tiles[0].y});
    };
    for (let p = 0; p < BOOST_PACKS.length; p++) {
        for (let r = 0; r < LAB_ROT.length; r++) {
            const tiles = placePack(BOOST_PACKS[p], LAB_ROT[r], ox, oy, tileOk);
            if (tiles) push(BOOST_PACKS[p].name, tiles);
        }
    }
    return out;
}

function candFromTiles(kind, tiles, hub) {
    if (!tiles || tiles.length < BOOST_NEED) return null;
    const packed = [];
    for (let i = 0; i < tiles.length; i++) packed.push(tiles[i].x + tiles[i].y * 50);
    return {
        kind: kind,
        x: tiles[0].x,
        y: tiles[0].y,
        score: scoreTiles(tiles, hub),
        tiles: packed,
        n: tiles.length,
    };
}

function sortCandidates(cands) {
    cands.sort(function (p, q) {
        if (p.score !== q.score) return p.score - q.score;
        if (p.y !== q.y) return p.y - q.y;
        return p.x - q.x;
    });
    return cands;
}

function unpackCand(cand) {
    const tiles = [];
    const packed = cand.tiles || [];
    for (let i = 0; i < packed.length; i++) {
        const n = packed[i] | 0;
        tiles.push({x: n % 50, y: (n / 50) | 0});
    }
    return tiles;
}

function labState(room) {
    if (!room || !room.memory) return {attempts: 0, lastTick: 0};
    // Do not ensurePlan here: that writes empty road layers and the lab
    // search would then wait forever for a packed net that was never solved.
    if (!room.memory.plan) room.memory.plan = {};
    if (!room.memory.plan.labs) room.memory.plan.labs = {attempts: 0, lastTick: 0};
    return room.memory.plan.labs;
}

function labBudgetAllow(room, key) {
    const state = labState(room);
    if (key && state.key !== key) {
        state.key = key;
        state.attempts = 0;
    }
    const cpu = typeof Game !== 'undefined' ? Game.cpu : null;
    const bucket = cpu && cpu.bucket != null ? cpu.bucket : 10000;
    if (bucket < LAB_BUCKET_MIN) return false;
    if (cpuBudgetExhausted(LAB_CPU_RESERVE)) return false;
    return true;
}

function labBudgetNote(room, key) {
    const state = labState(room);
    state.lastTick = typeof Game !== 'undefined' ? Game.time : 0;
    state.attempts = (state.attempts || 0) + 1;
    if (key) state.key = key;
    return state;
}

/**
 * Search and trial wait on plan layers, not Game.time. A room with no road
 * layer (tests, brand-new claim) is ready. A road or extension layer that
 * exists but has not packed yet is still moving.
 */
function labSnapshotReady(room) {
    const layers = room && room.memory && room.memory.plan && room.memory.plan.layers;
    if (!layers) return true;
    const roads = layers.roads;
    if (roads && (!roads.packed || !roads.packed.length)) return false;
    const ext = layers.extensions;
    if (ext && ext.packed == null) return false;
    return true;
}

function structXY(s) {
    if (!s) return null;
    if (s.pos && s.pos.x != null) return s.pos;
    if (s.x != null && s.y != null) return s;
    return null;
}

function trapWallList(room) {
    return (room && room.memory && room.memory.quadTrapWalls) || [];
}

function wallCount(room) {
    const listed = room.constructedWalls || room.walls || [];
    if (listed.length) return listed.length;
    const structs = room.structures || [];
    let n = 0;
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s && (s.structureType === STRUCTURE_WALL || s.type === 'constructedWall')) n++;
    }
    return n;
}

function labLayersFinger(room) {
    const layers = room && room.memory && room.memory.plan && room.memory.plan.layers;
    const roads = layers && layers.roads && layers.roads.packed;
    const ext = layers && layers.extensions && layers.extensions.packed;
    const walls = wallCount(room);
    const traps = trapWallList(room).length;
    let roadH = roads ? roads.length : 0;
    if (roads) {
        for (let i = 0; i < roads.length; i += 8) roadH = (roadH + (roads[i] | 0)) | 0;
    }
    let extH = ext ? ext.length : 0;
    if (ext) {
        for (let i = 0; i < ext.length; i += 8) extH = (extH + (ext[i] | 0)) | 0;
    }
    return roadH + '|' + extH + '|' + walls + '|' + traps;
}

/**
 * True once packed roads/extensions and constructed walls have held still
 * for two planner visits. Accepting against a still-growing plan is how
 * labs landed on tiles the finished traffic check later flagged.
 */
function labPlanQuiet(room) {
    if (!labSnapshotReady(room)) return false;
    const finger = labLayersFinger(room);
    const state = labState(room);
    if (state.finger !== finger) {
        state.finger = finger;
        state.quiet = 0;
        return false;
    }
    state.quiet = (state.quiet || 0) + 1;
    return state.quiet >= 2;
}

function labClearPre(room) {
    const state = labState(room);
    state.preReady = 0;
    state.preStep = '';
    state.preFinger = '';
    state.preOverlayPath = 0;
    state.preOverlayTraffic = 0;
    state.quiet = 0;
    state.finger = '';
}

function chainHits(parent, n, p) {
    let guard = 0;
    while (n >= 0 && guard++ < 80) {
        if (n === p) return true;
        const prev = parent[n];
        if (prev === n || prev < 0) return false;
        n = prev;
    }
    return false;
}

function pathTileCut(parent, path, pi, blocked) {
    const p = path[pi];
    for (let j = pi + 1; j < path.length; j++) {
        const t = path[j];
        const x = t % 50;
        const y = (t / 50) | 0;
        for (let d = 0; d < DIRS8.length; d++) {
            const nx = x + DIRS8[d][0];
            const ny = y + DIRS8[d][1];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const ni = ny * 50 + nx;
            if (ni === p || blocked[ni] || parent[ni] === -1) continue;
            if (!chainHits(parent, ni, p)) return false;
        }
    }
    return true;
}

function reachedAdj(parent, blocked, x, y) {
    for (let d = 0; d < DIRS8.length; d++) {
        const nx = x + DIRS8[d][0];
        const ny = y + DIRS8[d][1];
        if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
        const ni = ny * 50 + nx;
        if (blocked[ni] || parent[ni] === -1) continue;
        return true;
    }
    return false;
}

function floodStart(parent) {
    if (!parent) return -1;
    for (let i = 0; i < 2500; i++) if (parent[i] === i) return i;
    return -1;
}

function paintGoals(parent, room) {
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
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const p = sources[i] && sources[i].pos;
        if (p) paint(p.x, p.y);
    }
    if (room.controller && room.controller.pos) paint(room.controller.pos.x, room.controller.pos.y);
    return {path: path, paths: paths};
}

/**
 * One BFS with the pack marked solid, seeded at the same start as the
 * cached haul flood. Per-path-tile searches were the trial cost.
 */
function overlayFlood(room, labTiles) {
    const baseBlocked = room._labWalkBlocked;
    const roads = room._labRoads;
    const baseParent = room._labParent;
    if (!baseBlocked || !baseParent) return null;
    const blocked = new Uint8Array(baseBlocked);
    if (labTiles) {
        for (let i = 0; i < labTiles.length; i++) blocked[labTiles[i] | 0] = 1;
    }
    const terrain = Game.map.getRoomTerrain(room.name);
    const walk = (i) => {
        if (i < 0 || i >= 2500 || blocked[i]) return false;
        const x = i % 50;
        const y = (i / 50) | 0;
        if (terrain.get(x, y) & TERRAIN_MASK_WALL) return !!(roads && roads[i]);
        return true;
    };
    const parent = new Int32Array(2500);
    parent.fill(-1);
    const start = floodStart(baseParent);
    if (start < 0 || !walk(start)) return {parent: parent, blocked: blocked, paths: []};
    parent[start] = start;
    const q = [start];
    let qi = 0;
    while (qi < q.length) {
        const cur = q[qi++];
        const x = cur % 50;
        const y = (cur / 50) | 0;
        for (let d = 0; d < DIRS8.length; d++) {
            const nx = x + DIRS8[d][0];
            const ny = y + DIRS8[d][1];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const ni = ny * 50 + nx;
            if (parent[ni] !== -1 || !walk(ni)) continue;
            parent[ni] = cur;
            q.push(ni);
        }
    }
    const painted = paintGoals(parent, room);
    return {parent: parent, blocked: blocked, paths: painted.paths, path: painted.path};
}

/**
 * Path and traffic fails on one flood. Pre-score uses the cached haul
 * tree; a candidate is the same walk with that pack solid.
 */
function scoreFlood(room, hub, labTiles) {
    const snap = labTiles && labTiles.length ? overlayFlood(room, labTiles)
        : {parent: room._labParent, blocked: room._labWalkBlocked, paths: room._labGoalPaths};
    const parent = snap && snap.parent;
    const blocked = snap && snap.blocked;
    const paths = snap && snap.paths;
    if (!parent || !blocked) return {path: 0, traffic: 0};
    const labs = new Uint8Array(2500);
    if (labTiles) {
        for (let i = 0; i < labTiles.length; i++) labs[labTiles[i] | 0] = 1;
    }
    let pathFails = 0;
    const seal = new Uint8Array(2500);
    if (labTiles) {
        try {
            const spots = require('planGeomRamparts').getPerimeterSpots(room.name) || [];
            for (let i = 0; i < spots.length; i++) {
                const p = spots[i];
                if (p) seal[p.y * 50 + p.x] = 1;
            }
        } catch (e) { /* seal is optional */ }
        for (let i = 0; i < labTiles.length; i++) {
            const t = labTiles[i] | 0;
            const x = t % 50;
            const y = (t / 50) | 0;
            if (!reachedAdj(parent, blocked, x, y)) pathFails++;
            let open = 0;
            let sealOnly = 0;
            for (let d = 0; d < DIRS8.length; d++) {
                const nx = x + DIRS8[d][0];
                const ny = y + DIRS8[d][1];
                if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
                const ni = ny * 50 + nx;
                if (labs[ni] || blocked[ni]) continue;
                if (parent[ni] === -1 && !seal[ni]) continue;
                open++;
                if (seal[ni]) sealOnly++;
            }
            if (open === 0) pathFails++;
        }
    }
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const p = sources[i] && sources[i].pos;
        if (p && !reachedAdj(parent, blocked, p.x, p.y)) pathFails++;
    }
    if (room.mineral && room.mineral.pos) {
        const p = room.mineral.pos;
        if (!reachedAdj(parent, blocked, p.x, p.y)) pathFails++;
    }
    if (room.controller && room.controller.pos) {
        const c = room.controller.pos;
        let spots = 0;
        for (let y = c.y - 3; y <= c.y + 3; y++) {
            for (let x = c.x - 3; x <= c.x + 3; x++) {
                if (x === c.x && y === c.y) continue;
                if (x < 0 || y < 0 || x > 49 || y > 49) continue;
                const ni = y * 50 + x;
                if (blocked[ni] || parent[ni] === -1) continue;
                spots++;
            }
        }
        if (!spots) pathFails++;
    }

    let traffic = 0;
    const main = new Uint8Array(2500);
    const goalPaths = paths || [];
    for (let g = 0; g < goalPaths.length; g++) {
        const one = goalPaths[g];
        if (!one || one.length < 3) continue;
        for (let i = 1; i < one.length - 1; i++) {
            const p = one[i];
            main[p] = 1;
            if (labs[p] || pathTileCut(parent, one, i, blocked)) traffic++;
        }
    }
    if (hub && main[hub.y * 50 + hub.x]) traffic++;
    const mode = room.memory && room.memory.plan && room.memory.plan.mode;
    if (mode === 'fastfill' && FASTFILL_SEAT_OFFSETS && hub) {
        for (let i = 0; i < FASTFILL_SEAT_OFFSETS.length; i++) {
            const o = FASTFILL_SEAT_OFFSETS[i];
            if (main[(hub.y + o.y) * 50 + (hub.x + o.x)]) traffic++;
        }
    }
    if (room.controller && room.controller.pos) {
        const c = room.controller.pos;
        let offRoad = 0;
        for (let y = c.y - 3; y <= c.y + 3; y++) {
            for (let x = c.x - 3; x <= c.x + 3; x++) {
                if (x === c.x && y === c.y) continue;
                if (x < 0 || y < 0 || x > 49 || y > 49) continue;
                const ni = y * 50 + x;
                if (blocked[ni] || parent[ni] === -1) continue;
                if (!main[ni]) offRoad++;
            }
        }
        if (offRoad < 3) traffic++;
    }
    return {path: pathFails, traffic: traffic};
}

/**
 * Path/traffic fail counts from the world before a cluster is committed.
 * Comparing a candidate to the post-lab road plan hid chokes the labs caused.
 */
function labFreezePre(room, hub) {
    const layers = room && room.memory && room.memory.plan && room.memory.plan.layers;
    const state = labState(room);
    if (!layers || !layers.roads || !layers.roads.packed || !layers.roads.packed.length) {
        state.preReady = 1;
        state.prePath = 0;
        state.preTraffic = 0;
        state.preOverlayPath = 0;
        state.preOverlayTraffic = 0;
        return true;
    }
    const finger = labLayersFinger(room);
    if (state.preReady && state.preFinger === finger) return true;
    if (state.preFinger !== finger) {
        state.preReady = 0;
        state.preStep = '';
        state.preFinger = finger;
    }
    if (!room._labParent || !room._labPath) return false;
    const overlay = scoreFlood(room, hub, null);
    state.preOverlayPath = overlay.path;
    state.preOverlayTraffic = overlay.traffic;
    const live = cachedLive(room, hub);
    if (state.preStep !== 'path') {
        state.prePath = trialFails('path', live);
        state.preStep = 'path';
        return false;
    }
    state.preTraffic = trialFails('traffic', live);
    state.preReady = 1;
    // This tick already paid the checker. Trial waits for the next visit.
    return false;
}

function labPreFails(room, name) {
    const state = labState(room);
    if (name === 'traffic') return state.preTraffic || 0;
    if (name === 'overlayPath') return state.preOverlayPath || 0;
    if (name === 'overlayTraffic') return state.preOverlayTraffic || 0;
    return state.prePath || 0;
}

function cachedLive(room, hub) {
    if (room._labLiveTick === Game.time && room._labLive) {
        return {
            layout: room._labLive.layout,
            objects: room._labLive.objects.slice(),
            plan: room._labLive.plan,
        };
    }
    const live = livePack(room, hub);
    room._labLive = live;
    room._labLiveTick = Game.time;
    return {
        layout: live.layout,
        objects: live.objects.slice(),
        plan: live.plan,
    };
}

function trialPack(room, hub, labTiles) {
    const live = cachedLive(room, hub);
    if (labTiles) {
        for (let i = 0; i < labTiles.length; i++) {
            const t = labTiles[i] | 0;
            live.objects.push({type: 'lab', x: t % 50, y: (t / 50) | 0});
        }
    }
    return live;
}

function terrainWall(terrain, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49 || !terrain) return true;
    const ch = terrain[y * 50 + x];
    if (typeof ch === 'number') return (ch & 1) !== 0;
    if (typeof ch === 'string') {
        if (ch === '1' || ch === 'wall') return true;
        const n = Number(ch);
        return n === 1 || n === 3;
    }
    return false;
}

function indexByType(objects) {
    const by = {};
    for (let i = 0; i < (objects || []).length; i++) {
        const o = objects[i];
        if (!o) continue;
        const t = o.type;
        if (!by[t]) by[t] = [];
        by[t].push(o);
    }
    return by;
}

function tileStructures(objects) {
    const m = new Map();
    for (let i = 0; i < (objects || []).length; i++) {
        const o = objects[i];
        if (!o || o.x == null) continue;
        const k = tileKey(o.x, o.y);
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(o);
    }
    return m;
}

function isOwnerWalkable(terrain, tileObjs, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return false;
    if (terrainWall(terrain, x, y)) {
        const list = tileObjs.get(tileKey(x, y)) || [];
        for (let i = 0; i < list.length; i++) if (list[i].type === 'road') return true;
        return false;
    }
    const list = tileObjs.get(tileKey(x, y)) || [];
    for (let i = 0; i < list.length; i++) {
        const o = list[i];
        if (NATURAL_OBSTACLES[o.type]) return false;
        if (OBSTACLE_STRUCTURE_TYPES[o.type]) return false;
        if (o.type === 'constructionSite' && OBSTACLE_STRUCTURE_TYPES[o.structureType]) return false;
    }
    return true;
}

function adjWalkable(terrain, tileObjs, x, y) {
    const tiles = [];
    for (let i = 0; i < DIRS8.length; i++) {
        const nx = x + DIRS8[i][0];
        const ny = y + DIRS8[i][1];
        if (isOwnerWalkable(terrain, tileObjs, nx, ny)) tiles.push({x: nx, y: ny});
    }
    return tiles;
}

function flood(terrain, tileObjs, starts, walkableFn) {
    const seen = new Set();
    const q = [];
    for (let i = 0; i < starts.length; i++) {
        const s = starts[i];
        if (!s || s.x == null) continue;
        if (s.x < 0 || s.y < 0 || s.x > 49 || s.y > 49) continue;
        const k = tileKey(s.x, s.y);
        if (seen.has(k)) continue;
        seen.add(k);
        q.push(k);
    }
    let qi = 0;
    while (qi < q.length) {
        const p = xyOf(q[qi++]);
        for (let i = 0; i < DIRS8.length; i++) {
            const nx = p.x + DIRS8[i][0];
            const ny = p.y + DIRS8[i][1];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const nk = tileKey(nx, ny);
            if (seen.has(nk)) continue;
            if (!walkableFn(terrain, tileObjs, nx, ny)) continue;
            seen.add(nk);
            q.push(nk);
        }
    }
    return seen;
}

function exitTiles(terrain) {
    const out = {N: [], S: [], W: [], E: [], all: []};
    for (let x = 0; x < 50; x++) {
        if (!terrainWall(terrain, x, 0)) { out.N.push({x: x, y: 0}); out.all.push({x: x, y: 0}); }
        if (!terrainWall(terrain, x, 49)) { out.S.push({x: x, y: 49}); out.all.push({x: x, y: 49}); }
    }
    for (let y = 0; y < 50; y++) {
        if (!terrainWall(terrain, 0, y)) { out.W.push({x: 0, y: y}); out.all.push({x: 0, y: y}); }
        if (!terrainWall(terrain, 49, y)) { out.E.push({x: 49, y: y}); out.all.push({x: 49, y: y}); }
    }
    return out;
}

function coreSeeds(by, plan) {
    const seeds = [];
    const types = ['storage', 'terminal', 'spawn', 'factory'];
    for (let t = 0; t < types.length; t++) {
        const list = by[types[t]] || [];
        for (let i = 0; i < list.length; i++) seeds.push(list[i]);
    }
    const hub = plan && plan.anchors && plan.anchors.hub;
    if (hub) seeds.push(hub);
    return seeds;
}

function checkPathability(layout, objects, plan) {
    const failures = [];
    const terrain = layout.terrain;
    const tileObjs = tileStructures(objects);
    const by = indexByType(objects);
    const exits = exitTiles(terrain);
    const seeds = coreSeeds(by, plan);
    if (!seeds.length) {
        return {
            name: 'pathability',
            ok: false,
            failures: [{reason: 'no core seed (no spawn/storage/terminal/hub) to path from', x: null, y: null}],
        };
    }
    const starts = [];
    for (let i = 0; i < seeds.length; i++) {
        const adj = adjWalkable(terrain, tileObjs, seeds[i].x, seeds[i].y);
        if (adj.length) {
            for (let a = 0; a < adj.length; a++) starts.push(adj[a]);
        } else {
            starts.push(seeds[i]);
        }
    }
    const reach = flood(terrain, tileObjs, starts, isOwnerWalkable);
    const reachableTile = (x, y) => reach.has(tileKey(x, y));
    const reachableAdj = (x, y) => {
        const adj = adjWalkable(terrain, tileObjs, x, y);
        for (let i = 0; i < adj.length; i++) if (reachableTile(adj[i].x, adj[i].y)) return true;
        return false;
    };

    const spawns = by.spawn || [];
    for (let i = 0; i < spawns.length; i++) {
        const sp = spawns[i];
        const adj = adjWalkable(terrain, tileObjs, sp.x, sp.y);
        if (!adj.length) {
            failures.push({reason: 'spawn has no free adjacent walkable tile (extensions/structures wall it in)', x: sp.x, y: sp.y});
        } else {
            let ok = false;
            for (let a = 0; a < adj.length && !ok; a++) ok = reachableTile(adj[a].x, adj[a].y);
            if (!ok) failures.push({reason: 'spawn is not reachable from the core over planned non-blocking tiles', x: sp.x, y: sp.y});
        }
    }

    const sources = layout.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        const adj = adjWalkable(terrain, tileObjs, s.x, s.y);
        if (!adj.length) {
            failures.push({reason: 'source has no free adjacent harvest tile', x: s.x, y: s.y});
        } else {
            let harvest = false;
            for (let a = 0; a < adj.length && !harvest; a++) harvest = reachableTile(adj[a].x, adj[a].y);
            if (!harvest) failures.push({reason: 'source harvest tiles are not reachable from the core', x: s.x, y: s.y});
        }
    }

    const mineral = layout.mineral;
    if (mineral) {
        const adj = adjWalkable(terrain, tileObjs, mineral.x, mineral.y);
        if (!adj.length) {
            failures.push({reason: 'mineral has no free adjacent harvest tile', x: mineral.x, y: mineral.y});
        } else {
            let ok = false;
            for (let a = 0; a < adj.length && !ok; a++) ok = reachableTile(adj[a].x, adj[a].y);
            if (!ok) failures.push({reason: 'mineral harvest tiles are not reachable from the core', x: mineral.x, y: mineral.y});
        }
    }

    const ctrl = layout.controller;
    if (ctrl) {
        let spots = 0;
        for (let y = ctrl.y - 3; y <= ctrl.y + 3; y++) {
            for (let x = ctrl.x - 3; x <= ctrl.x + 3; x++) {
                if (x === ctrl.x && y === ctrl.y) continue;
                if (x < 0 || y < 0 || x > 49 || y > 49) continue;
                if (isOwnerWalkable(terrain, tileObjs, x, y) && reachableTile(x, y)) spots++;
            }
        }
        if (!spots) {
            failures.push({reason: 'no reachable upgrade spot within range 3 of the controller', x: ctrl.x, y: ctrl.y});
        }
    }

    function requireReachable(type, label) {
        const list = by[type] || [];
        for (let i = 0; i < list.length; i++) {
            const o = list[i];
            if (!reachableAdj(o.x, o.y)) {
                failures.push({reason: label + ' at (' + o.x + ',' + o.y + ') is not reachable from the core', x: o.x, y: o.y});
            }
        }
    }
    requireReachable('storage', 'storage');
    requireReachable('terminal', 'terminal');
    requireReachable('factory', 'factory');

    const storage = (by.storage || [])[0];
    const links = by.link || [];
    if (storage && links.length) {
        const hubLinks = [];
        for (let i = 0; i < links.length; i++) {
            if (cheb(links[i].x, links[i].y, storage.x, storage.y) <= 2) hubLinks.push(links[i]);
        }
        if (!hubLinks.length) {
            failures.push({reason: 'no link within range 2 of storage (link hub)', x: storage.x, y: storage.y});
        } else {
            for (let i = 0; i < hubLinks.length; i++) {
                const l = hubLinks[i];
                if (!reachableAdj(l.x, l.y)) {
                    failures.push({reason: 'link hub is not reachable from the core', x: l.x, y: l.y});
                }
            }
        }
    }

    const labs = by.lab || [];
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!reachableAdj(lab.x, lab.y)) {
            failures.push({reason: 'lab is not reachable from the core', x: lab.x, y: lab.y});
        }
    }
    if (labs.length >= 2) {
        const n = labs.length;
        const adj = [];
        for (let i = 0; i < n; i++) adj.push([]);
        for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) {
                if (cheb(labs[i].x, labs[i].y, labs[j].x, labs[j].y) <= 2) {
                    adj[i].push(j);
                    adj[j].push(i);
                }
            }
        }
        const seen = {};
        const q = [0];
        seen[0] = 1;
        let reached = 1;
        while (q.length) {
            const i = q.pop();
            for (let k = 0; k < adj[i].length; k++) {
                const j = adj[i][k];
                if (seen[j]) continue;
                seen[j] = 1;
                reached++;
                q.push(j);
            }
        }
        if (reached < n) {
            let orphan = labs[0];
            for (let i = 0; i < n; i++) if (!seen[i]) { orphan = labs[i]; break; }
            failures.push({
                reason: 'labs are not a single range-2 reaction cluster (' + reached + '/' + n + ' connected)',
                x: orphan.x, y: orphan.y,
            });
        }
        let producers = 0;
        for (let i = 0; i < n; i++) if (adj[i].length >= 2) producers++;
        if (n >= 3 && producers < Math.min(n - 2, 1)) {
            failures.push({
                reason: 'lab reaction pattern is too sparse: only ' + producers + ' lab(s) have two neighbors in range 2',
                x: labs[0].x, y: labs[0].y,
            });
        }
    }

    const sides = ['N', 'S', 'W', 'E'];
    for (let s = 0; s < sides.length; s++) {
        const tiles = exits[sides[s]];
        if (!tiles.length) continue;
        let ok = false;
        for (let i = 0; i < tiles.length && !ok; i++) {
            const p = tiles[i];
            ok = reachableTile(p.x, p.y) || reachableAdj(p.x, p.y);
        }
        if (!ok) {
            failures.push({
                reason: sides[s] + ' exit is sealed off from the core (blocks remotes / leaving the room)',
                x: tiles[0].x, y: tiles[0].y,
            });
        }
    }

    return {name: 'pathability', ok: failures.length === 0, failures: failures};
}

function coreWalkableStarts(terrain, tileObjs, hub, objects) {
    const by = indexByType(objects || []);
    const seeds = [];
    if (hub && hub.x != null) seeds.push(hub);
    const types = ['storage', 'terminal', 'spawn', 'link', 'factory', 'powerSpawn', 'nuker'];
    for (let t = 0; t < types.length; t++) {
        const list = by[types[t]] || [];
        for (let i = 0; i < list.length; i++) seeds.push(list[i]);
    }
    const starts = [];
    const seen = {};
    for (let i = 0; i < seeds.length; i++) {
        const s = seeds[i];
        if (!s || s.x == null) continue;
        for (let d = 0; d < DIRS8.length; d++) {
            const x = s.x + DIRS8[d][0];
            const y = s.y + DIRS8[d][1];
            if (!isOwnerWalkable(terrain, tileObjs, x, y)) continue;
            const k = tileKey(x, y);
            if (seen[k]) continue;
            seen[k] = 1;
            starts.push({x: x, y: y});
        }
    }
    if (hub && isOwnerWalkable(terrain, tileObjs, hub.x, hub.y)) {
        const k = tileKey(hub.x, hub.y);
        if (!seen[k]) starts.push({x: hub.x, y: hub.y});
    }
    if (!starts.length && hub) starts.push({x: hub.x, y: hub.y});
    return starts;
}

function shortestPathTiles(terrain, tileObjs, start, goalAdj, walkableFn) {
    const seen = new Set();
    const prev = new Map();
    const q = [];
    const sk = tileKey(start.x, start.y);
    seen.add(sk);
    q.push(sk);
    const goals = new Set();
    for (let i = 0; i < goalAdj.length; i++) goals.add(tileKey(goalAdj[i].x, goalAdj[i].y));
    let hit = null;
    let qi = 0;
    while (qi < q.length) {
        const k = q[qi++];
        if (goals.has(k)) { hit = k; break; }
        const p = xyOf(k);
        for (let i = 0; i < DIRS8.length; i++) {
            const nx = p.x + DIRS8[i][0];
            const ny = p.y + DIRS8[i][1];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const nk = tileKey(nx, ny);
            if (seen.has(nk)) continue;
            if (!walkableFn(terrain, tileObjs, nx, ny) && !goals.has(nk)) continue;
            seen.add(nk);
            prev.set(nk, k);
            q.push(nk);
        }
    }
    if (hit == null) return null;
    const path = [];
    for (let k = hit; k != null; k = prev.get(k)) path.push(xyOf(k));
    path.reverse();
    return path;
}

function checkTraffic(layout, objects, plan) {
    const failures = [];
    const terrain = layout.terrain;
    const tileObjs = tileStructures(objects);
    const hub = plan && plan.anchors && plan.anchors.hub;
    const walk = isOwnerWalkable;
    const metrics = {chokes: [], standHits: []};
    if (!hub) {
        return {name: 'traffic', ok: false, failures: [{reason: 'no hub to score traffic from', x: null, y: null}], metrics: metrics};
    }
    const coreStarts = coreWalkableStarts(terrain, tileObjs, hub, objects);
    const start = coreStarts[0] || {x: hub.x, y: hub.y};
    const goals = [];
    const sources = layout.sources || [];
    for (let i = 0; i < sources.length; i++) goals.push({kind: 'source', x: sources[i].x, y: sources[i].y});
    if (layout.controller) goals.push({kind: 'controller', x: layout.controller.x, y: layout.controller.y});
    const mainTiles = new Set();
    for (let g = 0; g < goals.length; g++) {
        const goal = goals[g];
        const adj = [];
        for (let i = 0; i < DIRS8.length; i++) {
            const x = goal.x + DIRS8[i][0];
            const y = goal.y + DIRS8[i][1];
            if (walk(terrain, tileObjs, x, y)) adj.push({x: x, y: y});
        }
        const path = shortestPathTiles(terrain, tileObjs, start, adj, walk);
        if (!path || path.length < 3) continue;
        for (let i = 1; i < path.length - 1; i++) {
            const p = path[i];
            mainTiles.add(tileKey(p.x, p.y));
            const blockedWalk = (t, objs, x, y) => {
                if (x === p.x && y === p.y) return false;
                return walk(t, objs, x, y);
            };
            const alt = shortestPathTiles(terrain, tileObjs, start, adj, blockedWalk);
            if (!alt) {
                metrics.chokes.push({x: p.x, y: p.y, kind: goal.kind});
                failures.push({reason: 'single-tile choke on hub-to-' + goal.kind + ' road at (' + p.x + ',' + p.y + ')', x: p.x, y: p.y});
            }
        }
    }
    const stands = [{x: hub.x, y: hub.y, kind: 'hub-filler'}];
    const mode = plan && plan.mode;
    if (mode === 'fastfill' && FASTFILL_SEAT_OFFSETS) {
        for (let i = 0; i < FASTFILL_SEAT_OFFSETS.length; i++) {
            const o = FASTFILL_SEAT_OFFSETS[i];
            stands.push({x: hub.x + o.x, y: hub.y + o.y, kind: 'filler-seat'});
        }
    }
    const flagged = {};
    for (let i = 0; i < stands.length; i++) {
        const s = stands[i];
        const k = tileKey(s.x, s.y);
        if (mainTiles.has(k) && !flagged[k]) {
            flagged[k] = 1;
            metrics.standHits.push(s);
            failures.push({reason: s.kind + ' at (' + s.x + ',' + s.y + ') sits on a hub through-traffic tile', x: s.x, y: s.y});
        }
    }
    if (layout.controller) {
        let offRoad = 0;
        const onRoad = [];
        const c = layout.controller;
        for (let y = c.y - 3; y <= c.y + 3; y++) {
            for (let x = c.x - 3; x <= c.x + 3; x++) {
                if (x === c.x && y === c.y) continue;
                if (!walk(terrain, tileObjs, x, y)) continue;
                if (mainTiles.has(tileKey(x, y))) onRoad.push({x: x, y: y});
                else offRoad++;
            }
        }
        metrics.upgraderOffPath = offRoad;
        metrics.upgraderOnPath = onRoad.length;
        if (offRoad < 3) {
            const at = onRoad[0] || c;
            failures.push({
                reason: 'only ' + offRoad + ' upgrader tiles in range 3 are off the hub through-path (need 3)',
                x: at.x, y: at.y,
            });
        }
    }
    return {name: 'traffic', ok: failures.length === 0, failures: failures, metrics: metrics};
}

function checkSeal() {
    return {name: 'walls-ramparts', ok: true, failures: []};
}

function checkBuildOrder() {
    return {name: 'build-order', ok: true, failures: []};
}

function trialFails(name, pack) {
    let result;
    if (name === 'path') result = checkPathability(pack.layout, pack.objects, pack.plan);
    else if (name === 'traffic') result = checkTraffic(pack.layout, pack.objects, pack.plan);
    else if (name === 'walls') result = checkSeal(pack.layout, pack.objects, pack.plan);
    else result = checkBuildOrder(pack.layout, pack.objects, pack.plan);
    return (result && result.failures) ? result.failures.length : 0;
}

function injectPacked(objects, have, packed, type) {
    if (!packed || !packed.length) return;
    for (let i = 0; i < packed.length; i++) {
        const n = packed[i] | 0;
        const x = n % 50;
        const y = (n / 50) | 0;
        const k = type + ':' + n;
        if (have[k]) continue;
        have[k] = 1;
        objects.push({type: type, structureType: type, x: x, y: y});
    }
}

function livePack(room, hub) {
    const terrainSrc = Game.map.getRoomTerrain(room.name);
    const terrain = new Array(2500);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) terrain[y * 50 + x] = terrainSrc.get(x, y) & 3;
    }
    const objects = [];
    const have = {};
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
            const p = structXY(s);
            if (!s || !p) continue;
            const type = s.structureType || s.type;
            if (type === 'lab') continue;
            const n = p.y * 50 + p.x;
            have[type + ':' + n] = 1;
            objects.push({
                type: type,
                structureType: s.structureType || type,
                x: p.x,
                y: p.y,
            });
        }
    }
    const traps = trapWallList(room);
    for (let i = 0; i < traps.length; i++) {
        const p = traps[i];
        if (!p || p.x == null) continue;
        const n = p.y * 50 + p.x;
        if (have['constructedWall:' + n]) continue;
        have['constructedWall:' + n] = 1;
        objects.push({type: 'constructedWall', structureType: 'constructedWall', x: p.x, y: p.y});
    }
    // Planned tiles the world has not built yet. Trial against the live
    // snapshot alone accepted packs that later failed path/traffic.
    const layers = room.memory && room.memory.plan && room.memory.plan.layers;
    if (layers) {
        injectPacked(objects, have, layers.roads && layers.roads.packed, 'road');
        injectPacked(objects, have, layers.extensions && layers.extensions.packed, 'extension');
    }
    const towers = room.memory && room.memory.plan && room.memory.plan.anchors
        && room.memory.plan.anchors.towers || room.memory && room.memory.towerHubs;
    if (towers) {
        for (let i = 0; i < towers.length; i++) {
            const t = towers[i];
            if (!t || t.x == null) continue;
            const n = t.y * 50 + t.x;
            if (have['tower:' + n]) continue;
            have['tower:' + n] = 1;
            objects.push({type: 'tower', structureType: 'tower', x: t.x, y: t.y});
        }
    }
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name) || [];
        for (let i = 0; i < spots.length; i++) {
            const p = spots[i];
            const n = p.y * 50 + p.x;
            if (have['constructedWall:' + n] || have['rampart:' + n]) continue;
            have['rampart:' + n] = 1;
            objects.push({type: 'rampart', structureType: 'rampart', x: p.x, y: p.y});
        }
    } catch (e) { /* seal is optional for the trial */ }
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const p = sources[i] && sources[i].pos;
        if (p) objects.push({type: 'source', x: p.x, y: p.y});
    }
    if (room.controller && room.controller.pos) {
        objects.push({type: 'controller', x: room.controller.pos.x, y: room.controller.pos.y});
    }
    if (room.mineral && room.mineral.pos) {
        objects.push({type: 'mineral', x: room.mineral.pos.x, y: room.mineral.pos.y});
    }
    const layout = {
        terrain: terrain,
        sources: sources.filter(function (s) { return s && s.pos; }).map(function (s) {
            return {x: s.pos.x, y: s.pos.y};
        }),
        controller: room.controller && room.controller.pos
            ? {x: room.controller.pos.x, y: room.controller.pos.y} : null,
        mineral: room.mineral && room.mineral.pos
            ? {x: room.mineral.pos.x, y: room.mineral.pos.y} : null,
    };
    return {layout: layout, objects: objects, plan: {anchors: {hub: {x: hub.x, y: hub.y}}, mode: room.memory && room.memory.plan && room.memory.plan.mode}};
}

module.exports = {
    LAB_BUCKET_MIN,
    LAB_CPU_RESERVE,
    COOK_NEED,
    BOOST_NEED,
    LAB_PACKS,
    BOOST_PACKS,
    LAB_ROT,
    packNeed,
    packsForNeed,
    range2Covers,
    variantsForPair,
    variantsForBoost,
    candFromTiles,
    sortCandidates,
    unpackCand,
    packSignature,
    labState,
    labBudgetAllow,
    labBudgetNote,
    labSnapshotReady,
    labLayersFinger,
    labPlanQuiet,
    labFreezePre,
    labPreFails,
    labClearPre,
    scoreFlood,
    trialPack,
    checkPathability,
    checkTraffic,
    checkSeal,
    checkBuildOrder,
    trialFails,
    livePack,
};
