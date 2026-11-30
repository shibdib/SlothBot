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
const CARD = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const SPAWN_LEAVE_CHEBY = 3;
const UPGRADE_RANGE = 3;
const TOWER_SEPARATION = 2;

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
    return structureType === 'road' || structureType === 'rampart' || structureType === 'container';
}

const terrainCache = new WeakMap();
const planCache = new WeakMap();

/**
 * One label of every walkable component. Reused for every hub candidate and
 * every later tick in this process: open-terrain reachability is "same
 * component", not a fresh flood.
 */
function terrainAccess(terrain) {
    if (!terrain) return {walls: new Set(), comp: null};
    const hit = terrainCache.get(terrain);
    if (hit) return hit;
    if (global._plannerStats) global._plannerStats.flood = (global._plannerStats.flood || 0) + 1;
    const comp = new Int16Array(2500);
    for (let i = 0; i < 2500; i++) comp[i] = -1;
    const walls = new Set();
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (isTerrainWall(terrain, x, y)) walls.add(keyOf(x, y));
        }
    }
    let nextId = 0;
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const idx = y * 50 + x;
            if (walls.has(keyOf(x, y))) continue;
            if (comp[idx] !== -1) continue;
            const id = nextId++;
            const q = [x, y];
            comp[idx] = id;
            let qi = 0;
            while (qi < q.length) {
                const cx = q[qi++];
                const cy = q[qi++];
                for (let d = 0; d < OCT.length; d++) {
                    const dx = OCT[d][0];
                    const dy = OCT[d][1];
                    if (!canStep(walls, cx, cy, dx, dy)) continue;
                    const nx = cx + dx;
                    const ny = cy + dy;
                    const ni = ny * 50 + nx;
                    if (comp[ni] !== -1) continue;
                    comp[ni] = id;
                    q.push(nx, ny);
                }
            }
        }
    }
    const built = {walls, comp};
    terrainCache.set(terrain, built);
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
    const walls = terrain ? terrainAccess(terrain).walls : new Set();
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
    const exits = spec && spec.exits ? Object.keys(spec.exits).join(',') : '';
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

/**
 * 8-connected flood. Seeds on blocked tiles are skipped.
 * When `groups` is set, stop once every group has been touched: the first
 * hit is the closest tile, and the rest of the room is not walked.
 * @returns {{dist: Object, parent: Object, first: Array|null}}
 */
function floodMeta(seeds, blocked, groups) {
    if (global._plannerStats) global._plannerStats.flood = (global._plannerStats.flood || 0) + 1;
    const dist = Object.create(null);
    const parent = Object.create(null);
    const goal = goalIndex(groups);
    const first = groups ? new Array(groups.length) : null;
    let left = groups ? groups.length : 0;
    const q = [];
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
    for (let i = 0; i < seeds.length; i++) {
        const s = seeds[i];
        if (!s || blockedAt(blocked, s.x, s.y)) continue;
        const k = keyOf(s.x, s.y);
        if (dist[k] != null) continue;
        dist[k] = 0;
        parent[k] = '';
        note(k, s.x, s.y);
        q.push(s.x, s.y);
    }
    let qi = 0;
    while (qi < q.length && left > 0) {
        const x = q[qi++];
        const y = q[qi++];
        const k = keyOf(x, y);
        const d = dist[k];
        for (let i = 0; i < OCT.length; i++) {
            const dx = OCT[i][0];
            const dy = OCT[i][1];
            if (!canStep(blocked, x, y, dx, dy)) continue;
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
            const x = q[qi++];
            const y = q[qi++];
            const d = dist[keyOf(x, y)];
            for (let i = 0; i < OCT.length; i++) {
                const dx = OCT[i][0];
                const dy = OCT[i][1];
                if (!canStep(blocked, x, y, dx, dy)) continue;
                const nx = x + dx;
                const ny = y + dy;
                const nk = keyOf(nx, ny);
                if (dist[nk] != null) continue;
                dist[nk] = d + 1;
                parent[nk] = kWait(parent, x, y);
                q.push(nx, ny);
            }
        }
    }
    return {dist, parent, first};
}

