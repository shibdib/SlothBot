/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Per-room SK threat picture (once per tick) and measured SK-role CPU.
 * Civilians idle / spook / skSafety read this instead of scanning the room.
 */

'use strict';

const SK_SPOOK_RANGE = 4;
const SK_SPOOK_SPAWN = 13;
const SK_SPOOK_FLEE = 14;
const SK_SHOT_RANGE = 3;
// Guard should kill a keeper well before this; civilians fleeHome if it lasts.
const SK_KEEPER_FLEE_ALIVE = 40;
const SK_GUARD_COVER_RANGE = 7;
const ROLE_EMA = 0.3;

let cacheTick = -1;
const cache = Object.create(null);
let computeCount = 0;
const roleAvg = Object.create(null);
const keeperSeen = Object.create(null);
const keeperSeenRoom = Object.create(null);

function cheb(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function posXY(obj) {
    if (!obj) return null;
    if (obj.pos && (obj.pos.inRangeTo || (obj.pos.x != null && obj.pos.y != null))) return obj.pos;
    if (obj.x != null && obj.y != null) return obj;
    return obj.pos || null;
}

function rangeTo(a, b) {
    const pa = posXY(a);
    const pb = posXY(b);
    if (!pa || !pb) return 99;
    if (pa.getRangeTo) return pa.getRangeTo(pb);
    if (pb.getRangeTo) return pb.getRangeTo(pa);
    const ax = pa.x;
    const ay = pa.y;
    const bx = pb.x;
    const by = pb.y;
    if (ax == null || ay == null || bx == null || by == null) return 99;
    return cheb(ax, ay, bx, by);
}

function inRange(pos, target, range) {
    if (target && target.pos && target.pos.inRangeTo) return target.pos.inRangeTo(pos, range);
    if (target && target.inRangeTo) return target.inRangeTo(pos, range);
    if (pos && pos.inRangeTo) return pos.inRangeTo(posXY(target) || target, range);
    return rangeTo(pos, target) <= range;
}

function roomLooksSk(room) {
    if (!room) return false;
    if (room.memory && room.memory.sk) return true;
    const intel = typeof INTEL !== 'undefined' && INTEL[room.name];
    if (intel && intel.sk) return true;
    if (global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(room.name)) return true;
    return false;
}

function emptyThreat(roomName, isSk) {
    return {
        tick: typeof Game !== 'undefined' ? Game.time : 0,
        roomName: roomName || '',
        isSk: !!isSk,
        keepers: [],
        keeperAlive: false,
        keeperAliveTicks: 0,
        armedHostiles: [],
        armedHostile: false,
        lairs: [],
        soonestSpawn: null,
        sources: [],
        guardOnSite: false,
        guard: null,
        invaderCore: false,
        stamp: isSk ? 'sk' : '',
    };
}

function keepersOf(room) {
    if (room._skCreepsTick === Game.time && room._skCreeps) return room._skCreeps;
    const found = [];
    const creeps = room.creeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        const owner = c && c.owner && c.owner.username;
        if (owner === 'Source Keeper') found.push(c);
    }
    room._skCreeps = found;
    room._skCreepsTick = Game.time;
    return found;
}

function isArmed(creep) {
    if (!creep) return false;
    if (creep.hasActiveBodyparts) {
        return !!(creep.hasActiveBodyparts(ATTACK) || creep.hasActiveBodyparts(RANGED_ATTACK));
    }
    return false;
}

// Only prune keepers last seen in this room. Another room's keepers are not in
// liveIds, and dropping them reset their alive age every time a different
// room's threat was built.
function pruneKeeperSeen(liveIds, roomName) {
    for (const id in keeperSeen) {
        if (keeperSeenRoom[id] !== roomName) continue;
        if (!liveIds[id]) {
            delete keeperSeen[id];
            delete keeperSeenRoom[id];
        }
    }
}

