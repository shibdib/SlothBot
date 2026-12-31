/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const generator = require('module.bodyGenerator');
const {launchPull, decayLevel} = require('hcCombatAdapt');

// Full rebuilds are reserved for the first prime and explicit invalidation.
const CREEP_COUNT_CACHE = {counts: {}, tick: 0, harvesterBySource: {}, needsFullRebuild: true};
const SQUAD_STAT_CACHE = {tick: 0, stats: {}};
// Test-only counters: how often a full rebuild ran and how often the count
// buckets were enumerated by an integrity scan. The per-tick path must not
// move either counter on a consecutive tick.
const CACHE_TEST_STATS = {fullRebuilds: 0, countsScans: 0};

function getWaitForSquadStats(creep) {
    if (SQUAD_STAT_CACHE.tick !== Game.time) {
        SQUAD_STAT_CACHE.tick = Game.time;
        SQUAD_STAT_CACHE.stats = {};
    }
    const leader = creep.memory.leader ? creep : (Game.getObjectById(creep.memory.groupLeader) || creep);
    const key = leader.id;
    if (SQUAD_STAT_CACHE.stats[key]) return SQUAD_STAT_CACHE.stats[key];

    let live = 1;
    let minTTL = leader.spawning ? Infinity : (leader.ticksToLive || Infinity);
    for (const id of leader.memory.squadMembers || []) {
        const m = Game.getObjectById(id);
        if (!m) continue;
        live++;
        const t = m.spawning ? Infinity : (m.ticksToLive || Infinity);
        if (t < minTTL) minTTL = t;
    }
    const stats = {live, minTTL};
    SQUAD_STAT_CACHE.stats[key] = stats;
    return stats;
}

let launchPullTick = -1;
let launchPullByDest = null;

function militaryLaunchPull(destination) {
    if (!destination) return 0;
    if (launchPullTick !== Game.time) {
        launchPullTick = Game.time;
        launchPullByDest = {};
    }
    const cached = launchPullByDest[destination];
    if (cached != null) return cached;
    let pull = 0;
    const op = Memory.targetRooms && Memory.targetRooms[destination];
    if (op && op.esc && (op.type === 'roomDenial' || op.type === 'stronghold')) {
        const d = decayLevel(op.esc, op.escAt, Game.time);
        if (op.esc !== d.level) op.esc = d.level || undefined;
        if (d.level) {
            if (op.escAt !== d.at) op.escAt = d.at;
        } else if (op.escAt) {
            op.escAt = undefined;
        }
        pull = launchPull(d.level);
    }
    launchPullByDest[destination] = pull;
    return pull;
}

function waitForReplacementLeadTime(creep, waitFor) {
    const dest = creep.memory.destination;
    const origin = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
    const distance = (dest && origin) ? Game.map.getRoomLinearDistance(origin, dest) * 50 : 0;
    const bodyLen = (creep.body && creep.body.length) || 50;
    const spawnWaves = Math.max(1, Math.ceil(waitFor / 2));
    return 3 * bodyLen * spawnWaves + distance + 80 + militaryLaunchPull(dest);
}

// Uncommitted waitFor bodies all count so remaining = waitFor - live.
// Hiding split pairs used to queue extras that bound into a 5–6 body blob.
// Committed: fill the cap only while at committedSize and outside replacement
// lead time; remnants and dying waves drop out so a new group can form at home.
function waitForSquadCountsTowardCap(creep) {
    if (creep.memory.recycling) return false;
    const misc = creep.memory.misc || {};
    const committed = !!(misc.sealed || creep.memory.initialFormUp);
    if (!committed) return true;
    const fullSize = misc.committedSize;
    if (!fullSize) return false;
    const stats = getWaitForSquadStats(creep);
    if (stats.live < fullSize) return false;
    if (stats.minTTL <= waitForReplacementLeadTime(creep, fullSize)) return false;
    return true;
}

function creepCountSnapshotValid() {
    const cache = CREEP_COUNT_CACHE;
    // snapshotValid is cleared only by invalidateCreepCountCache (and is
    // absent before the first prime). Skipped ticks keep snapshotTick ===
    // tick (both are the last updated tick), so they stay incremental:
    // TTLs are absolute expiries, not per-tick decrements.
    return !!(cache.snapshotValid !== false && cache.contribByName && cache.keyMembers
        && cache.counts && cache.snapshotTick === cache.tick);
}