function kWait(parent, x, y) {
    return keyOf(x, y);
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
function accessGroups(terrain, spec) {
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
                // Cardinal step: keep one perpendicular tile so the road can
                // be two wide. A single-tile road is a choke.
                const perps = dx ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]];
                for (let p = 0; p < perps.length; p++) {
                    const sx = x + perps[p][0];
                    const sy = y + perps[p][1];
                    const side = keyOf(sx, sy);
                    if (!inBounds(sx, sy) || blocked.has(side)) continue;
                    reserved.add(side);
                    break;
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
    const index = terrainAccess(terrain);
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
 * True when this hub's obstacle footprint keeps every previously reachable
 * source, mineral, upgrade spot, and exit, and spawns can still walk out.
 */
/**
 * Reserve + egress for this hub and stamp. The terrain component map is
 * shared; the obstacle flood is stored on the terrain so a later extension
 * pass and any other candidate check do not walk the room again.
 */
function cachedAccess(terrain, hub, template, spec) {
    const empty = {ok: false, failed: ['no-hub'], reserved: new Set(), groups: []};
    if (!terrain || !hub) return empty;
    let bucket = planCache.get(terrain);
    if (!bucket) {
        bucket = new Map();
        planCache.set(terrain, bucket);
    }
    const key = planResultKey(hub, template, spec);
    const hit = bucket.get(key);
    if (hit) return hit;
    if (hubSitsOnHarvest(hub, spec)) {
        const blocked = {ok: false, failed: ['harvest'], reserved: new Set(), groups: []};
        bucket.set(key, blocked);
        return blocked;
    }
    const obstacles = obstacleKeys(terrain, hub, template);
    const plan = reservePaths(terrain, hub, obstacles, spec);
    const egress = plan.ok && spawnsCanLeave(terrain, hub, template, obstacles, spec);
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
    return cachedAccess(terrain, hub, template, spec).ok;
}

/**
 * Obstacle tiles of a stamp as plannedTiles for accessGuard.
 * Roads / ramparts / containers are omitted — they stay walkable.
 */
function stampPlannedTiles(hub, template) {
    const tiles = [];
    if (!hub || !template) return tiles;
    const hx = hub.x | 0;
    const hy = hub.y | 0;
    for (let e = 0; e < template.length; e++) {
        const entry = template[e];
        if (!entry || isPassableStructure(entry.structureType)) continue;
        const pos = entry.pos || [];
        for (let i = 0; i < pos.length; i++) {
            tiles.push({
                x: hx + pos[i].x,
                y: hy + pos[i].y,
                structureType: entry.structureType,
            });
        }
    }
    return tiles;
}

const ACCESS_GUARD_CACHE = Object.create(null);

const KEY_STRUCTURE_TYPES = {
    spawn: 1,
    storage: 1,
    terminal: 1,
    tower: 1,
    lab: 1,
    factory: 1,
    link: 1,
    nuker: 1,
    powerSpawn: 1,
    observer: 1,
};

function posOf(obj) {
    if (!obj) return null;
    if (obj.x != null && obj.y != null) return obj;
    if (obj.pos && obj.pos.x != null) return obj.pos;
    return null;
}

function specFromRoom(room) {
    const sources = [];
    const list = (room && room.sources) || [];
    for (let i = 0; i < list.length; i++) {
        const p = posOf(list[i]);
        if (p) sources.push({x: p.x | 0, y: p.y | 0});
    }
    const minerals = [];
    const mins = [];
    if (room && room.mineral) mins.push(room.mineral);
    if (room && room.thorium) mins.push(room.thorium);
    for (let i = 0; i < mins.length; i++) {
        const p = posOf(mins[i]);
        if (p) minerals.push({x: p.x | 0, y: p.y | 0});
    }
    const ctrl = room && room.controller && posOf(room.controller);
    return {
        sources,
        minerals,
        controller: ctrl ? {x: ctrl.x | 0, y: ctrl.y | 0} : null,
        exits: {},
    };
}

function normalizePlanned(plannedTiles) {
    const out = [];
    if (!plannedTiles) return out;
    if (typeof plannedTiles.forEach === 'function' && plannedTiles.length == null) {
        plannedTiles.forEach(function (k) {
            if (typeof k === 'string') {
                const comma = k.indexOf(',');
                out.push({x: +k.slice(0, comma), y: +k.slice(comma + 1), structureType: 'extension'});
            } else if (k && k.x != null) {
                out.push({
                    x: k.x | 0,
                    y: k.y | 0,
                    structureType: k.structureType || k.type || 'extension',
                });
            }
        });
        return out;
    }
    const list = plannedTiles;
    for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t == null) continue;
        if (typeof t === 'number') {
            out.push({x: t % 50, y: (t / 50) | 0, structureType: 'extension'});
            continue;
        }
        if (t.x == null) continue;
        out.push({
            x: t.x | 0,
            y: t.y | 0,
            structureType: t.structureType || t.type || 'extension',
        });
    }
    return out;
}

function pushObstacleKey(keys, terrain, x, y, structureType) {
    if (!inBounds(x, y)) return;
    if (isPassableStructure(structureType)) return;
    if (structureType === 'extractor') return;
    if (isTerrainWall(terrain, x, y) && structureType !== STRUCTURE_ROAD) return;
    keys.add(keyOf(x, y));
}