function buildThreat(room) {
    computeCount++;
    const threat = emptyThreat(room.name, true);
    const keepers = keepersOf(room);
    const liveIds = Object.create(null);
    let maxAlive = 0;
    const stampParts = [];
    for (let i = 0; i < keepers.length; i++) {
        const k = keepers[i];
        if (!k || !k.pos) continue;
        const id = k.id || ('k' + i);
        liveIds[id] = 1;
        if (keeperSeen[id] == null) keeperSeen[id] = Game.time;
        keeperSeenRoom[id] = room.name;
        const ticksAlive = Game.time - keeperSeen[id];
        if (ticksAlive > maxAlive) maxAlive = ticksAlive;
        threat.keepers.push({id: id, x: k.pos.x, y: k.pos.y, pos: k.pos, ticksAlive: ticksAlive, creep: k});
        stampParts.push(id + '@' + k.pos.x + ',' + k.pos.y);
    }
    pruneKeeperSeen(liveIds, room.name);
    threat.keeperAlive = threat.keepers.length > 0;
    threat.keeperAliveTicks = maxAlive;
    if (threat.keeperAlive) noteSkAvoid(room.name, 1);

    const hostiles = room.hostileCreeps || [];
    for (let i = 0; i < hostiles.length; i++) {
        const h = hostiles[i];
        if (!h || !h.pos) continue;
        const owner = h.owner && h.owner.username;
        if (owner === 'Source Keeper') continue;
        if (!isArmed(h)) continue;
        threat.armedHostiles.push({id: h.id, x: h.pos.x, y: h.pos.y, pos: h.pos, creep: h});
    }
    threat.armedHostile = threat.armedHostiles.length > 0;

    const lairs = room.keeperLairs || [];
    let soonest = null;
    for (let i = 0; i < lairs.length; i++) {
        const lair = lairs[i];
        if (!lair || !lair.pos) continue;
        const ticks = lair.ticksToSpawn;
        const row = {id: lair.id, x: lair.pos.x, y: lair.pos.y, pos: lair.pos, ticksToSpawn: ticks, lair: lair};
        threat.lairs.push(row);
        if (typeof ticks === 'number' && (soonest == null || ticks < soonest)) soonest = ticks;
        if (typeof ticks === 'number' && ticks <= 40) stampParts.push('L' + (lair.id || i));
    }
    threat.soonestSpawn = soonest;

    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        if (!src || !src.pos) continue;
        let best = null;
        let bestR = 6;
        for (let j = 0; j < threat.lairs.length; j++) {
            const lair = threat.lairs[j];
            const r = cheb(src.pos.x, src.pos.y, lair.x, lair.y);
            if (r < bestR) {
                bestR = r;
                best = lair;
            }
        }
        threat.sources.push({
            id: src.id,
            x: src.pos.x,
            y: src.pos.y,
            lairId: best ? best.id : null,
            lairTicks: best ? best.ticksToSpawn : null,
        });
    }

    const mine = room.myCreeps || [];
    for (let i = 0; i < mine.length; i++) {
        const c = mine[i];
        if (!c || !c.memory || c.memory.role !== 'SKAttacker') continue;
        if (c.spawning || c.memory.recycling) continue;
        const dest = c.memory.destination || room.name;
        if (dest !== room.name) continue;
        if (!c.memory.arrived && c.room && c.room.name !== room.name) continue;
        const onSite = !!(c.memory.arrived || (c.room && c.room.name === room.name));
        if (!onSite) continue;
        threat.guardOnSite = true;
        threat.guard = {
            id: c.id,
            x: c.pos ? c.pos.x : 0,
            y: c.pos ? c.pos.y : 0,
            pos: c.pos,
            lairId: c.memory.lair,
            keeperId: c.memory.keeper,
            creep: c,
        };
        break;
    }

    threat.invaderCore = !!room.invaderCore;
    threat.stamp = stampParts.join(';');
    return threat;
}

/**
 * Keepers, armed hostiles, soonest lairs, and whether our guard is on site.
 * Built once per room per tick.
 */
function skRoomThreat(room) {
    if (!room) return emptyThreat('', false);
    if (cacheTick !== Game.time) {
        cacheTick = Game.time;
        for (const key in cache) delete cache[key];
    }
    const hit = cache[room.name];
    if (hit) return hit;
    if (!roomLooksSk(room)) {
        const miss = emptyThreat(room.name, false);
        const hostiles = room.hostileCreeps || [];
        for (let i = 0; i < hostiles.length; i++) {
            const h = hostiles[i];
            if (!h || !h.pos || !isArmed(h)) continue;
            miss.armedHostiles.push({id: h.id, x: h.pos.x, y: h.pos.y, pos: h.pos, creep: h});
        }
        miss.armedHostile = miss.armedHostiles.length > 0;
        cache[room.name] = miss;
        return miss;
    }
    const threat = buildThreat(room);
    cache[room.name] = threat;
    return threat;
}

function soonestSpookTicks(threat, pos) {
    if (!threat || !pos) return null;
    let best = null;
    for (let i = 0; i < threat.lairs.length; i++) {
        const lair = threat.lairs[i];
        const ticks = lair.ticksToSpawn;
        if (!(ticks > 0)) continue;
        if (!inRange(pos, lair, SK_SPOOK_RANGE)) continue;
        if (best == null || ticks < best) best = ticks;
    }
    return best;
}

