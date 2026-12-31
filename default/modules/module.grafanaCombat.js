/*
 * Combat, operation, claim, and denial collectors for module.grafana.
 * Pure move out of module.grafana (no behavior change).
 */

const {MAX_TARGETS, OP_CODE, PHASE_CODE} = require('module.grafanaConstants');
const {num} = require('module.grafanaUtil');

function hostileCombatParts(creep) {
    if (!creep || !creep.body || typeof creep.getActiveBodyparts !== 'function') return 0;
    return creep.getActiveBodyparts(ATTACK)
        + creep.getActiveBodyparts(RANGED_ATTACK)
        + creep.getActiveBodyparts(HEAL)
        + creep.getActiveBodyparts(WORK);
}

function opProgress(roomName, op, intel) {
    const type = op && op.type;
    if (type === 'claim' || type === 'rebuild') {
        const room = Game.rooms[roomName];
        if (room && room.controller && room.controller.my) return 100;
        return 0;
    }
    if (!intel) return 0;
    if (!intel.owner || intel.owner === MY_USERNAME) return 100;
    const towers = num(intel.towers);
    return Math.max(0, Math.min(100, Math.round((1 - Math.min(towers, 6) / 6) * 100)));
}

function claimInProgress() {
    const aux = Memory.auxiliaryTargets;
    if (aux) {
        for (const k in aux) {
            const t = aux[k];
            if (t && (t.type === 'claim' || t.type === 'rebuild')) return k;
        }
    }
    return (Memory.claimTarget && Memory.claimTarget.room) || '';
}

// sharedClaimCreeps comes from the incremental creep pass in module.grafana, so the
// stats path never walks Game.creeps again. The Game.creeps walk below is only the
// fallback for callers that have no shared list.
function claimEtaFor(roomName, sharedClaimCreeps) {
    if (!roomName) return 0;
    if (sharedClaimCreeps) {
        for (let i = 0; i < sharedClaimCreeps.length; i++) {
            const c = sharedClaimCreeps[i];
            if (!c || c.destination !== roomName) continue;
            if (c.roomName === roomName) return 1;
            if (c.roomName) return Math.max(1, Game.map.getRoomLinearDistance(c.roomName, roomName) * 50);
        }
    } else {
        for (const n in Game.creeps) {
            const c = Game.creeps[n];
            const mem = c && c.memory;
            if (!mem || (mem.role !== 'claimer' && mem.role !== 'claimAttacker')) continue;
            if (mem.destination !== roomName) continue;
            if (c.room && c.room.name === roomName) return 1;
            if (c.room) return Math.max(1, Game.map.getRoomLinearDistance(c.room.name, roomName) * 50);
        }
    }
    const owned = global.MY_ROOMS || [];
    let min = 99;
    for (let i = 0; i < owned.length; i++) {
        const d = Game.map.getRoomLinearDistance(owned[i], roomName);
        if (d < min) min = d;
    }
    return min >= 99 ? 0 : min * 50;
}

function claimCandidateCount() {
    const idx = global.INTEL_INDEX;
    if (idx && idx.claimCandidates && idx.claimCandidates.size) return idx.claimCandidates.size;
    return 0;
}

function invaderCoreCount() {
    const idx = global.INTEL_INDEX;
    if (idx && idx.invaderCores && idx.invaderCores.size) return idx.invaderCores.size;
    return 0;
}

function pruneOpLoss(assignedTargets) {
    const g = Memory._grafana;
    if (!g || !g.opLoss) return;
    for (const roomName in g.opLoss) {
        if (!assignedTargets[roomName]) delete g.opLoss[roomName];
    }
}