function eachRoomStructure(room, fn) {
    if (!room) return;
    const seen = new Set();
    const visit = (s) => {
        if (!s) return;
        const p = posOf(s);
        if (!p) return;
        const k = keyOf(p.x, p.y) + ':' + (s.structureType || s.type || '');
        if (seen.has(k)) return;
        seen.add(k);
        fn(s, p);
    };
    const lists = [];
    if (room.structures) lists.push(room.structures);
    else if (typeof room.find === 'function') {
        try {
            lists.push(room.find(FIND_STRUCTURES));
        } catch (e) { /* optional */
        }
    }
    if (room.constructionSites) lists.push(room.constructionSites);
    else if (typeof room.find === 'function') {
        try {
            lists.push(room.find(FIND_MY_CONSTRUCTION_SITES) || room.find(FIND_CONSTRUCTION_SITES));
        } catch (e) { /* optional */
        }
    }
    const typed = [
        room.spawns, room.extensions, room.towers, room.links, room.labs,
        room.constructedWalls, room.walls,
    ];
    if (room.storage) typed.push([room.storage]);
    if (room.terminal) typed.push([room.terminal]);
    if (room.factory) typed.push([room.factory]);
    if (room.nuker) typed.push([room.nuker]);
    if (room.powerSpawn) typed.push([room.powerSpawn]);
    if (room.observer) typed.push([room.observer]);
    for (let i = 0; i < lists.length; i++) {
        const list = lists[i];
        if (!list) continue;
        for (let j = 0; j < list.length; j++) visit(list[j]);
    }
    for (let i = 0; i < typed.length; i++) {
        const list = typed[i];
        if (!list) continue;
        for (let j = 0; j < list.length; j++) visit(list[j]);
    }
}

const LIVE_SCAN_CACHE = Object.create(null);

function liveAccessScan(room, terrain) {
    const tick = typeof Game !== 'undefined' ? Game.time : -1;
    const cacheKey = (room && room.name) || '_';
    const hit = LIVE_SCAN_CACHE[cacheKey];
    if (hit && hit.tick === tick) return hit.scan;
    if (typeof Game !== 'undefined' && room._accessLiveTick === Game.time && room._accessLiveScan) {
        return room._accessLiveScan;
    }
    const keys = new Set();
    const roads = new Set();
    const keyTiles = [];
    eachRoomStructure(room, function (s, p) {
        const type = s.structureType || s.type;
        if (type === 'road' || (s.type === 'constructionSite' && s.structureType === 'road')) {
            roads.add(keyOf(p.x, p.y));
            return;
        }
        pushObstacleKey(keys, terrain, p.x, p.y, type);
        if (KEY_STRUCTURE_TYPES[type]) {
            keyTiles.push({x: p.x | 0, y: p.y | 0, structureType: type});
        }
    });
    const scan = {keys, roads, keyTiles};
    LIVE_SCAN_CACHE[cacheKey] = {tick, scan};
    if (typeof Game !== 'undefined') {
        room._accessLiveTick = Game.time;
        room._accessLiveScan = scan;
    }
    return scan;
}

function plannedObstacleKeys(terrain, plannedTiles) {
    const keys = new Set();
    const roads = new Set();
    const tiles = normalizePlanned(plannedTiles);
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (t.structureType === 'road') {
            roads.add(keyOf(t.x, t.y));
            continue;
        }
        pushObstacleKey(keys, terrain, t.x, t.y, t.structureType);
    }
    return {keys, roads, tiles};
}

function extraNewKeys(current, previous) {
    const out = [];
    if (!current) return out;
    const it = current.values();
    let step = it.next();
    while (!step.done) {
        const k = step.value;
        if (!previous || !previous.has(k)) out.push(k);
        step = it.next();
    }
    return out;
}

function newKeysHitReserved(current, previous, reserved) {
    if (!reserved || !reserved.size) return false;
    const extra = extraNewKeys(current, previous);
    for (let i = 0; i < extra.length; i++) {
        if (reserved.has(extra[i])) return true;
    }
    return false;
}

function extraAddsKeyGoal(liveTiles, extraTiles) {
    const seen = new Set();
    const live = liveTiles || [];
    for (let i = 0; i < live.length; i++) {
        seen.add(keyOf(live[i].x, live[i].y));
    }
    const tiles = extraTiles || [];
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (!t || !KEY_STRUCTURE_TYPES[t.structureType]) continue;
        if (seen.has(keyOf(t.x, t.y))) continue;
        // Growing a lab cluster: the first lab already proved the pocket
        // is open. Re-flooding every mate boxed the rest of the 10.
        if (t.structureType === 'lab') {
            let nextToLab = false;
            for (let j = 0; j < live.length; j++) {
                if (live[j].structureType !== 'lab') continue;
                if (cheby(live[j].x, live[j].y, t.x, t.y) === 1) {
                    nextToLab = true;
                    break;
                }
            }
            if (nextToLab) continue;
        }
        return true;
    }
    return false;
}