// ---- Incremental count-bucket helpers (cntinc1) ----
// CREEP_COUNT_CACHE.keyMembers[key][name] = how many times the creep's key list
// contains that key. A bucket's entry is always derived from its members with
// the same tie-break as incrementCreepCount (strict <, first in creep order
// wins, never on Infinity), so incremental results equal a full rebuild.

function incMarkDirty(dirtyKeys, keys) {
    for (let i = 0; i < keys.length; i++) dirtyKeys[keys[i]] = true;
}

function incSameKeys(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function incAddContribution(name, contrib, dirtyKeys) {
    const cache = CREEP_COUNT_CACHE;
    const members = cache.keyMembers;
    const keys = contrib.keys;
    contrib.expiry = contrib.ttl === Infinity ? Infinity : Game.time + contrib.ttl;
    cache.contribByName[name] = contrib;
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        let bucket = members[key];
        if (!bucket) bucket = members[key] = Object.create(null);
        bucket[name] = (bucket[name] || 0) + 1;
        dirtyKeys[key] = true;
    }
    cache.incTotal += keys.length;
}

function incRemoveContribution(name, dirtyKeys) {
    const cache = CREEP_COUNT_CACHE;
    const contrib = cache.contribByName[name];
    if (!contrib) return;
    const members = cache.keyMembers;
    const keys = contrib.keys;
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const bucket = members[key];
        if (bucket) delete bucket[name];
        dirtyKeys[key] = true;
    }
    cache.incTotal -= keys.length;
    delete cache.contribByName[name];
}


// Count entries are plain, stable-shaped data objects. Do not reintroduce PR
// #759's Object.create/shared-prototype getters: that layout regressed the CPU
// bucket and was rolled back. Hot readers derive TTL from minExpiry - Game.time;
// existing entries are mutated in place and new entries use one plain literal.

// TTLs are kept as absolute expiry ticks (Game.time + ttl), so a key's entry
// never needs a per-tick decrement. Ordering by expiry equals ordering by ttl
// within one tick.
function incRecomputeKey(key) {
    const cache = CREEP_COUNT_CACHE;
    const bucket = cache.keyMembers[key];
    const byName = cache.contribByName;
    let count = 0;
    let minExpiry = Infinity;
    let bodyLen = 0;
    let minOrder = Infinity;
    let minExpiryAtDest = Infinity;
    let bodyLenAtDest = 0;
    let minOrderAtDest = Infinity;
    if (bucket) {
        for (const name in bucket) {
            const c = byName[name];
            if (!c) continue;
            count += bucket[name];
            const expiry = c.expiry;
            if (expiry < minExpiry || (expiry === minExpiry && expiry !== Infinity && c.order < minOrder)) {
                minExpiry = expiry;
                bodyLen = c.bodyLen;
                minOrder = c.order;
            }
            if (c.atDest && (expiry < minExpiryAtDest
                || (expiry === minExpiryAtDest && expiry !== Infinity && c.order < minOrderAtDest))) {
                minExpiryAtDest = expiry;
                bodyLenAtDest = c.bodyLen;
                minOrderAtDest = c.order;
            }
        }
    }
    if (!count) {
        delete cache.keyMembers[key];
        delete cache.counts[key];
        return;
    }
    // Entries are plain data. Remaining TTL is derived by readers from the
    // absolute expiry (minExpiry - Game.time), so no getter closures are
    // allocated per recompute and no per-tick decrement is needed.
    // Reuse the existing entry in place when present: PR #759's
    // Object.create(COUNT_ENTRY_PROTO) + prototype getters allocated a new
    // prototype-chained object on every recompute and regressed the CPU
    // bucket below its steady floor, and a fresh literal per recompute
    // still costs an allocation. Mutating the stable-shaped plain object
    // avoids both; unchanged values are a no-op.
    const existing = cache.counts[key];
    if (existing) {
        if (existing.count === count && existing.minExpiry === minExpiry
            && existing.bodyLen === bodyLen
            && existing.minExpiryAtDest === minExpiryAtDest
            && existing.bodyLenAtDest === bodyLenAtDest) {
            return;
        }
        existing.count = count;
        existing.minExpiry = minExpiry;
        existing.bodyLen = bodyLen;
        existing.minExpiryAtDest = minExpiryAtDest;
        existing.bodyLenAtDest = bodyLenAtDest;
        return;
    }
    cache.counts[key] = {
        count: count,
        minExpiry: minExpiry,
        bodyLen: bodyLen,
        minExpiryAtDest: minExpiryAtDest,
        bodyLenAtDest: bodyLenAtDest
    };
}

