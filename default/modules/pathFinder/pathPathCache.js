/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Per-creep path serialization and caching.

 */


const profiler = require('tools.profiler');
const {STATE_STUCK, notePath} = require('pathState');
const {getPathKey, reverseDirection, getShibMove} = require('pathUtils');
const {directionBetween, exitDirectionTo, posAfterMove, onExitTile} = require('pathFormation');

// Resolve the energy tracker once, lazily, instead of requiring it on every
// roomObstacleVersion call (the rolled-back per-call require was hot-path
// CPU) or capturing it at load time (a circular/partial load could capture
// an empty exports object and then throw on every tick). Once resolved the
// cached tracker is reused with no further require calls in the hot path.
// Only a missing/unavailable tracker is guarded here; errors thrown by
// tracker.roomEventLog itself surface to the caller instead of being
// silently swallowed by a blanket catch.
let cachedEnergyTracker = null;
function resolveEnergyTracker() {
    if (cachedEnergyTracker && typeof cachedEnergyTracker.roomEventLog === 'function') {
        return cachedEnergyTracker;
    }
    try {
        const tracker = require('module.energyTracker');
        if (tracker && typeof tracker.roomEventLog === 'function') cachedEnergyTracker = tracker;
    } catch (e) { /* tracker unavailable at load/first use: fall back below */ }
    return cachedEnergyTracker;
}
function roomEventLog(room) {
    const tracker = resolveEnergyTracker();
    if (tracker) return tracker.roomEventLog(room);
    return room.getEventLog();
}

// A remote haul out and back is often longer than 80 ticks. The structure
// stamp still drops the entry when this room's obstacles change.
const PATH_CACHE_TTL = 250;
// 800 lasted ~30 ticks at ~30 new entries/tick, far short of the TTL.
const PATH_CACHE_MAX = 4000;
// Falls back to the old cap when heap use (incl. external) passes 70% of the limit.
const PATH_CACHE_MIN = 2000;
const HEAP_SHRINK_RATIO = 0.7;
let capCheckedAt = -1000;
let effectiveCapValue = PATH_CACHE_MAX;
function effectiveCap() {
    if (Game.time - capCheckedAt < 100) return effectiveCapValue;
    capCheckedAt = Game.time;
    effectiveCapValue = PATH_CACHE_MAX;
    try {
        const h = Game.cpu.getHeapStatistics && Game.cpu.getHeapStatistics();
        if (h && h.heap_size_limit) {
            const ratio = ((h.used_heap_size || 0) + (h.externally_allocated_size || 0)) / h.heap_size_limit;
            if (ratio > HEAP_SHRINK_RATIO) { effectiveCapValue = PATH_CACHE_MIN; notePath('cacheHeapShrink'); }
        }
    } catch (e) { /* no heap stats */ }
    return effectiveCapValue;
}
// Keys removed by prune, so a later miss can be told apart from "never cached".
let evictedKeys = Object.create(null);
// Per-room obstacle version. Bumped when the structure count or obstacle-site
// count changes, or the event log shows a destroyed structure. Paths store the
// version of each room they cross and drop only when one of those changes.
const OBSTACLE_VER = Object.create(null);
let obstacleVerTick = -1;
let obstacleVerSeen = Object.create(null);
function roomObstacleVersion(room) {
    if (!room || !room.name) return 0;
    if (obstacleVerTick !== Game.time) { obstacleVerTick = Game.time; obstacleVerSeen = Object.create(null); }
    const done = obstacleVerSeen[room.name];
    if (done !== undefined) return done;
    const t0 = Game.cpu.getUsed();
    const structs = room.structures || [];
    const sites = room.constructionSites || [];
    let siteCount = 0;
    for (let i = 0; i < sites.length; i++) {
        if (sites[i] && OBSTACLE_OBJECT_TYPES.includes(sites[i].structureType)) siteCount++;
    }
    const sig = structs.length + ':' + siteCount;
    let rec = OBSTACLE_VER[room.name];
    if (!rec) {
        rec = OBSTACLE_VER[room.name] = {sig: sig, v: 0};
    } else {
        let bump = rec.sig !== sig;
        if (!bump && typeof room.getEventLog === 'function') {
            const destroyed = typeof EVENT_OBJECT_DESTROYED !== 'undefined' ? EVENT_OBJECT_DESTROYED : 2;
            const log = roomEventLog(room);
            if (log) for (let i = 0; i < log.length; i++) {
                const ev = log[i];
                if (ev && ev.event === destroyed && ev.data && ev.data.type !== 'creep') { bump = true; break; }
            }
        }
        if (bump) { rec.v++; rec.sig = sig; notePath('obstacleVerBumps'); }
    }
    obstacleVerSeen[room.name] = rec.v;
    notePath('obstacleVerCpuX1000', Math.round((Game.cpu.getUsed() - t0) * 1000));
    return rec.v;
}
// First sight of a room stamps its version; a later mismatch drops the entry.
function versionOk(entry, room) {
    if (!room || !room.name) return true;
    const v = roomObstacleVersion(room);
    if (!entry.rv) entry.rv = {};
    const seen = entry.rv[room.name];
    if (seen === undefined) { entry.rv[room.name] = v; return true; }
    if (seen !== v) { notePath('cacheVerInvalidations'); return false; }
    return true;
}
function stampVersions(from, path) {
    const rv = {};
    let pos = from && {x: from.x, y: from.y, roomName: from.roomName};
    let last = null;
    for (let i = 0; pos && i <= path.length; i++) {
        if (pos.roomName !== last) {
            last = pos.roomName;
            const r = Game.rooms[last];
            if (r && rv[last] === undefined) rv[last] = roomObstacleVersion(r);
        }
        if (i < path.length) pos = posAfterMove(pos, parseInt(path[i], 10));
    }
    return rv;
}

