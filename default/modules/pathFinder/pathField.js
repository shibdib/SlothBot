/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Distance-map (flow-field) movement for remote haulers (PATH_FIELDS_RH) and
 * owned-room economy (PATH_FIELDS_ECON). Never calls PathFinder. A missed
 * field falls back to today's movement this tick.
 */

const profiler = require('tools.profiler');
const {notePath, PATH_TICKS} = require('pathState');
const {roomObstacleVersion} = require('pathPathCache');
const {getWalkableExits, exitDirToNeighbor} = require('pathRoute');
const {isParkedWorkTile, isImmobileBlocker} = require('pathUtils');
const {findOccupyingCreep, occupantIsLeaving, isOccupancyWallCreep} = require('pathTraffic');

const UNREACHABLE = 0xFFFF;
const FIELD_CAP = 300;
const BUILD_CAP = 3;
const BUILD_CPU = 6;
const COST_PLAIN = 2;
const COST_SWAMP = 10;
const COST_ROAD = 1;
const COST_CONTAINER = 3;
const COST_WALL = 255;
const FILL_CHEB = 2;
const SWAMP_MASK = typeof TERRAIN_MASK_SWAMP === 'number' ? TERRAIN_MASK_SWAMP : 2;
const WALL_MASK = typeof TERRAIN_MASK_WALL === 'number' ? TERRAIN_MASK_WALL : 1;

const DIR_DELTA = [
    null,
    [0, -1], [1, -1], [1, 0], [1, 1],
    [0, 1], [-1, 1], [-1, 0], [-1, -1],
];
const STRAIGHT = {1: 1, 3: 1, 5: 1, 7: 1};

function idx(x, y) {
    return y * 50 + x;
}

function fieldHeap() {
    if (!global._pathFields) {
        global._pathFields = {
            grids: Object.create(null),
            fields: Object.create(null),
            order: [],
            stuck: Object.create(null),
            registry: Object.create(null),
            registrySize: 0,
            builds: 0,
            buildCpu: 0,
            tick: -1,
            stuckSweep: 0,
        };
    }
    return global._pathFields;
}

function resetPathFields() {
    global._pathFields = null;
}

function budgetTick(heap) {
    if (heap.tick !== Game.time) {
        heap.tick = Game.time;
        heap.builds = 0;
        heap.buildCpu = 0;
    }
}

function canBuild(heap) {
    budgetTick(heap);
    return heap.builds < BUILD_CAP && heap.buildCpu < BUILD_CPU;
}

function rememberField(key, rec) {
    const heap = fieldHeap();
    const order = heap.order;
    const at = order.indexOf(key);
    if (at >= 0) order.splice(at, 1);
    heap.fields[key] = rec;
    order.push(key);
    while (order.length > FIELD_CAP) {
        const old = order.shift();
        delete heap.fields[old];
    }
}

function overlayStructures(grid, room) {
    const structs = room.structures || [];
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        const p = s.pos;
        const ixy = idx(p.x, p.y);
        const type = s.structureType;
        if (type === STRUCTURE_ROAD) {
            if (grid[ixy] < COST_WALL) grid[ixy] = COST_ROAD;
            continue;
        }
        if (type === STRUCTURE_CONTAINER) {
            if (grid[ixy] < COST_WALL && grid[ixy] !== COST_ROAD) grid[ixy] = COST_CONTAINER;
            continue;
        }
        if (type === STRUCTURE_RAMPART) {
            let walk = false;
            try {
                walk = !!(s.my || s.isPublic);
            } catch (e) {
                walk = false;
            }
            if (!walk) grid[ixy] = COST_WALL;
            continue;
        }
        if (typeof OBSTACLE_OBJECT_TYPES !== 'undefined' && OBSTACLE_OBJECT_TYPES.includes(type)) {
            grid[ixy] = COST_WALL;
        }
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (!site || !site.pos) continue;
        if (typeof OBSTACLE_OBJECT_TYPES !== 'undefined' && OBSTACLE_OBJECT_TYPES.includes(site.structureType)) {
            grid[idx(site.pos.x, site.pos.y)] = COST_WALL;
        }
    }
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        if (src && src.pos) grid[idx(src.pos.x, src.pos.y)] = COST_WALL;
    }
    if (room.mineral && room.mineral.pos) {
        grid[idx(room.mineral.pos.x, room.mineral.pos.y)] = COST_WALL;
    }
}