// Test-only consistency check: the cached counts still match the incremental
// index totals. The hot path uses the O(1) incCounts identity check instead.
function incCountsIntact() {
    CACHE_TEST_STATS.countsScans++;
    const cache = CREEP_COUNT_CACHE;
    if (!cache.contribByName || !cache.keyMembers || !cache.counts
        || cache.incCounts !== cache.counts) return false;
    let total = 0;
    const counts = cache.counts;
    for (const key in counts) total += counts[key].count;
    return total === cache.incTotal;
}


// World already walked Game.creeps this tick. Reuse that array so count
// rebuilds do not pay another special-object enumeration. Order matches
// the original for-in (allCreeps is filled in that loop).
function eachGameCreep(fn) {
    const list = typeof global !== 'undefined' && global.world && global.world.allCreeps;
    if (list) {
        for (let i = 0; i < list.length; i++) {
            const creep = list[i];
            if (creep) fn(creep.name, creep, i);
        }
        return;
    }
    const creeps = typeof Game !== 'undefined' && Game.creeps;
    if (!creeps) return;
    let i = 0;
    for (const name in creeps) fn(name, creeps[name], i++);
}

function cleanupCreepCountKeyCache(keyCache, gen) {
    if (gen % 100 === 0) {
        for (const name in keyCache) {
            if (keyCache[name].gen !== gen) delete keyCache[name];
        }
    }
}

function fullRebuildCreepCountCache(currentTick, keyCache, gen, t0) {
    CACHE_TEST_STATS.fullRebuilds++;
    // Fresh state for a full rebuild: counts, per-creep contributions and the
    // per-key member index are all rebuilt together so they cannot drift.
    CREEP_COUNT_CACHE.counts = {};
    CREEP_COUNT_CACHE.keyMembers = {};
    CREEP_COUNT_CACHE.contribByName = {};
    CREEP_COUNT_CACHE.incTotal = 0;
    const fullDirty = {};
    const harvesterBySource = CREEP_COUNT_CACHE.harvesterBySource = {};
    const remoteScan = CREEP_COUNT_CACHE.remoteScan = {};
    eachGameCreep((name, creep, creepOrder) => {
        if (!creep || !creep.my) return;
        const mem = creep.memory;
        if (mem.recycling || mem.idleMil) return;
        const contrib = processCreepForCache(creep, keyCache, gen, creepOrder);
        if (!contrib) return;
        incAddContribution(name, contrib, fullDirty);
        indexRemoteCreep(remoteScan, creep);
        if (contrib.sourceId) harvesterBySource[contrib.sourceId] = creep;
    });
    for (const key in fullDirty) incRecomputeKey(key);
    CREEP_COUNT_CACHE.incCounts = CREEP_COUNT_CACHE.counts;
    CREEP_COUNT_CACHE.snapshotValid = true;
    CREEP_COUNT_CACHE.needsFullRebuild = false;
    CREEP_COUNT_CACHE.tick = currentTick;
    CREEP_COUNT_CACHE.snapshotTick = currentTick;
    if (typeof noteHot === 'function') noteHot('cnt', 'emp', Game.cpu.getUsed() - t0);
}


