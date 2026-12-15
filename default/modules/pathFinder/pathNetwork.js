/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Road-map network, stage e1: build and store only.
 * A per-colony static path network (hub -> controller, sources, mineral,
 * containers, room exits) persisted in raw segments 50-51. A room is rebuilt
 * only when its obstacles change. Nothing reads the network for movement yet.
 *
 * Segment format: JSON {room: 'sig|t36|id:x.y,id:x.y|id:dirs,id:dirs'}
 */

// Load-order note: this module must stay loadable before or after planValidate
// (see test/plan-validate-circular-require.js). Do not require roomPlanner modules here.
const profiler = require('tools.profiler');
const {notePath} = require('pathState');
const {serializePath, roomObstacleVersion} = require('pathPathCache');
const scheduler = require('module.scheduler');

const NET_SEGMENTS = [50, 51];
const SEG_LIMIT = 95000;
const FLUSH_EVERY = 500;
const MIN_BUCKET = 3000;
// Ticks after a global reset (code upload) during which the network stays idle,
// and the CPU headroom below tickLimit required before it does any work.
const SETTLE_TICKS = 5;
const MIN_HEADROOM = 100;
// Path stats are gauges. They are recounted every STATS_EVERY ticks, not every tick.
const STATS_EVERY = 10;

// Heap state. ver is heap only: roomObstacleVersion counters do not survive a reset.
const NET = global._pathNet || (global._pathNet = {
    rooms: Object.create(null),
    loaded: false,
    dirty: false,
    flushedAt: 0,
    ver: Object.create(null),
});

// Rotating start index so every eligible room gets a turn.
let rotate = 0;

const EDGE_AT = {
    1: (i) => ({x: i, y: 0}),
    3: (i) => ({x: 49, y: i}),
    5: (i) => ({x: i, y: 49}),
    7: (i) => ({x: 0, y: i}),
};

// Room exits never change. Read them through the lifetime roomExits cache
// (globals.Helpers) so describeExits runs once per room, not every search.
function cachedExits(roomName) {
    return typeof global.roomExits === 'function' ? global.roomExits(roomName) : Game.map.describeExits(roomName);
}

function settling() {
    const born = global._bootTick;
    return typeof born === 'number' && Game.time - born < SETTLE_TICKS;
}

function lowHeadroom() {
    const limit = (Game.cpu && Game.cpu.tickLimit) || 500;
    return limit - Game.cpu.getUsed() < MIN_HEADROOM;
}

function segments() {
    try {
        return require('module.segmentManager');
    } catch (e) {
        return null;
    }
}

function eligibleRooms() {
    const out = [];
    for (const name in Game.rooms) {
        const room = Game.rooms[name];
        if (!room) continue;
        const ctrl = room.controller;
        if (!ctrl) continue;
        const mine = !!ctrl.my;
        const reserved = !!(ctrl.reservation && ctrl.reservation.username === MY_USERNAME);
        if (!mine && !reserved) continue;
        const intel = typeof INTEL !== 'undefined' ? INTEL[name] : null;
        if (intel && intel.threatLevel) continue;
        const structs = room.structures || [];
        let keeper = false;
        for (let i = 0; i < structs.length; i++) {
            if (structs[i] && structs[i].structureType === 'keeperLair') {
                keeper = true;
                break;
            }
        }
        if (keeper) continue;
        out.push(name);
    }
    return out.sort();
}

// Same idea as roomObstacleVersion, but deterministic across global resets.
function obstacleSig(room) {
    const sites = room.constructionSites || [];
    let siteCount = 0;
    for (let i = 0; i < sites.length; i++) {
        if (sites[i] && OBSTACLE_OBJECT_TYPES.includes(sites[i].structureType)) siteCount++;
    }
    return (room.structures || []).length + ':' + siteCount;
}

function buildMatrix(room) {
    const matrix = new PathFinder.CostMatrix();
    const structs = room.structures || [];
    // Roads first so a blocker on the same tile always wins.
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s && s.pos && s.structureType === STRUCTURE_ROAD) matrix.set(s.pos.x, s.pos.y, 1);
    }
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s || !s.pos) continue;
        if (OBSTACLE_OBJECT_TYPES.includes(s.structureType) ||
            (s.structureType === STRUCTURE_RAMPART && !s.my)) {
            matrix.set(s.pos.x, s.pos.y, 255);
        }
    }
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const c = sites[i];
        if (c && c.pos && OBSTACLE_OBJECT_TYPES.includes(c.structureType)) {
            matrix.set(c.pos.x, c.pos.y, 255);
        }
    }
    return matrix;
}