// Last time an entry was written or hit. Hot entries stay alive past the TTL.
function lastSeen(e) { return Math.max(e.lastUsed || 0, e.tick || 0); }

let prunedTick = -1;
let suffixWipedAt = 0;
let sizeSampledAt = 0;

function prunePathCache() {
    const cache = CACHE.PATH_CACHE;
    if (!cache) return;
    const cap = effectiveCap();
    // Counting 2000 keys every tick is waste; every 10th tick is enough.
    if (prunedTick === Game.time || Game.time % 10 !== 0) return;
    // Suffix refs to pruned entries fail the lookup; wipe the index only
    // now and then so dead buckets do not pile up.
    if (Game.time - suffixWipedAt >= 1500) {
        suffixWipedAt = Game.time;
        CACHE.PATH_SUFFIX = Object.create(null);
        evictedKeys = Object.create(null);
    }
    // Instrumentation only: approximate heap chars every 100 ticks.
    if (Game.time - sizeSampledAt >= 100) {
        sizeSampledAt = Game.time;
        let entries = 0;
        let bytes = 0;
        for (const k in cache) {
            const e = cache[k];
            entries++;
            bytes += k.length + (e && e.path ? e.path.length : 0) + 24;
        }
        global._pathCacheSize = {entries, bytes, tick: Game.time};
    }
    const remain = ((Game.cpu && Game.cpu.tickLimit) || 500) - Game.cpu.getUsed();
    if (remain < 40) return;
    prunedTick = Game.time;

    let n = 0;
    for (const _ in cache) {
        n++;
        if (n > PATH_CACHE_MAX * 2) {
            CACHE.PATH_CACHE = {};
            CACHE.PATH_SUFFIX = Object.create(null);
            return;
        }
    }
    if (n <= cap) return;
    const keys = Object.keys(cache);
    const now = Game.time;
    let expired = 0;
    const live = [];
    for (let i = 0; i < keys.length; i++) {
        const e = cache[keys[i]];
        if (!e || !entryLive(e)) { delete cache[keys[i]]; evictedKeys[keys[i]] = 1; n--; expired++; }
        else live.push(keys[i]);
    }
    if (expired) notePath('cacheTtlEvictions', expired);
    if (n <= cap) return;
    // Least recently used first, fewest uses as tie-break.
    live.sort((a, b) => (lastSeen(cache[a]) - lastSeen(cache[b])) || ((cache[a].uses || 0) - (cache[b].uses || 0)));
    const extra = n - cap;
    for (let i = 0; i < extra && i < live.length; i++) { delete cache[live[i]]; evictedKeys[live[i]] = 1; }
    notePath('cacheLruEvictions', Math.min(extra, live.length));
}