/**
 * True when extra occupies the last owner-walkable stand next to a live
 * key structure. Cheap reject: no flood. Catches a later extension/link
 * boxing a tower or lab that the harvest reserved set does not cover.
 */
function extraIsFiller(extra) {
    const tiles = (extra && extra.tiles) || [];
    for (let i = 0; i < tiles.length; i++) {
        const st = tiles[i] && tiles[i].structureType;
        if (st === 'extension' || st === 'observer' || st === 'nuker'
            || st === 'powerSpawn' || st === 'factory') {
            return true;
        }
    }
    return false;
}

/**
 * True when a filler sits on the harvest strip and leaves a reserved
 * neighbor with ≤2 open walks — shrinking a 2-wide corridor to a unique
 * tile. Dead-end side branches (the other reserved tile still has ≥3
 * neighbors) stay buildable.
 */
function shrinkBlocked(blocked, terrain, obstacles, extraKeys, x, y, roads) {
    if (blocked) return blockedAt(blocked, x, y) && !(extraKeys && extraKeys.has(keyOf(x, y)));
    if (!inBounds(x, y)) return true;
    const k = keyOf(x, y);
    if (extraKeys && extraKeys.has(k)) return false;
    if (roads && roads.has(k)) return false;
    if (obstacles && obstacles.has(k)) return true;
    return !!(terrain && isTerrainWall(terrain, x, y));
}

function extraShrinksHarvest(blocked, extra, cache, terrain, obstacles) {
    if (!cache || !extraIsFiller(extra) || !extra.keys || !extra.keys.size) return false;
    const reserved = cache.reserved;
    const wide = cache.wide;
    if ((!reserved || !reserved.size) && (!wide || !wide.size)) return false;
    const onStrip = (k) => (reserved && reserved.has(k)) || (wide && wide.has(k));
    const it = extra.keys.values();
    let step = it.next();
    while (!step.done) {
        const k = step.value;
        if (!onStrip(k)) {
            step = it.next();
            continue;
        }
        const comma = k.indexOf(',');
        const x = +k.slice(0, comma);
        const y = +k.slice(comma + 1);
        let extraOpen = 0;
        const roads = cache.roads;
        for (let e = 0; e < CARD.length; e++) {
            const ox = x + CARD[e][0];
            const oy = y + CARD[e][1];
            if (shrinkBlocked(blocked, terrain, obstacles, extra.keys, ox, oy, roads)) continue;
            extraOpen++;
        }
        // A dead-end spur (≤2 cardinal walks) is not the second harvest lane.
        if (extraOpen <= 2) {
            step = it.next();
            continue;
        }
        for (let d = 0; d < CARD.length; d++) {
            const nx = x + CARD[d][0];
            const ny = y + CARD[d][1];
            if (!onStrip(keyOf(nx, ny))) continue;
            if (shrinkBlocked(blocked, terrain, obstacles, extra.keys, nx, ny, roads)
                && !extra.keys.has(keyOf(nx, ny))) continue;
            let before = 0;
            let after = 0;
            for (let e = 0; e < CARD.length; e++) {
                const ox = nx + CARD[e][0];
                const oy = ny + CARD[e][1];
                const ok = keyOf(ox, oy);
                const isExtra = extra.keys.has(ok);
                if (!isExtra && shrinkBlocked(blocked, terrain, obstacles, extra.keys, ox, oy, roads)) continue;
                before++;
                if (!isExtra) after++;
            }
            // Dead-end spurs already have <3 walks. Only refuse shrinking
            // a still-wide corridor tile down to a unique path.
            if (before >= 3 && after <= 2) return true;
        }
        step = it.next();
    }
    return false;
}

function extraTakesHarvestStand(terrain, spec, extra) {
    if (!extra || !extra.keys || !extra.keys.size) return false;
    const groups = accessGroups(terrain, spec);
    for (let g = 0; g < groups.length; g++) {
        const id = groups[g].id || '';
        if (id.indexOf('exit:') === 0) continue;
        const tiles = groups[g].tiles || [];
        let remain = 0;
        let took = false;
        for (let t = 0; t < tiles.length; t++) {
            if (extra.keys.has(tiles[t].key)) {
                took = true;
                continue;
            }
            remain++;
        }
        if (took && remain === 0) return true;
    }
    return false;
}

