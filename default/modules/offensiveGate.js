/*
 * Per-room offensive spawn gate, siege abort, and invader-core squad size.
 *
 * A room under 150k stored energy, or under active threat or recently
 * attacked, does not spawn offensive bodies (room denial, stronghold, harass,
 * remoteDenial, contestRemote). Our own rampart state is not a gate: the
 * waller pump's 10M/30M/100M bands protect the home and say nothing about
 * whether this room may send a squad. Threat is read from the signals the
 * defense module already keeps (see originThreat).
 * A harass or remote op already assigned to a room keeps that home and
 * records its wait reason. Remote defense (border patrol) is defense, so it
 * is never gated here. Owned rooms under attack still spawn defenders.
 * One room keeps at most one spawn on that work so a 3-spawn colony cannot
 * spend the whole queue on squads.
 *
 * A siege that loses creeps and never lands a wave backs off. The delay
 * doubles each retry. A siege that never launches a wave within 3000 ticks,
 * or whose body generation fails 20 times, uses the same backoff. An L2
 * invader core stays a duo.
 */

'use strict';

const ENERGY_FLOOR = 150000;
const SPAWN_CAP = 1;
const LOSS_ABORT = 8;
const STALL_TICKS = 3000;
const BODY_FAIL_ABORT = 20;
const BACKOFF_BASE = 1500;
const BACKOFF_CAP = 24000;
const SPREAD_PENALTY = 5;
// Player-scale threat on the origin room. Same floor module.defense uses for
// isRoomUnderPlayerThreat and the early warning. module.threatDecay keeps a
// contact at or above it for THREAT_DECAY_TICKS (200) after the last sighting,
// which is the "recently attacked" window.
const ORIGIN_THREAT_FLOOR = 3;

const OFFENSIVE_OPS = {
    roomDenial: 1,
    stronghold: 1,
    harass: 1,
    remoteDenial: 1,
    guard: 1,
    contestRemote: 1,
};

// Remote ops: committed-home ops that keep their home while they wait.
const SHORT_OPS = {
    harass: 1,
    remoteDenial: 1,
    contestRemote: 1,
};

const NON_COMBAT = {
    scout: 1,
    claimer: 1,
    remoteHauler: 1,
    cleaner: 1,
    drone: 1,
    explorer: 1,
    labTech: 1,
    hauler: 1,
};

function isOffensiveWork(item, ownedDefense) {
    if (!item || ownedDefense) return false;
    if (item.role === 'defender') return false;
    const op = item.operation;
    if (!op || !OFFENSIVE_OPS[op]) return false;
    if (NON_COMBAT[item.role]) return false;
    return true;
}

function ownedDefense(item) {
    if (!item) return false;
    if (item.role === 'defender') return true;
    const dest = item.destination;
    if (!dest || typeof Game === 'undefined' || !Game.rooms) return false;
    const room = Game.rooms[dest];
    const mine = room && room.controller && room.controller.my;
    const listed = typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && MY_ROOM_SET.has(dest);
    if (!mine && !listed) return false;
    if (item.operation === 'guard') return true;
    if (!room) return false;
    if (room.memory && room.memory.dangerousAttack) return true;
    if (room.hostileCreeps && room.hostileCreeps.length) return true;
    return false;
}

function isOffensiveRequest(item) {
    return isOffensiveWork(item, ownedDefense(item));
}

function roomEligible(view) {
    const v = view || {};
    if (v.defense) return true;
    if ((+v.energy || 0) < ENERGY_FLOOR) return false;
    if (v.threat) return false;
    return true;
}

function canStartSpawn(view) {
    const v = view || {};
    if (!v.offensive) return true;
    if (!roomEligible(v)) return false;
    if ((+v.busy || 0) >= SPAWN_CAP) return false;
    return true;
}