function serializePath(startPos, path) {

    let serialized = '';

    for (const position of path) {
        if (PATHING_DEBUG && position.roomName === startPos.roomName) {
            const colors = ["orange", "blue", "green", "red", "yellow", "black", "gray", "purple"];
            const hash = (startPos.x * 50 + startPos.y) % colors.length;
            const color = colors[hash];
            new RoomVisual(position.roomName).line(position, startPos, {
                color: color,
                lineStyle: 'dashed'
            });
        }
        const dir = directionBetween(startPos, position);
        if (dir) {
            serialized += dir;
            startPos = position;
            continue;
        }
        // (48,y) → (0,y±1) is not one move. Step onto the exit, then across
        // only when that landing is one posAfterMove. A 0 from the exit tile
        // leaves start there so the next point is not measured from a tile
        // the creep never lands on.
        if (startPos.roomName !== position.roomName) {
            const exitDir = exitDirectionTo(startPos.roomName, position.roomName);
            const onto = exitDir && posAfterMove(startPos, exitDir);
            if (onto && onto.roomName === startPos.roomName && onExitTile(onto)) {
                serialized += exitDir;
                const exitPos = new RoomPosition(onto.x, onto.y, onto.roomName);
                const cross = directionBetween(exitPos, position);
                if (cross) {
                    serialized += cross;
                    startPos = position;
                } else {
                    startPos = exitPos;
                }
                continue;
            }
        }
        startPos = position;
    }
    return serialized;
}


// Partial (incomplete) PathFinder results: short TTL keyed on the write tick,
// economy movers only. Military, squad and quad creeps never read them.
const PATH_INCOMPLETE_TTL = 40;

function incompleteReusable(creep) {
    const mem = creep && creep.memory;
    if (!mem) return false;
    if (mem.military || mem.grouped || (mem.squadMembers && mem.squadMembers.length)) return false;
    if (typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(mem.role)) return false;
    return true;
}

function entryLive(e) {
    if (e.incomplete) return Game.time < (e.tick || 0) + PATH_INCOMPLETE_TTL;
    return Game.time < lastSeen(e) + PATH_CACHE_TTL;
}

// Index every in-room tile of a cached path so a creep standing anywhere on
// it can reuse the rest. Bucketed per target tile and weight.
function indexSuffixes(entry, from, to, weight) {
    if (!entry || !entry.path || !from || !to || typeof from.roomName !== 'string') return;
    if (!CACHE.PATH_SUFFIX) CACHE.PATH_SUFFIX = Object.create(null);
    const sk = to.x + ',' + to.y + ',' + to.roomName + '_' + weight;
    let bucket = CACHE.PATH_SUFFIX[sk];
    if (!bucket) bucket = CACHE.PATH_SUFFIX[sk] = Object.create(null);
    let pos = {x: from.x, y: from.y, roomName: from.roomName};
    for (let i = 0; i < entry.path.length; i++) {
        // Border tiles are indexed too. The bucket key includes the room name,
        // so a creep on an edge still finds the rest of the path after a room transition.
        if (pos.x >= 0 && pos.x <= 49 && pos.y >= 0 && pos.y <= 49) {
            bucket[pos.roomName + ':' + (pos.x * 50 + pos.y)] = {k: entry.key, i: i, t: entry.tick};
        }
        pos = posAfterMove(pos, parseInt(entry.path[i], 10));
        if (!pos) break;
    }
}

function cachePath(creep, from, to, pathInfo) {
    if (!pathInfo.path?.length) return;
    const {pathOptions: options = {}} = pathInfo;
    const weight = options.offRoad ? 1 : options.ignoreRoads ? 2 : 3;
    const key = getPathKey(from, to, weight);
    const tick = Game.time;

    const entry = CACHE.PATH_CACHE[key] || {};
    entry.path = pathInfo.path;
    entry.key = key;
    entry.tick = tick;
    entry.incomplete = pathInfo.incomplete ? true : undefined;
    entry.rv = stampVersions(from, pathInfo.path);
    entry.structuresHash = '';
    entry.uses = (entry.uses || 0) + 1;
    entry.fromRoom = from.roomName;

    let reverseEntry = null;
    if (from.roomName === to.roomName && !pathInfo.sameRoomDetour && !entry.incomplete) {
        const reverseKey = getPathKey(to, from, weight);
        const existingReverse = CACHE.PATH_CACHE[reverseKey];
        if (!existingReverse || !entryLive(existingReverse) || existingReverse.incomplete || !existingReverse.path) {
            reverseEntry = {
                ...entry,
                rv: Object.assign({}, entry.rv),
                path: pathInfo.path.split('').reverse().map(reverseDirection).join(''),
                key: reverseKey,
                fromRoom: to.roomName
            };
            CACHE.PATH_CACHE[reverseKey] = reverseEntry;
        }
    }
    CACHE.PATH_CACHE[key] = entry;
    prunePathCache();
    // Index after the prune: a periodic prune may wipe the index.
    indexSuffixes(entry, from, to, weight);
    if (reverseEntry) indexSuffixes(reverseEntry, to, from, weight);
}