function guardCoversLair(threat, lair) {
    if (!threat || !threat.guardOnSite || !threat.guard) return false;
    if (!lair) return true;
    const g = threat.guard;
    if (g.lairId && lair.id && g.lairId === lair.id) return true;
    if (g.keeperId && threat.keepers.length) {
        for (let i = 0; i < threat.keepers.length; i++) {
            if (threat.keepers[i].id === g.keeperId) {
                return rangeTo(threat.keepers[i], lair) <= SK_GUARD_COVER_RANGE;
            }
        }
    }
    return rangeTo(g, lair) <= SK_GUARD_COVER_RANGE;
}

function nearestSpookLair(threat, pos) {
    if (!threat || !pos) return null;
    let best = null;
    let bestTicks = Infinity;
    for (let i = 0; i < threat.lairs.length; i++) {
        const lair = threat.lairs[i];
        const ticks = lair.ticksToSpawn;
        if (!(ticks > 0) || ticks >= SK_SPOOK_SPAWN) continue;
        if (!inRange(pos, lair, SK_SPOOK_RANGE)) continue;
        if (ticks < bestTicks) {
            bestTicks = ticks;
            best = lair;
        }
    }
    return best;
}

function creepStoreFull(creep) {
    const store = creep && creep.store;
    if (!store || !store[RESOURCE_ENERGY]) return false;
    if (store.getFreeCapacity) return store.getFreeCapacity(RESOURCE_ENERGY) === 0;
    return false;
}

function creepUnderFire(creep, threat) {
    if (!creep) return false;
    if (creep.hits < creep.hitsMax) return true;
    if (!threat) return false;
    const pos = creep.pos;
    for (let i = 0; i < threat.keepers.length; i++) {
        if (rangeTo(pos, threat.keepers[i]) <= SK_SHOT_RANGE) return true;
    }
    for (let i = 0; i < threat.armedHostiles.length; i++) {
        if (rangeTo(pos, threat.armedHostiles[i]) <= SK_SHOT_RANGE) return true;
    }
    return false;
}

/**
 * Parked civilians: a lair within 4 that spawns in under 13 ticks.
 * Guard camping that lair => step aside (keep cargo). No guard => fleeHome.
 * Drop only when the creep is actually under fire.
 * @returns {{drop: boolean, fleeHome?: boolean, stepAside?: boolean, lair?: object}|null}
 */
function civilianSkSpook(creep) {
    if (!creep || !creep.memory) return null;
    const role = creep.memory.role;
    if (role === 'SKAttacker' || role === 'invaderKillerSk') return null;

    if (creep.memory.skSpook) {
        if (creep.memory.skSpook > Game.time) {
            const threat = skRoomThreat(creep.room);
            return {drop: creepUnderFire(creep, threat) && creepStoreFull(creep), fleeHome: true};
        }
        delete creep.memory.skSpook;
    }

    if (!creep.pos || !creep.room) return null;
    const threat = skRoomThreat(creep.room);
    if (!threat.isSk) return null;
    const lair = nearestSpookLair(threat, creep.pos);
    if (!lair) return null;

    const drop = creepUnderFire(creep, threat) && creepStoreFull(creep);
    const keeperTooLong = threat.keeperAliveTicks > SK_KEEPER_FLEE_ALIVE;
    if (threat.guardOnSite && guardCoversLair(threat, lair) && !keeperTooLong) {
        return {drop: drop, stepAside: true, lair: lair};
    }
    creep.memory.skSpook = Game.time + SK_SPOOK_FLEE;
    return {drop: drop, fleeHome: true, lair: lair};
}

/**
 * Ticks a civilian on its work tile may idle. 0 = stay awake.
 * Wake is always before the spook point so skSafety runs on the wake tick.
 */
function civilianIdleTicks(creep, source) {
    if (!creep || !creep.room) return 0;
    const threat = skRoomThreat(creep.room);
    if (threat.keeperAlive || threat.armedHostile) return 0;
    if (threat.isSk && !threat.guardOnSite) return 0;

    let n = Infinity;
    const regen = source && source.ticksToRegeneration;
    if (regen > 0) n = regen;

    if (threat.isSk) {
        const spookTicks = soonestSpookTicks(threat, creep.pos);
        if (spookTicks != null) {
            const untilSpook = spookTicks - SK_SPOOK_SPAWN - 1;
            if (untilSpook < n) n = untilSpook;
        }
    }

    if (!(n > 0) || n === Infinity) return 0;
    return n | 0;
}

