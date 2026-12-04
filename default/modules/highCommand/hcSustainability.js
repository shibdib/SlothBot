/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Operation casualty tracking and sustainability checks.

 */


const {recordSiegeCancellation} = require('hcReadiness');
const {stampOperationCooldown} = require('hcTargets');
const {notifySiegeEnd} = require('module.notifications');
const {intelOwner, keepOffensiveOp, warTargetUserSet} = require('hcUtils');
const adapt = require('hcCombatAdapt');

function creepCombatParts(list, militaryOnly) {
    if (!list || !list.length) return 0;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c || c.spawning) continue;
        if (militaryOnly) {
            if (!c.my || !c.memory || c.memory.idleMil) continue;
            if (!c.memory.military && !c.memory.operation) continue;
        }
        n += adapt.combatParts(c.body);
    }
    return n;
}

// Shared by every colony that spawns this target. Casualty ratio and the
// operation cooldown below are unchanged — a bad trade still cancels.
function noteWaveEscalation(room, operation) {
    if (!operation || (operation.type !== 'roomDenial' && operation.type !== 'stronghold')) return;
    let enemy = creepCombatParts(room && room.hostileCreeps);
    const ours = creepCombatParts(room && room.myCreeps, true);
    const intel = (typeof INTEL !== 'undefined' && room) ? INTEL[room.name] : null;
    try {
        const dm = require('defenderModel');
        const model = room && dm.forRoom(room.name);
        const towers = (intel && intel.towers) || (room && room.towers && room.towers.length) || 0;
        enemy = dm.escalationParts(model, enemy, ours, towers * 600);
    } catch (e) { /* part counts stay the gap */
    }
    const next = adapt.applyGap({
        level: operation.esc || (intel && intel.esc) || 0,
        at: operation.escAt || (intel && intel.escAt) || Game.time,
        seen: operation.escSeen || 0,
    }, enemy, ours, Game.time);
    if (next.level) {
        if (operation.esc !== next.level) operation.esc = next.level;
        if (operation.escAt !== next.at) operation.escAt = next.at;
        if (intel) {
            if (intel.esc !== next.level) intel.esc = next.level;
            if (intel.escAt !== next.at) intel.escAt = next.at;
        }
    } else if (operation.esc) {
        operation.esc = undefined;
        operation.escAt = undefined;
        if (intel && intel.esc) {
            delete intel.esc;
            delete intel.escAt;
        }
    }
    if (next.seen && operation.escSeen !== next.seen) operation.escSeen = next.seen;
}