function costGrid(roomName) {
    const heap = fieldHeap();
    const room = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[roomName] : null;
    const ver = room ? roomObstacleVersion(room) : 0;
    const rec = heap.grids[roomName];
    if (rec && rec.ver === ver) return rec.grid;

    const grid = new Uint8Array(2500);
    const terrain = Game.map.getRoomTerrain(roomName);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const t = terrain.get(x, y);
            let cost = COST_PLAIN;
            if (t & WALL_MASK) cost = COST_WALL;
            else if (t & SWAMP_MASK) cost = COST_SWAMP;
            grid[idx(x, y)] = cost;
        }
    }
    if (room) overlayStructures(grid, room);
    heap.grids[roomName] = {ver: ver, grid: grid};
    return grid;
}

function isExitTile(x, y) {
    return x === 0 || x === 49 || y === 0 || y === 49;
}

function goalKeyOf(goal) {
    if (!goal) return '';
    if (goal.key) return 'k|' + goal.key;
    if (goal.kind === 'pos') return 'p|' + goal.x + '|' + goal.y + '|' + (goal.range | 0);
    if (goal.kind === 'cluster') return 'c|' + (goal.range | 0);
    if (goal.kind === 'exit') return 'e|' + (goal.dir | 0);
    return '';
}

function markGoalExits(goal) {
    const marks = new Uint8Array(2500);
    if (!goal || goal.kind !== 'exit' || !goal.tiles) return marks;
    for (let i = 0; i < goal.tiles.length; i++) {
        const t = goal.tiles[i];
        if (!t) continue;
        marks[idx(t.x, t.y)] = 1;
    }
    return marks;
}

function seedGoals(field, grid, goal, marks) {
    let n = 0;
    const push = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const i = idx(x, y);
        if (grid[i] >= COST_WALL) return;
        if (isExitTile(x, y) && !(goal.kind === 'exit' && marks[i])) return;
        if (field[i] === 0) return;
        field[i] = 0;
        n++;
    };
    if (goal.kind === 'pos') {
        seedRange(push, goal.x | 0, goal.y | 0, goal.range | 0);
    } else if (goal.kind === 'cluster' && goal.tiles) {
        const range = goal.range | 0 || 1;
        for (let i = 0; i < goal.tiles.length; i++) {
            const t = goal.tiles[i];
            if (t) seedRange(push, t.x | 0, t.y | 0, range);
        }
    } else if (goal.kind === 'exit' && goal.tiles) {
        for (let i = 0; i < goal.tiles.length; i++) {
            const t = goal.tiles[i];
            if (t) push(t.x, t.y);
        }
    }
    return n;
}

function seedRange(push, gx, gy, range) {
    for (let dy = -range; dy <= range; dy++) {
        for (let dx = -range; dx <= range; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) > range) continue;
            push(gx + dx, gy + dy);
        }
    }
}

function dijkstra(field, grid, marks) {
    const buckets = new Array(16);
    for (let b = 0; b < 16; b++) buckets[b] = [];
    let pending = 0;
    for (let i = 0; i < 2500; i++) {
        if (field[i] === 0) {
            buckets[0].push(i);
            pending++;
        }
    }
    let minDist = 0;
    while (pending) {
        const bucket = buckets[minDist & 15];
        if (!bucket.length) {
            minDist++;
            if (minDist >= UNREACHABLE) break;
            continue;
        }
        const i = bucket.pop();
        pending--;
        const d = field[i];
        if (d !== minDist) continue;
        const x = i % 50;
        const y = (i / 50) | 0;
        for (let dir = 1; dir <= 8; dir++) {
            const nx = x + DIR_DELTA[dir][0];
            const ny = y + DIR_DELTA[dir][1];
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            const ni = idx(nx, ny);
            const step = grid[ni];
            if (step >= COST_WALL) continue;
            if (isExitTile(nx, ny) && !marks[ni]) continue;
            const nd = d + step;
            if (nd >= UNREACHABLE) continue;
            if (nd < field[ni]) {
                field[ni] = nd;
                buckets[nd & 15].push(ni);
                pending++;
            }
        }
    }
}