function extraOnControllerAdj(spec, extra) {
    if (!spec || !spec.controller || !extraIsFiller(extra) || !extra.keys.size) return false;
    const cx = spec.controller.x;
    const cy = spec.controller.y;
    const it = extra.keys.values();
    let step = it.next();
    while (!step.done) {
        const comma = step.value.indexOf(',');
        const x = +step.value.slice(0, comma);
        const y = +step.value.slice(comma + 1);
        if (cheby(x, y, cx, cy) === 1) return true;
        step = it.next();
    }
    return false;
}

function extraTakesLastStand(terrain, live, extra) {
    if (!extra || !extra.keys || !extra.keys.size) return false;
    // Stamp keys (lab/link/tower) sit next to each other on purpose.
    // Only leftover fillers (extensions and RCL8 specials) box a stand.
    if (!extraIsFiller(extra)) return false;
    const tiles = (live && live.keyTiles) || [];
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        let remain = 0;
        let took = false;
        for (let d = 0; d < OCT.length; d++) {
            const nx = t.x + OCT[d][0];
            const ny = t.y + OCT[d][1];
            if (!inBounds(nx, ny)) continue;
            if (isTerrainWall(terrain, nx, ny)) continue;
            const k = keyOf(nx, ny);
            if (live.keys && live.keys.has(k) && !(live.roads && live.roads.has(k))) continue;
            if (extra.keys.has(k)) {
                took = true;
                continue;
            }
            remain++;
        }
        if (took && remain === 0) return true;
    }
    return false;
}

function rememberFailed(cache, keys) {
    if (!cache || !keys || !keys.length) return;
    if (!cache.failed) cache.failed = new Set();
    for (let i = 0; i < keys.length; i++) cache.failed.add(keys[i]);
}

function extraAlreadyFailed(cache, extra, keyCount) {
    if (!cache || !cache.failed || !extra.length) return false;
    if (keyCount != null && cache.keyCount !== keyCount) return false;
    for (let i = 0; i < extra.length; i++) {
        if (!cache.failed.has(extra[i])) return false;
    }
    return extra.length > 0;
}

/**
 * In a canyon the shortest walk is already 1–2 tiles wide. Reserve the
 * remaining open neighbors so a later link or extension cannot turn it
 * into a unique choke. Open-field tiles (many neighbors) stay free for
 * the 60-extension fill.
 */
function inflateNarrowReserved(reserved, blocked) {
    if (!reserved || !reserved.size) return;
    const extra = [];
    reserved.forEach(function (k) {
        const comma = k.indexOf(',');
        const x = +k.slice(0, comma);
        const y = +k.slice(comma + 1);
        const neigh = [];
        for (let i = 0; i < OCT.length; i++) {
            const nx = x + OCT[i][0];
            const ny = y + OCT[i][1];
            if (blockedAt(blocked, nx, ny)) continue;
            neigh.push(keyOf(nx, ny));
        }
        if (neigh.length > 4) return;
        for (let i = 0; i < neigh.length; i++) extra.push(neigh[i]);
    });
    for (let i = 0; i < extra.length; i++) reserved.add(extra[i]);
}

function guardOrigin(room, plannedTiles) {
    const tiles = normalizePlanned(plannedTiles);
    for (let i = 0; i < tiles.length; i++) {
        if (tiles[i].structureType === 'storage') {
            return {x: tiles[i].x, y: tiles[i].y};
        }
    }
    const storage = room && room.storage && posOf(room.storage);
    if (storage) return {x: storage.x | 0, y: storage.y | 0};
    const hub = (room && room.hub)
        || (room && room.memory && room.memory.plan && room.memory.plan.anchors && room.memory.plan.anchors.hub)
        || (room && room.memory && room.memory.bunkerHub);
    if (hub && hub.x != null) return {x: hub.x | 0, y: hub.y | 0};
    for (let i = 0; i < tiles.length; i++) {
        if (tiles[i].structureType === 'spawn') {
            return {x: tiles[i].x, y: tiles[i].y};
        }
    }
    const spawn = room && room.spawns && room.spawns[0] && posOf(room.spawns[0]);
    if (spawn) return {x: spawn.x | 0, y: spawn.y | 0};
    return null;
}

function structureGoalTiles(terrain, x, y) {
    const tiles = adjacentOpen(terrain, x, y);
    if (tiles.length) return tiles;
    return [{x, y, key: keyOf(x, y)}];
}