// A creep standing on a cached path to the same target reuses the rest of it.
function suffixPath(creep, to, weight) {
    const bucket = CACHE.PATH_SUFFIX && CACHE.PATH_SUFFIX[to.x + ',' + to.y + ',' + to.roomName + '_' + weight];
    const ref = bucket && bucket[creep.pos.roomName + ':' + (creep.pos.x * 50 + creep.pos.y)];
    const entry = ref && CACHE.PATH_CACHE[ref.k];
    if (!entry || entry.tick !== ref.t || !entry.key || !entry.path) return null;
    if (ref.i >= entry.path.length) return null;
    const otherRoom = entry.fromRoom !== creep.pos.roomName;
    if (!entryLive(entry)) return null;
    if (entry.incomplete && !incompleteReusable(creep)) return null;
    if (!versionOk(entry, creep.room)) return null;
    if ((getShibMove(creep)?.pathPosTime || 0) >= STATE_STUCK) return null;
    if (Game.time - (entry.tick || 0) >= PATH_CACHE_TTL) notePath('cacheRefreshSaves');
    entry.lastUsed = Game.time;
    if (otherRoom) notePath('suffixHitsMulti');
    entry.uses++;
    return entry.path.slice(ref.i);
}

function getPath(creep, from, to, pathInfo) {
    const options = pathInfo?.pathOptions || {};
    const weight = options.offRoad ? 1 : options.ignoreRoads ? 2 : 3;
    const key = getPathKey(from, to, weight);
    let cached = CACHE.PATH_CACHE[key];
    if (cached && cached.incomplete && !incompleteReusable(creep)) cached = undefined;
    if (!cached && CACHE.PATH_CACHE[getPathKey(to, from, weight)]) notePath('reverseKeySkips');

    if (creep.room && cached && entryLive(cached) &&
        versionOk(cached, creep.room) &&
        (getShibMove(creep)?.pathPosTime || 0) < STATE_STUCK) {
        if (Game.time - (cached.tick || 0) >= PATH_CACHE_TTL) notePath('cacheRefreshSaves');
        cached.lastUsed = Game.time;
        cached.uses++;
        notePath('cacheHits');
        return cached.path;
    }
    const suffix = (creep.pos && creep.room) ? suffixPath(creep, to, weight) : null;
    if (suffix) {
        notePath('cacheHits');
        notePath('suffixHits');
        return suffix;
    }
    if (!cached) notePath(evictedKeys[key] ? 'missEvicted' : 'missNoEntry');
    else if (!entryLive(cached)) notePath('missExpired');
    else if ((getShibMove(creep)?.pathPosTime || 0) >= STATE_STUCK) notePath('missStuck');
    else notePath('missInvalidated');
    notePath('cacheMisses');
    return null;
}

getPath = profiler.registerFN(getPath, 'shibMove.getPath');
cachePath = profiler.registerFN(cachePath, 'shibMove.cachePath');

const HAUL_STUCK = 3;
const HAUL_TRY_GAP = 50;
const HAUL_HEADROOM = 35;
const HAUL_MAX = 48;

function haulHeap() {
    if (!global._haulPaths) global._haulPaths = Object.create(null);
    return global._haulPaths;
}

// Paths already live on the heap. Memory._haul was a second copy that the
// engine stringified every tick. Lift any leftover strings once, then drop
// the key. A global reset rebuilds a path under the existing CPU gate.
let haulMemoryRetired = false;

