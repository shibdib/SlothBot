/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Tiles that must stay walkable after the base is stamped.
 *
 * Computed from terrain before extensions, towers, or the hub stamp are
 * treated as final. One shortest path is reserved from the hub to each
 * source harvest tile, the mineral harvest tile, a controller upgrade tile
 * (range 3), and each exit that open terrain could already reach. Diagonal
 * steps match the engine: both adjacent cardinals blocked means no squeeze.
 * Swamp is walkable and buildable; only terrain walls are closed.
 */

const OCT = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
const SPAWN_LEAVE_CHEBY = 3;
const UPGRADE_RANGE = 3;
const TOWER_SEPARATION = 2;
const ACCESS_CPU_LOG_MS = 5;
// Expansions between mid-flood CPU checkpoints. Bounds the work done before a
// tripped budget can stop a walk.
const FLOOD_CHECKPOINT_NODES = 400;
let accessCpuLogTick = -1;

/** CPU used so far this tick, or 0 when Game.cpu is unavailable. */
function cpuUsed() {
    return typeof Game !== 'undefined' && Game.cpu && Game.cpu.getUsed ? Game.cpu.getUsed() : 0;
}

/** True during the backoff window that follows a mid-flood cut. */
function floodBackoffActive() {
    try {
        return !!require('planState').floodBackedOff();
    } catch (e) {
        return false;
    }
}

/** True while the tick CPU budget is spent. Fails open (no gate) if planState is absent. */
function budgetTripped() {
    if (floodBackoffActive()) return true;
    // Read live every time: the answer belongs to the current slice, not the tick.
    try {
        const ps = require('planState');
        return ps.cpuBudgetExhausted(ps.CPU_RESERVE_BFS);
    } catch (e) {
        return false;
    }
}

/** Budget check for resumable walks. No backoff: the next call continues. */
function labellingOverBudget() {
    try {
        const ps = require('planState');
        return ps.cpuBudgetExhausted(ps.CPU_RESERVE_FLOOD);
    } catch (e) {
        return false;
    }
}

/** Tell the orchestrator this pass is unfinished. */
function noteDeferred() {
    require('planState').noteDeferred();
}

// Set when any flood in the current planning pass was cut at a checkpoint.
// The caller then treats the whole pass as deferred and does not cache it.
let floodCutSeen = false;

/**
 * Mid-flood checkpoint, read every FLOOD_CHECKPOINT_NODES expansions. A tripped
 * checkpoint cuts the walk; floodMeta keeps the partial job and resumes it later.
 * planState never trips it under construction-direct.
 */
function floodCheckpointTripped() {
    try {
        const ps = require('planState');
        if (!ps.cpuBudgetExhausted(ps.CPU_RESERVE_FLOOD)) return false;
        ps.noteFloodCut();
        return true;
    } catch (e) {
        return false;
    }
}

function keyOf(x, y) {
    return x + ',' + y;
}

function cheby(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function inBounds(x, y) {
    return x >= 0 && x <= 49 && y >= 0 && y <= 49;
}

function isTerrainWall(terrain, x, y) {
    return !terrain || terrain.get(x, y) === TERRAIN_MASK_WALL;
}

function isPassableStructure(structureType) {
    return structureType === STRUCTURE_ROAD
        || structureType === STRUCTURE_RAMPART
        || structureType === STRUCTURE_CONTAINER;
}

const terrainCache = new WeakMap();
// Keyed by room name. Terrain never changes, so a room's access walk is built once.
const terrainByRoom = new Map();
// Unfinished component labelling, resumed on the next call.
const terrainPartial = new Map();
const accessGroupsByRoom = new Map();
const emptyFloodByRoom = new Map();
const planCache = new WeakMap();
// Per-room result cache, keyed by room name so results persist across ticks
// even when the terrain object is rebuilt.
const roomPlanCache = new Map();
// Per-room memo for exitKeyPaths, keyed by room, hub, and core anchors.
const exitPathCache = new Map();

/**
 * Result bucket for this room. Keyed by spec.roomName; falls back to terrain
 * identity only when the caller did not name the room.
 */
function planBucket(terrain, spec) {
    const room = spec && spec.roomName;
    if (room) {
        let bucket = roomPlanCache.get(room);
        if (!bucket) {
            bucket = new Map();
            roomPlanCache.set(room, bucket);
        }
        return bucket;
    }
    let bucket = planCache.get(terrain);
    if (!bucket) {
        bucket = new Map();
        planCache.set(terrain, bucket);
    }
    return bucket;
}

/**
 * One label of every walkable component. Reused for every hub candidate and
 * every later tick in this process: open-terrain reachability is "same
 * component", not a fresh flood.
 */
function terrainAccess(terrain, spec) {
    if (!terrain) return {walls: new Set(), comp: null};
    const roomName = spec && spec.roomName;
    if (roomName && terrainByRoom.has(roomName)) return terrainByRoom.get(roomName);
    const hit = terrainCache.get(terrain);
    if (hit) {
        if (roomName) terrainByRoom.set(roomName, hit);
        return hit;
    }
    const partialKey = roomName || terrain;
    let state = terrainPartial.get(partialKey);
    if (!state) {
        if (global._plannerStats) global._plannerStats.flood = (global._plannerStats.flood || 0) + 1;
        const fresh = new Int16Array(2500).fill(-1);
        const blocked = new Set();
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                if (isTerrainWall(terrain, x, y)) blocked.add(keyOf(x, y));
            }
        }
        state = {walls: blocked, comp: fresh, nextId: 0, scan: 0, q: null, qi: 0, id: -1};
        terrainPartial.set(partialKey, state);
    }
    const walls = state.walls;
    const comp = state.comp;
    let work = 0;
    while (state.q || state.scan < 2500) {
        if (!state.q) {
            const idx = state.scan++;
            const x = idx % 50;
            const y = (idx / 50) | 0;
            if (walls.has(keyOf(x, y)) || comp[idx] !== -1) continue;
            state.id = state.nextId++;
            comp[idx] = state.id;
            state.q = [x, y];
            state.qi = 0;
        }
        const q = state.q;
        while (state.qi < q.length) {
            if (++work % FLOOD_CHECKPOINT_NODES === 0 && labellingOverBudget()) {
                floodCutSeen = true;
                return {walls, comp: null, deferred: true};
            }
            const cx = q[state.qi++];
            const cy = q[state.qi++];
            for (let d = 0; d < OCT.length; d++) {
                const dx = OCT[d][0];
                const dy = OCT[d][1];
                if (!canStep(walls, cx, cy, dx, dy)) continue;
                const nx = cx + dx;
                const ny = cy + dy;
                const ni = ny * 50 + nx;
                if (comp[ni] !== -1) continue;
                comp[ni] = state.id;
                q.push(nx, ny);
            }
        }
        state.q = null;
    }
    terrainPartial.delete(partialKey);
    const built = {walls, comp};
    terrainCache.set(terrain, built);
    if (roomName) terrainByRoom.set(roomName, built);
    return built;
}

