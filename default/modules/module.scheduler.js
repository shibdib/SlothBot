/*
 * Tick scheduler for work that can wait.
 *
 * Defense, towers, military creeps, essential spawning, links, and labs are
 * not gated. Observers are not gated either: an observe() result exists only
 * on the following tick, so skipping the controller drops the vision.
 *
 * Reimplemented ideas, not copied code:
 * - Hivemind stretches low-priority intervals as the bucket falls and stops
 *   them under a floor. Creeps and rooms stay on the always-run priority.
 *   https://github.com/Mirroar/hivemind/blob/master/src/hivemind.ts
 * - Quorum's kernel stops background work as the bucket falls and keeps a
 *   floor under the account limit. Critical processes are a separate queue.
 *   https://github.com/ScreepsQuorum/screeps-quorum/blob/master/src/qos/kernel.js
 *   https://github.com/ScreepsQuorum/screeps-quorum/blob/master/src/qos/scheduler.js
 * - Overmind suspends the whole bot under bucket 500 until the bucket refills.
 *   That would also suspend towers, so this bot only uses the full abort for
 *   non-tower work and still runs towers on that path.
 *   https://github.com/bencbartlett/Overmind/blob/master/src/memory/Memory.ts
 * - TooAngel rotates through rooms and will not start a room once the tick is
 *   already over budget. Room order here rotates for the same reason: the
 *   existing 0.85*limit spawn gate was starving whichever rooms shuffle put last.
 *   https://github.com/TooAngel/screeps/blob/master/src/brain_main.js
 * - screeps-microkernel: CRITICAL always runs; LOW waits for spare limit.
 *   https://github.com/riggs/screeps-microkernel
 */

const FLEX_THROTTLE_AT = 8000;
const FLEX_STOP_AT = 3000;
const INTEL_PER_TICK = 4;
const IDLE_RECHECK = 5;

let snap = null;

function beginTick() {
    const cpu = Game.cpu || {};
    snap = {
        t: Game.time,
        bucket: cpu.bucket != null ? cpu.bucket : 10000,
        limit: cpu.limit || 20,
        tickLimit: cpu.tickLimit || 500,
        intelLeft: INTEL_PER_TICK,
        idleSkips: 0,
        intelDelays: 0,
        flexSkips: 0,
        findHits: 0,
    };
    global._sched = snap;
    return snap;
}

function live() {
    if (!snap || snap.t !== Game.time) beginTick();
    return snap;
}

function note(key) {
    const s = live();
    s[key] = (s[key] || 0) + 1;
}

function nameCode(name) {
    if (!name) return 0;
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h + name.charCodeAt(i) * (i + 1)) % 997;
    return h;
}

function roomPhase(roomName, period) {
    if (!period || period <= 1) return 0;
    return nameCode(roomName) % period;
}

/**
 * Multiplier >= 1. At a full bucket and used CPU under 90% of the account
 * limit this is 1. Past 90% it climbs toward 2 at the limit and is capped at 8.
 * Below `throttleAt` the bucket ratio stretches it further. At or under
 * `stopAt` callers should not run the optional task.
 */
function throttleMultiplier(bucket, used, limit, stopAt, throttleAt) {
    if (!(bucket > stopAt)) return 8;
    let m = 1;
    const start = limit * 0.9;
    if (used > start) {
        const span = Math.max(1, limit - start);
        m = Math.min(4, 1 + (used - start) / span);
    }
    if (bucket < throttleAt) {
        m *= (throttleAt - stopAt) / Math.max(1, bucket - stopAt);
    }
    if (m < 1) return 1;
    return m > 8 ? 8 : m;
}

function flexInterval(base, bucket, used, limit) {
    if (!(bucket > FLEX_STOP_AT)) return 0;
    const m = throttleMultiplier(bucket, used, limit, FLEX_STOP_AT, FLEX_THROTTLE_AT);
    if (m <= 1.05) return base;
    const stretched = Math.round(base * m);
    if (stretched <= base) return base;
    return stretched > 8 ? 8 : stretched;
}

function flexRoomDue(roomName, base) {
    const s = live();
    const interval = flexInterval(base || 1, s.bucket, Game.cpu.getUsed(), s.limit);
    if (interval <= 0) {
        note('flexSkips');
        return false;
    }
    if (interval === 1) return true;
    if ((Game.time % interval) === roomPhase(roomName, interval)) return true;
    note('flexSkips');
    return false;
}

/** Terminals keep their own cadence. Only drop the call while the bucket is rebuilding. */
function terminalAllowed() {
    return live().bucket > FLEX_STOP_AT;
}

/**
 * Telemetry and background sampling (grafana, path network, invariants) run only
 * while the bucket is above the stop floor. Telemetry must never run unconditionally.
 */