function migrateHaulOffMemory(memory, heap) {
    if (!memory || !memory._haul) return 0;
    const bag = memory._haul;
    let n = 0;
    for (const key in bag) {
        if (key.charAt(0) === '_') continue;
        if (heap[key]) continue;
        const entry = unpackHaul(bag[key]);
        if (!entry) continue;
        heap[key] = entry;
        n++;
    }
    delete memory._haul;
    return n;
}

function retireHaulMemory() {
    if (haulMemoryRetired) return;
    haulMemoryRetired = true;
    if (typeof Memory === 'undefined') return;
    migrateHaulOffMemory(Memory, haulHeap());
}

function packHaul(entry) {
    const origin = entry.origin;
    return entry.path + '~' + origin.x + ',' + origin.y + ',' + origin.roomName
        + '~' + entry.rooms.join('.') + '~' + entry.hash;
}

function unpackHaul(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const parts = raw.split('~');
    if (parts.length < 4) return null;
    const originBits = parts[1].split(',');
    if (originBits.length < 3) return null;
    return {
        path: parts[0],
        origin: {x: +originBits[0], y: +originBits[1], roomName: originBits[2]},
        rooms: parts[2] ? parts[2].split('.') : [],
        hash: parts.slice(3).join('~'),
    };
}

function loadHaul(key) {
    retireHaulMemory();
    return haulHeap()[key] || null;
}

function saveHaul(key, entry) {
    const heap = haulHeap();
    if (heap[key]) delete heap[key];
    heap[key] = entry;
    retireHaulMemory();
    let n = 0;
    let oldest = null;
    for (const k in heap) {
        if (k.charAt(0) === '_') continue;
        if (!oldest) oldest = k;
        n++;
    }
    if (n > HAUL_MAX && oldest && oldest !== key) delete heap[oldest];
}

function dropHaul(key) {
    retireHaulMemory();
    const heap = haulHeap();
    if (!heap[key]) return false;
    delete heap[key];
    notePath('hauledPathInvalidations');
    return true;
}

function decodeHaulSteps(origin, dirs) {
    if (!origin || !dirs) return [];
    const steps = [{x: origin.x, y: origin.y, roomName: origin.roomName, dir: 0}];
    let pos = {x: origin.x, y: origin.y, roomName: origin.roomName};
    for (let i = 0; i < dirs.length; i++) {
        const dir = dirs.charCodeAt(i) - 48;
        if (dir < 1 || dir > 8) continue;
        const next = posAfterMove(pos, dir);
        if (!next) break;
        steps.push({x: next.x, y: next.y, roomName: next.roomName, dir: dir});
        pos = next;
    }
    return steps;
}

function haulInvalidReason(state) {
    if (!state) return '';
    if (state.threat) return state.threat;
    if (state.stuck >= HAUL_STUCK) return 'stuck';
    if (state.liveHash && state.hash && state.liveHash !== state.hash) return 'structures';
    return '';
}

// Resolve routeStructureHash once instead of requiring pathMatrix on every
// haul follow. The hash itself is cached across ticks in pathMatrix.
let cachedRouteStructureHash = null;
function resolveRouteStructureHash() {
    if (cachedRouteStructureHash) return cachedRouteStructureHash;
    try {
        const pm = require('pathMatrix');
        if (pm && typeof pm.routeStructureHash === 'function') cachedRouteStructureHash = pm.routeStructureHash;
    } catch (e) { /* pathMatrix unavailable */ }
    return cachedRouteStructureHash;
}

let liveHashMemoTick = -1;
let liveHashMemo = Object.create(null);

function liveRouteHash(rooms) {
    if (!rooms || !rooms.length) return null;
    // Per-tick memo, like threatOnRoute: two tryFixedHaul hits in one tick
    // on the same route share one routeStructureHash pass per room.
    // Structures are a tick snapshot, so this cannot go stale mid-tick;
    // the next tick recomputes and a new wall changes the stamp.
    if (liveHashMemoTick !== Game.time) {
        liveHashMemoTick = Game.time;
        liveHashMemo = Object.create(null);
    }
    const key = rooms.join(',');
    const hit = liveHashMemo[key];
    if (hit !== undefined) return hit;
    const routeStructureHash = resolveRouteStructureHash();
    if (!routeStructureHash) return null;
    let stamp = '';
    for (let i = 0; i < rooms.length; i++) {
        const room = Game.rooms[rooms[i]];
        if (!room) return null;
        stamp += rooms[i] + '=' + routeStructureHash(room) + ';';
    }
    liveHashMemo[key] = stamp;
    return stamp;
}

