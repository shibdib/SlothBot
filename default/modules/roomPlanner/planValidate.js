/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Once-per-plan construction self-check. Cached on a layout fingerprint,
 * not per tick. A failing new plan is tagged fallback and never mixed with
 * a live (pre-redesign) layout; existing built structures stay up.
 */

const {getHub, getPlan, rebuildActive} = require('planDoc');
const planLabs = require('planLabs');
const {
    DYNAMIC_EXTENSION_FLOOR,
} = require('planGeomExtensions');
const {FASTFILL_HAULER_WALK_MAX, FASTFILL_SEAT_OFFSETS} = require('planTemplates');

const SOLID = {
    spawn: 1, extension: 1, link: 1, storage: 1, observer: 1, tower: 1,
    powerSpawn: 1, lab: 1, terminal: 1, factory: 1, nuker: 1,
    constructedWall: 1, source: 1, mineral: 1, controller: 1,
};

// Self-check is optional work: defer it when the tick is already close to its hard limit.
const VALIDATE_MIN_HEADROOM = 100;
const VALIDATE_LOG_EVERY = 100;

const DIRS8 = [];
for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
        if (dx || dy) DIRS8.push([dx, dy]);
    }
}

function cheb(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function lowHeadroom() {
    if (typeof Game === 'undefined' || !Game || !Game.cpu || typeof Game.cpu.getUsed !== 'function') return false;
    const limit = Game.cpu.tickLimit || 500;
    return limit - Game.cpu.getUsed() < VALIDATE_MIN_HEADROOM;
}

function keepLiveLayout(room) {
    return !!(room && room.memory && room.memory.keepLiveLayout);
}

function extraCount(room) {
    const packed = getPlan(room);
    const layer = packed && packed.layers && packed.layers.extensions;
    if (layer && layer.packed && layer.packed.length) return layer.packed.length;
    const live = (room.extensions || []).length;
    const sites = room.constructionSites || [];
    let n = live;
    for (let i = 0; i < sites.length; i++) {
        if (sites[i] && sites[i].structureType === STRUCTURE_EXTENSION) n++;
    }
    return n;
}

function labTiles(room) {
    const out = [];
    const seen = {};
    const add = (x, y) => {
        if (x == null || y == null) return;
        const k = x + ',' + y;
        if (seen[k]) return;
        seen[k] = 1;
        out.push({x: x, y: y, type: 'lab'});
    };
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) {
        const p = labs[i] && labs[i].pos;
        if (p) add(p.x, p.y);
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i];
        if (!s || (s.structureType !== STRUCTURE_LAB && s.type !== 'lab')) continue;
        const p = s.pos;
        if (p) add(p.x, p.y);
    }
    const cache = room.memory && room.memory.labClusterCache;
    if (cache && cache.tiles && cache.tiles.length) {
        for (let i = 0; i < cache.tiles.length; i++) {
            const n = cache.tiles[i] | 0;
            add(n % 50, (n / 50) | 0);
        }
    }
    return out;
}

function planFingerprint(room) {
    const hub = getHub(room);
    const plan = getPlan(room);
    const mode = (plan && plan.mode) || '';
    // No lazy require of planGeomRamparts here: it re-enters the planner
    // module graph during validation and causes a circular reference.
    return (hub ? hub.x + ',' + hub.y : '') + '|' + mode + '|' + extraCount(room) + '|' + labTiles(room).length;
}

function snapshot(room) {
    const hub = getHub(room);
    if (!hub) return null;
    const pack = planLabs.livePack(room, hub);
    const have = {};
    for (let i = 0; i < pack.objects.length; i++) {
        const o = pack.objects[i];
        if (o && o.type && o.x != null) have[o.type + ':' + (o.y * 50 + o.x)] = 1;
    }
    const labs = labTiles(room);
    for (let i = 0; i < labs.length; i++) {
        const k = 'lab:' + (labs[i].y * 50 + labs[i].x);
        if (have[k]) continue;
        pack.objects.push(labs[i]);
    }
    const plan = getPlan(room);
    if (plan && plan.anchors) {
        pack.plan = pack.plan || {anchors: {hub: {x: hub.x, y: hub.y}}};
        pack.plan.anchors = pack.plan.anchors || {};
        pack.plan.anchors.labCap = plan.anchors.labCap;
        pack.plan.anchors.labRole = plan.anchors.labRole;
        pack.plan.anchors.lab = plan.anchors.lab;
        pack.plan.mode = plan.mode;
    }
    return pack;
}