function updateCreepCountCache() {
    const currentTick = Game.time;
    if (CREEP_COUNT_CACHE.tick === currentTick && creepCountSnapshotValid()) return;
    const t0 = Game.cpu.getUsed();

    const keyCache = CREEP_COUNT_CACHE.keysByName || (CREEP_COUNT_CACHE.keysByName = {});
    const gen = (CREEP_COUNT_CACHE.keyGen || 0) + 1;
    CREEP_COUNT_CACHE.keyGen = gen;

    // Full rebuild is reachable only on explicit invalidation
    // (invalidateCreepCountCache clears snapshotValid/snapshotTick) or on
    // the first-ever prime (no snapshot yet). A skipped tick, a consecutive
    // tick, or a replaced/wrapped counts object does not force it: TTLs are
    // absolute expiries and the walk below reconciles with Game.creeps,
    // recomputing only dirty keys. The per-tick path never iterates counts
    // (incCountsIntact is test-only) and never decrements a minTTL.
    // Snapshot validity alone must never trigger a rebuild. Consecutive and
    // skipped ticks reconcile absolute expiries through the incremental path.
    if (CREEP_COUNT_CACHE.needsFullRebuild) {
        fullRebuildCreepCountCache(currentTick, keyCache, gen, t0);
        cleanupCreepCountKeyCache(keyCache, gen);
        return;
    }
    // Adopt the current counts object (identity may have been wrapped by a
    // caller/test) without rebuilding; incRecomputeKey writes through it.
    CREEP_COUNT_CACHE.incCounts = CREEP_COUNT_CACHE.counts;

    // No per-tick decrement: TTLs are stored as absolute expiry ticks.

    const contribByName = CREEP_COUNT_CACHE.contribByName;
    const dirtyKeys = {};
    // Creep objects are recreated every tick, so the remote scan and the
    // harvester map are rebuilt from the current objects (same order and
    // filters as a full rebuild). Only the count buckets are incremental.
    const harvesterBySource = CREEP_COUNT_CACHE.harvesterBySource = {};
    const remoteScan = CREEP_COUNT_CACHE.remoteScan = {};
    let lastPrevOrder = -1;

    eachGameCreep((name, creep, creepOrder) => {
        let next = null;
        if (creep && creep.my) {
            const mem = creep.memory;
            if (!mem.recycling && !mem.idleMil) {
                next = processCreepForCache(creep, keyCache, gen, creepOrder);
            }
        }
        const prev = contribByName[name];
        if (!next) {
            // Excluded (recycling, idleMil, waitFor squad) or not mine.
            if (prev) incRemoveContribution(name, dirtyKeys);
            return;
        }
        indexRemoteCreep(remoteScan, creep);
        if (next.sourceId) harvesterBySource[next.sourceId] = creep;

        if (!prev) {
            incAddContribution(name, next, dirtyKeys);
            next.seenGen = gen;
            return;
        }
        if (prev.sourceId !== next.sourceId || !incSameKeys(prev.keys, next.keys)) {
            // Rekeyed: drop the old memberships and add the new ones.
            incRemoveContribution(name, dirtyKeys);
            incAddContribution(name, next, dirtyKeys);
            next.seenGen = gen;
            return;
        }

        // Relative order of surviving creeps normally never changes, so a
        // shifted index alone does not dirty any key. An actual inversion
        // does (tie-breaks depend on it): dirty only this creep's keys --
        // incRecomputeKey rescans each affected bucket, so dirtying every
        // key (the old global `reordered` path) is unnecessary O(keys) work.
        // A pending-spawn placeholder has order Infinity (not a Game.creeps
        // index); it cannot invert survivors and must not poison
        // lastPrevOrder, otherwise the next live creep falsely dirties all.
        if (typeof prev.order !== 'number' || prev.order === Infinity) {
            // Skip order tracking; the expiry comparison below dirties its
            // keys if it transitioned from spawning to live.
        } else if (prev.order < lastPrevOrder) {
            incMarkDirty(dirtyKeys, prev.keys);
        } else {
            lastPrevOrder = prev.order;
        }

        // Compare absolute expiry, not the relative ttl, because ttl moves
        // every tick while expiry is constant for an unchanged creep.
        const expiry = next.ttl === Infinity ? Infinity : currentTick + next.ttl;
        if (prev.expiry !== expiry || prev.bodyLen !== next.bodyLen || prev.atDest !== next.atDest) {
            incMarkDirty(dirtyKeys, prev.keys);
        }
        prev.ttl = next.ttl;
        prev.expiry = expiry;
        prev.bodyLen = next.bodyLen;
        prev.atDest = next.atDest;
        prev.order = next.order;
        prev.keys = next.keys;
        prev.seenGen = gen;
    });

    // Anything not seen this tick is gone from Game.creeps.
    for (const name in contribByName) {
        if (contribByName[name].seenGen !== gen) incRemoveContribution(name, dirtyKeys);
    }

    for (const key in dirtyKeys) incRecomputeKey(key);

    cleanupCreepCountKeyCache(keyCache, gen);
    CREEP_COUNT_CACHE.incCounts = CREEP_COUNT_CACHE.counts;
    CREEP_COUNT_CACHE.snapshotValid = true;
    CREEP_COUNT_CACHE.tick = currentTick;
    CREEP_COUNT_CACHE.snapshotTick = currentTick;
    if (typeof noteHot === 'function') noteHot('cnt', 'emp', Game.cpu.getUsed() - t0);
}