function componentAt(index, x, y) {
    if (!index || !index.comp || !inBounds(x, y)) return -1;
    return index.comp[y * 50 + x];
}

function groupSharesComponent(index, hub, group) {
    const id = componentAt(index, hub.x, hub.y);
    if (id < 0) return false;
    const tiles = group.tiles || [];
    for (let i = 0; i < tiles.length; i++) {
        if (componentAt(index, tiles[i].x, tiles[i].y) === id) return true;
    }
    return false;
}

function wallKeys(terrain, spec) {
    if (spec && spec.walls) return spec.walls;
    const walls = terrain ? terrainAccess(terrain, spec).walls : new Set();
    if (spec) spec.walls = walls;
    return walls;
}

function planResultKey(hub, template, spec) {
    const types = [];
    const list = template || [];
    for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        const pos = (entry && entry.pos) || [];
        types.push(entry && entry.structureType);
        for (let p = 0; p < pos.length; p++) types.push(pos[p].x + ',' + pos[p].y);
    }
    const src = [];
    const sources = (spec && spec.sources) || [];
    for (let i = 0; i < sources.length; i++) src.push(sources[i].x + ',' + sources[i].y);
    const mins = (spec && spec.minerals) || [];
    for (let i = 0; i < mins.length; i++) src.push('m' + mins[i].x + ',' + mins[i].y);
    const ctrl = spec && spec.controller ? spec.controller.x + ',' + spec.controller.y : '';
    const exits = spec && spec.exits
        ? Object.keys(spec.exits).filter(function (k) { return spec.exits[k]; }).join(',')
        : '';
    return (hub.x | 0) + ',' + (hub.y | 0) + '|' + types.join(',') + '|' + src.join(';') + '|' + ctrl + '|' + exits;
}

function blockedSet(terrain, obstacleKeys, spec) {
    const blocked = new Set(wallKeys(terrain, spec));
    if (obstacleKeys) {
        obstacleKeys.forEach(function (k) { blocked.add(k); });
    }
    return blocked;
}

function blockedAt(blocked, x, y) {
    if (!inBounds(x, y)) return true;
    return blocked.has(keyOf(x, y));
}

/** Engine rule: a diagonal is closed when both side tiles are blocked. */
function canStep(blocked, x, y, dx, dy) {
    const nx = x + dx;
    const ny = y + dy;
    if (blockedAt(blocked, nx, ny)) return false;
    if (dx && dy && blockedAt(blocked, x + dx, y) && blockedAt(blocked, x, y + dy)) return false;
    return true;
}

/**
 * 8-connected flood. Seeds on blocked tiles are skipped.
 * @returns {{dist: Object, parent: Object}}
 */
function goalIndex(groups) {
    const goal = Object.create(null);
    if (!groups) return goal;
    for (let g = 0; g < groups.length; g++) {
        const tiles = groups[g].tiles || [];
        for (let t = 0; t < tiles.length; t++) {
            const k = tiles[t].key;
            if (!goal[k]) goal[k] = [];
            goal[k].push(g);
        }
    }
    return goal;
}

// Partial and finished floods, keyed by every input. A cut walk resumes where it
// stopped, and a pass with several floods does not redo the ones already done.
const floodJobs = new Map();
const FLOOD_JOBS_MAX = 32;

/** Drop the oldest finished flood first, so unfinished walks keep their progress. */
function evictFloodJob() {
    for (const [key, job] of floodJobs) {
        if (job.done) {
            floodJobs.delete(key);
            return;
        }
    }
    floodJobs.delete(floodJobs.keys().next().value);
}

function floodJobKey(seeds, blocked, groups, loose) {
    const from = seeds.map(s => (s ? s.x + ',' + s.y : '')).join(';');
    const to = groups
        ? groups.map(g => (g.tiles || []).map(t => t.key).join(';')).join('/')
        : '*';
    return (loose ? 1 : 0) + '|' + from + '|' + to + '|' + Array.from(blocked).join(';');
}

/**
 * 8-connected flood. Seeds on blocked tiles are skipped.
 * When `groups` is set, stop once every group has been touched: the first
 * hit is the closest tile, and the rest of the room is not walked.
 * A result with `cut` set is partial; the same call later continues it.
 * @returns {{dist: Object, parent: Object, first: Array|null, cut: boolean}}
 */