function planReady(room) {
    if (!getHub(room)) return false;
    if (extraCount(room) < DYNAMIC_EXTENSION_FLOOR) return false;
    const labs = labTiles(room);
    const cache = room.memory && room.memory.labClusterCache;
    const labMiss = !!(cache && cache.none);
    let labCap = 10;
    try {
        const plan = getPlan(room);
        if (plan && plan.anchors && plan.anchors.labCap != null) labCap = plan.anchors.labCap | 0;
    } catch (e) { /* optional */ }
    if (labs.length < labCap && !labMiss && Game.time < 120) return false;
    return true;
}

function terrainWall(terrain, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return true;
    if (terrain && typeof terrain.get === 'function') {
        return !!(terrain.get(x, y) & 1);
    }
    const ch = terrain[y * 50 + x];
    if (typeof ch === 'number') return (ch & 1) !== 0;
    return ch === 1 || ch === '1';
}

function tileMap(objects) {
    const m = {};
    for (let i = 0; i < (objects || []).length; i++) {
        const o = objects[i];
        if (!o || o.x == null) continue;
        const k = o.x + ',' + o.y;
        if (!m[k]) m[k] = [];
        m[k].push(o);
    }
    return m;
}

function ownerWalkable(terrain, tiles, x, y, blocked) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return false;
    if (blocked && blocked[x + ',' + y]) return false;
    const list = tiles[x + ',' + y] || [];
    if (terrainWall(terrain, x, y)) {
        for (let i = 0; i < list.length; i++) if (list[i].type === 'road') return true;
        return false;
    }
    for (let i = 0; i < list.length; i++) {
        const t = list[i].type;
        if (SOLID[t]) return false;
    }
    return true;
}

function emptyWalkable(terrain, x, y) {
    return !terrainWall(terrain, x, y);
}

function flood(starts, walk) {
    const dist = Object.create(null);
    const q = [];
    for (let i = 0; i < starts.length; i++) {
        const s = starts[i];
        if (!s || !walk(s.x, s.y)) continue;
        const k = s.x + ',' + s.y;
        if (dist[k] != null) continue;
        dist[k] = 0;
        q.push(s.x, s.y);
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        const d = dist[x + ',' + y];
        for (let i = 0; i < DIRS8.length; i++) {
            const nx = x + DIRS8[i][0];
            const ny = y + DIRS8[i][1];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const nk = nx + ',' + ny;
            if (dist[nk] != null) continue;
            if (!walk(nx, ny)) continue;
            dist[nk] = d + 1;
            q.push(nx, ny);
        }
    }
    return dist;
}

function shortest(starts, goals, walk) {
    const want = {};
    for (let i = 0; i < goals.length; i++) want[goals[i].x + ',' + goals[i].y] = 1;
    const seen = {};
    const prev = {};
    const q = [];
    for (let i = 0; i < starts.length; i++) {
        const s = starts[i];
        if (!s || !walk(s.x, s.y)) continue;
        const k = s.x + ',' + s.y;
        if (seen[k]) continue;
        seen[k] = 1;
        q.push(s.x, s.y);
    }
    let hit = null;
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        const k = x + ',' + y;
        if (want[k]) { hit = k; break; }
        for (let i = 0; i < DIRS8.length; i++) {
            const nx = x + DIRS8[i][0];
            const ny = y + DIRS8[i][1];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const nk = nx + ',' + ny;
            if (seen[nk]) continue;
            if (!walk(nx, ny) && !want[nk]) continue;
            seen[nk] = 1;
            prev[nk] = k;
            q.push(nx, ny);
        }
    }
    if (!hit) return null;
    const path = [];
    for (let k = hit; k; k = prev[k]) {
        const c = k.indexOf(',');
        path.push({x: +k.slice(0, c), y: +k.slice(c + 1)});
        if (path.length > 80) break;
    }
    path.reverse();
    return path;
}