function threatOnRouteUncached(rooms) {
    if (!rooms) return '';
    let coreBlocks;
    try {
        const rm = require('remoteMining');
        if (rm && typeof rm.coreBlocksRoom === 'function') coreBlocks = rm.coreBlocksRoom;
    } catch (e) { /* haul cache loads before remoteMining in some harnesses */ }
    const core = typeof STRUCTURE_INVADER_CORE !== 'undefined' ? STRUCTURE_INVADER_CORE : 'invaderCore';
    for (let i = 0; i < rooms.length; i++) {
        const name = rooms[i];
        const vis = Game.rooms[name];
        const intel = typeof INTEL !== 'undefined' ? INTEL[name] : null;
        if (vis) {
            if (vis.hostileCreeps && vis.hostileCreeps.length) return 'hostile';
            const creeps = vis.creeps || [];
            for (let c = 0; c < creeps.length; c++) {
                const cr = creeps[c];
                if (cr && cr.owner && cr.owner.username === 'Source Keeper') return 'keeper';
            }
            if (coreBlocks) {
                if (coreBlocks(name).block) return 'stronghold';
            } else {
                const structs = vis.structures || [];
                for (let s = 0; s < structs.length; s++) {
                    if (structs[s] && structs[s].structureType === core) return 'stronghold';
                }
            }
        }
        if (coreBlocks) {
            if (coreBlocks(name).block) return 'stronghold';
        } else if (intel && intel.invaderCore && intel.invaderCore > Game.time && intel.invaderCoreLevel !== 0) {
            return 'stronghold';
        }
        if (intel && intel.threatLevel >= 2) return 'hostile';
    }
    return '';
}

// Per-tick memo keyed by the room list. A fixed-haul follow calls this for
// every remote hauler every tick, and each uncached call walks every route
// room's creeps and structures.
let threatMemoTick = -1;
let threatMemo = Object.create(null);

function threatOnRoute(rooms) {
    if (!rooms || !rooms.length) return '';
    if (threatMemoTick !== Game.time) {
        threatMemoTick = Game.time;
        threatMemo = Object.create(null);
    }
    const key = rooms.join(',');
    const hit = threatMemo[key];
    if (hit !== undefined) return hit;
    const result = threatOnRouteUncached(rooms);
    threatMemo[key] = result;
    return result;
}

function haulRouteRooms(colony, remote) {
    try {
        const rooms = require('remoteMining').getMiningRouteRooms(colony, remote);
        return rooms && rooms.length ? rooms.slice() : [];
    } catch (e) {
        return [];
    }
}

function haulEnds(creep, remote) {
    const colony = Game.rooms[creep.memory.colony];
    if (!colony) return null;
    const home = colony.storage || colony.terminal || (colony.spawns && colony.spawns[0]);
    if (!home || !home.pos) return null;
    const other = creep.memory.other || {};
    let goal = null;
    if (other.pickupX != null && other.pickupY != null) {
        goal = {x: other.pickupX | 0, y: other.pickupY | 0, roomName: remote};
    } else if (other.source && typeof Game.getObjectById === 'function') {
        const src = Game.getObjectById(other.source);
        if (src && src.pos) goal = src.pos;
    }
    if (!goal || goal.roomName == null) return null;
    return {from: home.pos, to: goal};
}

