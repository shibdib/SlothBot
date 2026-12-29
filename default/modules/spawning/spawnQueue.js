/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Queue storage, enqueue helpers, merge/sort, and build-queue HUD.
 */

const generator = require('module.bodyGenerator');
const {getCreepCount, creepExpiringSoon, invalidateCreepCountCache} = require('spawnCounts');
const {collectGlobalOperations, releaseAssignmentIfStuck, generatedBodyMissingBoosts} = require('spawnOperations');
const {usableEnergyState} = require('spawnFlow');
const {roomInSpawnRecovery, roomSpawnStarved, roomStorageCanFillSpawns, isRecoverySpawnRole} = require('bodyHelpers');
const {roleNamePrefix} = require('prototype.creep');

let queueCache = {};
const QUEUE_BODY_TTL = 20;
// While the home room is under breach, only these economy roles still spawn
// there. Remote miners, haulers, builders, reservers and the rest wait.
const BREACH_REFILL_ROLES = {hauler: true, shuttle: true, stationaryHarvester: true};
// Waller is a wall-builder. It dies at once under fire, so it is not defence.
const BREACH_EXCLUDED_ROLES = {waller: true};

// Breach state is read by both the queue signature and body prep. Memoize it
// per room per tick so the defense lookup runs once instead of on every call.
let breachCacheTick = -1;
const breachCache = {};

function homeBreachedNow(room) {
    if (breachCacheTick !== Game.time) {
        breachCacheTick = Game.time;
        for (const key in breachCache) delete breachCache[key];
    }
    const key = room.name;
    if (breachCache[key] !== undefined) return breachCache[key];
    let breached = false;
    try {
        breached = !!require('module.defense').homeUnderBreach(room);
    } catch (e) {
        breached = false;
    }
    breachCache[key] = breached;
    return breached;
}

function breachAllows(creep, room) {
    const role = creep.role;
    if (BREACH_REFILL_ROLES[role]) return true;
    if (BREACH_EXCLUDED_ROLES[role]) return false;
    // A rebuild guard protects the rebuild room, not the home room; it is
    // still needed while the home room is breached.
    if (creep.operation === 'rebuild' && (role === 'longbow' || role === 'longbowSquad')) return true;
    if (creep.destination !== room.name) return false;
    return COMBAT_ROLES.includes(role);
}

function miscCacheSegment(misc) {
    if (!misc || !Object.keys(misc).length) return '';
    const parts = [];
    if (misc.boosts && misc.boosts.length) parts.push('b:' + misc.boosts.slice().sort().join(''));
    if (misc.waitFor) parts.push('w:' + misc.waitFor);
    if (misc.loadout) parts.push('l:' + misc.loadout);
    return parts.length ? parts.join('|') : '';
}

function queueCacheKey(role, destination, other, misc, operation, assignment) {
    const reboot = other && other.reboot ? 'reboot' : '';
    const source = (other && other.source) || assignment || '';
    const haulSlot = (other && other.haulSlot != null) ? `_h${other.haulSlot}` : '';
    return `c_${role}_${destination || ''}_${source}_${reboot}${haulSlot}_${miscCacheSegment(misc)}_${operation || ''}`;
}

function eachMyCreep(fn) {
    const pool = global.world && global.world.militaryCreeps;
    if (Array.isArray(pool) && pool.length) {
        for (let i = 0; i < pool.length; i++) {
            const c = pool[i];
            if (c && c.my && c.memory) fn(c);
        }
        return;
    }
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (c && c.my && c.memory) fn(c);
    }
}

function bumpFormingWaitFor(role, destination, operation, waitFor, loadout) {
    if (!(waitFor > 1)) return false;
    let bumped = false;
    eachMyCreep((c) => {
        if (c.memory.initialFormUp || (c.memory.misc && c.memory.misc.sealed)) return;
        const r = c.memory.oldRole || c.memory.role || '';
        if (r !== role) return;
        if ((destination || '') !== (c.memory.destination || '')) return;
        if ((operation || '') !== (c.memory.operation || '')) return;
        if ((loadout || '') !== ((c.memory.misc && c.memory.misc.loadout) || '')) return;
        const cur = c.memory.misc && c.memory.misc.waitFor;
        if (!(cur > 1) || cur >= waitFor) return;
        if (!c.memory.misc) c.memory.misc = {};
        c.memory.misc.waitFor = waitFor;
        bumped = true;
    });
    if (bumped) invalidateCreepCountCache();
    return bumped;
}

function clearRoomRoleQueue(roomName, role) {
    const cache = roomName && CREEP_QUEUES[roomName];
    if (!cache) return;
    for (const key in cache) {
        if (cache[key] && cache[key].role === role) delete cache[key];
    }
}

function clearOpQueueRole(role, destination, operation) {
    const drop = (cache) => {
        if (!cache) return;
        for (const key in cache) {
            const e = cache[key];
            if (!e || e.role !== role) continue;
            if ((e.destination || '') !== (destination || '')) continue;
            if ((e.operation || '') !== (operation || '')) continue;
            delete cache[key];
        }
    };
    drop(CREEP_QUEUES.global);
    for (const roomName in CREEP_QUEUES) {
        if (roomName === 'global') continue;
        drop(CREEP_QUEUES[roomName]);
    }
}

function clearSmallerWaitForWaves(role, destination, operation, waitFor, loadout) {
    if (!(waitFor > 1)) return;
    const drop = (cache) => {
        if (!cache) return;
        for (const key in cache) {
            const e = cache[key];
            if (!e || e.role !== role) continue;
            if ((e.destination || '') !== (destination || '')) continue;
            if ((e.operation || '') !== (operation || '')) continue;
            if ((loadout || '') !== ((e.misc && e.misc.loadout) || '')) continue;
            const w = e.misc && e.misc.waitFor;
            if (w && w < waitFor) delete cache[key];
        }
    };
    drop(CREEP_QUEUES.global);
    for (const roomName in CREEP_QUEUES) {
        if (roomName === 'global') continue;
        drop(CREEP_QUEUES[roomName]);
    }
}

// Power-bank relay crew. powerPlan hires n attackers and 2n healers and times
// replacements to arrive as the incumbents die (lead = spawn + travel plus a
// small overlap). A destination may hold one replacement set on top of the
// plan, never more than 2x, and a queued body counts toward that cap.
const POWER_RELAY_ROLES = {powerAttacker: true, powerHealer: true};

function queuedRelayBodies(role, destination) {
    let n = 0;
    const scan = (cache) => {
        if (!cache) return;
        for (const key in cache) {
            const e = cache[key];
            if (e && e.role === role && e.destination === destination && e.operation === 'power') n++;
        }
    };
    scan(CREEP_QUEUES.global);
    for (const roomName in CREEP_QUEUES) {
        if (roomName === 'global') continue;
        scan(CREEP_QUEUES[roomName]);
    }
    return n;
}