function seatBlocked(pack) {
    const blocked = {};
    if (!pack.plan || pack.plan.mode !== 'fastfill') return blocked;
    const hub = pack.plan.anchors && pack.plan.anchors.hub;
    if (!hub) return blocked;
    blocked[hub.x + ',' + hub.y] = 1;
    const seats = (pack.plan.anchors && pack.plan.anchors.seats) || [];
    if (seats.length) {
        for (let i = 0; i < seats.length; i++) blocked[seats[i].x + ',' + seats[i].y] = 1;
        return blocked;
    }
    const offs = FASTFILL_SEAT_OFFSETS || [];
    for (let i = 0; i < offs.length; i++) {
        blocked[(hub.x + offs[i].x) + ',' + (hub.y + offs[i].y)] = 1;
    }
    return blocked;
}

function failHop12(pack) {
    if (!pack.plan || pack.plan.mode !== 'fastfill') return [];
    const fails = [];
    const objects = pack.objects || [];
    let storage = null;
    const extras = [];
    for (let i = 0; i < objects.length; i++) {
        const o = objects[i];
        if (!o || o.x == null) continue;
        if (o.type === 'storage') storage = o;
        if (o.type === 'extension') extras.push(o);
    }
    if (!storage) {
        fails.push({name: 'hop-12', reason: 'no storage to score hauler walk'});
        return fails;
    }
    const terrain = pack.layout.terrain;
    const tiles = tileMap(objects);
    const seats = seatBlocked(pack);
    const sources = (pack.layout.sources || []);
    const walk = (x, y) => ownerWalkable(terrain, tiles, x, y, null);
    const starts = [];
    for (let i = 0; i < DIRS8.length; i++) {
        starts.push({x: storage.x + DIRS8[i][0], y: storage.y + DIRS8[i][1]});
    }
    const dist = flood(starts, walk);
    const cap = FASTFILL_HAULER_WALK_MAX || 12;
    for (let e = 0; e < extras.length; e++) {
        const ex = extras[e];
        if (seats[ex.x + ',' + ex.y]) continue;
        let nearSeat = false;
        for (let i = 0; i < DIRS8.length; i++) {
            if (seats[(ex.x + DIRS8[i][0]) + ',' + (ex.y + DIRS8[i][1])]) { nearSeat = true; break; }
        }
        if (nearSeat) continue;
        let nearSource = false;
        for (let s = 0; s < sources.length && !nearSource; s++) {
            if (cheb(ex.x, ex.y, sources[s].x, sources[s].y) <= 1) nearSource = true;
        }
        if (nearSource) continue;
        let best = Infinity;
        const dk = dist[ex.x + ',' + ex.y];
        if (dk != null) best = dk;
        for (let i = 0; i < DIRS8.length; i++) {
            const nk = (ex.x + DIRS8[i][0]) + ',' + (ex.y + DIRS8[i][1]);
            if (dist[nk] == null) continue;
            if (dist[nk] < best) best = dist[nk];
        }
        if (!isFinite(best) || best > cap) {
            fails.push({
                name: 'hop-12',
                reason: 'extension at (' + ex.x + ',' + ex.y + ') is past hop ' + cap,
                x: ex.x, y: ex.y,
            });
            if (fails.length >= 4) break;
        }
    }
    return fails;
}

function failSeal(pack) {
    const fails = [];
    const objects = pack.objects || [];
    const terrain = pack.layout.terrain;
    let barriers = 0;
    const barrier = {};
    for (let i = 0; i < objects.length; i++) {
        const o = objects[i];
        if (!o || (o.type !== 'rampart' && o.type !== 'constructedWall')) continue;
        barriers++;
        barrier[o.x + ',' + o.y] = 1;
    }
    if (barriers < 8) return fails;
    const outside = {};
    const q = [];
    const push = (x, y) => {
        if (x < 0 || y < 0 || x > 49 || y > 49) return;
        const k = x + ',' + y;
        if (outside[k] || barrier[k]) return;
        const ch = terrain[y * 50 + x];
        if (ch === 1 || ch === '1' || (typeof ch === 'number' && (ch & 1))) return;
        outside[k] = 1;
        q.push(x, y);
    };
    for (let i = 0; i < 50; i++) {
        push(i, 0); push(i, 49); push(0, i); push(49, i);
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        for (let i = 0; i < DIRS8.length; i++) push(x + DIRS8[i][0], y + DIRS8[i][1]);
    }
    const types = pack.plan && pack.plan.mode === 'fastfill'
        ? {
            spawn: 1, storage: 1, terminal: 1, tower: 1, lab: 1,
            factory: 1, nuker: 1, powerSpawn: 1, extension: 1, link: 1,
        }
        : {
            spawn: 1, storage: 1, terminal: 1, tower: 1, lab: 1,
            factory: 1, nuker: 1, powerSpawn: 1,
        };
    for (let i = 0; i < objects.length; i++) {
        const o = objects[i];
        if (!o || !types[o.type]) continue;
        if (outside[o.x + ',' + o.y]) {
            fails.push({
                name: 'seal',
                reason: o.type + ' at (' + o.x + ',' + o.y + ') is outside the seal',
                x: o.x, y: o.y,
            });
            if (fails.length >= 6) break;
        }
    }
    return fails;
}