function fillEntryExits(field, grid, marks) {
    for (let x = 0; x < 50; x++) {
        fillOneExit(field, grid, marks, x, 0);
        fillOneExit(field, grid, marks, x, 49);
    }
    for (let y = 1; y < 49; y++) {
        fillOneExit(field, grid, marks, 0, y);
        fillOneExit(field, grid, marks, 49, y);
    }
}

function fillOneExit(field, grid, marks, x, y) {
    const i = idx(x, y);
    if (marks[i]) return;
    if (grid[i] >= COST_WALL) return;
    if (field[i] !== UNREACHABLE) return;
    let best = UNREACHABLE;
    for (let dir = 1; dir <= 8; dir++) {
        const nx = x + DIR_DELTA[dir][0];
        const ny = y + DIR_DELTA[dir][1];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        if (isExitTile(nx, ny)) continue;
        const nv = field[idx(nx, ny)];
        if (nv === UNREACHABLE) continue;
        const cost = nv + grid[i];
        if (cost < best) best = cost;
    }
    if (best < UNREACHABLE) field[i] = best;
}

function buildField(roomName, goal, profile) {
    if (!roomName || !goal) return null;
    const heap = fieldHeap();
    const room = Game.rooms[roomName];
    const ver = room ? roomObstacleVersion(room) : 0;
    const kind = profile || 'rh';
    const seatSig = kind === 'econ' ? fastfillSeatSig(room) : 0;
    const key = roomName + '|' + goalKeyOf(goal) + '|' + ver + '|' + kind + (seatSig ? '|' + seatSig : '');
    const hit = heap.fields[key];
    if (hit) {
        rememberField(key, hit);
        return hit;
    }
    if (!canBuild(heap)) return null;

    const t0 = Game.cpu.getUsed();
    let grid = costGrid(roomName);
    if (kind === 'econ') grid = overlayFastfillSeats(grid, room, goal);
    const values = new Uint16Array(2500);
    for (let i = 0; i < 2500; i++) values[i] = UNREACHABLE;
    const marks = markGoalExits(goal);
    if (!seedGoals(values, grid, goal, marks)) {
        heap.builds++;
        heap.buildCpu += Math.max(0, Game.cpu.getUsed() - t0);
        notePath('fieldBuilds');
        notePath('fieldBuildCpuX1000', Math.round(Math.max(0, Game.cpu.getUsed() - t0) * 1000));
        return null;
    }
    dijkstra(values, grid, marks);
    fillEntryExits(values, grid, marks);
    const rec = {values: values, grid: grid, goal: goal, roomName: roomName, ver: ver, profile: kind};
    rememberField(key, rec);
    const spent = Math.max(0, Game.cpu.getUsed() - t0);
    heap.builds++;
    heap.buildCpu += spent;
    notePath('fieldBuilds');
    notePath('fieldBuildCpuX1000', Math.round(spent * 1000));
    return rec;
}

function edgeDir(x, y) {
    if (x === 0) return LEFT;
    if (x === 49) return RIGHT;
    if (y === 0) return TOP;
    if (y === 49) return BOTTOM;
    return 0;
}

function isInlandFrom(x, y, nx, ny) {
    if (x === 0 && nx <= x) return false;
    if (x === 49 && nx >= x) return false;
    if (y === 0 && ny <= y) return false;
    if (y === 49 && ny >= y) return false;
    return true;
}

function isHostileCreep(c) {
    if (!c) return false;
    if (c.my) return false;
    try {
        if (c.owner && typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(c.owner.username)) return false;
    } catch (e) { /* treat as hostile */ }
    return true;
}

function planFastfillSeats(room) {
    const plan = room && room.memory && room.memory.plan;
    const seats = plan && plan.mode === 'fastfill' && plan.anchors && plan.anchors.seats;
    return seats && seats.length ? seats : null;
}

function fastfillSeatSig(room) {
    const seats = planFastfillSeats(room);
    if (!seats) return 0;
    let sig = seats.length;
    for (let i = 0; i < seats.length; i++) {
        const s = seats[i];
        if (!s) continue;
        sig = (sig * 53 + ((s.x | 0) * 50 + (s.y | 0))) | 0;
    }
    return sig;
}