function storedEnergy(room) {
    if (!room) return 0;
    try {
        const amt = require('termKeep').warehouseAmount(room, typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy');
        if (amt != null && isFinite(amt)) return amt;
    } catch (e) { /* keeper optional in a harness */
    }
    const storeOf = (s) => (s && s.store && (s.store[typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy'] || s.store.energy)) || 0;
    return storeOf(room.storage) + storeOf(room.terminal);
}

/**
 * Why this origin is under threat now or was attacked recently, or '' when it
 * is quiet. Reuses what module.defense already tracks, no parallel tracker:
 * room.memory.dangerousAttack (armed hostiles present, cleared when they go),
 * a hostile player creep in the room, and the decaying INTEL threat anchor
 * (module.threatDecay.threatHolds), which holds a player-scale contact for
 * 200 ticks after the last sighting.
 */
function originThreat(room) {
    if (!room) return '';
    if (room.memory && room.memory.dangerousAttack) return 'under attack';
    const hostiles = room.hostileCreeps;
    if (hostiles && hostiles.length) {
        for (let i = 0; i < hostiles.length; i++) {
            const o = hostiles[i] && hostiles[i].owner;
            if (o && o.username !== 'Invader' && o.username !== 'Source Keeper') return 'hostile player in room';
        }
    }
    try {
        const intel = (typeof INTEL !== 'undefined' && INTEL) ? INTEL[room.name] : undefined;
        const now = (typeof Game !== 'undefined' && Game.time) || 0;
        if (intel && require('module.threatDecay').threatHolds(intel, now, ORIGIN_THREAT_FLOOR)) return 'recently attacked';
    } catch (e) { /* threatDecay optional in a harness */
    }
    return '';
}

function attackDest(item) {
    return (item && (item.destination || item.target)) || '';
}

/** Harass, remoteDenial, contestRemote: committed-home ops that keep their home while they wait. */
function isShortOpItem(item) {
    return !!(item && SHORT_OPS[item.operation]);
}

function isShortOpRequest(item) {
    return isShortOpItem(item) && isOffensiveRequest(item);
}

/**
 * An origin already committed to this dest (boost hold or a forming wave)
 * must not be unassigned by the energy / threat gate.
 */
function committedAttackOrigin(room, item) {
    const dest = attackDest(item);
    const roomName = room && room.name;
    if (!dest || !roomName || typeof Memory === 'undefined') return false;
    const op = (Memory.targetRooms && Memory.targetRooms[dest])
        || (Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest]);
    if (!op || op.assignedRoom !== roomName) return false;
    // A harass or remote op already assigned here keeps its home. Its waits
    // are recorded by recordShortOpWait instead of unassigning it.
    if (isShortOpItem(item)) return true;

    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    let holdTicks = 3000;
    try {
        const sr = require('siegeReserve');
        if (sr.HOLD_TICKS) holdTicks = sr.HOLD_TICKS;
    } catch (e) { /* reserve optional in a harness */ }
    const hold = Memory._boostHold;
    if (hold && hold.dest === dest && (!hold.room || hold.room === roomName)
        && (now - (hold.tick || 0) < holdTicks)) {
        return true;
    }

    try {
        const counts = require('militaryBudget').opCounts(dest, (item && item.operation) || op.type);
        if (counts && (counts.forming || 0) > 0) return true;
    } catch (e) { /* budget optional in a harness */ }
    return false;
}

function roomView(room) {
    if (!room) return {energy: 0, threat: ''};
    const tick = (typeof Game !== 'undefined') ? Game.time : 0;
    if (tick && room._offViewTick === tick && room._offView) return room._offView;
    const view = {
        energy: storedEnergy(room),
        threat: originThreat(room),
    };
    if (tick) {
        room._offViewTick = tick;
        room._offView = view;
    }
    return view;
}

function empireOffenseOpen() {
    try {
        return require('module.energyGovernor').discretionarySpendAllowed();
    } catch (e) {
        return true;
    }
}

function roomBlocked(room, item) {
    // New offensive bodies wait while the empire energy governor is off.
    // Owned-room defense never reaches this: isOffensiveRequest is false.
    // Named recovery and the staged raw-energy floor block the rest.
    // Harassment sits on the higher floor; siege and denial on the mid one.
    // Our own ramparts are not a gate; threat or a recent attack on the origin is.
    // A hold or forming wave already committed this origin: do not unassign it.
    if (committedAttackOrigin(room, item)) return false;
    if (!empireOffenseOpen()) return true;
    if (!roomEligible(roomView(room))) return true;
    try {
        if (require('hcReadiness').militarySpawnHeld(room, item)) return true;
    } catch (e) { /* readiness optional in a harness */
    }
    return false;
}

/**
 * Why a committed remote op is waiting, or '' when it can proceed. Uses the
 * same energy, threat, and readiness rules as roomBlocked, without the
 * committed-home bypass.
 */
function shortOpWaitReason(room, item) {
    if (!room || !item) return '';
    if (!empireOffenseOpen()) return 'energy governor';
    const view = roomView(room);
    if ((+view.energy || 0) < ENERGY_FLOOR) {
        return 'stored energy ' + Math.round(view.energy || 0) + ' under ' + ENERGY_FLOOR;
    }
    if (!roomEligible(view)) {
        return 'origin threat: ' + view.threat;
    }
    try {
        if (require('hcReadiness').militarySpawnHeld(room, item)) return 'spawn readiness';
    } catch (e) { /* readiness optional in a harness */
    }
    return '';
}

/**
 * Stamps the wait reason on Memory._spawnWhy for the attack dest. Returns the
 * reason, or '' when the origin can proceed.
 */
function recordShortOpWait(room, item) {
    const why = shortOpWaitReason(room, item);
    if (!why) return '';
    const dest = attackDest(item);
    if (dest && typeof Memory !== 'undefined' && Memory) {
        if (!Memory._spawnWhy) Memory._spawnWhy = {};
        Memory._spawnWhy[dest] = 'origin wait: ' + why;
    }
    return why;
}

function militaryRenewAllowed(room) {
    try {
        return require('hcReadiness').militaryRenewAllowed(room);
    } catch (e) {
        return true;
    }
}

function offensiveSpawnBusy(room) {
    if (!room || !room.spawns || typeof Game === 'undefined') return 0;
    let n = 0;
    for (let i = 0; i < room.spawns.length; i++) {
        const spawning = room.spawns[i] && room.spawns[i].spawning;
        if (!spawning) continue;
        const creep = Game.creeps && Game.creeps[spawning.name];
        const mem = creep && creep.memory;
        if (mem && isOffensiveRequest(mem)) n++;
    }
    return n;
}

// level null: towers pick duo vs quad, and escalation stays off until we
// have seen the core. L0–L2 are a duo with two waves. L3 may be a quad
// when the towers need it, and does not promote further. L4+ keeps the
// tower baseline and one duo-to-quad step, capped at four waves.
function coreSquadPlan(level, towers, damage, escalation) {
    const known = typeof level === 'number' && level >= 0;
    const t = towers || 0;
    const dmg = damage || 0;
    if (known && level <= 2) {
        return {base: 2, waitFor: 2, waveLimit: 2, escalate: false};
    }
    if (known && level === 3) {
        const base = (t >= 3 || dmg > 1800) ? 4 : 2;
        return {base: base, waitFor: base, waveLimit: 3, escalate: false};
    }
    const base = (t >= 4 || dmg > 1800) ? 4 : 2;
    const escalate = !!(known && level >= 4);
    const waitFor = escalate && (escalation || 0) >= 2 && base === 2 ? 4 : base;
    return {base: base, waitFor: waitFor, waveLimit: 4, escalate: escalate};
}

function applyCoreWaveLimit(operation, plan) {
    if (!operation || !plan || operation.manual) return operation && operation.waveLimit;
    const sent = operation.waves || 0;
    if (sent < plan.waveLimit) operation.waveLimit = plan.waveLimit;
    else if (plan.waveLimit < (operation.waveLimit || 99)) operation.waveLimit = sent;
    return operation.waveLimit;
}

function siegeLaunched(op) {
    if (!op) return false;
    if ((op.waves || 0) > 0 || op.lastWave || op.launchTick) return true;
    return false;
}

// The pad is still short, and another room can ship the mineral. Waiting
// on that delivery is not a stall and not a body failure. The hold's since
// tick bounds the wait; tick itself keeps extending while the pad is short.
function supplyEnRoute(op, dest, now) {
    if (!dest || !op) return false;
    try {
        return require('siegeReserve').boostsEnRoute(dest, now);
    } catch (e) {
        return false;
    }
}

// '' while the siege should keep trying. 'losses' is the 8-death abort.
// 'stall' is no launch within STALL_TICKS of op.tick. 'body' is repeated
// body-generation failure. A launched wave is none of these. A pull that
// is waiting on stock the empire already holds is none of these either:
// that abort used to clear the boost hold on the same tick the hold expired.
function siegeAbortReason(op, now, dest) {
    if (!op || op.manual) return '';
    if (op.type !== 'roomDenial' && op.type !== 'stronghold') return '';
    if (op.nukeLaunched) return '';
    if (op.dDay && op.dDay > (now || 0)) return '';
    if (siegeLaunched(op)) return '';
    if ((op.routeLosses || 0) >= LOSS_ABORT) return 'losses';
    let boostWait = '';
    if (dest) {
        try {
            boostWait = require('siegeReserve').boostWaitState(dest, now) || '';
        } catch (e) {
            boostWait = '';
        }
    }
    // The mineral did not arrive before since + HOLD_TICKS.
    if (boostWait === 'timeout') return 'body';
    const waiting = boostWait === 'wait' || supplyEnRoute(op, dest, now);
    // A stale "no heal boost" count must not cancel the op once the pad
    // actually holds the mineral. Stall still applies.
    let stocked = false;
    if (!waiting && dest && (op.bodyFails || 0) >= BODY_FAIL_ABORT) {
        try {
            stocked = require('siegeReserve').spawnBoostStocked(dest);
        } catch (e) { /* stock check optional */
        }
    }
    if ((op.bodyFails || 0) >= BODY_FAIL_ABORT && !waiting && !stocked) return 'body';
    const started = op.tick || 0;
    if (started > 0 && (now || 0) - started >= STALL_TICKS && !waiting) return 'stall';
    return '';
}

function shouldAbortSiege(op, now) {
    return !!siegeAbortReason(op, now);
}

// A room-denial that never launched can keep stripping remotes. Losses and
// strongholds still delete. hasRemote is the caller's neighbor check.
function downgradeStall(reason, type, hasRemote) {
    return (reason === 'stall' || reason === 'body') && type === 'roomDenial' && !!hasRemote;
}

function nextDenialDelay(prev) {
    const n = prev > 0 ? prev : 0;
    if (!n) return BACKOFF_BASE;
    const doubled = n * 2;
    return doubled > BACKOFF_CAP ? BACKOFF_CAP : doubled;
}

function applyDenialBackoff(intel, now, losses, waves) {
    const prev = intel && intel.denialStep > 0 ? intel.denialStep : 0;
    const delay = nextDenialDelay(prev);
    const until = (now || 0) + delay;
    if (intel) {
        intel.denialStep = delay;
        intel.denialUntil = until;
        intel.denialLosses = losses || 0;
        intel.denialWaves = waves || 0;
    }
    return {delay: delay, until: until, losses: losses || 0, waves: waves || 0};
}

function tagDenialWhy(intel, why) {
    if (!intel || !why) return;
    intel.denialWhy = why;
}

function clearDenialBackoff(intel) {
    if (!intel) return;
    delete intel.denialUntil;
    delete intel.denialStep;
    delete intel.denialLosses;
    delete intel.denialWaves;
    delete intel.denialWhy;
}

function noteRouteLoss(mem) {
    if (!mem || mem.siegeWaveRecorded) return 0;
    if (mem.operation !== 'roomDenial' && mem.operation !== 'stronghold') return 0;
    const dest = mem.destination;
    if (!dest || typeof Memory === 'undefined' || !Memory.targetRooms) return 0;
    const op = Memory.targetRooms[dest];
    if (!op || op.type !== mem.operation) return 0;
    op.routeLosses = (op.routeLosses || 0) + 1;
    return op.routeLosses;
}

module.exports = {
    ENERGY_FLOOR: ENERGY_FLOOR,
    SPAWN_CAP: SPAWN_CAP,
    LOSS_ABORT: LOSS_ABORT,
    STALL_TICKS: STALL_TICKS,
    BODY_FAIL_ABORT: BODY_FAIL_ABORT,
    BACKOFF_BASE: BACKOFF_BASE,
    BACKOFF_CAP: BACKOFF_CAP,
    SPREAD_PENALTY: SPREAD_PENALTY,
    isOffensiveWork: isOffensiveWork,
    ownedDefense: ownedDefense,
    isOffensiveRequest: isOffensiveRequest,
    roomEligible: roomEligible,
    committedAttackOrigin: committedAttackOrigin,
    canStartSpawn: canStartSpawn,
    storedEnergy: storedEnergy,
    originThreat: originThreat,
    ORIGIN_THREAT_FLOOR: ORIGIN_THREAT_FLOOR,
    roomView: roomView,
    roomBlocked: roomBlocked,
    isShortOpItem: isShortOpItem,
    isShortOpRequest: isShortOpRequest,
    shortOpWaitReason: shortOpWaitReason,
    recordShortOpWait: recordShortOpWait,
    militaryRenewAllowed: militaryRenewAllowed,
    offensiveSpawnBusy: offensiveSpawnBusy,
    coreSquadPlan: coreSquadPlan,
    applyCoreWaveLimit: applyCoreWaveLimit,
    siegeLaunched: siegeLaunched,
    siegeAbortReason: siegeAbortReason,
    shouldAbortSiege: shouldAbortSiege,
    downgradeStall: downgradeStall,
    tagDenialWhy: tagDenialWhy,
    nextDenialDelay: nextDenialDelay,
    applyDenialBackoff: applyDenialBackoff,
    clearDenialBackoff: clearDenialBackoff,
    noteRouteLoss: noteRouteLoss,
};