function getRemoteHarvesterForSource(sourceId) {
    if (!sourceId) return undefined;
    updateCreepCountCache();
    return CREEP_COUNT_CACHE.harvesterBySource[sourceId];
}

function ensureRemoteScanBucket(scan, colony) {
    let bucket = scan[colony];
    if (!bucket) {
        bucket = scan[colony] = {
            harvesters: [],
            haulersBySource: {},
            occupiedSources: new Set(),
            liveRemoteRooms: new Set(),
        };
    }
    return bucket;
}

function indexRemoteCreep(scan, creep) {
    const mem = creep.memory;
    const colony = mem.colony;
    if (!colony) return;
    const role = mem.role;
    if (role === 'remoteHarvester') {
        const bucket = ensureRemoteScanBucket(scan, colony);
        const source = mem.other && mem.other.source;
        if (source) {
            bucket.occupiedSources.add(source);
            bucket.harvesters.push(creep);
        }
        if (mem.destination) bucket.liveRemoteRooms.add(mem.destination);
    } else if (role === 'reserver' && mem.destination) {
        ensureRemoteScanBucket(scan, colony).liveRemoteRooms.add(mem.destination);
    } else if (role === 'remoteHauler') {
        const other = mem.other;
        const sid = other && other.source;
        if (!sid) return;
        const bucket = ensureRemoteScanBucket(scan, colony);
        if (!bucket.haulersBySource[sid]) bucket.haulersBySource[sid] = [];
        bucket.haulersBySource[sid].push(creep);
        if (other.remoteRoom) bucket.liveRemoteRooms.add(other.remoteRoom);
    }
}

function getColonyRemoteCreepScan() {
    updateCreepCountCache();
    return CREEP_COUNT_CACHE.remoteScan || {};
}

function primeCreepCounts() {
    updateCreepCountCache();
}

function buildCountKeys(role, room, colony, destination, operation, assignment, waveSize, loadout) {
    const keys = [
        `${role}_noDest_noOp_noColony`,
    ];
    if (!destination || destination === room) {
        keys.push(`${role}_${room}_noDest_noOp`);
    }
    if (operation) {
        if (!destination || destination === room) {
            keys.push(`${role}_${room}_noDest_${operation}`);
        }
        keys.push(`${role}_noDest_${operation}`);
    }
    if (assignment) keys.push(`${role}_${assignment}`);
    if (destination) keys.push(`${role}_${destination}_noOp`);
    if (destination && operation) keys.push(`${role}_${destination}_${operation}`);
    if (colony) keys.push(`${role}_noDest_noOp_${colony}`);
    if (waveSize > 1) {
        if (destination) keys.push(`${role}_${destination}_noOp_w:${waveSize}`);
        if (operation) keys.push(`${role}_noDest_${operation}_w:${waveSize}`);
        if (destination && operation) keys.push(`${role}_${destination}_${operation}_w:${waveSize}`);
    }
    if (loadout && destination && operation) {
        keys.push(`${role}_${destination}_${operation}_l:${loadout}`);
        if (waveSize > 1) {
            keys.push(`${role}_${destination}_${operation}_w:${waveSize}_l:${loadout}`);
        }
    }
    return keys;
}