function trySkIdle(creep, source, maxTicks) {
    let n = civilianIdleTicks(creep, source);
    if (maxTicks > 0 && n > maxTicks) n = maxTicks;
    if (!(n > 0)) return false;
    if (creep.memory && creep.memory.role) noteSkIdle(creep.memory.role, n);
    if (creep.idleFor) creep.idleFor(n);
    return true;
}

function tileIsSafe(x, y, threat, shotRange) {
    if (!threat) return true;
    const limit = shotRange == null ? SK_SHOT_RANGE : shotRange;
    for (let i = 0; i < threat.keepers.length; i++) {
        if (cheb(x, y, threat.keepers[i].x, threat.keepers[i].y) <= limit) return false;
    }
    for (let i = 0; i < threat.lairs.length; i++) {
        const lair = threat.lairs[i];
        const ticks = lair.ticksToSpawn;
        if (ticks == null || ticks >= SK_SPOOK_SPAWN) continue;
        if (cheb(x, y, lair.x, lair.y) <= limit) return false;
    }
    return true;
}

function inShot(pos, threat, maxRange) {
    if (!pos || !threat || !threat.isSk) return false;
    const limit = maxRange == null ? SK_SHOT_RANGE : maxRange;
    if (!(limit > 0)) return false;
    return !tileIsSafe(pos.x, pos.y, threat, limit);
}

function nearestArmed(threat, pos) {
    if (!threat || !threat.armedHostiles.length || !pos) return null;
    let best = null;
    let bestR = 99;
    for (let i = 0; i < threat.armedHostiles.length; i++) {
        const h = threat.armedHostiles[i];
        const r = rangeTo(pos, h);
        if (r < bestR) {
            bestR = r;
            best = h;
        }
    }
    return best;
}

function noteSkRoleCpu(role, spent) {
    if (!role) return;
    if (!(spent >= 0) || spent > 8) return;
    const prev = roleAvg[role];
    if (!(prev > 0)) roleAvg[role] = spent;
    else roleAvg[role] = prev * (1 - ROLE_EMA) + spent * ROLE_EMA;
}

function noteSkIdle(role, ticks) {
    if (!role || !(ticks > 0)) return;
    if (!(roleAvg[role] > 0)) return;
    const n = ticks > 20 ? 20 : ticks;
    roleAvg[role] *= Math.pow(1 - ROLE_EMA, n);
}

/** Decayed per-role CPU in keeper rooms. Null until a sample lands. */
function skRoleCpu(role) {
    const v = roleAvg[role];
    return v > 0 ? v : null;
}

// Measured per-room "avoid" ticks: ticks workers could not harvest because a
// keeper was alive or the guard was missing. Decayed sum (time constant ~ one
// source regen window). Module-level only; lost on global reset, which just
// falls back to the plain saturation floor.
const AVOID_TAU = 300;
const avoidState = Object.create(null);

function decayedAvoid(row, now) {
    return row.v * Math.exp(-(now - row.t) / AVOID_TAU);
}

/** Record avoided ticks for a room. At most one sample per room per tick. */
function noteSkAvoid(roomName, ticks) {
    if (!roomName || !(ticks > 0)) return;
    const now = Game.time;
    const row = avoidState[roomName];
    if (!row) {
        avoidState[roomName] = {v: ticks, t: now, last: now};
        return;
    }
    if (row.last === now) return;
    row.v = decayedAvoid(row, now) + ticks;
    row.t = now;
    row.last = now;
}

/** Decayed avoid ticks (about per regen window) for a room. 0 until sampled. */
function skAvoidTicks(roomName) {
    const row = avoidState[roomName];
    if (!row) return 0;
    const v = decayedAvoid(row, Game.time);
    return v > 0.5 ? v : 0;
}

function reset() {
    cacheTick = -1;
    for (const key in cache) delete cache[key];
    for (const key in roleAvg) delete roleAvg[key];
    for (const key in keeperSeen) delete keeperSeen[key];
    for (const key in keeperSeenRoom) delete keeperSeenRoom[key];
    for (const key in avoidState) delete avoidState[key];
    computeCount = 0;
}

function computeCalls() {
    return computeCount;
}

module.exports = {
    SK_SPOOK_RANGE,
    SK_SPOOK_SPAWN,
    SK_SPOOK_FLEE,
    SK_SHOT_RANGE,
    SK_KEEPER_FLEE_ALIVE,
    skRoomThreat,
    civilianSkSpook,
    civilianIdleTicks,
    trySkIdle,
    tileIsSafe,
    inShot,
    nearestArmed,
    creepUnderFire,
    noteSkRoleCpu,
    noteSkIdle,
    noteSkAvoid,
    skAvoidTicks,
    skRoleCpu,
    reset,
    computeCalls,
};