// Live bodies (spawning and pending included) and how many are inside their
// replacement lead time.
function relayCrew(role, destination) {
    const counts = require('spawnCounts');
    const live = counts.getCreepCount(undefined, role, destination, 'power');
    let expiring = 0;
    if (live > 0) {
        counts.eachGameCreep((name, creep) => {
            if (!creep || !creep.my) return;
            const mem = creep.memory;
            if (!mem || mem.recycling) return;
            if ((mem.oldRole || mem.role) !== role) return;
            if (mem.destination !== destination || mem.operation !== 'power') return;
            if (creep.spawning || !(creep.ticksToLive > 0)) return;
            const bodyLen = creep.body ? creep.body.length : 1;
            const lead = counts.replacementLeadTime(role, bodyLen, mem.colony, destination);
            if (creep.ticksToLive <= lead) expiring++;
        });
    }
    return {live, expiring};
}

function queuePowerRelay(spawnInfo) {
    const role = spawnInfo.role;
    const destination = spawnInfo.destination;
    const planned = spawnInfo.numberNeeded;
    const crew = relayCrew(role, destination);
    const queued = queuedRelayBodies(role, destination);
    // Bodies that are not about to die cover the plan; replacements are 1-for-1.
    const fresh = crew.live - crew.expiring;
    const wanted = fresh < planned && crew.live + Math.max(queued, 1) <= planned * 2;
    if (!wanted) {
        // A queued body that would overshoot the plan is dropped.
        if (queued > 0) clearOpQueueRole(role, destination, 'power');
        return false;
    }
    spawnInfo.other.reboot = spawnInfo.rebootCondition;
    const isGlobal = (!spawnInfo.room && spawnInfo.destination) || spawnInfo.global;
    return queueCreep(spawnInfo.room || spawnInfo.colony, spawnInfo.priority + crew.live, {
        role: spawnInfo.role,
        destination: spawnInfo.destination,
        other: spawnInfo.other,
        misc: spawnInfo.misc,
        operation: spawnInfo.operation,
        military: !!spawnInfo.operation,
        assignment: spawnInfo.assignment,
        numberNeeded: spawnInfo.numberNeeded
    }, isGlobal, spawnInfo.closestRoom);
}

// Press jobs target a remote, not a siege, so they have no _spawnWhy line.
// Keep the last queue decision per remote for the spawn-intent check.
function notePressSpawn(assignment, role, reason) {
    if (typeof assignment !== 'string' || assignment.indexOf('press:') !== 0) return;
    if (typeof Memory === 'undefined') return;
    if (!Memory._spawnWhy) Memory._spawnWhy = {};
    Memory._spawnWhy[assignment.slice(6)] = 'press ' + role + ' ' + reason;
}

function noteRebuildGuardSpawn(destination, reason) {
    if (!destination || typeof Memory === 'undefined') return;
    if (!Memory._spawnWhy) Memory._spawnWhy = {};
    Memory._spawnWhy[destination] = 'rebuild guard ' + reason;
}

// Solo rebuild guard: one longbow escorts the rebuild drones against a trivial
// harasser. The generic count check treated any live longbow with the same
// destination/operation as cover, even when it was dying, out of range, or
// lacked ranged parts, so no replacement was ever queued. Check suitability
// and keep the queue entry alive until a usable guard is actually spawned.
function isSoloRebuildGuard(spawnInfo) {
    if (!spawnInfo || spawnInfo.operation !== 'rebuild') return false;
    if (spawnInfo.role !== 'longbow') return false;
    if (!spawnInfo.destination) return false;
    if (spawnInfo.misc && spawnInfo.misc.waitFor > 1) return false;
    return true;
}

let rebuildGuardCheckTick = -1;
const rebuildGuardCheckByRoom = {};

function rebuildGuardSuitable(creep, roomName) {
    if (!creep || !creep.my || !creep.memory) return false;
    if (creep.spawning) return false;
    if (creep.memory.recycling) return false;
    const role = creep.memory.oldRole || creep.memory.role;
    if (role !== 'longbow') return false;
    if (creep.memory.operation !== 'rebuild') return false;
    if (creep.memory.destination !== roomName) return false;
    if (!(creep.hits > 0)) return false;
    if (creep.hitsMax && creep.hits < creep.hitsMax * 0.5) return false;
    if (typeof creep.hasActiveBodyparts === 'function' && !creep.hasActiveBodyparts(RANGED_ATTACK)) return false;
    // A guard about to die is not cover; queue a replacement.
    if (creep.ticksToLive && creep.ticksToLive < 150) return false;
    return true;
}

function hasSuitableRebuildGuard(roomName) {
    if (rebuildGuardCheckTick !== Game.time) {
        rebuildGuardCheckTick = Game.time;
        for (const key in rebuildGuardCheckByRoom) delete rebuildGuardCheckByRoom[key];
    }
    if (rebuildGuardCheckByRoom[roomName] !== undefined) return rebuildGuardCheckByRoom[roomName];
    let found = false;
    eachMyCreep((c) => {
        if (found) return;
        if (rebuildGuardSuitable(c, roomName)) found = true;
    });
    rebuildGuardCheckByRoom[roomName] = found;
    return found;
}

// The rebuild guard is queued in one named home room (nearest owned room with a
// spawn), so a single room's queue owns it and the lease refresh keeps it alive.
let rebuildGuardSpawningTick = -1;
const rebuildGuardSpawningByDest = Object.create(null);

// Per-tick memo: the every-tick escort pass and ensureRebuildGuard both ask
// this for the same destination, and the spawn scan does not change within a
// tick except for the guard ensureRebuildGuard itself starts (recorded below).
function rebuildGuardSpawning(destination) {
    if (rebuildGuardSpawningTick !== Game.time) {
        rebuildGuardSpawningTick = Game.time;
        for (const k in rebuildGuardSpawningByDest) delete rebuildGuardSpawningByDest[k];
    }
    const cacheKey = destination || '';
    if (cacheKey in rebuildGuardSpawningByDest) return rebuildGuardSpawningByDest[cacheKey];
    const found = rebuildGuardSpawningScan(destination);
    rebuildGuardSpawningByDest[cacheKey] = found;
    return found;
}

function rebuildGuardSpawningScan(destination) {
    const rooms = typeof MY_ROOMS !== 'undefined' && Array.isArray(MY_ROOMS) ? MY_ROOMS : [];
    for (let i = 0; i < rooms.length; i++) {
        const room = Game.rooms[rooms[i]];
        if (!room || !room.spawns) continue;
        for (let j = 0; j < room.spawns.length; j++) {
            const spawning = room.spawns[j].spawning;
            if (!spawning || !spawning.name) continue;
            const mem = (typeof Memory !== 'undefined' && Memory.creeps && Memory.creeps[spawning.name]) || null;
            if (!mem) continue;
            const role = mem.oldRole || mem.role;
            if (role !== 'longbow') continue;
            if (mem.operation !== 'rebuild') continue;
            if (mem.destination !== destination) continue;
            return spawning.name;
        }
    }
    return null;
}