function exitNodes(room, nodes) {
    const exits = cachedExits(room.name);
    if (!exits) return;
    const terrain = Game.map.getRoomTerrain(room.name);
    for (const dir in exits) {
        const at = EDGE_AT[dir];
        if (!at) continue;
        const runs = [];
        let start = -1;
        for (let i = 0; i < 50; i++) {
            const p = at(i);
            const wall = (terrain.get(p.x, p.y) & TERRAIN_MASK_WALL) !== 0;
            if (!wall && start < 0) start = i;
            if (wall && start >= 0) {
                runs.push([start, i - 1]);
                start = -1;
            }
        }
        if (start >= 0) runs.push([start, 49]);
        for (let r = 0; r < runs.length; r++) {
            const mid = (runs[r][0] + runs[r][1]) >> 1;
            nodes['e' + dir + '_' + r] = at(mid);
        }
    }
}

function networkNodes(room) {
    const nodes = {};
    let hub = room.storage && room.storage.pos;
    if (!hub) {
        const spawns = room.find(FIND_MY_SPAWNS) || [];
        if (spawns.length && spawns[0].pos) hub = spawns[0].pos;
    }
    if (!hub && room.controller && room.controller.pos) hub = room.controller.pos;
    if (hub) nodes.hub = {x: hub.x, y: hub.y};

    if (room.controller && room.controller.pos) {
        nodes.c = {x: room.controller.pos.x, y: room.controller.pos.y};
    }

    const sources = (room.sources && room.sources.length) ? room.sources : (room.find(FIND_SOURCES) || []);
    for (let i = 0; i < sources.length; i++) {
        if (sources[i] && sources[i].pos) nodes['s' + i] = {x: sources[i].pos.x, y: sources[i].pos.y};
    }

    const minerals = room.find(FIND_MINERALS) || [];
    if (minerals.length && minerals[0].pos) nodes.m = {x: minerals[0].pos.x, y: minerals[0].pos.y};

    const structs = room.structures || [];
    let k = 0;
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (s && s.structureType === 'container' && s.pos) {
            nodes['k' + k++] = {x: s.pos.x, y: s.pos.y};
        }
    }

    exitNodes(room, nodes);
    return nodes;
}

function buildRoom(room) {
    const nodes = networkNodes(room);
    const hub = nodes.hub;
    if (!hub) return null;
    const matrix = buildMatrix(room);
    const hubPos = new RoomPosition(hub.x, hub.y, room.name);
    const nodeStrs = {};
    const edges = {};
    for (const id in nodes) {
        const n = nodes[id];
        nodeStrs[id] = n.x + ',' + n.y;
        if (id === 'hub') continue;
        const result = PathFinder.search(hubPos, {pos: new RoomPosition(n.x, n.y, room.name), range: 1}, {
            plainCost: 2,
            swampCost: 10,
            maxRooms: 1,
            maxOps: 4000,
            roomCallback: (r) => r === room.name ? matrix : false,
        });
        if (!result || result.incomplete || !result.path || !result.path.length) continue;
        const dirs = serializePath(hubPos, result.path);
        if (dirs) edges[id] = dirs;
    }
    return {sig: obstacleSig(room), t: Game.time, nodes: nodeStrs, edges: edges};
}

function needsBuild(room) {
    const rec = NET.rooms[room.name];
    if (!rec) return true;
    if (rec.sig !== obstacleSig(room)) return true;
    const v = roomObstacleVersion(room);
    if (NET.ver[room.name] !== undefined && NET.ver[room.name] !== v) return true;
    if (NET.ver[room.name] === undefined) NET.ver[room.name] = v;
    return false;
}

// 'sig|t36|id:x.y,id:x.y|id:dirs,id:dirs'
function packRoom(rec) {
    if (!rec || typeof rec.sig !== 'string') return null;
    const nodes = [];
    for (const id in rec.nodes) nodes.push(id + ':' + rec.nodes[id].replace(',', '.'));
    const edges = [];
    for (const id in rec.edges) edges.push(id + ':' + rec.edges[id]);
    return rec.sig + '|' + (rec.t | 0).toString(36) + '|' + nodes.join(',') + '|' + edges.join(',');
}

function unpackRoom(str) {
    if (typeof str !== 'string') return null;
    const parts = str.split('|');
    if (parts.length !== 4 || !parts[0]) return null;
    const t = parseInt(parts[1], 36);
    if (isNaN(t)) return null;
    const nodes = {};
    const edges = {};
    if (parts[2]) {
        const list = parts[2].split(',');
        for (let i = 0; i < list.length; i++) {
            const kv = list[i].split(':');
            if (kv.length !== 2 || !kv[0] || !/^\d+\.\d+$/.test(kv[1])) return null;
            nodes[kv[0]] = kv[1].replace('.', ',');
        }
    }
    if (parts[3]) {
        const list = parts[3].split(',');
        for (let i = 0; i < list.length; i++) {
            const kv = list[i].split(':');
            if (kv.length !== 2 || !kv[0] || !/^[1-8]+$/.test(kv[1])) return null;
            edges[kv[0]] = kv[1];
        }
    }
    return {sig: parts[0], t: t, nodes: nodes, edges: edges};
}