function buildHaul(key, creep, from, to, rooms) {
    const heap = haulHeap();
    const tried = heap._tried || (heap._tried = Object.create(null));
    if (tried[key] && Game.time - tried[key] < HAUL_TRY_GAP) return null;
    const remain = ((Game.cpu && Game.cpu.tickLimit) || 500) - Game.cpu.getUsed();
    const limit = (Game.cpu && Game.cpu.limit) || remain;
    if (remain < HAUL_HEADROOM || Game.cpu.getUsed() > limit * 0.85) return null;
    tried[key] = Game.time;
    if (!from || !to || from.roomName == null || to.roomName == null) return null;
    const list = rooms && rooms.length ? rooms.slice() : [from.roomName, to.roomName];
    if (list.indexOf(from.roomName) === -1) list.unshift(from.roomName);
    if (list.indexOf(to.roomName) === -1) list.push(to.roomName);
    if (threatOnRoute(list)) return null;
    const allow = Object.create(null);
    for (let i = 0; i < list.length; i++) allow[list[i]] = 1;
    let getMatrix;
    try {
        getMatrix = require('pathMatrix').getMatrix;
    } catch (e) {
        return null;
    }
    const origin = new RoomPosition(from.x, from.y, from.roomName);
    const result = pfSearch(origin, {pos: new RoomPosition(to.x, to.y, to.roomName), range: 1}, {
        maxOps: 4000,
        maxRooms: list.length + 1,
        heuristicWeight: 1.2,
        roomCallback: function (roomName) {
            if (!allow[roomName]) return false;
            return getMatrix(roomName, creep, {ignoreCreeps: true});
        },
    });
    if (!result || result.incomplete || !result.path || !result.path.length) return null;
    const serialized = serializePath(origin, result.path);
    if (!serialized) return null;
    const hash = liveRouteHash(list);
    if (!hash) return null;
    const entry = {
        path: serialized,
        origin: {x: from.x, y: from.y, roomName: from.roomName},
        rooms: list,
        hash: hash,
    };
    entry.steps = decodeHaulSteps(entry.origin, entry.path);
    saveHaul(key, entry);
    return entry;
}

function findHaulStep(steps, pos, toward) {
    let found = -1;
    for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (step.x !== pos.x || step.y !== pos.y || step.roomName !== pos.roomName) continue;
        if (toward === 'out') found = i;
        else if (found < 0) found = i;
    }
    return found;
}

// Creep objects are rebuilt every tick, so a counter on the creep never
// reaches HAUL_STUCK and a blocked home step never falls through to PathFinder.
let haulFollowSweep = -1;

function haulFollowRow(creep) {
    const heap = haulHeap();
    const bag = heap._follow || (heap._follow = Object.create(null));
    if (haulFollowSweep !== Game.time && Game.time % 100 === 0) {
        haulFollowSweep = Game.time;
        const live = Game.creeps;
        if (live) {
            for (const name in bag) if (!live[name]) delete bag[name];
        }
    }
    const name = creep.name;
    return bag[name] || (bag[name] = {});
}

/**
 * Follow the saved storage-to-source path. Returns true when this tick's move
 * was the saved path. Returns false to fall back to hop pathing.
 * `toward` is 'out' (colony storage toward the source) or 'home'.
 */
function tryFixedHaul(creep, toward) {
    if (!creep || !creep.memory || !creep.pos || creep.spawning) return false;
    const mem = creep.memory;
    const other = mem.other;
    if (mem.role !== 'remoteHauler' || !other || !other.source || !mem.colony || !other.remoteRoom) return false;
    const follow = haulFollowRow(creep);
    if (creep.fatigue > 0) {
        follow.stuck = 0;
        return false;
    }
    const key = mem.colony + '|' + other.source;
    let entry = loadHaul(key);
    if (entry) {
        const reason = haulInvalidReason({
            threat: threatOnRoute(entry.rooms),
            hash: entry.hash,
            liveHash: liveRouteHash(entry.rooms),
            stuck: 0,
        });
        if (reason) {
            dropHaul(key);
            entry = null;
        }
    }
    if (!entry) {
        const ends = haulEnds(creep, other.remoteRoom);
        const route = haulRouteRooms(mem.colony, other.remoteRoom);
        if (!ends) return false;
        entry = buildHaul(key, creep, ends.from, ends.to, route);
        if (!entry) return false;
    }
    if (!entry.steps) entry.steps = decodeHaulSteps(entry.origin, entry.path);
    const idx = findHaulStep(entry.steps, creep.pos, toward);
    if (idx < 0) return false;
    if (toward === 'out' && idx >= entry.steps.length - 1) return false;
    if (toward !== 'out' && idx <= 0) return false;
    const posKey = creep.pos.x + '.' + creep.pos.y + '.' + creep.pos.roomName;
    if (follow.key === key && follow.pos === posKey) follow.stuck = (follow.stuck || 0) + 1;
    else follow.stuck = 0;
    follow.key = key;
    follow.pos = posKey;
    if (follow.stuck >= HAUL_STUCK) {
        dropHaul(key);
        follow.stuck = 0;
        return false;
    }
    const dir = toward === 'out' ? entry.steps[idx + 1].dir : reverseDirection(entry.steps[idx].dir);
    if (!dir) return false;
    const moved = creep.move(dir);
    if (moved === OK || moved === ERR_TIRED || moved === ERR_BUSY) {
        notePath('hauledPathHits');
        return true;
    }
    return false;
}