function tileIsGoalSeed(goal, x, y) {
    if (!goal) return false;
    if (goal.kind === 'pos') {
        return Math.max(Math.abs(x - (goal.x | 0)), Math.abs(y - (goal.y | 0))) <= (goal.range | 0);
    }
    if (goal.kind === 'cluster' && goal.tiles) {
        const r = goal.range | 0 || 1;
        for (let i = 0; i < goal.tiles.length; i++) {
            const t = goal.tiles[i];
            if (t && Math.max(Math.abs(x - t.x), Math.abs(y - t.y)) <= r) return true;
        }
    }
    return false;
}

function overlayFastfillSeats(grid, room, goal) {
    const seats = planFastfillSeats(room);
    if (!seats) return grid;
    const copy = new Uint8Array(grid);
    let wrote = false;
    for (let i = 0; i < seats.length; i++) {
        const s = seats[i];
        if (!s || s.x == null || s.y == null) continue;
        if (s.x < 0 || s.x > 49 || s.y < 0 || s.y > 49) continue;
        if (tileIsGoalSeed(goal, s.x, s.y)) continue;
        copy[idx(s.x, s.y)] = COST_WALL;
        wrote = true;
    }
    return wrote ? copy : grid;
}

function seatBlockedFor(creep, x, y) {
    const seats = planFastfillSeats(creep && creep.room);
    if (!seats) return false;
    let hit = false;
    for (let i = 0; i < seats.length; i++) {
        const s = seats[i];
        if (s && s.x === x && s.y === y) { hit = true; break; }
    }
    if (!hit) return false;
    const mem = creep && creep.memory;
    if (mem && mem.role === 'fastFiller') {
        const own = (mem.seat && mem.seat.x != null) ? mem.seat
            : (mem.other && mem.other.seatX != null ? {x: mem.other.seatX, y: mem.other.seatY} : null);
        if (own && own.x === x && own.y === y) return false;
    }
    return true;
}

function occupantAt(creep, x, y) {
    const room = creep.room;
    if (!room || !room.creeps) return null;
    try {
        return findOccupyingCreep(room, {x: x, y: y, roomName: room.name}, creep.id);
    } catch (e) {
        return null;
    }
}

function neighborBlocked(creep, x, y, field) {
    const econ = field && field.profile === 'econ';
    if (econ && seatBlockedFor(creep, x, y)) return true;
    const occ = occupantAt(creep, x, y);
    if (!occ) return false;
    if (isHostileCreep(occ)) return true;
    if (isParkedWorkTile(occ) || isImmobileBlocker(occ)) return true;
    if (!econ) return false;
    if (isOccupancyWallCreep(occ)) return true;
    try {
        if (occupantIsLeaving(occ, {x: x, y: y, roomName: creep.room.name}, creep)) return false;
    } catch (e) { /* treat as blocked */ }
    return true;
}

function stuckRow(creep) {
    const heap = fieldHeap();
    const bag = heap.stuck;
    if (heap.stuckSweep !== Game.time && Game.time % 100 === 0) {
        heap.stuckSweep = Game.time;
        const live = Game.creeps;
        if (live) {
            for (const name in bag) if (!live[name]) delete bag[name];
        }
    }
    const name = creep.name;
    return bag[name] || (bag[name] = {x: -1, y: -1, room: '', t: -1, stuck: 0});
}

function noteStuck(creep) {
    const rec = stuckRow(creep);
    const x = creep.pos.x;
    const y = creep.pos.y;
    const room = creep.pos.roomName;
    if (rec.t === Game.time) return rec;
    rec.prevRoom = rec.room;
    rec.prevT = rec.t;
    const same = rec.x === x && rec.y === y && rec.room === room;
    if (same && rec.t === Game.time - 1) rec.stuck = (rec.stuck || 0) + 1;
    else rec.stuck = 0;
    rec.x = x;
    rec.y = y;
    rec.room = room;
    rec.t = Game.time;
    return rec;
}

function issueMove(creep, dir) {
    creep.move(dir);
    creep._movedTick = Game.time;
    notePath('fieldSteps');
    return true;
}