function failLabs(pack) {
    const fails = [];
    const labs = [];
    const objects = pack.objects || [];
    for (let i = 0; i < objects.length; i++) {
        if (objects[i] && objects[i].type === 'lab') labs.push(objects[i]);
    }
    const anchors = pack.plan && pack.plan.anchors;
    const cap = anchors && anchors.labCap != null ? (anchors.labCap | 0) : 10;
    const role = (anchors && anchors.labRole) || (cap < 10 ? 'boost' : 'cook');
    if (labs.length !== cap && !(role === 'boost' && labs.length >= 4 && labs.length <= cap)) {
        if (labs.length !== cap) {
            fails.push({
                name: 'labs',
                reason: 'labs ' + labs.length + '/' + cap,
                x: labs[0] && labs[0].x, y: labs[0] && labs[0].y,
            });
            if (role === 'cook' || labs.length < 4) return fails;
        }
    }
    const n = labs.length;
    if (!n) return fails;
    if (role === 'boost') {
        const terrain = pack.layout && pack.layout.terrain;
        const tiles = tileMap(pack.objects);
        const hub = pack.plan && pack.plan.anchors && pack.plan.anchors.hub;
        const walk = (x, y) => ownerWalkable(terrain, tiles, x, y, null);
        const starts = [];
        if (hub) {
            for (let i = 0; i < DIRS8.length; i++) {
                const x = hub.x + DIRS8[i][0];
                const y = hub.y + DIRS8[i][1];
                if (walk(x, y)) starts.push({x: x, y: y});
            }
            if (walk(hub.x, hub.y)) starts.unshift({x: hub.x, y: hub.y});
        }
        const dist = starts.length ? flood(starts, walk) : {};
        for (let i = 0; i < n; i++) {
            const lab = labs[i];
            let stand = false;
            let reach = false;
            for (let d = 0; d < DIRS8.length; d++) {
                const x = lab.x + DIRS8[d][0];
                const y = lab.y + DIRS8[d][1];
                if (!walk(x, y)) continue;
                stand = true;
                if (dist[x + ',' + y] != null) reach = true;
            }
            if (!stand) {
                fails.push({
                    name: 'labs',
                    reason: 'boost lab has no walkable stand tile',
                    x: lab.x, y: lab.y,
                });
            } else if (starts.length && !reach) {
                fails.push({
                    name: 'labs',
                    reason: 'boost lab is not reachable from the core',
                    x: lab.x, y: lab.y,
                });
            }
        }
        return fails;
    }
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
        fails.push({
            name: 'labs',
            reason: 'labs are not a single range-2 reaction cluster (' + reached + '/' + n + ' connected)',
            x: orphan.x, y: orphan.y,
        });
    }
    let best = 0;
    for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
            let cover = 0;
            for (let k = 0; k < n; k++) {
                if (cheb(labs[k].x, labs[k].y, labs[i].x, labs[i].y) <= 2
                    && cheb(labs[k].x, labs[k].y, labs[j].x, labs[j].y) <= 2) cover++;
            }
            if (cover > best) best = cover;
        }
    }
    if (best < n) {
        fails.push({
            name: 'labs',
            reason: 'no input-lab pair covers all ' + n + ' labs in range 2 of both (best covers ' + best + ')',
            x: labs[0].x, y: labs[0].y,
        });
    }
    return fails;
}