function rebuildGuardHome(destination) {
    const rooms = typeof MY_ROOMS !== 'undefined' && Array.isArray(MY_ROOMS) ? MY_ROOMS : [];
    let best = null;
    let bestDist = Infinity;
    let anyIdle = false;
    let nearestEnergy = 0;
    let nearestDist = Infinity;
    let queueHome = null;
    let queueDist = Infinity;
    // Nearest room with an idle spawn. The escort is queued here first so a
    // spawn that can start it now is the one that consumes the entry.
    let idleHome = null;
    let idleDist = Infinity;
    for (let i = 0; i < rooms.length; i++) {
        const room = Game.rooms[rooms[i]];
        if (!room || !room.controller || !room.controller.my) continue;
        if (!room.spawns || !room.spawns.length) continue;
        const dist = Game.map.getRoomLinearDistance(room.name, destination);
        if (dist < nearestDist) {
            nearestDist = dist;
            nearestEnergy = room.energyAvailable || 0;
        }
        // Nearest owned spawn room, idle or busy, owns the queued fallback
        // request when no spawn can take the guard this tick.
        if (dist < queueDist) {
            queueDist = dist;
            queueHome = room;
        }
        let idleSpawn = null;
        for (let j = 0; j < room.spawns.length; j++) {
            if (!room.spawns[j].spawning) { idleSpawn = room.spawns[j]; break; }
        }
        if (!idleSpawn) continue;
        anyIdle = true;
        if (dist < idleDist) {
            idleDist = dist;
            idleHome = room;
        }
        if ((room.energyAvailable || 0) < 200) continue;
        if (dist < bestDist) {
            best = {room, spawn: idleSpawn};
            bestDist = dist;
        }
    }
    return {home: best, anyIdle, nearestEnergy, queueHome: idleHome || queueHome};
}

function queueRebuildGuardFallback(spawnInfo, homeRoom) {
    if (!homeRoom) return false;
    // Solo guard only: drop any duo/squad rebuild entry so the consumer
    // cannot spawn a second guard alongside the queued solo.
    clearOpQueueRole('longbowSquad', spawnInfo.destination, 'rebuild');
    const other = Object.assign({}, spawnInfo.other || {});
    if (spawnInfo.rebootCondition !== undefined) other.reboot = spawnInfo.rebootCondition;
    const misc = Object.assign({}, spawnInfo.misc || {});
    misc.boosts = [];
    // Mark by construction: prepareQueueItems forces the small unboosted
    // fallback body for soloGuard entries instead of the generator body
    // that the missing-boosts gate dropped.
    misc.soloGuard = true;
    // Store the durable request in the shared global bucket, not one room's
    // queue. A room-bucket entry for a foreign destination was never picked
    // up by that room's spawner, so the guard stayed queued forever. The
    // global entry is visible to every eligible home spawn (getQueue
    // re-injects it for the closest owned spawn room) and the spawn that
    // services the destination consumes it. queueCreep dedupes by cacheKey
    // and refreshes the lease on re-assert, so repeated calls keep one entry.
    return queueCreep(undefined, spawnInfo.priority || PRIORITIES.secondary, {
        role: 'longbow',
        destination: spawnInfo.destination,
        other,
        misc,
        operation: 'rebuild',
        military: true,
        assignment: spawnInfo.assignment,
        numberNeeded: 1
    }, true, true);
}

let rebuildGuardHomeTick = -1;
const rebuildGuardHomeByDest = Object.create(null);

function rebuildGuardHomeCached(destination) {
    if (rebuildGuardHomeTick !== Game.time) {
        rebuildGuardHomeTick = Game.time;
        for (const k in rebuildGuardHomeByDest) delete rebuildGuardHomeByDest[k];
    }
    const key = destination || '';
    if (key in rebuildGuardHomeByDest) return rebuildGuardHomeByDest[key];
    const picked = rebuildGuardHomeCached(destination);
    rebuildGuardHomeByDest[key] = picked;
    return picked;
}

function ensureRebuildGuard(spawnInfo) {
    const destination = spawnInfo.destination;
    if (hasSuitableRebuildGuard(destination)) {
        // A usable guard is live; drop any stale queue entry for this dest.
        clearOpQueueRole(spawnInfo.role, destination, 'rebuild');
        noteRebuildGuardSpawn(destination, 'live');
        return false;
    }
    // Direct spawn: a spawning guard is not "suitable" yet, so check the
    // spawns explicitly or every retry would build a duplicate.
    const spawningName = rebuildGuardSpawning(destination);
    if (spawningName) {
        clearOpQueueRole('longbow', destination, 'rebuild');
        clearOpQueueRole('longbowSquad', destination, 'rebuild');
        noteRebuildGuardSpawn(destination, 'spawning ' + spawningName);
        return true;
    }
    const picked = rebuildGuardHome(destination);
    if (!picked.home) {
        // No spawn can take the guard this tick. Persist it as a normal
        // queued request in the nearest spawn room instead of dropping
        // it: the room's queue consumer spawns it when a spawn frees up
        // (or energy arrives), even if this producer is not called again.
        const queued = queueRebuildGuardFallback(spawnInfo, picked.queueHome);
        noteRebuildGuardSpawn(destination, (picked.anyIdle
            ? 'energy ' + picked.nearestEnergy + '/200'
            : 'no idle spawn') + (queued ? ' queued' : ''));
        return queued;
    }
    const home = picked.home.room;
    const spawn = picked.home.spawn;
    // One guard per destination: clear any duo/squad/solo rebuild entry,
    // including the global bucket, so the consumer cannot also spawn a
    // queued solo on another spawn this tick. No new entry is queued: the
    // every-tick pass in spawnGlobal retries here until this succeeds,
    // which bypasses queue sort/lease/body-gen/boost gates that left the
    // queued guard unspawned for hundreds of ticks.
    clearOpQueueRole('longbow', destination, 'rebuild');
    clearOpQueueRole('longbowSquad', destination, 'rebuild');
    const body = rebuildFallbackBody(home, true);
    let name = generateCreepName('longbow', home.level);
    for (let i = 0; i < 5 && Game.creeps[name]; i++) name = generateCreepName('longbow', home.level);
    const other = Object.assign({}, spawnInfo.other || {});
    if (spawnInfo.rebootCondition !== undefined) other.reboot = spawnInfo.rebootCondition;
    const memory = {
        role: 'longbow',
        operation: 'rebuild',
        destination: destination,
        colony: home.name,
        military: true,
        misc: {boosts: []},
        other: other
    };
    if (spawnInfo.assignment) memory.assignment = spawnInfo.assignment;
    const err = spawn.spawnCreep(name, body, {memory});
    if (err === OK) {
        // Record the new guard so later same-tick checks see it as spawning
        // and do not start a duplicate.
        rebuildGuardSpawningByDest[destination || ''] = name;
        noteRebuildGuardSpawn(destination, 'spawning ' + name);
        return true;
    }
    // The queue entries were cleared above for the direct attempt; persist
    // the request again so a failed direct spawn is not a terminal loss.
    const queued = queueRebuildGuardFallback(spawnInfo, home);
    noteRebuildGuardSpawn(destination, 'spawnCreep err ' + err + (queued ? ' queued' : ''));
    return queued;
}