function pickNeighbor(creep, field, current, mode, x, y) {
    // mode: 'lower' (strictly lower) or 'side' (value <= current) or 'inland-side'
    let bestVal = mode === 'lower' ? current : current + 1;
    let bestDir = 0;
    let bestRoad = false;
    let bestStraight = false;
    const grid = field.grid;
    const values = field.values;
    for (let dir = 1; dir <= 8; dir++) {
        const nx = x + DIR_DELTA[dir][0];
        const ny = y + DIR_DELTA[dir][1];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        if (mode === 'inland-side' && !isInlandFrom(x, y, nx, ny)) continue;
        const ni = idx(nx, ny);
        const val = values[ni];
        if (val === UNREACHABLE) continue;
        if (mode === 'lower') {
            if (!(val < current)) continue;
        } else if (!(val <= current)) continue;
        if (neighborBlocked(creep, nx, ny, field)) continue;
        const road = grid[ni] === COST_ROAD;
        const straight = !!STRAIGHT[dir];
        let better = false;
        if (!bestDir) better = true;
        else if (val < bestVal) better = true;
        else if (val === bestVal) {
            if (road && !bestRoad) better = true;
            else if (road === bestRoad && straight && !bestStraight) better = true;
            else if (road === bestRoad && straight === bestStraight && dir < bestDir) better = true;
        }
        if (!better) continue;
        bestVal = val;
        bestDir = dir;
        bestRoad = road;
        bestStraight = straight;
    }
    return bestDir;
}

function fieldStep(creep, field) {
    if (!creep || !field || !creep.pos) return false;
    if (creep._movedTick === Game.time) return true;
    if (creep.fatigue > 0) return true;

    const x = creep.pos.x;
    const y = creep.pos.y;
    const values = field.values;
    const current = values[idx(x, y)];
    const goal = field.goal;
    const rec = noteStuck(creep);
    const landedNow = isExitTile(x, y) && rec.prevT === Game.time - 1 && rec.prevRoom && rec.prevRoom !== creep.pos.roomName;

    if (goal && goal.kind === 'exit' && current === 0 && goal.dir) {
        const onGoalExit = isExitTile(x, y) && (!goal.tiles || goalTileHas(goal, x, y));
        if (onGoalExit && !(landedNow && edgeDir(x, y) === goal.dir)) {
            return issueMove(creep, goal.dir);
        }
    }

    if (current === 0 && (!goal || goal.kind === 'pos')) return false;

    let dir = pickNeighbor(creep, field, current, 'lower', x, y);

    if (landedNow) {
        const inlandLower = hasInlandLowerFree(creep, field, current, x, y);
        if (!inlandLower) {
            const side = pickNeighbor(creep, field, current, 'inland-side', x, y);
            if (side) {
                notePath('fieldSideSteps');
                return issueMove(creep, side);
            }
            notePath('fieldLandingBlocked');
            return false;
        }
        if (dir) {
            const nx = x + DIR_DELTA[dir][0];
            const ny = y + DIR_DELTA[dir][1];
            if (!isInlandFrom(x, y, nx, ny)) {
                const inland = pickNeighbor(creep, field, current, 'inland-side', x, y)
                    || pickNeighbor(creep, field, current, 'lower', x, y);
                if (inland && isInlandFrom(x, y, x + DIR_DELTA[inland][0], y + DIR_DELTA[inland][1])) {
                    return issueMove(creep, inland);
                }
                notePath('fieldLandingBlocked');
                return false;
            }
        }
    }

    if (!dir && rec.stuck >= 2) {
        dir = pickNeighbor(creep, field, current, landedNow ? 'inland-side' : 'side', x, y);
        if (dir) notePath('fieldSideSteps');
    }
    if (!dir) return false;
    return issueMove(creep, dir);
}

function goalTileHas(goal, x, y) {
    const tiles = goal.tiles;
    if (!tiles) return isExitTile(x, y);
    for (let i = 0; i < tiles.length; i++) {
        if (tiles[i] && tiles[i].x === x && tiles[i].y === y) return true;
    }
    return false;
}

function hasInlandLowerFree(creep, field, current, x, y) {
    const values = field.values;
    for (let dir = 1; dir <= 8; dir++) {
        const nx = x + DIR_DELTA[dir][0];
        const ny = y + DIR_DELTA[dir][1];
        if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
        if (!isInlandFrom(x, y, nx, ny)) continue;
        if (!(values[idx(nx, ny)] < current)) continue;
        if (neighborBlocked(creep, nx, ny, field)) continue;
        return true;
    }
    return false;
}