function keyStructureGroups(terrain, liveTiles, plannedTiles) {
    const groups = [];
    const seen = new Set();
    const add = (x, y, id) => {
        const k = keyOf(x, y);
        if (seen.has(k)) return;
        seen.add(k);
        const tiles = structureGoalTiles(terrain, x, y);
        if (!tiles.length) return;
        groups.push({id: id || ('key:' + k), tiles});
    };
    const live = liveTiles || [];
    for (let i = 0; i < live.length; i++) {
        const t = live[i];
        add(t.x, t.y, (t.structureType || 'key') + ':' + keyOf(t.x, t.y));
    }
    const tiles = normalizePlanned(plannedTiles);
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (!KEY_STRUCTURE_TYPES[t.structureType]) continue;
        add(t.x, t.y, t.structureType + ':' + keyOf(t.x, t.y));
    }
    return groups;
}

/**
 * Shared access check used by hub scoring and every later placer.
 *
 * True when plannedTiles, together with live obstacle structures and walls
 * (the seal), still leave an owner-walkable path from storage (or the hub)
 * to every source harvest tile, the controller, and the mineral — and every
 * key structure (spawn/storage/terminal/tower/lab/link/factory/nuker/
 * powerSpawn/observer) stays reachable. Roads, ramparts, and containers
 * are walkable. Exits are not required: that is the seal/remote check.
 *
 * @param {Room} room
 * @param {Array|{forEach:Function}|null} plannedTiles
 * @returns {boolean}
 */
function accessGuard(room, plannedTiles) {
    if (!room) return false;
    let terrain = null;
    try {
        terrain = room.getTerrain ? room.getTerrain() : Game.map.getRoomTerrain(room.name);
    } catch (e) {
        terrain = null;
    }
    if (!terrain) return true;

    const spec = specFromRoom(room);
    const live = liveAccessScan(room, terrain);
    let combined = plannedTiles;
    if (typeof Game !== 'undefined'
        && room._accessPlacedTick === Game.time
        && room._accessPlaced
        && room._accessPlaced.length) {
        combined = normalizePlanned(plannedTiles).concat(room._accessPlaced);
    }
    const extra = plannedObstacleKeys(terrain, combined);
    const obstacles = new Set(live.keys);
    extra.keys.forEach(function (k) { obstacles.add(k); });

    const origin = guardOrigin(room, extra.tiles);
    if (!origin) return true;

    const cacheKey = room.name || '_';
    let cache = ACCESS_GUARD_CACHE[cacheKey];
    if (cache && (cache.origin.x !== origin.x || cache.origin.y !== origin.y)) {
        cache = null;
        delete ACCESS_GUARD_CACHE[cacheKey];
    }
    const extraNew = extraNewKeys(extra.keys, cache && cache.obstacles);
    const addsKey = extraAddsKeyGoal(live.keyTiles, extra.tiles);
    if (!extra.keys.size) {
        for (let i = 0; i < extra.tiles.length; i++) {
            const t = extra.tiles[i];
            if (!t || !KEY_STRUCTURE_TYPES[t.structureType]) continue;
            if (adjacentOpen(terrain, t.x, t.y).length) continue;
            if (cache) rememberFailed(cache, extraNew);
            return false;
        }
    }

    const keyCount = (live.keyTiles && live.keyTiles.length) || 0;
    if (cache && extraAlreadyFailed(cache, extraNew, keyCount)) return false;
    if (extraTakesLastStand(terrain, live, extra)) {
        if (cache) rememberFailed(cache, extraNew);
        return false;
    }
    if (extraOnControllerAdj(spec, extra)) {
        if (cache) rememberFailed(cache, extraNew);
        return false;
    }
    if (extraTakesHarvestStand(terrain, spec, extra)) {
        if (cache) rememberFailed(cache, extraNew);
        return false;
    }
    // Harvest reserved is only the source/controller/mineral walk, not every
    // tower path. A filler on that strip is decided from the cached 2-wide
    // set (no room flood). Re-flood only when a new key structure lands or
    // the cache is cold. Trunk 2-wide keys join the same reserved set.
    if (cache) mergeTrunkReserved(room, cache.reserved, cache.wide);
    if (cache && extraIsFiller(extra)
        && extraShrinksHarvest(null, extra, cache, terrain, cache.obstacles)) {
        rememberFailed(cache, extraNew);
        return false;
    }
    if (cache && !addsKey) {
        extra.keys.forEach(function (k) { cache.obstacles.add(k); });
        live.keys.forEach(function (k) { cache.obstacles.add(k); });
        return true;
    }

    const blocked = blockedSet(terrain, obstacles, spec);
    live.roads.forEach(function (k) { blocked.delete(k); });
    extra.roads.forEach(function (k) { blocked.delete(k); });

    const harvest = accessGroups(terrain, spec);
    const groups = [];
    for (let g = 0; g < harvest.length; g++) groups.push(harvest[g]);
    const harvestN = groups.length;
    const keys = keyStructureGroups(terrain, live.keyTiles, extra.tiles);
    for (let g = 0; g < keys.length; g++) groups.push(keys[g]);
    if (!groups.length) return true;

    const seeds = coreSeeds(origin, blocked);
    if (!seeds.length) {
        if (cache) rememberFailed(cache, extraNew);
        return false;
    }
    const placed = floodMeta(seeds, blocked, groups);
    let harvestCut = false;
    let keyCut = false;
    for (let g = 0; g < groups.length; g++) {
        if (placed.first && placed.first[g]) continue;
        if (g < harvestN) {
            harvestCut = true;
            continue;
        }
        keyCut = true;
    }
    const reserved = new Set();
    const reached = new Set();
    for (let g = 0; g < harvestN; g++) {
        const tile = placed.first && placed.first[g];
        if (!tile) continue;
        reached.add(groups[g].id);
        reserveChain(reserved, placed.parent, blocked, tile.key);
    }
    if (harvestCut) {
        // Stamp already pinched a harvest group. Reserve the open-terrain
        // walk so later layers skip that door instead of filling it.
        const missed = [];
        for (let g = 0; g < harvestN; g++) {
            if (placed.first && placed.first[g]) continue;
            missed.push(groups[g]);
        }
        if (missed.length) {
            const openBlocked = blockedSet(terrain, live.keys, spec);
            live.roads.forEach(function (k) { openBlocked.delete(k); });
            extra.roads.forEach(function (k) { openBlocked.delete(k); });
            const open = floodMeta(coreSeeds(origin, openBlocked), openBlocked, missed);
            for (let g = 0; g < missed.length; g++) {
                const tile = open.first && open.first[g];
                if (!tile) continue;
                reserveChain(reserved, open.parent, openBlocked, tile.key);
            }
        }
    }
    const wide = new Set(reserved);
    inflateNarrowReserved(wide, blocked);
    mergeTrunkReserved(room, reserved, wide);
    if (!harvestCut && !keyCut && extraShrinksHarvest(blocked, extra, cache, terrain, obstacles)) {
        if (cache) rememberFailed(cache, extraNew);
        return false;
    }
    const roads = new Set(live.roads);
    extra.roads.forEach(function (k) { roads.add(k); });
    ACCESS_GUARD_CACHE[cacheKey] = {
        origin: {x: origin.x, y: origin.y},
        obstacles: harvestCut || keyCut ? new Set(live.keys) : obstacles,
        reserved: reserved,
        wide: wide,
        roads: roads,
        reached: reached,
        ok: !harvestCut && !keyCut,
        failed: (cache && cache.keyCount === keyCount && cache.failed) || new Set(),
        keyCount: keyCount,
    };
    if (harvestCut || keyCut) {
        rememberFailed(ACCESS_GUARD_CACHE[cacheKey], extraNew);
        return false;
    }
    return true;
}