function queueCreepIfNeeded(spawnInfo) {
    _.defaults(spawnInfo, {
        priority: PRIORITIES.secondary,
        numberNeeded: 1,
        misc: {},
        other: {}
    });
    if (spawnInfo.numberNeeded <= 0) return false;

    if (spawnInfo.other.target) spawnInfo.destination = spawnInfo.other.target;

    if (isSoloRebuildGuard(spawnInfo)) {
        return ensureRebuildGuard(spawnInfo);
    }

    if (POWER_RELAY_ROLES[spawnInfo.role] && spawnInfo.operation === 'power'
        && spawnInfo.destination && !spawnInfo.assignment) {
        return queuePowerRelay(spawnInfo);
    }

    const assignment = spawnInfo.assignment || spawnInfo.other.assignment;
    const waveWait = spawnInfo.misc && spawnInfo.misc.waitFor > 1 ? spawnInfo.misc.waitFor : undefined;
    const loadout = spawnInfo.misc && spawnInfo.misc.loadout;
    if (waveWait) {
        bumpFormingWaitFor(spawnInfo.role, spawnInfo.destination, spawnInfo.operation, waveWait, loadout);
        clearSmallerWaitForWaves(spawnInfo.role, spawnInfo.destination, spawnInfo.operation, waveWait, loadout);
    }
    const count = getCreepCount(spawnInfo.room, spawnInfo.role, spawnInfo.destination, spawnInfo.operation, spawnInfo.colony, assignment, waveWait, loadout);
    // Escalating waitFor 2 → 4 uses a different count key. A sealed duo still
    // in the field must cover the slot until replacement lead time, or we
    // spawn a full quad on top of them.
    if (waveWait && spawnInfo.destination && spawnInfo.operation && !assignment) {
        const anyWave = getCreepCount(spawnInfo.room, spawnInfo.role, spawnInfo.destination, spawnInfo.operation, spawnInfo.colony, assignment, undefined, loadout);
        const anyExpiring = creepExpiringSoon(spawnInfo.room, spawnInfo.role, spawnInfo.destination, spawnInfo.operation, spawnInfo.colony, assignment, undefined, loadout);
        // A sealed quad still counts even when its waitFor key no longer
        // matches the queue. That was the unboosted fifth body.
        if (anyWave >= spawnInfo.numberNeeded && !anyExpiring) {
            noteMilitarySpawn(spawnInfo, 'queue skip live=' + anyWave + '/' + spawnInfo.numberNeeded);
            return false;
        }
        if (count === 0 && anyWave > 0 && !anyExpiring) {
            noteMilitarySpawn(spawnInfo, 'queue skip other=' + anyWave);
            return false;
        }
    }
    const global = (!spawnInfo.room && spawnInfo.destination) || spawnInfo.global;

    // 0-MOVE hubManager occupies the hub slot. Spawn only when none exist;
    // low TTL is not a replacement signal (renew in place).
    if (spawnInfo.role === 'hubManager' && count >= spawnInfo.numberNeeded) return false;

    const expireReplace = !spawnInfo.noExpireReplace
        && spawnInfo.role !== 'hubManager'
        && count <= spawnInfo.numberNeeded
        && creepExpiringSoon(spawnInfo.room, spawnInfo.role, spawnInfo.destination, spawnInfo.operation, spawnInfo.colony, assignment, waveWait, loadout);
    if (count < spawnInfo.numberNeeded || expireReplace) {
        spawnInfo.other.reboot = spawnInfo.rebootCondition;
        const queued = queueCreep(spawnInfo.room || spawnInfo.colony, spawnInfo.priority + count, {
            role: spawnInfo.role,
            destination: spawnInfo.destination,
            other: spawnInfo.other,
            misc: spawnInfo.misc,
            operation: spawnInfo.operation,
            military: !!spawnInfo.operation,
            assignment: spawnInfo.assignment,
            numberNeeded: spawnInfo.numberNeeded
        }, global, spawnInfo.closestRoom);
        noteMilitarySpawn(spawnInfo, (queued ? 'queued ' : 'queue kept ') + spawnInfo.role);
        notePressSpawn(assignment, spawnInfo.role, (queued ? 'queued ' : 'queue kept ') + count + '/' + spawnInfo.numberNeeded);
        return queued;
    }
    noteMilitarySpawn(spawnInfo, 'queue skip live=' + count + '/' + spawnInfo.numberNeeded);
    notePressSpawn(assignment, spawnInfo.role, 'queue skip live=' + count + '/' + spawnInfo.numberNeeded);
    return false;
}

// A room queue entry is a lease. Producers re-assert every 5-12 ticks, so an
// entry with no re-assert for this long is a ghost whose producer stopped
// asking. 200 is well under the 300-tick inv.sp alarm.
const QUEUE_LEASE_TICKS = 200;

function expireStaleRoomQueue(roomName) {
    const cache = CREEP_QUEUES[roomName];
    if (!cache) return;
    for (const key in cache) {
        const e = cache[key];
        if (!e) continue;
        // A rebuild guard persists until a suitable guard is live or
        // spawning (ensureRebuildGuard clears it then). The producer is
        // blocked by the queued check in spawnGlobal while this entry
        // exists, so expiring it on the normal lease would drop the
        // request before the consumer ever spawns it.
        if (e.operation === 'rebuild' && (e.role === 'longbow' || e.role === 'longbowSquad')) continue;
        if (Game.time - (e.seen || e.cached || 0) > QUEUE_LEASE_TICKS) delete cache[key];
    }
}