function floodMeta(seeds, blocked, groups, loose) {
    const jobKey = floodJobKey(seeds, blocked, groups, loose);
    let job = floodJobs.get(jobKey);
    if (job && job.done) return job.done;
    const fresh = !job;
    if (fresh) {
        if (global._plannerStats) global._plannerStats.flood = (global._plannerStats.flood || 0) + 1;
        job = {
            dist: Object.create(null),
            parent: Object.create(null),
            first: groups ? new Array(groups.length) : null,
            left: groups ? groups.length : 0,
            q: [],
            qi: 0,
            done: null,
        };
        if (floodJobs.size >= FLOOD_JOBS_MAX) evictFloodJob();
        floodJobs.set(jobKey, job);
    }
    const {dist, parent, first, q} = job;
    const goal = goalIndex(groups);
    let left = job.left;
    let work = 0;
    let cut = false;
    const stepOk = (x, y, dx, dy) => {
        if (!loose) return canStep(blocked, x, y, dx, dy);
        const nx = x + dx;
        const ny = y + dy;
        return inBounds(nx, ny) && !blockedAt(blocked, nx, ny);
    };
    const note = (k, x, y) => {
        if (!left || !goal[k]) return;
        const gs = goal[k];
        for (let i = 0; i < gs.length; i++) {
            const g = gs[i];
            if (first[g]) continue;
            first[g] = {x, y, key: k};
            left--;
        }
    };
    for (let i = 0; fresh && i < seeds.length; i++) {
        const s = seeds[i];
        if (!s || blockedAt(blocked, s.x, s.y)) continue;
        const k = keyOf(s.x, s.y);
        if (dist[k] != null) continue;
        dist[k] = 0;
        parent[k] = '';
        note(k, s.x, s.y);
        q.push(s.x, s.y);
    }
    let qi = job.qi;
    while (qi < q.length && left > 0) {
        if (++work % FLOOD_CHECKPOINT_NODES === 0 && floodCheckpointTripped()) {
            cut = true;
            break;
        }
        const x = q[qi++];
        const y = q[qi++];
        const k = keyOf(x, y);
        const d = dist[k];
        for (let i = 0; i < OCT.length; i++) {
            const dx = OCT[i][0];
            const dy = OCT[i][1];
            if (!stepOk(x, y, dx, dy)) continue;
            const nx = x + dx;
            const ny = y + dy;
            const nk = keyOf(nx, ny);
            if (dist[nk] != null) continue;
            dist[nk] = d + 1;
            parent[nk] = k;
            note(nk, nx, ny);
            q.push(nx, ny);
            if (left === 0) break;
        }
    }
    // No groups: walk the whole component (callers that need every distance).
    if (!groups) {
        while (qi < q.length) {
            if (++work % FLOOD_CHECKPOINT_NODES === 0 && floodCheckpointTripped()) {
                cut = true;
                break;
            }
            const x = q[qi++];
            const y = q[qi++];
            const k = keyOf(x, y);
            const d = dist[k];
            for (let i = 0; i < OCT.length; i++) {
                const dx = OCT[i][0];
                const dy = OCT[i][1];
                if (!stepOk(x, y, dx, dy)) continue;
                const nx = x + dx;
                const ny = y + dy;
                const nk = keyOf(nx, ny);
                if (dist[nk] != null) continue;
                dist[nk] = d + 1;
                parent[nk] = k;
                q.push(nx, ny);
            }
        }
    }
    const result = {dist, parent, first, cut};
    if (cut) {
        floodCutSeen = true;
        job.left = left;
        job.qi = qi;
    } else {
        job.done = result;
    }
    return result;
}


function hubSeeds(hub) {
    if (!hub || hub.x == null) return [];
    return [{x: hub.x | 0, y: hub.y | 0}];
}

/**
 * Where creeps actually leave the core. The bunker hub is an empty tile
 * boxed by spawn, storage, terminal, and the link, so a flood that starts
 * only there never exits. The road ring at Chebyshev 2 is the real apron.
 */
function coreSeeds(hub, blocked) {
    const hx = hub.x | 0;
    const hy = hub.y | 0;
    const seeds = [];
    const seen = new Set();
    const add = (x, y) => {
        if (blockedAt(blocked, x, y)) return;
        const k = keyOf(x, y);
        if (seen.has(k)) return;
        seen.add(k);
        seeds.push({x, y});
    };
    let apron = 0;
    for (let i = 0; i < OCT.length; i++) {
        const x = hx + OCT[i][0];
        const y = hy + OCT[i][1];
        if (!blockedAt(blocked, x, y)) apron++;
        add(x, y);
    }
    add(hx, hy);
    if (apron > 0) return seeds;
    for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== 2) continue;
            add(hx + dx, hy + dy);
        }
    }
    return seeds;
}

function pushOpen(tiles, seen, terrain, x, y) {
    if (!inBounds(x, y) || isTerrainWall(terrain, x, y)) return;
    const k = keyOf(x, y);
    if (seen.has(k)) return;
    seen.add(k);
    tiles.push({x, y, key: k});
}

function adjacentOpen(terrain, x, y) {
    const tiles = [];
    const seen = new Set();
    for (let i = 0; i < OCT.length; i++) {
        pushOpen(tiles, seen, terrain, x + OCT[i][0], y + OCT[i][1]);
    }
    return tiles;
}

function tilesInRange(terrain, x, y, range) {
    const tiles = [];
    const seen = new Set();
    for (let dy = -range; dy <= range; dy++) {
        for (let dx = -range; dx <= range; dx++) {
            if (!dx && !dy) continue;
            if (Math.max(Math.abs(dx), Math.abs(dy)) > range) continue;
            pushOpen(tiles, seen, terrain, x + dx, y + dy);
        }
    }
    return tiles;
}