function hasWalkableHarvest(terrain, live, x, y) {
    for (let i = 0; i < OCT.length; i++) {
        const nx = x + OCT[i][0];
        const ny = y + OCT[i][1];
        if (!inBounds(nx, ny)) continue;
        const k = keyOf(nx, ny);
        if (live && live.roads && live.roads.has(k)) return true;
        if (!isTerrainWall(terrain, nx, ny)) return true;
    }
    return false;
}

function isExitEdgeTile(x, y) {
    return x === 0 || x === 49 || y === 0 || y === 49;
}

/**
 * Wall tiles that must be paved so a source or mineral with no plains
 * harvest ring still has an owner-walkable stand. PathFinder's owned net
 * will not walk terrain walls (cost 255), so this is a short stub from
 * open ground to the harvest tile.
 */
function harvestWallRoads(room) {
    if (!room) return [];
    let terrain = null;
    try {
        terrain = room.getTerrain ? room.getTerrain() : Game.map.getRoomTerrain(room.name);
    } catch (e) {
        terrain = null;
    }
    if (!terrain) return [];
    const live = liveAccessScan(room, terrain);
    const resources = [];
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const p = posOf(sources[i]);
        if (p) resources.push(p);
    }
    const mins = [];
    if (room.mineral) mins.push(room.mineral);
    if (room.thorium) mins.push(room.thorium);
    for (let i = 0; i < mins.length; i++) {
        const p = posOf(mins[i]);
        if (p) resources.push(p);
    }
    const out = [];
    const seen = new Set();
    for (let r = 0; r < resources.length; r++) {
        const t = resources[r];
        if (hasWalkableHarvest(terrain, live, t.x, t.y)) continue;
        const walls = wallStubToHarvest(terrain, live, t);
        for (let i = 0; i < walls.length; i++) {
            const k = keyOf(walls[i].x, walls[i].y);
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(walls[i]);
        }
    }
    return out;
}