function queueCreep(room = undefined, priority, options = {}, global = undefined, closestRoom = undefined) {
    if (global && !CREEP_QUEUES['global']) CREEP_QUEUES['global'] = {};
    if (room && !CREEP_QUEUES[room.name]) CREEP_QUEUES[room.name] = {};

    let cache = global ? CREEP_QUEUES['global'] : CREEP_QUEUES[room.name];
    if (typeof cache !== 'object') cache = {};

    const cacheKey = queueCacheKey(options.role, options.destination, options.other, options.misc, options.operation, options.assignment);
    const siblingOther = Object.assign({}, options.other || {}, {reboot: !(options.other && options.other.reboot)});
    const siblingKey = queueCacheKey(options.role, options.destination, siblingOther, options.misc, options.operation, options.assignment);
    if (siblingKey !== cacheKey && cache[siblingKey]) delete cache[siblingKey];

    if (cache[cacheKey] && cache[cacheKey].priority <= priority) {
        // Re-assert refreshes the lease. Without this the entry expires.
        cache[cacheKey].seen = Game.time;
        if (options.numberNeeded) cache[cacheKey].numberNeeded = options.numberNeeded;
        return true;
    }
    if (cache[cacheKey]) delete cache[cacheKey];

    if (!global) options.room = room ? room.name : undefined;
    _.defaults(options, {other: {}});

    cache[cacheKey] = {
        cached: Game.time,
        seen: Game.time,
        priority,
        role: options.role,
        assignedSource: options.assignedSource,
        destination: options.destination,
        other: options.other,
        military: COMBAT_ROLES.includes(options.role) || !!options.operation,
        operation: options.operation,
        misc: options.misc,
        global,
        closestRoom,
        assignment: options.assignment,
        numberNeeded: options.numberNeeded || 1,
        cacheKey
    };

    if (global) CREEP_QUEUES['global'] = cache;
    else CREEP_QUEUES[room.name] = cache;

    return true;
}

function generateCreepName(role, level) {
    const prefix = roleNamePrefix(role);
    const lvl = level || 0;
    for (let i = 0; i < 20; i++) {
        const name = prefix + lvl + getRandomInt(100, 999);
        if (!Game.creeps[name]) return name;
    }
    let n = 0;
    let name;
    do {
        name = prefix + lvl + Game.time.toString(36) + n.toString(36);
        n++;
    } while (Game.creeps[name] && n < 50);
    return name;
}

function isWaitForLongbowWave(item) {
    if (!item || !item.misc || !(item.misc.waitFor > 1)) return false;
    const role = item.role || '';
    return role === 'longbowSquad' || role === 'longbow';
}

function waveSpawnDemand(waitFor) {
    if (waitFor >= 4) return 2;
    if (waitFor >= 2) return 1;
    return 0;
}

function maxMilitaryReserve(spawnCount, waitFor) {
    if (spawnCount <= 1) return 0;
    // Quad waves: two bodies at a time. A 2-spawn room locking only one
    // spawn serializes 4 × 150 ticks and the first body leaves ~300 TTL short.
    if (waitFor >= 4) return Math.min(spawnCount, 2);
    if (spawnCount === 2) return 1;
    return 2;
}

function copyQueueEntry(entry, cacheKey) {
    const copy = Object.assign({}, entry);
    copy.other = Object.assign({}, entry.other || {});
    copy.misc = Object.assign({}, entry.misc || {});
    if (copy.misc.boosts) copy.misc.boosts = copy.misc.boosts.slice();
    copy.body = undefined;
    if (copy.waveBody) copy.waveBody = copy.waveBody.slice();
    if (copy.waveNeededBoosts) copy.waveNeededBoosts = Object.assign({}, copy.waveNeededBoosts);
    copy.cacheKey = entry.cacheKey || cacheKey;
    return copy;
}

function clearQueueEntry(cacheKey) {
    if (!cacheKey) return;
    if (CREEP_QUEUES.global) delete CREEP_QUEUES.global[cacheKey];
    for (const roomName in CREEP_QUEUES) {
        if (roomName === 'global' || !CREEP_QUEUES[roomName]) continue;
        delete CREEP_QUEUES[roomName][cacheKey];
    }
}

function markWaitForSpawnBlocked(cacheKey, blocked) {
    if (!cacheKey) return;
    const apply = (cache) => {
        if (!cache || !cache[cacheKey]) return;
        if (blocked) cache[cacheKey].spawnBlocked = Game.time;
        else if (cache[cacheKey].spawnBlocked) delete cache[cacheKey].spawnBlocked;
    };
    apply(CREEP_QUEUES.global);
    for (const roomName in CREEP_QUEUES) {
        if (roomName === 'global') continue;
        apply(CREEP_QUEUES[roomName]);
    }
}

function rawQueueEntry(cacheKey) {
    if (!cacheKey) return null;
    if (CREEP_QUEUES.global && CREEP_QUEUES.global[cacheKey]) return CREEP_QUEUES.global[cacheKey];
    for (const roomName in CREEP_QUEUES) {
        if (roomName === 'global' || !CREEP_QUEUES[roomName]) continue;
        if (CREEP_QUEUES[roomName][cacheKey]) return CREEP_QUEUES[roomName][cacheKey];
    }
    return null;
}

function freezeWaitForWaveBody(cacheKey, body, neededBoosts) {
    const raw = rawQueueEntry(cacheKey);
    if (!raw || !body || !body.length || raw.waveBody) return;
    raw.waveBody = body.slice();
    if (neededBoosts) raw.waveNeededBoosts = Object.assign({}, neededBoosts);
}

function siegeOutranksEconomy(item) {
    if (!item) return false;
    const op = item.operation;
    if (op !== 'roomDenial' && op !== 'stronghold') return false;
    if (item.role !== 'longbow' && item.role !== 'longbowSquad') return false;
    const hold = typeof Memory !== 'undefined' && Memory._boostHold;
    return !!(hold && hold.dest && hold.dest === item.destination);
}

function computeSortPriority(item, room) {
    // A held siege was multiplied by 6 whenever the room was below energy
    // state 2, so wallers, shuttles, and remotes took every spawn. 1.4 is
    // ahead of a shuttle (1.5), lab tech and hauler (2), wallers, and remotes.
    if (siegeOutranksEconomy(item)) return 1.4;
    let sortPriority = item.priority;
    if (roomInSpawnRecovery(room) && !item.operation && item.role === 'shuttle'
        && sortPriority < PRIORITIES.hauler) {
        sortPriority = PRIORITIES.hauler;
    }
    // A rebuild solo guard is the first line of response; top priority.
    if (item.operation === 'rebuild' && item.role === 'longbow') return 1;
    // A rebuild escort is the only thing that lets drones dispatch. Keep it
    // ahead of drones and remotes, and do not apply the siege multiplier that
    // would park it behind local economy and never spawn it.
    if (item.operation === 'rebuild' && (item.role === 'longbow' || item.role === 'longbowSquad')) {
        return Math.max(1, Math.round(Math.min(sortPriority, PRIORITIES.hauler + 0.25) * 10) / 10);
    }
    const waitForWave = isWaitForLongbowWave(item);
    const destOp = item.destination
        && ((Memory.targetRooms && Memory.targetRooms[item.destination])
            || (Memory.auxiliaryTargets && Memory.auxiliaryTargets[item.destination]));
    if (destOp) {
        const milInfo = room.energyInfo;
        const milTrend = (milInfo && milInfo.trend) || 0;
        const milSpare = (milInfo && milInfo.spareIncome) || 0;
        const flowReady = usableEnergyState(room) >= 2 && milTrend >= 0 && milSpare >= 8;
        const reactorFeed = destOp.type === 'reactor'
            && (item.role === 'reactorClaimer' || item.role === 'thoriumHauler');
        if (reactorFeed) {
            // Score pipeline, not a siege. The *6 parked claimers/haulers
            // behind remotes at RCL 6, which never hits energyState 2.
            // Sit after local harvest/haul, ahead of drones and remotes.
            const floor = PRIORITIES.hauler + 0.75;
            const offset = Math.max(0, (item.priority || 0) - PRIORITIES.priority);
            sortPriority = floor + offset * 0.5;
        } else if (flowReady && room.storage) {
            sortPriority *= 0.5;
            // Waves already floor at hauler+0.5. Unboosted military *0.5
            // used to tie haulers (priority 4 → 2).
            sortPriority = Math.max(sortPriority, PRIORITIES.hauler + 0.5);
        } else if (item.military && !waitForWave && destOp.type !== 'power') {
            // Power is income. The siege *6 parked 6k healers behind remotes
            // unless the room was energyState 2 (~500k at RCL 8).
            sortPriority *= 6;
        }
    }
    if (item.operation === 'borderPatrol') {
        // Ahead of the adjacent miner (2.75) and drones (3) that were walking
        // into the fight. Haulers stay at 2. The 3.5 cap lost that slot.
        const cap = (PRIORITIES.adjacentRemoteHarvester || 2.75) - 0.25;
        sortPriority = Math.min(sortPriority, cap);
    }
    if (waitForWave) {
        // Pull waves toward hauler without collapsing every dest to the same
        // slot. Offset is from queued priority so closer dests stay first.
        const floor = PRIORITIES.hauler + 0.5;
        const offset = Math.max(0, (item.priority || 0) - PRIORITIES.priority);
        sortPriority = Math.min(sortPriority, floor + offset * 0.5);
    }
    return Math.max(1, Math.round(sortPriority * 10) / 10);
}