function exitEdge(terrain, dir) {
    const tiles = [];
    const seen = new Set();
    const d = +dir;
    if (d === 1) {
        for (let x = 0; x < 50; x++) pushOpen(tiles, seen, terrain, x, 0);
    } else if (d === 5) {
        for (let x = 0; x < 50; x++) pushOpen(tiles, seen, terrain, x, 49);
    } else if (d === 7) {
        for (let y = 0; y < 50; y++) pushOpen(tiles, seen, terrain, 0, y);
    } else if (d === 3) {
        for (let y = 0; y < 50; y++) pushOpen(tiles, seen, terrain, 49, y);
    }
    return tiles;
}

/**
 * Groups that matter on this terrain. A group with no open tile is omitted:
 * the room never had a harvest or exit there.
 */
/** Identity of the harvest/exit inputs that shape the access groups. */
function accessGroupsSignature(spec) {
    if (!spec) return '';
    const pts = (list) => (list || []).map(p => (p && p.x != null ? p.x + ',' + p.y : '')).join(';');
    const exits = spec.exits ? Object.keys(spec.exits).filter(k => spec.exits[k]).join(',') : '';
    const ctrl = spec.controller && spec.controller.x != null ? spec.controller.x + ',' + spec.controller.y : '';
    return pts(spec.sources) + '|' + pts(spec.minerals) + '|' + ctrl + '|' + exits;
}

function accessGroups(terrain, spec) {
    const roomName = spec && spec.roomName;
    const sig = accessGroupsSignature(spec);
    if (roomName) {
        const hit = accessGroupsByRoom.get(roomName);
        if (hit && hit.sig === sig) return hit.groups;
    }
    const built = computeAccessGroups(terrain, spec);
    if (roomName) accessGroupsByRoom.set(roomName, {sig, groups: built});
    return built;
}

function computeAccessGroups(terrain, spec) {
    const groups = [];
    const sources = (spec && spec.sources) || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        if (!s || s.x == null) continue;
        const tiles = adjacentOpen(terrain, s.x, s.y);
        if (tiles.length) groups.push({id: 'source:' + i, tiles});
    }
    const minerals = (spec && spec.minerals) || [];
    for (let i = 0; i < minerals.length; i++) {
        const m = minerals[i];
        if (!m || m.x == null) continue;
        const tiles = adjacentOpen(terrain, m.x, m.y);
        if (tiles.length) groups.push({id: 'mineral:' + i, tiles});
    }
    const ctrl = spec && spec.controller;
    if (ctrl && ctrl.x != null) {
        const tiles = tilesInRange(terrain, ctrl.x, ctrl.y, UPGRADE_RANGE);
        if (tiles.length) groups.push({id: 'controller', tiles});
    }
    const exits = (spec && spec.exits) || {};
    const dirs = Object.keys(exits);
    for (let i = 0; i < dirs.length; i++) {
        if (!exits[dirs[i]]) continue;
        const tiles = exitEdge(terrain, dirs[i]);
        if (tiles.length) groups.push({id: 'exit:' + (+dirs[i]), tiles});
    }
    return groups;
}

/**
 * Walk the path back to the hub. A diagonal step stays legal only while at
 * least one side tile is open, so that side is reserved too. Otherwise a
 * later extension on the side would close the walk.
 */
function reserveChain(reserved, parent, blocked, tileKey) {
    let k = tileKey;
    let guard = 0;
    while (k && guard++ < 3000) {
        reserved.add(k);
        const prev = parent[k];
        if (prev) {
            const comma = k.indexOf(',');
            const x = +k.slice(0, comma);
            const y = +k.slice(comma + 1);
            const pc = prev.indexOf(',');
            const px = +prev.slice(0, pc);
            const py = +prev.slice(pc + 1);
            const dx = x - px;
            const dy = y - py;
            if (dx && dy) {
                const sideA = px + ',' + y;
                const sideB = x + ',' + py;
                if (!blocked.has(sideA)) reserved.add(sideA);
                else if (!blocked.has(sideB)) reserved.add(sideB);
            } else {
                // Cardinal step: keep the remaining lane of a 2-wide corridor
                // (only one perp is open). In open terrain both sides are open
                // — reserve one shoulder, not a 3-wide strip through the base.
                const perps = dx ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]];
                const openPerps = [];
                for (let p = 0; p < perps.length; p++) {
                    const sx = x + perps[p][0];
                    const sy = y + perps[p][1];
                    const side = keyOf(sx, sy);
                    if (!inBounds(sx, sy) || blocked.has(side)) continue;
                    openPerps.push(side);
                }
                if (openPerps.length <= 1) {
                    for (let p = 0; p < openPerps.length; p++) reserved.add(openPerps[p]);
                } else {
                    reserved.add(openPerps[0]);
                }
            }
        }
        k = prev;
    }
}

/**
 * Obstacle tiles of a stamp. Terrain walls are not obstacles: they are already
 * closed, and a stamp tile on a wall is simply not built.
 */
function obstacleKeys(terrain, hub, template) {
    const keys = new Set();
    if (!hub || !template) return keys;
    const hx = hub.x | 0;
    const hy = hub.y | 0;
    for (let e = 0; e < template.length; e++) {
        const entry = template[e];
        if (!entry || isPassableStructure(entry.structureType)) continue;
        const pos = entry.pos || [];
        for (let i = 0; i < pos.length; i++) {
            const x = hx + pos[i].x;
            const y = hy + pos[i].y;
            if (!inBounds(x, y) || isTerrainWall(terrain, x, y)) continue;
            keys.add(keyOf(x, y));
        }
    }
    return keys;
}