function operationSustainability(room, operationRoom = room.name) {
    let operation = Memory.targetRooms[operationRoom] || Memory.auxiliaryTargets[operationRoom]
        || Memory.targetRooms[room.name] || Memory.auxiliaryTargets[room.name];

    if (!operation) return;

    if (room.controller?.safeMode) {
        const military = Memory.targetRooms[operationRoom] || Memory.targetRooms[room.name];
        if (military && !(military.type === 'guard' && military.camping)) {
            if (military.nukeLaunched || (military.dDay && military.dDay > Game.time)) {
                saveOperation(operationRoom, military);
                return;
            }
            const convertKey = Memory.targetRooms[operationRoom] ? operationRoom : room.name;
            if (markAsPending(convertKey, room)) return 'remoteDenial';
        }
    }

    if (operation.sustainabilityCheck === Game.time) return;

    // Escalation compares defenders to our wave in the op room. A press creep
    // calls in from a neighboring remote and must not escalate the parent siege.
    if (room.name === operationRoom) noteWaveEscalation(room, operation);

    let friendlyDead = operation.friendlyDead || 0;
    let trackedFriendly = operation.trackedFriendly || [];
    let enemyDead = operation.enemyDead || 0;
    let trackedEnemy = operation.trackedEnemy || [];
    let isAtRisk = false;

    friendlyDead = processTombstones(room.tombstones, FRIENDLIES, friendlyDead, trackedFriendly);
    enemyDead = processTombstones(room.tombstones, null, enemyDead, trackedEnemy);

    operation.friendlyDead = friendlyDead;
    operation.trackedFriendly = trackedFriendly;
    operation.enemyDead = enemyDead;
    operation.trackedEnemy = trackedEnemy;
    operation.sustainabilityCheck = Game.time;

    if (operation.tick + CREEP_LIFE_TIME < Game.time && friendlyDead > 5000) {
        const ratio = friendlyDead / (enemyDead || 100);
        if (ratio > 2) isAtRisk = true;
    }

    operation.isAtRisk = isAtRisk;

    if (room.tombstones.length) {
        const deadEnemy = _.filter(room.tombstones, t => {
            try {
                const owner = t.creep && t.creep.owner && t.creep.owner.username;
                return owner && !FRIENDLIES.includes(owner);
            } catch (e) {
                return false;
            }
        });
        if (deadEnemy.length) operation.lastEnemyKilled = _.max(deadEnemy, 'deathTime');
    }

    if (isAtRisk && Memory.targetRooms[operationRoom]) {
        const live = Memory.targetRooms[operationRoom];
        // Post-denial occupy holds until the controller is unowned.
        if (live.type === 'guard' && live.camping) {
            saveOperation(operationRoom, operation);
            return;
        }
        if (live.nukeLaunched || (live.dDay && live.dDay > Game.time)) {
            saveOperation(operationRoom, operation);
            return;
        }
        // Towered roomDenial runs to the wave cutoff so offensive nukes can escalate.
        if (live.type === 'roomDenial' && !live.manual && !live.camping && OFFENSIVE_NUKES) {
            saveOperation(operationRoom, operation);
            return;
        }
        const ratio = friendlyDead / (enemyDead || 100);
        const opType = live.type;
        log.a(`Canceling operation in ${roomLink(operationRoom)} — unsustainable casualties (${ratio.toFixed(2)}).`, 'HIGH COMMAND: ');
        if (opType === 'roomDenial' || opType === 'stronghold') recordSiegeCancellation();
        stampOperationCooldown(operationRoom, live, true);
        if (opType === 'roomDenial') notifySiegeEnd(operationRoom, 'UNSUSTAINABLE', live);
        delete Memory.targetRooms[operationRoom];
        return (typeof HARASSMENT_OPERATIONS !== 'undefined' && HARASSMENT_OPERATIONS) ? 'harass' : 'borderPatrol';
    }

    saveOperation(operationRoom, operation);

    if (isAtRisk) {
        log.w(`Operation in ${room.name} is at risk.`, 'OPERATION PLANNER: ');
    }
}

function markAsPending(operationRoom, room) {
    const previous = Memory.targetRooms[operationRoom];
    if (!previous) return false;
    if (previous.type === 'guard' && previous.camping) return false;

    const owner = (room.controller && room.controller.owner && room.controller.owner.username)
        || intelOwner(typeof INTEL !== 'undefined' ? INTEL[operationRoom] : null);
    if (owner && FRIENDLIES.includes(owner)) return false;
    if (owner && !keepOffensiveOp(owner, operationRoom, warTargetUserSet())) return false;

    const dDay = Game.time + (room.controller.safeMode || 0);
    if (previous.holdSafe && previous.type === 'roomDenial') {
        previous.t3At = dDay;
        return false;
    }
    const already = previous.type === 'remoteDenial';
    if (already && previous.dDay && previous.dDay >= dDay) return true;

    const wasSiege = previous.type === 'roomDenial';
    previous.type = 'remoteDenial';
    if (previous.level == null) previous.level = 1;
    previous.dDay = dDay;
    if (!already) {
        log.a(`${room.name} marked as Remote Denial due to safemode.`, 'OPERATION PLANNER: ');
        if (wasSiege) notifySiegeEnd(operationRoom, 'SAFEMODE', previous);
    }
    return true;
}

function processTombstones(tombstones, friendlyList, deadCount, trackedList) {
    const relevant = _.filter(tombstones, s => {
        if (!s.creep || s.creep.ticksToLive <= 5) return false;
        let owner;
        try {
            owner = s.creep.owner && s.creep.owner.username;
        } catch (e) {
            return false;
        }
        if (!owner) return false;
        return friendlyList ? _.includes(friendlyList, owner) : !_.includes(FRIENDLIES, owner);
    });

    for (const tomb of relevant) {
        if (_.includes(trackedList, tomb.id)) continue;
        deadCount += UNIT_COST(tomb.creep.body);
        trackedList.push(tomb.id);
    }
    return deadCount;
}

function saveOperation(operationRoom, operation) {
    if (Memory.targetRooms[operationRoom]) Memory.targetRooms[operationRoom] = operation;
    else if (Memory.auxiliaryTargets[operationRoom]) Memory.auxiliaryTargets[operationRoom] = operation;
}

module.exports = {

    operationSustainability,

    markAsPending,

    processTombstones,

    saveOperation,

};