function boostSpawnWaiting(creep) {
    try {
        return require('siegeReserve').spawnWaited(creep);
    } catch (e) {
        return false;
    }
}

function stampSpawnWhy(dest, reason) {
    if (!dest || typeof Memory === 'undefined') return;
    if (!Memory._spawnWhy) Memory._spawnWhy = {};
    Memory._spawnWhy[dest] = reason;
}

function noteMilitarySpawn(info, reason) {
    if (!info) return;
    const op = info.operation;
    if (op !== 'roomDenial' && op !== 'stronghold') return;
    if (info.role !== 'longbow' && info.role !== 'longbowSquad') return;
    stampSpawnWhy(info.destination, reason);
}

// True when the generated body is empty or costs more than the room can ever
// afford. The rebuild guard then uses a small fixed body instead.
function rebuildBodyNeedsFallback(room, info) {
    const body = info && info.body;
    if (!body || !body.length) return true;
    return global.UNIT_COST(body) > room.energyCapacityAvailable;
}

// One RANGED_ATTACK/MOVE pair by default. While the room is in spawn recovery
// or starved, size to energyAvailable so the guard does not block refill spawns.
function rebuildFallbackBody(room, sized) {
    const pairCost = BODYPART_COST[RANGED_ATTACK] + BODYPART_COST[MOVE];
    let pairs = 1;
    if (sized) pairs = Math.min(5, Math.max(1, Math.floor(room.energyAvailable / pairCost)));
    const body = [];
    for (let i = 0; i < pairs; i++) body.push(RANGED_ATTACK, MOVE);
    return body;
}

let guardHomeTick = -1;
const guardHomeByDest = Object.create(null);

// Closest owned room that has a spawn for this destination. The same room
// rebuildGuardHome queues the request from, so eligibility matches.
function guardHomeName(destination) {
    if (guardHomeTick !== Game.time) {
        guardHomeTick = Game.time;
        for (const k in guardHomeByDest) delete guardHomeByDest[k];
    }
    if (destination in guardHomeByDest) return guardHomeByDest[destination];
    let best = null;
    if (destination && typeof Game !== 'undefined' && Game.map && Game.map.getRoomLinearDistance) {
        const rooms = typeof MY_ROOMS !== 'undefined' && Array.isArray(MY_ROOMS) ? MY_ROOMS : [];
        let bestDist = Infinity;
        for (let i = 0; i < rooms.length; i++) {
            const room = Game.rooms[rooms[i]];
            if (!room || !room.controller || !room.controller.my) continue;
            if (!room.spawns || !room.spawns.length) continue;
            const dist = Game.map.getRoomLinearDistance(room.name, destination);
            if (dist < bestDist) {
                bestDist = dist;
                best = room.name;
            }
        }
    }
    guardHomeByDest[destination] = best;
    return best;
}

function isRebuildGuardEntry(entry) {
    return !!entry && entry.operation === 'rebuild' && entry.role === 'longbow'
        && entry.misc && entry.misc.soloGuard;
}

let globalGuardTick = -1;
let globalGuardList = [];

function globalGuardRequests() {
    if (globalGuardTick === Game.time) return globalGuardList;
    globalGuardTick = Game.time;
    globalGuardList = [];
    if (typeof CREEP_QUEUES !== 'undefined' && CREEP_QUEUES && CREEP_QUEUES.global) {
        for (const key in CREEP_QUEUES.global) {
            const entry = CREEP_QUEUES.global[key];
            if (isRebuildGuardEntry(entry)) globalGuardList.push({key, entry});
        }
    }
    return globalGuardList;
}

// Make the shared rebuild-guard request visible to the home room that can
// service the destination even when the global collector skips it. Other
// rooms must not spawn a duplicate.
function injectRebuildGuardRequest(operationQueue, room) {
    if (!room || !room.name) return;
    const requests = globalGuardRequests();
    for (let i = 0; i < requests.length; i++) {
        const key = requests[i].key;
        const entry = requests[i].entry;
        if (!entry || !CREEP_QUEUES.global || CREEP_QUEUES.global[key] !== entry) continue;
        if (guardHomeName(entry.destination) !== room.name) continue;
        let present = false;
        for (const k in operationQueue) {
            const e = operationQueue[k];
            if (!e) continue;
            if (e.operation === 'rebuild' && e.role === 'longbow'
                && e.destination === entry.destination) {
                present = true;
                break;
            }
        }
        if (!present) operationQueue[key] = entry;
    }
}