function anchorTooClose(hub, points) {
    if (!points) return false;
    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (!p || p.x == null) continue;
        if (cheby(hub.x, hub.y, p.x, p.y) <= 1) return true;
    }
    return false;
}

/**
 * The empty hub tile is where the 0-MOVE manager stands. It cannot be the
 * harvest ring of a source or mineral: that ring has to stay a creep tile.
 */
function hubSitsOnHarvest(hub, spec) {
    if (!hub || !spec) return false;
    return anchorTooClose(hub, spec.sources) || anchorTooClose(hub, spec.minerals);
}

function spawnTiles(hub, template, terrain) {
    const tiles = [];
    if (!hub || !template) return tiles;
    for (let e = 0; e < template.length; e++) {
        const entry = template[e];
        if (!entry || entry.structureType !== STRUCTURE_SPAWN) continue;
        const pos = entry.pos || [];
        for (let i = 0; i < pos.length; i++) {
            const x = (hub.x | 0) + pos[i].x;
            const y = (hub.y | 0) + pos[i].y;
            if (!inBounds(x, y) || isTerrainWall(terrain, x, y)) continue;
            tiles.push({x, y});
        }
    }
    return tiles;
}

/**
 * Each planned spawn must be able to step off the stamp onto open ground
 * at least SPAWN_LEAVE_CHEBY from the hub. The hub tile alone is not enough
 * when extensions wall the apron.
 */
function spawnsCanLeave(terrain, hub, template, obstacles, spec) {
    const spawns = spawnTiles(hub, template, terrain);
    if (!spawns.length) return true;
    const blocked = blockedSet(terrain, obstacles, spec);
    const seeds = [];
    for (let s = 0; s < spawns.length; s++) {
        for (let i = 0; i < OCT.length; i++) {
            const x = spawns[s].x + OCT[i][0];
            const y = spawns[s].y + OCT[i][1];
            if (!blockedAt(blocked, x, y)) seeds.push({x, y});
        }
    }
    if (!seeds.length) return false;
    const ring = [];
    const hx = hub.x | 0;
    const hy = hub.y | 0;
    for (let dy = -SPAWN_LEAVE_CHEBY; dy <= SPAWN_LEAVE_CHEBY; dy++) {
        for (let dx = -SPAWN_LEAVE_CHEBY; dx <= SPAWN_LEAVE_CHEBY; dx++) {
            if (cheby(dx, dy, 0, 0) !== SPAWN_LEAVE_CHEBY) continue;
            const x = hx + dx;
            const y = hy + dy;
            if (blockedAt(blocked, x, y)) continue;
            ring.push({x, y, key: keyOf(x, y)});
        }
    }
    if (!ring.length) return false;
    const meta = floodMeta(seeds, blocked, [{id: 'egress', tiles: ring}]);
    return !!(meta.first && meta.first[0]);
}

/**
 * Paths that have to stay free of obstacle structures.
 * Sources, the mineral, and the controller are always required when they have
 * an open tile: a hub in a side pocket must not win just because the source
 * was already on the other side of the wall. Exits are required only when
 * open terrain from this hub could already reach them.
 * @returns {{ok: boolean, failed: string[], reserved: Set, groups: object[]}}
 */
function reservePaths(terrain, hub, obstacles, spec) {
    const empty = {ok: false, failed: ['no-hub'], reserved: new Set(), groups: []};
    if (!terrain || !hub) return empty;
    const index = terrainAccess(terrain, spec);
    if (index.deferred) {
        return {ok: false, failed: ['cpu-cut'], reserved: new Set(), groups: [], deferred: true};
    }
    const all = accessGroups(terrain, spec);
    // Open-terrain reachability is the cached component id. Only the obstacle
    // flood depends on this hub, and that result is cached by cachedAccess.
    const groups = [];
    for (let g = 0; g < all.length; g++) {
        const open = groupSharesComponent(index, hub, all[g]);
        if (all[g].id.indexOf('exit:') === 0 && !open) continue;
        groups.push(all[g]);
    }
    const blocked = blockedSet(terrain, obstacles, spec);
    const placed = floodMeta(coreSeeds(hub, blocked), blocked, groups);
    const failed = [];
    for (let g = 0; g < groups.length; g++) {
        if (!(placed.first && placed.first[g])) failed.push(groups[g].id);
    }
    const reserved = new Set();
    for (let g = 0; g < groups.length; g++) {
        const tile = placed.first && placed.first[g];
        if (!tile) continue;
        reserveChain(reserved, placed.parent, blocked, tile.key);
    }
    // A stamp that blocks one target used to throw away every reservation,
    // so towers and extensions were then built on the exit path (W3N5).
    if (failed.length) {
        const missed = [];
        for (let g = 0; g < groups.length; g++) {
            if (!(placed.first && placed.first[g])) missed.push(groups[g]);
        }
        const open = floodMeta(hubSeeds(hub), wallKeys(terrain, spec), missed);
        for (let g = 0; g < missed.length; g++) {
            const tile = open.first && open.first[g];
            if (!tile) continue;
            reserveChain(reserved, open.parent, wallKeys(terrain, spec), tile.key);
        }
    }
    return {ok: failed.length === 0, failed, reserved, groups};
}

/**
 * Reserve + egress for this hub and stamp. The terrain component map is
 * shared; the obstacle flood is stored on the terrain so a later extension
 * pass and any other candidate check do not walk the room again.
 */