function failTraffic(pack) {
    const fails = [];
    const hub = pack.plan && pack.plan.anchors && pack.plan.anchors.hub;
    if (!hub) return fails;
    const terrain = pack.layout.terrain;
    const tiles = tileMap(pack.objects);
    const seats = seatBlocked(pack);
    const walk = (x, y) => ownerWalkable(terrain, tiles, x, y, seats);
    const walkAny = (x, y) => ownerWalkable(terrain, tiles, x, y, null);
    const starts = [];
    for (let i = 0; i < DIRS8.length; i++) {
        const x = hub.x + DIRS8[i][0];
        const y = hub.y + DIRS8[i][1];
        if (walkAny(x, y)) starts.push({x: x, y: y});
    }
    if (walkAny(hub.x, hub.y)) starts.unshift({x: hub.x, y: hub.y});
    const goals = [];
    const sources = pack.layout.sources || [];
    for (let i = 0; i < sources.length; i++) goals.push({kind: 'source', x: sources[i].x, y: sources[i].y});
    if (pack.layout.controller) {
        goals.push({kind: 'controller', x: pack.layout.controller.x, y: pack.layout.controller.y});
    }
    for (let g = 0; g < goals.length; g++) {
        const goal = goals[g];
        const adj = [];
        for (let i = 0; i < DIRS8.length; i++) {
            const x = goal.x + DIRS8[i][0];
            const y = goal.y + DIRS8[i][1];
            if (walkAny(x, y)) adj.push({x: x, y: y});
        }
        let path = shortest(starts, adj, walk);
        if (!path || path.length < 3) path = shortest(starts, adj, walkAny);
        if (!path || path.length < 3) continue;
        for (let i = 1; i < path.length - 1; i++) {
            const p = path[i];
            const blocked = {};
            blocked[p.x + ',' + p.y] = 1;
            const altWalk = (x, y) => !blocked[x + ',' + y] && walkAny(x, y);
            const alt = shortest(starts, adj, altWalk);
            if (!alt) {
                fails.push({
                    name: 'traffic',
                    reason: 'single-tile choke on hub-to-' + goal.kind + ' road at (' + p.x + ',' + p.y + ')',
                    x: p.x, y: p.y,
                });
                break;
            }
        }
    }
    return fails;
}

function failKeyPaths(room, pack) {
    const hub = pack.plan && pack.plan.anchors && pack.plan.anchors.hub;
    if (!hub) return [];
    const terrain = pack.layout.terrain;
    const tiles = tileMap(pack.objects);
    const empty = (x, y) => emptyWalkable(terrain, x, y);
    const planned = (x, y) => ownerWalkable(terrain, tiles, x, y, null);
    const seeds = [hub];
    const objects = pack.objects || [];
    for (let i = 0; i < objects.length; i++) {
        const o = objects[i];
        if (o && (o.type === 'storage' || o.type === 'spawn')) seeds.push(o);
    }
    const emptyStarts = [];
    const plannedStarts = [];
    for (let s = 0; s < seeds.length; s++) {
        for (let i = 0; i < DIRS8.length; i++) {
            const x = seeds[s].x + DIRS8[i][0];
            const y = seeds[s].y + DIRS8[i][1];
            emptyStarts.push({x: x, y: y});
            plannedStarts.push({x: x, y: y});
        }
    }
    const emptyDist = flood(emptyStarts, empty);
    const plannedDist = flood(plannedStarts, planned);
    const fails = [];
    const dest = (label, tiles, x, y) => {
        let emptyBest = Infinity;
        let plannedBest = Infinity;
        for (let i = 0; i < tiles.length; i++) {
            const ed = emptyDist[tiles[i].x + ',' + tiles[i].y];
            const pd = plannedDist[tiles[i].x + ',' + tiles[i].y];
            if (ed != null && ed < emptyBest) emptyBest = ed;
            if (pd != null && pd < plannedBest) plannedBest = pd;
        }
        if (!isFinite(emptyBest)) return;
        if (!isFinite(plannedBest)) {
            fails.push({name: 'key-paths', reason: label + ' is unreachable from the core after extensions', x: x, y: y});
            return;
        }
        const growth = plannedBest - emptyBest;
        if (growth > 12) {
            fails.push({
                name: 'key-paths',
                reason: label + ' path grew by ' + growth + ' hops vs empty-room (max 12)',
                x: x, y: y,
            });
        }
    };
    const sources = pack.layout.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        const tiles = [];
        for (let d = 0; d < DIRS8.length; d++) tiles.push({x: s.x + DIRS8[d][0], y: s.y + DIRS8[d][1]});
        dest('source at (' + s.x + ',' + s.y + ')', tiles, s.x, s.y);
    }
    if (pack.layout.mineral) {
        const m = pack.layout.mineral;
        const tiles = [];
        for (let d = 0; d < DIRS8.length; d++) tiles.push({x: m.x + DIRS8[d][0], y: m.y + DIRS8[d][1]});
        dest('mineral at (' + m.x + ',' + m.y + ')', tiles, m.x, m.y);
    }
    if (pack.layout.controller) {
        const c = pack.layout.controller;
        const tiles = [];
        for (let y = c.y - 3; y <= c.y + 3; y++) {
            for (let x = c.x - 3; x <= c.x + 3; x++) {
                if (x === c.x && y === c.y) continue;
                if (x < 0 || y < 0 || x > 49 || y > 49) continue;
                tiles.push({x: x, y: y});
            }
        }
        dest('controller', tiles, c.x, c.y);
    }
    return fails;
}