function fallback(reason) {
    notePath('fieldFallback_' + reason);
    return false;
}

function miningRoute(colony, remote) {
    try {
        const rooms = require('remoteMining').getMiningRouteRooms(colony, remote);
        if (rooms && rooms.length) return rooms.slice();
    } catch (e) { /* tests / missing module */ }
    return [];
}

function orderedRooms(colony, remote, toward) {
    let rooms = miningRoute(colony, remote);
    if (!rooms.length) rooms = [colony, remote];
    if (rooms[0] !== colony) rooms.unshift(colony);
    if (rooms[rooms.length - 1] !== remote) rooms.push(remote);
    if (toward === 'home') rooms.reverse();
    return rooms;
}

function armedHostiles(room) {
    if (!room || !room.hostileCreeps || !room.hostileCreeps.length) return false;
    const list = room.hostileCreeps;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c || c.className) continue;
        if (typeof c.hasActiveBodyparts === 'function'
            && (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK))) return true;
    }
    return false;
}

function roomIsSk(roomName, room) {
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (intel && intel.sk) return true;
    if (typeof global !== 'undefined' && global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(roomName)) return true;
    if (room && room.memory && room.memory.sk) return true;
    const creeps = room && (room.creeps || room.hostileCreeps);
    if (creeps) {
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (c && c.owner && c.owner.username === 'Source Keeper') return true;
        }
    }
    return false;
}

function inRangePos(pos, goal) {
    if (!goal || goal.kind !== 'pos') return false;
    const range = goal.range | 0;
    return Math.max(Math.abs(pos.x - goal.x), Math.abs(pos.y - goal.y)) <= range;
}

function homeGoal(colonyName) {
    const colony = Game.rooms[colonyName];
    if (!colony) return null;
    const dest = colony.storage || colony.terminal || (colony.spawns && colony.spawns[0]);
    if (!dest || !dest.pos) return null;
    return {kind: 'pos', x: dest.pos.x, y: dest.pos.y, range: 1};
}

function pickupGoal(creep, remote) {
    const other = creep.memory && creep.memory.other;
    if (other && other.pickupX != null && other.pickupY != null) {
        return {kind: 'pos', x: other.pickupX | 0, y: other.pickupY | 0, range: 1};
    }
    if (other && other.source && typeof Game.getObjectById === 'function') {
        const src = Game.getObjectById(other.source);
        if (src && src.pos && src.pos.roomName === remote) {
            return {kind: 'pos', x: src.pos.x, y: src.pos.y, range: 1};
        }
    }
    return null;
}

function exitGoal(fromRoom, nextRoom) {
    const dir = exitDirToNeighbor(fromRoom, nextRoom);
    if (!dir) return null;
    const tiles = getWalkableExits(fromRoom, dir);
    if (!tiles || !tiles.length) return null;
    return {kind: 'exit', dir: dir, tiles: tiles};
}

function fieldTravel(creep, toward) {
    if (!creep || !creep.memory || !creep.pos || creep.spawning) return false;
    const mem = creep.memory;
    const other = mem.other;
    const colony = mem.colony;
    const remote = other && other.remoteRoom;
    if (!colony || !remote) return fallback('noRoute');

    const rooms = orderedRooms(colony, remote, toward);
    const here = creep.pos.roomName;
    const at = rooms.indexOf(here);
    if (at < 0) return fallback('room');

    const room = creep.room || Game.rooms[here];
    if (!room) return fallback('noVision');
    if (armedHostiles(room)) return fallback('hostile');
    if (roomIsSk(here, room)) return fallback('sk');

    const last = rooms[rooms.length - 1];
    let goal;
    if (here === last) {
        goal = toward === 'out' ? pickupGoal(creep, remote) : homeGoal(colony);
        if (!goal) return fallback('noGoal');
        if (inRangePos(creep.pos, goal)) return false;
    } else {
        const next = rooms[at + 1];
        if (!next) return fallback('noGoal');
        goal = exitGoal(here, next);
        if (!goal) return fallback('noGoal');
    }

    const field = buildField(here, goal, 'rh');
    if (!field) return fallback('budget');
    const value = field.values[idx(creep.pos.x, creep.pos.y)];
    if (value === UNREACHABLE) return fallback('unreachable');
    if (!fieldStep(creep, field)) return fallback('step');
    return true;
}