function cachedAccess(terrain, hub, template, spec) {
    const empty = {ok: false, failed: ['no-hub'], reserved: new Set(), groups: []};
    if (!terrain || !hub) return empty;
    const bucket = planBucket(terrain, spec);
    // Bound the per-room cache so a long hub search cannot grow it forever.
    if (bucket.size > 512) bucket.clear();
    const key = planResultKey(hub, template, spec);
    const hit = bucket.get(key);
    if (hit) return hit;
    // Not cached: the next tick retries with a fresh budget.
    if (budgetTripped()) {
        noteDeferred();
        return {ok: false, failed: ['budget'], reserved: new Set(), groups: [], deferred: true};
    }
    if (hubSitsOnHarvest(hub, spec)) {
        const blocked = {ok: false, failed: ['harvest'], reserved: new Set(), groups: []};
        bucket.set(key, blocked);
        return blocked;
    }
    const t0 = cpuUsed();
    floodCutSeen = false;
    const obstacles = obstacleKeys(terrain, hub, template);
    const plan = reservePaths(terrain, hub, obstacles, spec);
    const egress = plan.ok && spawnsCanLeave(terrain, hub, template, obstacles, spec);
    const spent = cpuUsed() - t0;
    // A flood cut at a checkpoint is a partial walk: do not cache it, retry next tick.
    if (floodCutSeen || plan.deferred) {
        floodCutSeen = false;
        noteDeferred();
        return {ok: false, failed: ['cpu-cut'], reserved: new Set(), groups: [], deferred: true};
    }
    if (spent > ACCESS_CPU_LOG_MS && typeof Game !== 'undefined' && accessCpuLogTick !== Game.time) {
        accessCpuLogTick = Game.time;
        console.log('planAccess', 'hub=' + (hub.x | 0) + ',' + (hub.y | 0), 'cpu=' + spent.toFixed(2),
            'groups=' + (plan.groups ? plan.groups.length : 0), 'ok=' + !!egress);
    }
    const stored = {
        ok: !!(plan.ok && egress),
        failed: plan.ok && !egress ? ['spawn-egress'] : plan.failed,
        reserved: plan.reserved,
        groups: plan.groups,
    };
    bucket.set(key, stored);
    return stored;
}

function stampKeepsAccess(terrain, hub, template, spec) {
    const access = cachedAccess(terrain, hub, template, spec);
    // Deferred means the budget ran out before the walk started. Fail open so
    // the caller keeps its tiles instead of relocating on a partial verdict.
    if (access && access.deferred) return true;
    return !!(access && access.ok);
}

const KEY_PATH_SLACK = 12;

/**
 * After extras land, every empty-room destination (source harvest, mineral,
 * controller upgrade, exit) must stay reachable without walking through
 * structures, and the walk may grow by at most `slack` hops vs terrain-only.
 */
function walkSeeds(hub, blocked, spec) {
    const anchors = [{x: hub.x | 0, y: hub.y | 0}];
    const extra = (spec && spec.core) || [];
    for (let i = 0; i < extra.length; i++) {
        if (extra[i] && extra[i].x != null) anchors.push({x: extra[i].x | 0, y: extra[i].y | 0});
    }
    const seeds = [];
    const seen = new Set();
    const add = (x, y) => {
        if (blockedAt(blocked, x, y)) return;
        const k = keyOf(x, y);
        if (seen.has(k)) return;
        seen.add(k);
        seeds.push({x, y});
    };
    for (let a = 0; a < anchors.length; a++) {
        add(anchors[a].x, anchors[a].y);
        for (let i = 0; i < OCT.length; i++) {
            add(anchors[a].x + OCT[i][0], anchors[a].y + OCT[i][1]);
        }
    }
    return seeds.length ? seeds : coreSeeds(hub, blocked);
}

/** An unverified layout is never reported as keeping its paths open. */
function deferredKeyPaths(groups) {
    noteDeferred();
    return {ok: false, failed: [], groups, deferred: true,
        emptyPath: new Set(), harvestPath: new Set(), plannedPath: new Set()};
}