function wallStubToHarvest(terrain, live, target) {
    const tx = target.x | 0;
    const ty = target.y | 0;
    const harvest = Object.create(null);
    for (let i = 0; i < OCT.length; i++) {
        const x = tx + OCT[i][0];
        const y = ty + OCT[i][1];
        if (!inBounds(x, y) || isExitEdgeTile(x, y)) continue;
        harvest[keyOf(x, y)] = 1;
    }
    const dist = Object.create(null);
    const parent = Object.create(null);
    const q = [];
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (x === tx && y === ty) continue;
            if (isExitEdgeTile(x, y)) continue;
            const k = keyOf(x, y);
            if (live && live.keys && live.keys.has(k) && !(live.roads && live.roads.has(k))) continue;
            if (live && live.roads && live.roads.has(k)) {
                dist[k] = 0;
                parent[k] = '';
                q.push(x, y);
                continue;
            }
            if (!isTerrainWall(terrain, x, y)) {
                dist[k] = 0;
                parent[k] = '';
                q.push(x, y);
            }
        }
    }
    let hit = null;
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        const k = keyOf(x, y);
        if (harvest[k]) {
            hit = k;
            break;
        }
        for (let i = 0; i < OCT.length; i++) {
            const nx = x + OCT[i][0];
            const ny = y + OCT[i][1];
            if (!inBounds(nx, ny) || isExitEdgeTile(nx, ny)) continue;
            if (nx === tx && ny === ty) continue;
            const nk = keyOf(nx, ny);
            if (dist[nk] != null) continue;
            if (live && live.keys && live.keys.has(nk) && !(live.roads && live.roads.has(nk))) continue;
            dist[nk] = dist[k] + 1;
            parent[nk] = k;
            q.push(nx, ny);
        }
    }
    if (!hit) return [];
    const walls = [];
    let k = hit;
    let guard = 0;
    while (k && guard++ < 3000) {
        const comma = k.indexOf(',');
        const x = +k.slice(0, comma);
        const y = +k.slice(comma + 1);
        if (isTerrainWall(terrain, x, y) && !(live && live.roads && live.roads.has(k))) {
            walls.push({x, y});
        }
        k = parent[k];
    }
    return walls;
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

function trunkKeyToComma(k) {
    if (!k || k.indexOf(',') >= 0) return k;
    const i = k.indexOf('x');
    if (i < 1) return k;
    return k.slice(0, i) + ',' + k.slice(i + 1);
}

function mergeTrunkReserved(room, reserved, wide) {
    if (!room || !reserved) return;
    try {
        const trunk = require('planGeomRoads').getTrunkRoadTiles(room);
        if (!trunk || !trunk.size) return;
        trunk.forEach(function (k) {
            const nk = trunkKeyToComma(k);
            reserved.add(nk);
            if (wide) wide.add(nk);
        });
    } catch (e) { /* trunk optional until the road layer exists */ }
}

/**
 * Harvest walk + canyon halo + the 2-wide haul trunk from planGeomRoads.
 * Lab pack search and fill-link ranking treat these as a hard skip.
 */
function harvestReservedKeys(room) {
    const out = new Set();
    if (!room) return out;
    const cache = ACCESS_GUARD_CACHE[room.name || '_'];
    if (cache) {
        if (cache.reserved) cache.reserved.forEach(function (k) { out.add(k); });
        if (cache.wide) cache.wide.forEach(function (k) { out.add(k); });
    }
    try {
        const trunk = require('planGeomRoads').getTrunkRoadTiles(room);
        if (trunk) {
            trunk.forEach(function (k) { out.add(trunkKeyToComma(k)); });
        }
    } catch (e) { /* optional */ }
    return out;
}

function trunkHasTile(room, x, y) {
    try {
        const trunk = require('planGeomRoads').getTrunkRoadTiles(room);
        if (!trunk || !trunk.size) return false;
        if (trunk.has(keyOf(x, y))) return true;
        return trunk.has(x + 'x' + y);
    } catch (e) {
        return false;
    }
}

/**
 * True when (x,y) sits on the harvest walk, its narrow-canyon halo, or
 * the 2-wide hub-to-harvest trunk.
 */
function isHarvestWidthTile(room, x, y) {
    if (!room) return false;
    const k = keyOf(x, y);
    const cache = ACCESS_GUARD_CACHE[room.name || '_'];
    if (cache) {
        if (cache.reserved && cache.reserved.has(k)) return true;
        if (cache.wide && cache.wide.has(k)) return true;
    }
    return trunkHasTile(room, x, y);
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
    stampPlannedTiles,
    accessGuard,
    harvestWallRoads,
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
    isHarvestWidthTile,
    harvestReservedKeys,
    filterHubsOffReserved,
};