function processCreepForCache(creep, keyCache, gen, order) {
    // One memory read and one room read per creep. The old path built an
    // 8-field string per creep per tick just to check the key cache (hot
    // tag `cnt`, ~5.7 CPU/tick at ~470 creeps); fields are compared instead.
    // The incremental cache also needs the per-creep contribution so it can
    // add/drop/rekey only changed creeps without rebuilding every bucket.
    const mem = creep.memory;
    const misc = mem.misc;
    const waitFor = misc && misc.waitFor;
    if ((waitFor > 1 || (misc && misc.sealed) || mem.initialFormUp)
        && !waitForSquadCountsTowardCap(creep)) {
        return null;
    }
    const roomName = creep.room.name;
    const role = mem.oldRole || mem.role || '';
    const destination = mem.destination || roomName;
    const room = roomName || mem.colony;
    const colony = mem.colony || roomName;
    const operation = mem.operation || '';
    const assignment = mem.assignment
        || (mem.other && mem.other.source)
        || '';
    const waveSize = misc ? (misc.committedSize || misc.waitFor || 0) : 0;
    const loadout = (misc && misc.loadout) || '';
    const sourceId = mem.role === 'remoteHarvester' ? (mem.other && mem.other.source) : '';
    let cached = keyCache[creep.name];
    if (!cached || cached.role !== role || cached.room !== room || cached.colony !== colony
        || cached.destination !== destination || cached.operation !== operation
        || cached.assignment !== assignment || cached.waveSize !== waveSize || cached.loadout !== loadout) {
        cached = keyCache[creep.name] = {
            role, room, colony, destination, operation, assignment, waveSize, loadout,
            keys: buildCountKeys(role, room, colony, destination, operation, assignment, waveSize, loadout)
        };
    }
    cached.gen = gen;

    const spawning = creep.spawning;
    const ttl = spawning ? Infinity : (creep.ticksToLive || Infinity);
    if (spawning || cached.bodyLen == null) cached.bodyLen = creep.body.length;
    const bodyLen = cached.bodyLen;
    const dest = mem.destination;
    const atDest = !!(dest && !spawning && roomName === dest);
    const keys = cached.keys;
    const contribution = {
        keys: keys,
        ttl: ttl,
        bodyLen: bodyLen,
        atDest: atDest,
        sourceId: sourceId,
        order: order || 0,
        role: role,
        room: room,
        colony: colony,
        destination: destination,
        operation: operation,
        assignment: assignment,
        waveSize: waveSize,
        loadout: loadout
    };
    return contribution;
}

function countLookupKey(role, room, destination, operation, colony, assignment, waitFor, loadout) {
    const colonyKey = colony && (typeof colony === 'string' ? colony : colony.name);
    // Callers may pass a room name or a Room. room.name on a string was
    // undefined and produced a key that never matched any bucket.
    const roomKey = room && (typeof room === 'string' ? room : room.name);
    let key;
    if (assignment) key = `${role}_${assignment}`;
    else if (!destination && !operation && !assignment && colonyKey) key = `${role}_noDest_noOp_${colonyKey}`;
    else if (!destination && !operation && !assignment && roomKey) key = `${role}_${roomKey}_noDest_noOp`;
    else if (roomKey && operation && !destination && !assignment) key = `${role}_${roomKey}_noDest_${operation}`;
    else if (destination && !operation) key = `${role}_${destination}_noOp`;
    else if (!destination && operation) key = `${role}_noDest_${operation}`;
    else if (destination && operation) key = `${role}_${destination}_${operation}`;
    else if (!destination && !operation && !room) key = `${role}_noDest_noOp_noColony`;
    else return '';
    if (waitFor > 1 && !assignment && (destination || operation)) key += `_w:${waitFor}`;
    if (loadout && destination && operation) key += `_l:${loadout}`;
    return key;
}

function getCreepCount(room = undefined, role, destination = undefined, operation = undefined, colony = undefined, assignment = undefined, waitFor = undefined, loadout = undefined) {
    updateCreepCountCache();
    const key = countLookupKey(role, room, destination, operation, colony, assignment, waitFor, loadout);
    if (!key) return 0;
    const data = CREEP_COUNT_CACHE.counts[key];
    return data ? data.count : 0;
}

const REPLACEMENT_BUFFER = 80;
const RESERVER_OVERLAP = 80;
const TICKS_PER_ROOM = 50;

function replacementOrigin(room, colony, destination) {
    const colonyKey = colony && (typeof colony === 'string' ? colony : colony.name);
    if (colonyKey) return colonyKey;
    if (room) return typeof room === 'string' ? room : room.name;
    if (destination) return findClosestOwnedRoom(destination, false, MAX_LEVEL);
    return undefined;
}