function keyPathsStayOpen(terrain, hub, obstacles, spec, slack) {
    const cap = slack != null ? slack : KEY_PATH_SLACK;
    const empty = {ok: false, failed: ['no-hub'], groups: []};
    if (!terrain || !hub) return empty;
    if (budgetTripped()) return deferredKeyPaths([]);
    const index = terrainAccess(terrain, spec);
    if (index.deferred) {
        floodCutSeen = false;
        return deferredKeyPaths([]);
    }
    const all = accessGroups(terrain, spec);
    const groups = [];
    for (let g = 0; g < all.length; g++) {
        const open = groupSharesComponent(index, hub, all[g]);
        if (all[g].id.indexOf('exit:') === 0 && !open) continue;
        if (!open && all[g].id.indexOf('exit:') !== 0) {
            // Source/mineral/controller on another component is not this hub's.
            continue;
        }
        groups.push(all[g]);
    }
    const walls = wallKeys(terrain, spec);
    floodCutSeen = false;
    // The empty-room flood depends only on hub, core anchors, and groups.
    // Repeated scoring of different extension sets reuses it.
    let emptyKey = null;
    if (spec) {
        emptyKey = (hub.x | 0) + ',' + (hub.y | 0) + '|';
        for (let g = 0; g < groups.length; g++) emptyKey += groups[g].id + ',';
        emptyKey += '|';
        const coreList = spec.core || [];
        for (let i = 0; i < coreList.length; i++) {
            if (coreList[i] && coreList[i].x != null) emptyKey += coreList[i].x + ',' + coreList[i].y + ';';
        }
    }
    const roomName = spec && spec.roomName;
    const memo = roomName && emptyKey !== null ? emptyFloodByRoom.get(roomName) : null;
    let emptyFlood = memo && memo.key === emptyKey ? memo.flood : null;
    if (!emptyFlood) {
        emptyFlood = floodMeta(walkSeeds(hub, walls, spec), walls, groups, true);
        if (!emptyFlood.cut && roomName && emptyKey !== null) {
            emptyFloodByRoom.set(roomName, {key: emptyKey, flood: emptyFlood});
        }
    }
    const blocked = blockedSet(terrain, obstacles, spec);
    const plannedFlood = floodMeta(walkSeeds(hub, blocked, spec), blocked, groups, true);
    if (emptyFlood.cut || plannedFlood.cut || floodCutSeen) {
        floodCutSeen = false;
        return deferredKeyPaths(groups);
    }
    const failed = [];
    const metrics = [];
    for (let g = 0; g < groups.length; g++) {
        const emptyHit = emptyFlood.first && emptyFlood.first[g];
        const plannedHit = plannedFlood.first && plannedFlood.first[g];
        const emptyDist = emptyHit ? emptyFlood.dist[emptyHit.key] : null;
        const plannedDist = plannedHit ? plannedFlood.dist[plannedHit.key] : null;
        metrics.push({id: groups[g].id, emptyDist, plannedDist});
        if (emptyDist == null) continue;
        if (plannedDist == null) {
            failed.push(groups[g].id);
            continue;
        }
        if (plannedDist > emptyDist + cap) failed.push(groups[g].id);
    }
    const emptyPath = new Set();
    const harvestPath = new Set();
    for (let g = 0; g < groups.length; g++) {
        const emptyHit = emptyFlood.first && emptyFlood.first[g];
        if (!emptyHit) continue;
        const harvest = groups[g].id.indexOf('exit:') !== 0;
        let k = emptyHit.key;
        let guard = 0;
        while (k && guard++ < 3000) {
            emptyPath.add(k);
            if (harvest) harvestPath.add(k);
            k = emptyFlood.parent[k];
        }
    }
    const plannedPath = new Set();
    for (let g = 0; g < groups.length; g++) {
        const hit = plannedFlood.first && plannedFlood.first[g];
        if (!hit) continue;
        let k = hit.key;
        let guard = 0;
        while (k && guard++ < 3000) {
            plannedPath.add(k);
            k = plannedFlood.parent[k];
        }
    }
    return {ok: failed.length === 0, failed, groups, metrics, slack: cap, emptyPath, harvestPath, plannedPath};
}

/**
 * Empty-room shortest walk from the hub to each exit side that open terrain
 * already reaches. Used to pave a storage-net road along the same key path
 * keyPathsStayOpen scores (inward tile, not a neighbor-room midpoint).
 * @returns {{id:string, side:string, goal:{x:number,y:number}|null, tiles:{x:number,y:number}[]}[]}
 */
function exitKeyPaths(terrain, hub, spec) {
    const out = [];
    if (!terrain || !hub) return out;
    // Out of CPU: return empty and flagged, so no caller caches it.
    const deferred = () => {
        noteDeferred();
        out.deferred = true;
        return out;
    };
    if (budgetTripped()) return deferred();
    let ck = null;
    if (spec && spec.roomName) {
        ck = spec.roomName + '#' + planResultKey(hub, null, spec) + '#'
            + ((spec.core || []).map(function (c) { return c.x + ',' + c.y; }).join(';'));
        const hit = exitPathCache.get(ck);
        if (hit) return hit;
    }
    const index = terrainAccess(terrain, spec);
    if (index.deferred) return deferred();
    const all = accessGroups(terrain, spec);
    const groups = [];
    for (let g = 0; g < all.length; g++) {
        if (all[g].id.indexOf('exit:') !== 0) continue;
        if (!groupSharesComponent(index, hub, all[g])) continue;
        groups.push(all[g]);
    }
    if (!groups.length) {
        // Memoize the empty result so a room with no exit groups does not
        // rebuild them every tick. The size cap below still applies.
        if (ck) {
            if (exitPathCache.size > 256) exitPathCache.clear();
            exitPathCache.set(ck, out);
        }
        return out;
    }
    // The flood is the expensive step. Re-check the budget after the group
    // setup and return uncached, so the next tick retries with a fresh budget.
    if (budgetTripped()) return deferred();
    const walls = wallKeys(terrain, spec);
    const flood = floodMeta(walkSeeds(hub, walls, spec), walls, groups, true);
    // Partial walk: return empty and do not cache, so the next tick retries.
    if (flood.cut) return deferred();
    const sideOf = (id) => {
        const d = +String(id).slice(5);
        if (d === 1) return 'N';
        if (d === 5) return 'S';
        if (d === 7) return 'W';
        if (d === 3) return 'E';
        return '?';
    };
    for (let g = 0; g < groups.length; g++) {
        const hit = flood.first && flood.first[g];
        if (!hit) continue;
        const tiles = [];
        let k = hit.key;
        let guard = 0;
        while (k && guard++ < 3000) {
            const comma = k.indexOf(',');
            tiles.push({x: +k.slice(0, comma), y: +k.slice(comma + 1)});
            k = flood.parent[k];
        }
        let goal = null;
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            if (t.x >= 1 && t.x <= 48 && t.y >= 1 && t.y <= 48) {
                goal = t;
                break;
            }
        }
        out.push({id: groups[g].id, side: sideOf(groups[g].id), goal, tiles});
    }
    if (ck) {
        if (exitPathCache.size > 256) exitPathCache.clear();
        exitPathCache.set(ck, out);
    }
    return out;
}

/** Drop memoized exit key paths for one room (hub moved or caches reset). */
function clearExitPathCache(roomName) {
    if (!roomName) return;
    const prefix = roomName + '#';
    exitPathCache.forEach(function (value, key) {
        if (key.indexOf(prefix) === 0) exitPathCache.delete(key);
    });
}

/**
 * Prefer `preferred` (the stamp), then `extras`, skipping reserved walk tiles.
 * Both lists may include swamp. Stops at `limit` (60).
 */