function prepareQueueItems(merged, room) {
    const items = [];
    const recovery = roomInSpawnRecovery(room);
    // Stocked storage with a filler creep refills the bank, so a low bank alone
    // does not hold back reservers and lab techs.
    const starved = roomSpawnStarved(room) && !roomStorageCanFillSpawns(room);
    // Gated at consumption, before body generation, so queued entries and any
    // future producer are covered. Skipped entries stay queued and expire by lease.
    const breached = homeBreachedNow(room);
    let bodyCpu = 0;
    for (const key in merged) {
        const creep = merged[key];
        // A rebuild escort is the only thing that makes drone dispatch safe.
        // Breach, recovery and bank starvation must not silently drop it.
        const rebuildGuard = creep.operation === 'rebuild'
            && (creep.role === 'longbow' || creep.role === 'longbowSquad');
        if (breached && !rebuildGuard && !breachAllows(creep, room)) {
            if (creep.operation === 'rebuild') stampSpawnWhy(creep.destination, 'rebuild guard dropped breach');
            continue;
        }
        if (recovery) {
            // Haul mode already queued a remote hauler for a miner on a pad.
            // Dropping it here left that pad full while the spawn sat idle.
            const remoteHaul = creep.role === 'remoteHauler';
            if (!rebuildGuard && (creep.operation || (!isRecoverySpawnRole(creep.role) && !remoteHaul))) {
                if (creep.operation === 'roomDenial' || creep.operation === 'stronghold') {
                    stampSpawnWhy(creep.destination, 'recovery skip ' + creep.role);
                }
                continue;
            }
            if (!remoteHaul && !rebuildGuard && creep.destination && creep.destination !== room.name) continue;
        }
        // Lab tech and reserver bodies are larger than a short bank. They
        // wait until a hauler can fill the room.
        if (starved && !rebuildGuard && (creep.role === 'labTech' || creep.role === 'reserver')) continue;
        const target = creep.destination && (creep.other && creep.other.assignment
            ? creep.other.assignment
            : creep.destination);

        const cacheKey = creep.cacheKey || key;
        const waitForWave = isWaitForLongbowWave(creep);
        // Solo rebuild guard is unboosted by construction. The generator's
        // full longbow body (and its neededBoosts) made prepareQueueItems
        // drop the entry on the missing-boosts gate every rebuild: the
        // consumer then spawned economy work on the freed spawn, so the
        // producer-side direct spawn in ensureRebuildGuard never saw an
        // idle spawn. Force the small fallback body and clear boosts so
        // the prepared item is spawnable at top priority (250 energy).
        const soloGuard = rebuildGuard && creep.role === 'longbow'
            && !(creep.misc && creep.misc.waitFor > 1)
            && (!creep.misc || creep.misc.soloGuard || !creep.misc.boosts || !creep.misc.boosts.length);
        if (soloGuard) {
            // A usable or already spawning guard covers the destination, so
            // the shared request has been consumed. Drop it instead of
            // spawning a duplicate from the global bucket.
            if (hasSuitableRebuildGuard(creep.destination)) {
                clearQueueEntry(cacheKey);
                continue;
            }
            if (rebuildGuardSpawning(creep.destination)) continue;
        }
        if (rebuildGuard) {
            const raw = rawQueueEntry(cacheKey);
            if (raw) raw.seen = Game.time;
        }
        let body;
        if (waitForWave && creep.waveBody && creep.waveBody.length) {
            body = creep.waveBody.slice();
            if (creep.waveNeededBoosts) creep.neededBoosts = Object.assign({}, creep.waveNeededBoosts);
        } else {
            const tBody = Game.cpu.getUsed();
            const gen = new generator(room.level, creep.role, room, creep);
            let generatedInfo = gen.generateBody();
            bodyCpu += Game.cpu.getUsed() - tBody;
            if (gen && gen._siegeFail) creep._siegeFail = gen._siegeFail;
            if (soloGuard) {
                generatedInfo = {body: rebuildFallbackBody(room, false), info: {}};
            } else if (rebuildGuard && creep.role === 'longbow' && rebuildBodyNeedsFallback(room, generatedInfo)) {
                generatedInfo = {body: rebuildFallbackBody(room, recovery || starved), info: {}};
            }
            if (!generatedInfo || !generatedInfo.body || !generatedInfo.body.length) {
                // The mineral is on its way to this pad. Unassigning here
                // drops the only room the terminal can ship to.
                const siege = creep.operation === 'roomDenial' || creep.operation === 'stronghold';
                const fail = (generatedInfo && generatedInfo.info && generatedInfo.info._siegeFail)
                    || (creep._siegeFail) || 'no body';
                if (siege && boostSpawnWaiting(creep)) {
                    stampSpawnWhy(creep.destination, 'body waiting ' + fail);
                    if (waitForWave) markWaitForSpawnBlocked(cacheKey, true);
                    continue;
                }
                if (siege) stampSpawnWhy(creep.destination, 'body failed ' + fail);
                if (rebuildGuard) stampSpawnWhy(creep.destination, 'rebuild guard dropped body ' + fail);
                if (waitForWave) markWaitForSpawnBlocked(cacheKey, true);
                releaseAssignmentIfStuck(room, target, 'Unable to generate needed body.', creep);
                continue;
            }
            body = generatedInfo.body;
            if (!body.length) {
                if (rebuildGuard) stampSpawnWhy(creep.destination, 'rebuild guard dropped empty body');
                continue;
            }
            if (generatedInfo.info && generatedInfo.info.neededBoosts) {
                creep.neededBoosts = generatedInfo.info.neededBoosts;
            }
        }
        if (soloGuard) delete creep.neededBoosts;
        if (!soloGuard && generatedBodyMissingBoosts(room, body, creep)) {
            if (rebuildGuard) stampSpawnWhy(creep.destination, 'rebuild guard dropped boosts');
            if (creep.operation === 'roomDenial' || creep.operation === 'stronghold') {
                stampSpawnWhy(creep.destination, 'missing boosts ' + (creep.role || ''));
            }
            if (waitForWave) markWaitForSpawnBlocked(cacheKey, true);
            releaseAssignmentIfStuck(room, target, 'Missing required boosts.', creep);
            continue;
        }

        if (waitForWave) {
            markWaitForSpawnBlocked(cacheKey, false);
            // A dismantle or melee wave is one healer and one weapon per pair.
            // Freezing the first body made waitFor 2 spawn two healers.
            const load = creep.misc && creep.misc.loadout;
            if (load !== 'dismantle' && load !== 'melee') {
                freezeWaitForWaveBody(cacheKey, body, creep.neededBoosts);
            }
        }
        creep.body = body;
        creep.sortPriority = computeSortPriority(creep, room);

        if (waitForWave) {
            const waitFor = creep.misc.waitFor;
            const needed = creep.numberNeeded || waitFor;
            const live = getCreepCount(undefined, creep.role, creep.destination, creep.operation, undefined, undefined, waitFor, creep.misc && creep.misc.loadout);
            creep.remaining = Math.max(0, needed - live);
            creep.wave = true;
            if (creep.remaining <= 0) {
                stampSpawnWhy(creep.destination, 'wave full ' + live + '/' + needed);
                clearQueueEntry(creep.cacheKey || key);
                continue;
            }
            stampSpawnWhy(creep.destination, 'spawn ' + creep.role + ' remaining=' + creep.remaining);
        } else {
            if (creep.role === 'hubManager' && getCreepCount(room, 'hubManager') > 0) {
                clearQueueEntry(creep.cacheKey || key);
                continue;
            }
            creep.remaining = 1;
            creep.wave = false;
            noteMilitarySpawn(creep, 'spawn ' + creep.role + ' remaining=1');
        }

        items.push(creep);
    }
    items.sort((a, b) => a.sortPriority - b.sortPriority);
    if (bodyCpu >= 0.15 && typeof noteHot === 'function') noteHot('q.bd', room.name, bodyCpu);
    return items;
}