function replacementHops(origin, destination) {
    if (!origin || !destination || origin === destination) return 0;
    let hops = Game.map.getRoomLinearDistance(origin, destination);
    try {
        const {getMiningRouteRooms} = require('remoteMining');
        const route = getMiningRouteRooms(origin, destination);
        if (route && route.length) hops = Math.max(hops, route.length);
    } catch (e) { /* route cache unavailable */ }
    return hops;
}

// Power relay replacements arrive as the incumbent dies: spawn + travel plus a
// small on-site overlap, not the general 80-tick buffer.
const POWER_REPLACE_OVERLAP = 20;

function replacementLeadTime(role, bodyLen, origin, destination) {
    const spawnTime = 3 * (bodyLen || 1);
    // CLAIM TTL is 600. spawn+travel+80 was 250–320 live overlap (two walkers
    // for half a life). Cap overlap at spawn+80; travelers are ignored via minTTLAtDest.
    if (role === 'reserver') return spawnTime + RESERVER_OVERLAP;
    // Same-room 0-MOVE: spawn + tow to the pad while the incumbent still
    // harvests. 50 ticks missed the truck when it was across the bunker.
    if (role === 'stationaryHarvester') return spawnTime + 120;
    // Power-bank relay: the same lead powerPlan's overlap calendar assumes.
    if (role === 'powerAttacker' || role === 'powerHealer') {
        const powerTravel = (replacementHops(origin, destination) + 1) * TICKS_PER_ROOM;
        return spawnTime + powerTravel + POWER_REPLACE_OVERLAP;
    }
    // Keeper guard and its ranged follower. Lead is spawn time plus the
    // walk, plus a small margin. A sample longer than that walk is ignored.
    if (role === 'SKAttacker' || role === 'invaderKillerSk') {
        const hopTravel = (replacementHops(origin, destination) + 1) * TICKS_PER_ROOM;
        try {
            const mining = require('remoteMining');
            return mining.skGuardReplaceLead(
                bodyLen || mining.SK_GUARD_BODY_PARTS,
                mining.skMeasuredTravel(destination),
                hopTravel
            );
        } catch (e) {
            return spawnTime + hopTravel + 40;
        }
    }
    // +1 hop: walk from spawn to the colony exit (linear distance ignores that).
    const travel = (replacementHops(origin, destination) + 1) * TICKS_PER_ROOM;
    let pull = 0;
    if (destination && (role === 'longbow' || role === 'longbowSquad' || role === 'siegeDuo' || role === 'attacker')) {
        pull = militaryLaunchPull(destination);
    }
    return spawnTime + travel + REPLACEMENT_BUFFER + pull;
}

// Remaining TTL of a count entry, derived from its absolute expiry. Entries
// stay plain data (no getters, no shared prototype), so readers go through
// these helpers instead of a minTTL property.
function countEntryTTL(entry) {
    return entry.minExpiry === Infinity ? Infinity : entry.minExpiry - Game.time;
}

function countEntryTTLAtDest(entry) {
    return entry.minExpiryAtDest === Infinity ? Infinity : entry.minExpiryAtDest - Game.time;
}

function creepExpiringSoon(room = undefined, role, destination = undefined, operation = undefined, colony = undefined, assignment = undefined, waitFor = undefined, loadout = undefined) {
    updateCreepCountCache();
    const key = countLookupKey(role, room, destination, operation, colony, assignment, waitFor, loadout);
    if (!key) return false;

    const data = CREEP_COUNT_CACHE.counts[key];
    if (!data || data.count <= 0 || data.minExpiry === Infinity) return false;

    // A spawning body has no TTL, so minTTL stays on the camped guard.
    // A queued body is not in the count yet. Either one is the replacement.
    if ((role === 'SKAttacker' || role === 'invaderKillerSk') && destination) {
        try {
            if (require('remoteMining').skReplacementInFlight(role, destination)) return false;
        } catch (e) { /* keep the TTL check */ }
    }

    // Expiry is absolute, so remaining TTL is expiry minus the current tick.
    let ttl = countEntryTTL(data);
    let bodyLen = data.bodyLen;
    if (role === 'reserver' || role === 'remoteHarvester' || role === 'reactorClaimer') {
        // Don't stack a second walker while the live one is still in transit.
        // reactorClaimer lives 600; hops*50 lead time is >600 so every
        // fresh body looked "expiring" and a second one queued on the pad.
        if (data.minExpiryAtDest === Infinity) return false;
        ttl = countEntryTTLAtDest(data);
        bodyLen = data.bodyLenAtDest || bodyLen;
    }

    const origin = replacementOrigin(room, colony, destination);
    return ttl <= replacementLeadTime(role, bodyLen, origin, destination);
}