function collectOps(cache, byType, targets, targetCount, military, assigned) {
    let count = 0;
    if (!cache) return 0;
    const lossBag = Memory._grafana && Memory._grafana.opLoss;
    for (const roomName in cache) {
        const op = cache[roomName];
        if (!op) continue;
        count++;
        const type = op.type || 'other';
        byType[type] = (byType[type] || 0) + 1;
        targetCount.seen[roomName] = 1;
        if (targetCount.n >= MAX_TARGETS) continue;
        targetCount.n++;
        const intel = (typeof INTEL !== 'undefined' && INTEL[roomName]) || {};
        targets[roomName] = {
            type: OP_CODE[type] || 0,
            level: num(op.level),
            waves: num(op.waves),
            threat: num(intel.threatLevel),
            towers: num(intel.towers),
            mil: military ? 1 : 0,
            progress: opProgress(roomName, op, intel),
            assigned: num(assigned && assigned[roomName]),
            losses: num(lossBag && lossBag[roomName]),
            routeLosses: num(op.routeLosses),
            backoff: 0,
        };
    }
    return count;
}

function foldDenial(targets) {
    const bag = Memory._denial;
    const rooms = Object.create(null);
    let n = 0;
    if (!bag) return {n: 0, rooms: rooms};
    for (const room in bag) {
        const row = bag[room];
        const left = (row && row.u || 0) - Game.time;
        if (!(left > 0)) {
            delete bag[room];
            continue;
        }
        n++;
        if (n <= 8) rooms[room] = left;
        if (targets && targets[room]) {
            targets[room].backoff = left;
            if (row.l && !targets[room].routeLosses) targets[room].routeLosses = num(row.l);
        }
    }
    return {n: n, rooms: rooms};
}

const POWER_ATTACKER_DPS = 750;

/**
 * Active power ops whose bank will outlive its decay timer at the assigned
 * unboosted attacker count. Best-effort gauge: any failure reports 0.
 */
function countPowerAtRisk() {
    try {
        let n = 0;
        const cache = Memory.auxiliaryTargets || {};
        for (const k in cache) {
            const op = cache[k];
            if (!op || op.type !== 'power' || op.complete) continue;
            const intel = typeof INTEL !== 'undefined' ? INTEL[k] : null;
            if (!intel || !(intel.power > Game.time)) continue;
            let hits = intel.powerHits != null ? intel.powerHits : 2000000;
            const room = Game.rooms[k];
            if (room) {
                const bank = room.find(FIND_STRUCTURES, {filter: s => s.structureType === STRUCTURE_POWER_BANK})[0];
                if (!bank) continue;
                hits = bank.hits;
            }
            const dps = Math.max(1, op.attackers || 1) * POWER_ATTACKER_DPS;
            if (hits / dps > intel.power - Game.time) n++;
        }
        return n;
    } catch (e) {
        return 0;
    }
}

// Runs from the incremental tail, never on the publication tick. It does not
// walk Game.creeps: assigned counts come from the shared creep pass.
function collectCombat(assigned) {
    const byType = Object.create(null);
    const targets = Object.create(null);
    const targetCount = {n: 0, seen: Object.create(null)};
    const ops = collectOps(Memory.targetRooms, byType, targets, targetCount, true, assigned);
    const auxOps = collectOps(Memory.auxiliaryTargets, byType, targets, targetCount, false, assigned);
    pruneOpLoss(targetCount.seen);
    const camp = Memory._campaign;
    return {
        ops,
        auxOps,
        byType,
        targets,
        campaignPhase: camp && camp.phase ? (PHASE_CODE[camp.phase] || 0) : 0,
        campaignRooms: camp && camp.rooms && camp.rooms.length ? camp.rooms.length : 0,
        strongholdOps: byType.stronghold || 0,
        powerAtRisk: countPowerAtRisk(),
        strongholdBlocked: (function () {
            try {
                return require('hcTargets').strongholdBlockedCount();
            } catch (e) {
                return 0;
            }
        })(),
    };
}

module.exports = {
    hostileCombatParts,
    claimInProgress,
    claimEtaFor,
    claimCandidateCount,
    invaderCoreCount,
    foldDenial,
    collectCombat,
};