function pickActiveWave(items) {
    if (!items || !items.length) return null;
    const waves = [];
    for (let i = 0; i < items.length; i++) {
        if (items[i].wave && items[i].remaining > 0) waves.push(items[i]);
    }
    if (!waves.length) return null;
    let forming = null;
    for (let i = 0; i < waves.length; i++) {
        const w = waves[i];
        const needed = w.numberNeeded || (w.misc && w.misc.waitFor) || 0;
        if (needed && w.remaining < needed) {
            if (!forming || w.sortPriority < forming.sortPriority) forming = w;
        }
    }
    if (forming) return forming;
    let best = waves[0];
    for (let i = 1; i < waves.length; i++) {
        if (waves[i].sortPriority < best.sortPriority) best = waves[i];
    }
    return best;
}

function displayQueue(room, queue) {
    const activeSpawns = room.spawns.filter((s) => s.spawning);
    if (!_.size(queue) && !activeSpawns.length) return;

    let yOffset = 1;
    const x = 35;
    const width = 14;
    const limit = Math.min(5, queue.length);
    let rows = 1 + limit + activeSpawns.length;

    room.visual.rect(x - 0.25, yOffset - 0.75, width + 0.5, (rows * 1.1) + 0.2, {
        fill: '#111111',
        opacity: 0.75,
        stroke: '#333333',
        strokeWidth: 0.05
    });

    room.visual.text('🛠️ Build Queue', x + 0.2, yOffset, {
        color: '#ffffff',
        align: 'left',
        font: 'bold 0.6 Tahoma'
    });
    yOffset += 1.2;

    for (let spawn of activeSpawns) {
        const spawningName = spawn.spawning.name || "";
        const roleName = _.capitalize(spawningName.split("_")[0]);
        const progress = ((spawn.spawning.needTime - spawn.spawning.remainingTime) / spawn.spawning.needTime) * 100;

        room.visual.rect(x, yOffset - 0.4, width, 0.8, {fill: '#222222', opacity: 0.8});
        const fillWidth = Math.max(0, Math.min(width, width * (progress / 100)));
        if (fillWidth > 0) {
            room.visual.rect(x, yOffset - 0.4, fillWidth, 0.8, {fill: '#4CAF50', opacity: 0.6});
        }

        room.visual.text(`Spawning: ${roleName}`, x + 0.2, yOffset + 0.15, {
            color: '#ffffff',
            align: 'left',
            font: 'bold 0.45 Tahoma'
        });
        room.visual.text(`${spawn.spawning.remainingTime}t`, x + width - 0.2, yOffset + 0.15, {
            color: '#dddddd',
            align: 'right',
            font: '0.45 Tahoma'
        });
        yOffset += 1.1;
    }
    for (let i = 0; i < limit; i++) {
        let item = queue[i];
        let cost = global.UNIT_COST(item.body);
        if (!cost) continue;

        const show = item.operation || item.role;
        const countTag = item.remaining > 1 ? ` x${item.remaining}` : '';
        const color = room.energyAvailable >= cost ? '#00B7EB' : '#FF4500';

        room.visual.text(`${i + 1}. ${_.capitalize(show)}${countTag}`, x + 0.2, yOffset, {
            color: color,
            align: 'left',
            font: '0.5 Tahoma'
        });
        const p = item.sortPriority != null ? item.sortPriority : item.priority;
        room.visual.text(`${cost}⚡ P:${p}`, x + width - 0.2, yOffset, {
            color: '#dddddd',
            align: 'right',
            font: '0.5 Tahoma'
        });
        yOffset += 1.1;
    }
}

function queueSignature(operationQueue, roomQueue, room) {
    let sig = (room.level || 0) + ':' + usableEnergyState(room) + ':' + (homeBreachedNow(room) ? 'B' : '') + ':';
    const keys = [];
    if (operationQueue) {
        for (const key in operationQueue) keys.push(key);
    }
    if (roomQueue) {
        for (const key in roomQueue) keys.push(key);
    }
    keys.sort();
    return sig + keys.join(',');
}

function refreshQueueRemaining(items) {
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
        const creep = items[i];
        if (!creep || !creep.wave) continue;
        const waitFor = creep.misc && creep.misc.waitFor;
        const needed = creep.numberNeeded || waitFor;
        const live = getCreepCount(undefined, creep.role, creep.destination, creep.operation, undefined, undefined, waitFor, creep.misc && creep.misc.loadout);
        creep.remaining = Math.max(0, needed - live);
    }
}

function getQueue(room) {
    // Drop ghost room entries before the operation/room merge and signature.
    expireStaleRoomQueue(room.name);
    const cached = queueCache[room.name];
    if (cached && cached.tick === Game.time) return cached.queue;

    const operationQueue = collectGlobalOperations(room);
    injectRebuildGuardRequest(operationQueue, room);
    const roomQueue = CREEP_QUEUES[room.name] || {};
    const sig = queueSignature(operationQueue, roomQueue, room);

    if (cached && cached.sig === sig && cached.builtAt + QUEUE_BODY_TTL > Game.time && cached.queue) {
        refreshQueueRemaining(cached.queue);
        cached.tick = Game.time;
        // RoomVisuals last 1 tick; body gen stays on QUEUE_BODY_TTL.
        displayQueue(room, cached.queue);
        return cached.queue;
    }

    const merged = {};
    for (const key in operationQueue) merged[key] = copyQueueEntry(operationQueue[key], key);
    for (const key in roomQueue) merged[key] = copyQueueEntry(roomQueue[key], key);
    const tPrep = Game.cpu.getUsed();
    const sorted = prepareQueueItems(merged, room);
    const prepSpent = Game.cpu.getUsed() - tPrep;
    if (typeof noteHot === 'function') noteHot('q', room.name, prepSpent);
    queueCache[room.name] = {queue: sorted, tick: Game.time, builtAt: Game.time, sig};
    displayQueue(room, sorted);
    return sorted;
}

function pruneQueueCache() {
    if (Game.time % 1000 === 0) {
        for (const name of Object.keys(queueCache)) {
            if (!Game.rooms[name]) delete queueCache[name];
        }
    }
}

module.exports = {
    queueCacheKey,
    queueCreepIfNeeded,
    computeSortPriority,
    siegeOutranksEconomy,
    queueCreep,
    clearRoomRoleQueue,
    clearOpQueueRole,
    getQueue,
    generateCreepName,
    pruneQueueCache,
    isWaitForLongbowWave,
    pickActiveWave,
    waveSpawnDemand,
    maxMilitaryReserve,
    clearQueueEntry,
    rebuildGuardSpawning,
};