function getBodyAbilityPower(room, role) {
    const generated = new generator(room.level, role, room).generateBody();
    return abilityPower(generated.body);
}


function haulerCarryCapacity(creep) {
    if (creep.spawning) {
        let carry = 0;
        for (let i = 0; i < creep.body.length; i++) {
            if (creep.body[i].type === CARRY) carry++;
        }
        return carry * CARRY_CAPACITY;
    }
    return creep.getActiveBodyparts(CARRY) * CARRY_CAPACITY;
}

/**
 * spawnCreep OK is not in Game.creeps until next tick. Count it now so the
 * same-tick queue builders do not re-queue the slot it just filled.
 */
function notePendingSpawn(name, memory, body, roomName) {
    try {
        updateCreepCountCache();
        const fake = {
            name: name,
            id: undefined,
            my: true,
            spawning: true,
            memory: memory,
            body: body || [],
            room: {name: roomName},
            ticksToLive: undefined,
        };
        // Recycling and idle military are excluded from counts, as in updateCreepCountCache.
        // Incremental add: the pending body joins the key index so counts stay
        // exact without a rebuild. Pending bodies have no TTL, so order is moot.
        if (!memory.recycling && !memory.idleMil) {
            const cache = CREEP_COUNT_CACHE;
            const contrib = processCreepForCache(fake,
                cache.keysByName || (cache.keysByName = {}), cache.keyGen || 0, Infinity);
            const dirty = {};
            incRemoveContribution(name, dirty);
            if (contrib) incAddContribution(name, contrib, dirty);
            for (const key in dirty) incRecomputeKey(key);
        }
        indexRemoteCreep(CREEP_COUNT_CACHE.remoteScan || (CREEP_COUNT_CACHE.remoteScan = {}), fake);
        // Keep the live harvester if one already owns the source.
        if (memory.role === 'remoteHarvester' && memory.other && memory.other.source) {
            const bySource = CREEP_COUNT_CACHE.harvesterBySource;
            if (!bySource[memory.other.source]) bySource[memory.other.source] = fake;
        }
    } catch (e) {
        if (typeof log !== 'undefined' && log.e) log.e(`notePendingSpawn ${name}: ${e && e.message || e}`);
    }
}

function invalidateCreepCountCache() {
    CREEP_COUNT_CACHE.needsFullRebuild = true;
    CREEP_COUNT_CACHE.tick = 0;
    // Force the next update to be a full rebuild. This (and the first-ever
    // prime, when no snapshot exists) is the only path to
    // fullRebuildCreepCountCache; consecutive/skipped ticks stay incremental.
    CREEP_COUNT_CACHE.snapshotTick = -1;
    CREEP_COUNT_CACHE.snapshotValid = false;
    SQUAD_STAT_CACHE.tick = 0;
}

// Idle reuse and forming waitFor bumps change a few creeps' keys. The
// incremental path already rekeys those contributions; a full 480-creep
// census rebuild is not required. Clearing tick/snapshotValid makes the
// next getCreepCount this tick walk incrementally instead of returning
// the stale same-tick snapshot.
function markCreepCountStale() {
    CREEP_COUNT_CACHE.tick = 0;
    CREEP_COUNT_CACHE.snapshotValid = false;
    SQUAD_STAT_CACHE.tick = 0;
}

module.exports = {
    getCreepCount,
    getRemoteHarvesterForSource,
    getColonyRemoteCreepScan,
    primeCreepCounts,
    creepExpiringSoon,
    countEntryTTL,
    countEntryTTLAtDest,
    replacementLeadTime,
    getBodyAbilityPower,
    haulerCarryCapacity,
    invalidateCreepCountCache,
    markCreepCountStale,
    notePendingSpawn,
    eachGameCreep,
    // Harness only: the raw count cache.
    _cacheForTest: () => CREEP_COUNT_CACHE,
    _countsIntactForTest: incCountsIntact,
    _testStatsForTest: () => CACHE_TEST_STATS,
};