// Returns true once both segments are on the heap and parsed.
function load() {
    const sm = segments();
    const raw = typeof RawMemory !== 'undefined' && RawMemory.segments ? RawMemory.segments : {};
    const prio = sm && sm.PRIORITY && sm.PRIORITY.ROTATE !== undefined ? sm.PRIORITY.ROTATE : 20;
    let ready = true;
    for (let i = 0; i < NET_SEGMENTS.length; i++) {
        const id = NET_SEGMENTS[i];
        const have = (sm && typeof sm.isLoaded === 'function' && sm.isLoaded(id)) || raw[id] !== undefined;
        if (!have) {
            ready = false;
            if (sm) sm.request(id, prio, {until: Game.time + 1, tag: 'pathNet'});
        }
    }
    if (!ready) return false;
    for (let i = 0; i < NET_SEGMENTS.length; i++) {
        const text = raw[NET_SEGMENTS[i]];
        if (!text) continue;
        let data = null;
        try {
            data = JSON.parse(text);
        } catch (e) {
            data = null;
        }
        if (!data || typeof data !== 'object') continue;
        for (const name in data) {
            const rec = unpackRoom(data[name]);
            if (rec) NET.rooms[name] = rec;
        }
    }
    NET.loaded = true;
    return true;
}

function countStats() {
    let rooms = 0;
    let edges = 0;
    for (const name in NET.rooms) {
        rooms++;
        edges += Object.keys(NET.rooms[name].edges || {}).length;
    }
    notePath('netRooms', rooms);
    notePath('netEdges', edges);
}

function step() {
    if (Game.cpu.bucket < MIN_BUCKET) return;
    if (Game.time % 10 !== 0) return;
    const s0 = Game.cpu.getUsed();
    try {
        scanRooms();
    } finally {
        notePath('netStepCpuX1000', Math.round((Game.cpu.getUsed() - s0) * 1000));
    }
}

function scanRooms() {
    const names = eligibleRooms();
    if (!names.length) return;
    if (!NET.empty) NET.empty = Object.create(null);
    for (let k = 0; k < names.length; k++) {
        const idx = (rotate + k) % names.length;
        const name = names[idx];
        const room = Game.rooms[name];
        if (!room) continue;
        // A room with no hub stays skipped until its obstacle signature changes.
        if (NET.empty[name] === obstacleSig(room)) continue;
        if (!needsBuild(room)) continue;
        // A build runs many PathFinder searches: stop (without marking the room empty) when the tick is tight.
        if (lowHeadroom()) break;
        const t0 = Game.cpu.getUsed();
        const rec = buildRoom(room);
        if (rec) {
            NET.rooms[name] = rec;
            NET.ver[name] = roomObstacleVersion(room);
            NET.dirty = true;
            delete NET.empty[name];
            notePath('netBuilds');
        } else {
            NET.empty[name] = obstacleSig(room);
        }
        notePath('netBuildCpuX1000', Math.round((Game.cpu.getUsed() - t0) * 1000));
        if (rec) {
            rotate = idx + 1;
            break;
        }
    }
}

function run() {
    // Segment parse and room builds are optional work: never on reset-adjacent
    // ticks, never while the bucket is rebuilding, and never when the tick is
    // already close to its hard limit.
    if (settling() || lowHeadroom() || !scheduler.optionalAllowed()) return;
    if (!NET.loaded) {
        load();
        return;
    }
    step();
    if (Game.time % STATS_EVERY === 0) countStats();
}

function flush() {
    if (!NET.loaded || !NET.dirty || Game.time - NET.flushedAt < FLUSH_EVERY) return;
    if (settling() || lowHeadroom()) return;
    const sm = segments();
    if (!sm) return;
    const bags = NET_SEGMENTS.map(() => ({}));
    const sizes = NET_SEGMENTS.map(() => 2);
    let stored = 0;
    const names = Object.keys(NET.rooms).sort();
    for (let n = 0; n < names.length; n++) {
        const packed = packRoom(NET.rooms[names[n]]);
        if (!packed) continue;
        const cost = JSON.stringify(names[n]).length + JSON.stringify(packed).length + 2;
        let placed = false;
        for (let i = 0; i < bags.length; i++) {
            if (sizes[i] + cost <= SEG_LIMIT) {
                bags[i][names[n]] = packed;
                sizes[i] += cost;
                placed = true;
                stored++;
                break;
            }
        }
        if (!placed) notePath('netSegOverflow');
    }
    const map = {};
    const strs = bags.map((b) => JSON.stringify(b));
    for (let i = 0; i < NET_SEGMENTS.length; i++) map[NET_SEGMENTS[i]] = strs[i];
    if (sm.writeMany(map)) {
        NET.dirty = false;
        NET.flushedAt = Game.time;
        global._pathNetStore = {bytes: strs[0].length + strs[1].length, rooms: stored};
    }
}

run = profiler.registerFN(run, 'pathNetwork.run');

module.exports = {
    run,
    flush,
    packRoom,
    unpackRoom,
    obstacleSig,
    networkNodes,
    buildRoom,
    needsBuild,
    eligibleRooms,
    NET_SEGMENTS,
};