function xyOf(obj) {
    if (!obj) return null;
    if (obj.pos && obj.pos.x != null) return obj.pos;
    if (obj.x != null && obj.y != null) return obj;
    return null;
}

function structsOf(room, type) {
    if (!room) return [];
    if (type === 'spawn' && room.spawns) return room.spawns;
    if (type === 'extension' && room.extensions) return room.extensions;
    if (type === 'tower' && room.towers) return room.towers;
    if (type === 'lab' && room.labs) return room.labs;
    if (type === 'container' && room.containers) return room.containers;
    const all = room.structures || [];
    const out = [];
    for (let i = 0; i < all.length; i++) {
        if (all[i] && all[i].structureType === type) out.push(all[i]);
    }
    return out;
}

function clusterByCheb(points, maxD) {
    const n = points.length;
    if (!n) return [];
    const parent = new Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (i) => {
        while (parent[i] !== i) {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        return i;
    };
    for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
            if (Math.max(Math.abs(points[i].x - points[j].x), Math.abs(points[i].y - points[j].y)) <= maxD) {
                const a = find(i);
                const b = find(j);
                if (a !== b) parent[b] = a;
            }
        }
    }
    const groups = Object.create(null);
    for (let i = 0; i < n; i++) {
        const r = find(i);
        (groups[r] || (groups[r] = [])).push(points[i]);
    }
    const out = [];
    for (const k in groups) out.push(groups[k]);
    return out;
}

function entryPos(key, x, y, range, members) {
    const tiles = members || [{x: x, y: y}];
    const kind = members && members.length > 1 ? 'cluster' : 'pos';
    const goal = kind === 'cluster'
        ? {kind: 'cluster', tiles: tiles, range: range, key: key}
        : {kind: 'pos', x: x, y: y, range: range, key: key};
    return {key: key, x: x, y: y, range: range, members: tiles, goal: goal};
}

function pushPosEntry(list, key, obj, range) {
    const p = xyOf(obj);
    if (!p) return;
    list.push(entryPos(key, p.x | 0, p.y | 0, range));
}

function minXY(tiles) {
    let x = tiles[0].x;
    let y = tiles[0].y;
    for (let i = 1; i < tiles.length; i++) {
        const t = tiles[i];
        if (t.x < x || (t.x === x && t.y < y)) {
            x = t.x;
            y = t.y;
        }
    }
    return {x: x, y: y};
}

function publishRegSize(heap) {
    if (PATH_TICKS.tick !== Game.time) notePath('fieldRegistrySize', 0);
    PATH_TICKS.fieldRegistrySize = heap.registrySize;
}

function recountRegSize(heap) {
    let n = 0;
    const bag = heap.registry;
    for (const name in bag) {
        const rec = bag[name];
        if (rec && rec.list) n += rec.list.length;
    }
    heap.registrySize = n;
}