function takeTiles(preferred, extras, reserved, limit) {
    const out = [];
    const seen = new Set();
    const cap = limit || 60;
    const push = (t) => {
        if (!t || t.x == null || out.length >= cap) return;
        if (!inBounds(t.x, t.y)) return;
        const k = keyOf(t.x, t.y);
        if (seen.has(k) || (reserved && reserved.has(k))) return;
        seen.add(k);
        out.push({x: t.x, y: t.y});
    };
    const pref = preferred || [];
    for (let i = 0; i < pref.length; i++) push(pref[i]);
    const rest = extras || [];
    for (let i = 0; i < rest.length; i++) push(rest[i]);
    return out;
}

/**
 * Extra tower sites on any non-wall tile (plain or swamp) that is not already
 * blocked or reserved. Separation matches the seal picker (Chebyshev >= 2).
 * @returns {{x:number,y:number}[]} only the newly added tiles
 */
function towerFillTiles(terrain, options) {
    const opts = options || {};
    const blocked = opts.blocked;
    const reserved = opts.reserved;
    const taken = opts.taken || [];
    const want = opts.want || 6;
    const min = opts.min != null ? opts.min : 2;
    const max = opts.max != null ? opts.max : 47;
    const sep = opts.separation || TOWER_SEPARATION;
    const avoid = opts.avoid || [];
    const avoidRange = opts.avoidRange != null ? opts.avoidRange : 2;
    const chosen = [];
    for (let i = 0; i < taken.length; i++) {
        if (taken[i] && taken[i].x != null) chosen.push(taken[i]);
    }
    const out = [];
    if (!terrain || chosen.length >= want) return out;
    const consider = (x, y) => {
        if (chosen.length >= want) return;
        if (x < min || x > max || y < min || y > max) return;
        if (isTerrainWall(terrain, x, y)) return;
        const k = keyOf(x, y);
        if (blocked && blocked.has(k)) return;
        if (reserved) {
            for (let dy = -2; dy <= 2; dy++) {
                for (let dx = -2; dx <= 2; dx++) {
                    if (reserved.has(keyOf(x + dx, y + dy))) return;
                }
            }
        }
        for (let i = 0; i < avoid.length; i++) {
            if (cheby(x, y, avoid[i].x, avoid[i].y) < avoidRange) return;
        }
        for (let i = 0; i < chosen.length; i++) {
            if (cheby(x, y, chosen[i].x, chosen[i].y) < sep) return;
        }
        const exits = opts.exits;
        const exitClearance = opts.exitClearance || 0;
        if (exits && exitClearance) {
            for (let i = 0; i < exits.length; i++) {
                if (cheby(x, y, exits[i].x, exits[i].y) < exitClearance) return;
            }
        }
        const tile = {x, y};
        chosen.push(tile);
        out.push(tile);
    };
    // Near the hub first so the extra towers stay with the base. A raster
    // scan would park them in the corner of a swamp room.
    const center = opts.center;
    if (center && center.x != null) {
        const cx = center.x | 0;
        const cy = center.y | 0;
        // Stay next to the core. A tower in a far pocket ends up inside the
        // seal with no interior path once the ramparts are up.
        // Radius 6 still clears a 5-tile bunker disk (the swamp-tower case)
        // without parking a tower in the exit pocket.
        const maxR = opts.maxRadius != null ? opts.maxRadius : 6;
        for (let r = 0; r <= maxR && chosen.length < want; r++) {
            for (let dy = -r; dy <= r && chosen.length < want; dy++) {
                for (let dx = -r; dx <= r && chosen.length < want; dx++) {
                    if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                    consider(cx + dx, cy + dy);
                }
            }
        }
        return out;
    }
    for (let y = min; y <= max && chosen.length < want; y++) {
        for (let x = min; x <= max && chosen.length < want; x++) consider(x, y);
    }
    return out;
}

/**
 * Packed corridor / reserved-walk tiles (x + y*50). Used so tower hub
 * selection skips the same access paths #100 reserves for extensions.
 */
function unpackCorridorKey(packed) {
    const p = packed | 0;
    if (p < 0) return null;
    return keyOf(p % 50, (p / 50) | 0);
}

function reservedKeysFromPackedCorridors(packed) {
    const keys = new Set();
    if (!packed || !packed.length) return keys;
    for (let i = 0; i < packed.length; i++) {
        const k = unpackCorridorKey(packed[i]);
        if (k) keys.add(k);
    }
    return keys;
}

function isAccessReservedTile(reserved, x, y) {
    return !!(reserved && reserved.has(keyOf(x, y)));
}

/** Drop hubs that sit on reserved harvest / upgrade / exit walk tiles. */
function filterHubsOffReserved(hubs, reserved) {
    if (!hubs || !hubs.length) return [];
    if (!reserved || !reserved.size) return hubs.slice();
    const out = [];
    for (let i = 0; i < hubs.length; i++) {
        const h = hubs[i];
        if (!h || isAccessReservedTile(reserved, h.x, h.y)) continue;
        out.push(h);
    }
    return out;
}

module.exports = {
    UPGRADE_RANGE,
    keyOf,
    wallKeys,
    obstacleKeys,
    reservePaths,
    cachedAccess,
    stampKeepsAccess,
    keyPathsStayOpen,
    exitKeyPaths,
    clearExitPathCache,
    KEY_PATH_SLACK,
    hubSitsOnHarvest,
    coreSeeds,
    spawnsCanLeave,
    takeTiles,
    towerFillTiles,
    accessGroups,
    floodMeta,
    unpackCorridorKey,
    reservedKeysFromPackedCorridors,
    isAccessReservedTile,
    filterHubsOffReserved,
};