function optionalAllowed() {
    return live().bucket > FLEX_STOP_AT;
}

/**
 * Factory planning can wait a tick. A produce() whose cooldown just hit 0
 * still runs so a commodity is not held an extra cycle.
 */
function factoryDue(room) {
    const factory = room && room.factory;
    if (!factory) return false;
    try {
        const mem = factory.memory;
        if (mem && mem.producing && !factory.cooldown) return true;
    } catch (e) { /* memory can throw on a corrupt factory; fall through */
    }
    return flexRoomDue(room.name, 1);
}

/**
 * 0 = do not run the planner this tick. 1 = every tick (a room still needs a hub).
 * 5 is the calm cadence. 10 when the tick is already past 90% of limit or the
 * bucket is under 8000. 20 when already over limit or the bucket is under 5000.
 */
function plannerPeriod(used, limit, bucket, bootstrap) {
    if (bootstrap) return 1;
    if (bucket < 2000) return 0;
    if (used > limit || bucket < 5000) return 20;
    if (used > limit * 0.9 || bucket < 8000) return 10;
    return 5;
}

function intelNeedsRefresh(intel, now, life, period) {
    if (!intel || !intel.microUpdate || !intel.cached) {
        return {due: true, firstVision: !intel || !intel.cached};
    }
    const light = now - intel.microUpdate >= (period || 150);
    const heavy = life ? now - intel.cached >= life : false;
    return {due: light || heavy, firstVision: false, threat: !!intel.threatLevel};
}

function allowNonThreatIntel() {
    const s = live();
    if (s.intelLeft > 0) {
        s.intelLeft--;
        return true;
    }
    note('intelDelays');
    return false;
}

/**
 * Owned-room intel. Threat and first vision are not delayed. Other refreshes
 * share INTEL_PER_TICK slots so a global reset does not rebuild every room
 * on the same tick. Defense still runs invaderCheck on its own pass.
 */
function ownedIntelDue(roomName, intel, now, life) {
    const need = intelNeedsRefresh(intel, now, life, 150);
    if (!need.due) return false;
    if (need.firstVision || need.threat) return true;
    return allowNonThreatIntel();
}

/**
 * Remote / military vision. Live hostiles and an invader core bypass both
 * the 150-tick freshness window and the budget, so a new invader is not
 * waiting on a peaceful room's intel slot after civilians flee. Leftover
 * threat / invaderTTL / invaderCore also bypass so an empty look can clear
 * a stamp that would otherwise keep the remote dead until TTL expires.
 */
function remoteIntelDue(room, intel, now) {
    if (room && (roomHasHostiles(room) || roomHasInvaderCore(room))) return true;
    // A siege dest with our bodies in it is live vision even with eDef=0.
    // Skipping cacheRoomIntel here left INTEL stale and the op line
    // reporting vision=none while the quad stood in W0N4.
    if (room && room.name && typeof Memory !== 'undefined' && Memory
        && Memory.targetRooms && Memory.targetRooms[room.name]) return true;
    if (intel && (
        (intel.threatLevel || 0) > 0
        || ((intel.invaderTTL || 0) > now)
        || ((intel.invaderCore || 0) > now)
    )) return true;
    const need = intelNeedsRefresh(intel, now, 0, 150);
    if (!need.due) return false;
    if (need.firstVision || need.threat) return true;
    return allowNonThreatIntel();
}

function roomHasHostiles(room) {
    if (!room) return false;
    if (room._schedThreatTick === Game.time) return room._schedThreat;
    let threat = false;
    try {
        const cached = room._Hostilecreeps;
        const hostiles = cached || room.hostileCreeps;
        threat = !!(hostiles && hostiles.length);
    } catch (e) {
        threat = true;
    }
    room._schedThreatTick = Game.time;
    room._schedThreat = threat;
    return threat;
}

/**
 * Tiles at Chebyshev distance exactly 1 from any owned spawn, keyed "x,y".
 * Built once per room per tick and rebuilt when the spawn list length changes.
 * Turns the per-creep spawn walk into an O(1) lookup.
 */
function spawnEightSet(room) {
    const spawns = room && room.spawns;
    if (!spawns) return null;
    if (room._spawnEightTick === Game.time && room._spawnEightCount === spawns.length) {
        return room._spawnEightSet;
    }
    const set = Object.create(null);
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!s || !s.my || !s.pos) continue;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                set[(s.pos.x + dx) + ',' + (s.pos.y + dy)] = true;
            }
        }
    }
    room._spawnEightTick = Game.time;
    room._spawnEightCount = spawns.length;
    room._spawnEightSet = set;
    return set;
}

function onSpawnEight(room, x, y) {
    const set = spawnEightSet(room);
    return !!set && set[x + ',' + y] === true;
}