function buildRegistry(room, ver) {
    const list = [];
    pushPosEntry(list, 'storage', room.storage, 1);
    pushPosEntry(list, 'hub', room.hub, 1);
    pushPosEntry(list, 'terminal', room.terminal, 1);
    pushPosEntry(list, 'factory', room.factory, 1);

    const fillPts = [];
    const addFill = (arr) => {
        for (let i = 0; i < arr.length; i++) {
            const p = xyOf(arr[i]);
            if (p) fillPts.push({x: p.x | 0, y: p.y | 0});
        }
    };
    addFill(structsOf(room, 'spawn'));
    addFill(structsOf(room, 'extension'));
    const fills = clusterByCheb(fillPts, FILL_CHEB);
    for (let i = 0; i < fills.length; i++) {
        const tiles = fills[i];
        const origin = minXY(tiles);
        const key = 'fill|' + origin.x + '|' + origin.y;
        list.push(entryPos(key, origin.x, origin.y, 1, tiles));
    }

    const towers = structsOf(room, 'tower');
    for (let i = 0; i < towers.length; i++) {
        const p = xyOf(towers[i]);
        if (p) list.push(entryPos('tower|' + (p.x | 0) + '|' + (p.y | 0), p.x | 0, p.y | 0, 1));
    }

    const ctrl = room.controller;
    if (ctrl && ctrl.pos) pushPosEntry(list, 'upgrade', ctrl, 3);

    const labs = structsOf(room, 'lab');
    const labTiles = [];
    for (let i = 0; i < labs.length; i++) {
        const p = xyOf(labs[i]);
        if (p) labTiles.push({x: p.x | 0, y: p.y | 0});
    }
    if (labTiles.length) {
        const origin = minXY(labTiles);
        list.push(entryPos('lab', origin.x, origin.y, 1, labTiles));
    }

    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const p = xyOf(sources[i]);
        if (p) list.push(entryPos('source|' + (p.x | 0) + '|' + (p.y | 0), p.x | 0, p.y | 0, 1));
    }

    const containers = structsOf(room, 'container');
    for (let i = 0; i < containers.length; i++) {
        const p = xyOf(containers[i]);
        if (p) list.push(entryPos('container|' + (p.x | 0) + '|' + (p.y | 0), p.x | 0, p.y | 0, 1));
    }

    const mineral = room.mineral || room.extractor;
    if (mineral) pushPosEntry(list, 'mineral', mineral, 1);

    const byKey = Object.create(null);
    for (let i = 0; i < list.length; i++) byKey[list[i].key] = list[i];
    return {ver: ver, list: list, byKey: byKey};
}

function getRoomTargets(room) {
    if (!room || !room.controller || !room.controller.my) return null;
    const heap = fieldHeap();
    const ver = roomObstacleVersion(room);
    const hit = heap.registry[room.name];
    if (hit && hit.ver === ver) {
        publishRegSize(heap);
        return hit;
    }
    const built = buildRegistry(room, ver);
    heap.registry[room.name] = built;
    recountRegSize(heap);
    publishRegSize(heap);
    return built;
}

function matchRoomTarget(room, target, range) {
    const rec = getRoomTargets(room);
    if (!rec || !target) return null;
    const tx = target.x | 0;
    const ty = target.y | 0;
    const want = range == null ? 1 : range | 0;
    const list = rec.list;
    for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (want < (e.range | 0)) continue;
        if (e.x === tx && e.y === ty) return e;
        const members = e.members;
        if (!members) continue;
        for (let j = 0; j < members.length; j++) {
            if (members[j].x === tx && members[j].y === ty) return e;
        }
    }
    return null;
}

function fieldEconEligible(creep) {
    const mem = creep && creep.memory;
    if (!mem) return false;
    if (mem.military || mem.grouped) return false;
    if (typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(mem.role)) return false;
    return true;
}

function econFallback(reason) {
    notePath('fieldEconFallback_' + reason);
    return false;
}

function tryFieldEcon(creep, origin, target, options) {
    if (!fieldEconEligible(creep)) return econFallback('role');
    if (!origin || !target) return econFallback('args');
    if (origin.roomName !== target.roomName) return econFallback('room');
    const room = (creep.room && creep.room.name === origin.roomName) ? creep.room : Game.rooms[origin.roomName];
    if (!room || !room.controller || !room.controller.my) return econFallback('unowned');
    const range = options && options.range != null ? options.range : 1;
    const entry = matchRoomTarget(room, target, range);
    if (!entry) return econFallback('noTarget');
    const field = buildField(origin.roomName, entry.goal, 'econ');
    if (!field) return econFallback('budget');
    const value = field.values[idx(origin.x, origin.y)];
    if (value === UNREACHABLE) return econFallback('unreachable');
    if (value === 0) return false;
    const moved = creep._movedTick;
    if (!fieldStep(creep, field)) return econFallback('step');
    if (creep._movedTick === Game.time && creep._movedTick !== moved) notePath('fieldEconSteps');
    return true;
}

buildField = profiler.registerFN(buildField, 'pathField.buildField');
fieldStep = profiler.registerFN(fieldStep, 'pathField.fieldStep');
tryFieldEcon = profiler.registerFN(tryFieldEcon, 'pathField.tryFieldEcon');

module.exports = {
    UNREACHABLE,
    FIELD_CAP,
    costGrid,
    buildField,
    fieldStep,
    fieldTravel,
    resetPathFields,
    idx,
    getRoomTargets,
    matchRoomTarget,
    fieldEconEligible,
    tryFieldEcon,
};