// Two directions per character. Code 92 (backslash) is skipped so the packed
// string never needs JSON escaping. 8 in the second slot means "no second step".
function packDirs(dirs) {
    if (typeof dirs !== 'string') return null;
    let out = '';
    for (let i = 0; i < dirs.length; i += 2) {
        const a = dirs.charCodeAt(i) - 49;
        if (a < 0 || a > 7) return null;
        let b = 8;
        if (i + 1 < dirs.length) {
            b = dirs.charCodeAt(i + 1) - 49;
            if (b < 0 || b > 7) return null;
        }
        let code = 48 + a * 9 + b;
        if (code >= 92) code++;
        out += String.fromCharCode(code);
    }
    return out;
}

function unpackDirs(packed) {
    if (typeof packed !== 'string') return null;
    let out = '';
    for (let i = 0; i < packed.length; i++) {
        let code = packed.charCodeAt(i);
        if (code === 92 || code < 48 || code > 120) return null;
        if (code > 92) code--;
        const v = code - 48;
        const a = Math.floor(v / 9);
        const b = v % 9;
        out += String(a + 1);
        if (b !== 8) out += String(b + 1);
    }
    return out;
}

function roomOfKey(key) {
    return String(key).split('_')[0].split(',')[2];
}

// Compact form for segment 69: {v: 2, e: {key: 'tick36,hash,uses,packedPath'}}.
function exportPathCache(cache, limit) {
    const e = {};
    if (!cache) return {v: 2, e: e};
    let keys = Object.keys(cache);
    if (typeof limit === 'number' && limit < keys.length) {
        keys.sort((a, b) => lastSeen(cache[b] || {}) - lastSeen(cache[a] || {}));
        keys = keys.slice(0, Math.max(0, limit));
    }
    for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(cache, key)) continue;
        const entry = cache[key];
        if (!entry || !entry.path) continue;
        const packed = packDirs(entry.path);
        if (packed === null) continue;
        const uses = Math.min(999, entry.uses | 0);
        e[key] = lastSeen(entry).toString(36) + ',' + (entry.structuresHash || '') + ',' +
            uses + ',' + packed;
    }
    return {v: 2, e: e};
}

// Accepts the compact form and the old plain-object form. Never throws.
function importPathCache(parsed) {
    const out = {};
    if (!parsed || typeof parsed !== 'object') return out;
    try {
        if (parsed.v === 2 && parsed.e && typeof parsed.e === 'object') {
            for (const key in parsed.e) {
                const row = parsed.e[key];
                if (typeof row !== 'string') continue;
                const parts = row.split(',');
                if (parts.length !== 4) continue;
                const path = unpackDirs(parts[3]);
                if (!path) continue;
                out[key] = {
                    path: path,
                    key: key,
                    tick: parseInt(parts[0], 36),
                    structuresHash: parts[1],
                    uses: parseInt(parts[2], 10) || 0,
                    fromRoom: roomOfKey(key),
                };
            }
            return out;
        }
        for (const key in parsed) {
            const entry = parsed[key];
            if (!entry || typeof entry.path !== 'string' || !entry.path) continue;
            if (!/^[1-8]+$/.test(entry.path) || entry.key !== key) continue;
            if (entry.fromRoom == null) entry.fromRoom = roomOfKey(key);
            out[key] = entry;
        }
    } catch (e) {
        return {};
    }
    return out;
}

module.exports = {
    serializePath,
    PATH_CACHE_MAX,
    packDirs,
    unpackDirs,
    exportPathCache,
    importPathCache,
    cachePath,
    getPath,
    prunePathCache,
    PATH_CACHE_TTL,
    roomObstacleVersion,
    tryFixedHaul,
    liveRouteHash,
    haulFollowRow,
    haulInvalidReason,
    decodeHaulSteps,
    packHaul,
    unpackHaul,
    migrateHaulOffMemory,
    loadHaul,
    saveHaul,
    dropHaul,
};