function spawnJobExempt(mem, pos) {
    if (!mem) return false;
    if (mem.military || mem.grouped || mem.holdPortal) return true;
    if (mem.role === 'hubManager') return true;
    if (mem.onContainer || mem.inPosition || mem.inPlace) return true;
    if (mem.role === 'fastFiller') {
        const seat = mem.seat || (mem.other && mem.other.seatX != null
            ? {x: mem.other.seatX, y: mem.other.seatY} : null);
        if (seat && pos && pos.x === seat.x && pos.y === seat.y) return true;
    }
    return false;
}

function roomHasInvaderCore(room) {
    if (!room) return false;
    if (room.invaderCore) return true;
    const structures = room.structures;
    if (!structures || !structures.length) return false;
    const coreType = typeof STRUCTURE_INVADER_CORE !== 'undefined' ? STRUCTURE_INVADER_CORE : 'invaderCore';
    for (let i = 0; i < structures.length; i++) {
        if (structures[i] && structures[i].structureType === coreType) return true;
    }
    return false;
}

function roleMustRun(role) {
    if (!role) return true;
    if (typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.indexOf(role) !== -1) return true;
    const r = String(role).toLowerCase();
    if (r.indexOf('claim') !== -1 || r.indexOf('reserv') !== -1) return true;
    return false;
}

/**
 * Pure idle decision. The idle getter already skips the role; this skips the
 * getter itself (say, yield scan, body scan) on 4 of 5 ticks once the creep
 * has been parked. Combat, claim, injured, exit, nuke, and threatened creeps
 * always fall through.
 */
function idleSkipAllowed(f) {
    if (!f || f.combat || f.military || f.recycling || f.operation || f.trailer || f.spawning) return false;
    if (roleMustRun(f.role)) return false;
    if (f.ttl >= 1485) return false;
    if (!(f.hitsMax > 0) || f.hits < f.hitsMax) return false;
    if (!f.idleSet || !(f.idleUntil > f.time)) return false;
    if (f.onExit || f.fleeNuke || f.threat) return false;
    // Sitting on a spawn's 8 tiles jams the egg. Keep running the idle
    // getter until the creep steps off. Hub / fastfill seats stay.
    if (f.onSpawnExit && !f.spawnJob) return false;
    const recheck = f.recheck || IDLE_RECHECK;
    if (((f.nameCode || 0) + f.time) % recheck === 0) return false;
    return true;
}

function economyIdleSkip(creep) {
    try {
        if (!creep || !creep.memory || creep.spawning) return false;
        const mem = creep.memory;
        if (roleMustRun(mem.role) || mem.military || mem.recycling || mem.operation || mem.trailer) return false;
        if ((creep.ticksToLive || 0) >= 1485) return false;
        if (!(creep.hitsMax > 0) || creep.hits < creep.hitsMax) return false;
        const heap = global.CREEP_HEAP && global.CREEP_HEAP[creep.name];
        if (!heap || !heap.idleSet || !(heap.idle > Game.time)) return false;
        const pos = creep.pos;
        if (pos && (pos.x === 0 || pos.y === 0 || pos.x === 49 || pos.y === 49)) return false;
        if (pos && onSpawnEight(creep.room, pos.x, pos.y) && !spawnJobExempt(mem, pos)) return false;
        if (mem.fleeNukeTime) return false;
        if (((nameCode(creep.name) + Game.time) % IDLE_RECHECK) === 0) return false;
        const room = creep.room;
        const intel = (typeof INTEL !== 'undefined' && room) ? INTEL[room.name] : null;
        if ((intel && intel.threatLevel) || roomHasHostiles(room)) return false;
        note('idleSkips');
        return true;
    } catch (e) {
        return false;
    }
}

/** Rotate the start room so the 0.85*limit spawn gate does not stick on one end of the list. */
function rotatedNames(names) {
    const buf = global._roomRotate || (global._roomRotate = []);
    buf.length = 0;
    if (!names || !names.length) return buf;
    const n = names.length;
    const start = n < 2 ? 0 : Game.time % n;
    for (let i = 0; i < n; i++) buf.push(names[(start + i) % n]);
    return buf;
}

module.exports = {
    FLEX_THROTTLE_AT,
    FLEX_STOP_AT,
    INTEL_PER_TICK,
    IDLE_RECHECK,
    beginTick,
    note,
    nameCode,
    roomPhase,
    throttleMultiplier,
    flexInterval,
    flexRoomDue,
    terminalAllowed,
    optionalAllowed,
    factoryDue,
    plannerPeriod,
    intelNeedsRefresh,
    allowNonThreatIntel,
    ownedIntelDue,
    remoteIntelDue,
    idleSkipAllowed,
    economyIdleSkip,
    onSpawnEight,
    spawnJobExempt,
    rotatedNames,
};