function recordLine(room, reason) {
    const line = room.name + ' layout fallback: ' + reason;
    if (typeof log !== 'undefined' && log.a) log.a(line, 'PLANNER');
    try {
        require('module.segmentManager').reportLog('planner', line);
    } catch (e) { /* report segment optional */ }
}

function applyFallback(room, fails) {
    const reason = (fails[0] && fails[0].reason) || 'self-check';
    const names = [];
    for (let i = 0; i < fails.length; i++) {
        if (fails[i] && fails[i].name && names.indexOf(fails[i].name) < 0) names.push(fails[i].name);
    }
    const rec = {
        reason: reason,
        checks: names,
        at: Game.time,
        locked: 1,
    };
    room.memory.planFallback = rec;
    const plan = getPlan(room);
    if (plan) {
        plan.meta = plan.meta || {};
        plan.meta.fallback = 1;
        plan.meta.fallbackReason = reason;
        plan.meta.fallbackChecks = names;
    }
    // forceFastfill is a staged rebuild of a live room. Fresh claims only
    // tag; they have no other family to mix with.
    if (room.memory.forceFastfill) room.memory.keepLiveLayout = 1;
    recordLine(room, names.join(',') + ' — ' + reason);
}

function validateRoomPlan(room) {
    if (!room || !room.memory || !room.controller || !room.controller.my) return null;
    const held = room.memory.planFallback;
    if (held && held.locked) return held;
    if (!planReady(room)) return null;
    const key = planFingerprint(room);
    const cached = room.memory.planCheck;
    if (cached && cached.key === key) return cached;
    if (lowHeadroom()) {
        if (Game.time % VALIDATE_LOG_EVERY === 0) {
            console.log('planValidate', room.name, 'deferred reason=low-cpu-headroom');
        }
        return null;
    }
    const pack = snapshot(room);
    if (!pack) return null;
    const fails = [];
    const hop = failHop12(pack);
    for (let i = 0; i < hop.length; i++) fails.push(hop[i]);
    const seal = failSeal(pack);
    for (let i = 0; i < seal.length; i++) fails.push(seal[i]);
    const labs = failLabs(pack);
    for (let i = 0; i < labs.length; i++) fails.push(labs[i]);
    const traffic = failTraffic(pack);
    for (let i = 0; i < traffic.length; i++) fails.push(traffic[i]);
    const keys = failKeyPaths(room, pack);
    for (let i = 0; i < keys.length; i++) fails.push(keys[i]);
    const result = {
        key: key,
        ok: fails.length === 0,
        fails: fails.slice(0, 8),
        at: Game.time,
    };
    room.memory.planCheck = {key: key, ok: result.ok, n: fails.length, at: Game.time};
    // Staged rebuild: this check scores a finished layout (seal, labs, hop-12
    // from the stamp storage). Mid-rebuild it fails by construction, and a
    // locked fallback would freeze the rebuild (keepLiveLayout). Record the
    // result; it is re-scored when the fingerprint changes, and enforced again
    // once the rebuild ends.
    if (!result.ok && !rebuildActive(room)) applyFallback(room, fails);
    else if (!result.ok) room.memory.planCheck.rebuild = 1;
    return result;
}

module.exports = {
    keepLiveLayout,
    planFingerprint,
    planReady,
    validateRoomPlan,
};
