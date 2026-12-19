/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Remote hauler planning and tally helpers, split out of spawnRemote.js.
 * Stateless apart from the rate-limit log below, which lives only here.
 */

const {haulerCarryCapacity} = require('spawnCounts');
const {
    routeHasBuiltRoads,
    remoteHaulerMinCarry,
    remoteHaulerBodyCarry,
} = require('bodyHelpers');
const remoteMining = require('remoteMining');
const {
    HAUL_CAP_LOG_INTERVAL, haulCarryCap, logHaulCap, logHaulOverPlan,
} = require('./spawnRemoteHaulCap');

const haulPlanFailLog = Object.create(null);

/** Estimator's planned hauler count, or 0 (logged, rate-limited) when it cannot be read. */
function plannedHaulCount(room, dest) {
    try {
        return require('remoteEstimate').plannedHaulers(Game.rooms[room.name] || room, dest) || 0;
    } catch (e) {
        const last = haulPlanFailLog[dest];
        if (last === undefined || Game.time - last >= HAUL_CAP_LOG_INTERVAL) {
            haulPlanFailLog[dest] = Game.time;
            console.log('[HAULPLAN]', dest, 'reason=estimator ' + (e && e.message || e));
        }
        return 0;
    }
}

function maxHaulersForSource(room, dest, keeperYield, sourceId) {
    if (room.memory.remotePenalty) return 1;
    if (Game.cpu.bucket < BUCKET_MAX * 0.35) return 1;
    // Ceiling only. hops < 3 used to stop at 2, so a 1-hop swamp whose path
    // is longer than one max body never got the second creep. planHaulerCount
    // is the count; four bodies is the CPU cap.
    let max = 4;
    if (keeperYield) {
        max = remoteMining.isSectorCenterRoomName(dest) ? 6 : 4;
    }
    max = remoteMining.applyCpuOverageCap(room, max);
    // The estimator's planned count is the single source of the cap. Clamp
    // only when a plan exists; the keeper floor and urgent bump still apply.
    const plan = plannedHaulCount(room, dest);
    if (plan > 0) max = Math.min(max, plan);
    // Floor, not a quota. A 2-hop or off-road keeper still needs a second body
    // when one max body cannot hold regen. An adjacent road keeper fits in one.
    if (keeperYield && max < 2) max = 2;
    const src = sourceId && Game.getObjectById(sourceId);
    if (src && remoteMining.sourceHaulUrgent(src, 1000)) {
        max = Math.min(max + 1, keeperYield ? max + 1 : 4);
    }
    if (plan > 0 && max > plan) logHaulOverPlan(dest, sourceId, max, plan, keeperYield);
    return max;
}

/**
 * Pre-pad drop scoops are 6 CARRY on roads / 4 off-road. Once the pad exists
 * those do not occupy a hauler slot, or two scoops block the real body.
 * A right-sized unreserved hauler (about 13 CARRY) is above that and counts.
 * Bodies under 80% of the body we would spawn now are not "the fleet": a pair
 * of 12-CARRY leftovers must not count as the one 25-CARRY this source needs.
 */
function tallySourceHaulers(assignedHaulers, queuedCarry, queuedN, scoopEnergy, properMin) {
    let have = 0;
    let slots = 0;
    let properN = 0;
    // A 32-CARRY queued next to a 12-CARRY top-up averages under the 80% line.
    // The sum still holds one real body; do not queue another max body on top.
    if (queuedN > 0) {
        have += queuedCarry || 0;
        slots += queuedN;
        if (!(properMin > 0) || queuedCarry / queuedN >= properMin) properN += queuedN;
        else if (queuedCarry >= properMin) properN += 1;
    }
    for (let i = 0; i < assignedHaulers.length; i++) {
        const cap = haulerCarryCapacity(assignedHaulers[i]);
        have += cap;
        if (!(scoopEnergy > 0) || cap > scoopEnergy) slots++;
        if (!(properMin > 0) || cap >= properMin) properN++;
    }
    return {have, slots, properN};
}

function haulPlanMatchesSource(source, sourceId) {
    if (Array.isArray(sourceId)) {
        for (let i = 0; i < sourceId.length; i++) {
            if (source === sourceId[i]) return true;
        }
        return false;
    }
    return source === sourceId;
}

/** Parts a queued remoteHauler will actually spawn with, not the max body. */
function queuedHaulPlan(roomName, sourceId, padBuilt, maxCarry, minCarry) {
    const queue = CREEP_QUEUES[roomName];
    const plan = {n: 0, carry: 0};
    if (!queue) return plan;
    for (const key in queue) {
        const entry = queue[key];
        if (!entry || entry.role !== 'remoteHauler') continue;
        if (!entry.other || !haulPlanMatchesSource(entry.other.source, sourceId)) continue;
        plan.n++;
        const other = entry.other;
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[roomName];
        // Same helper the live body uses, so a container-less normal remote
        // with harvestAmount 1200 counts as 4/6 CARRY, not 24.
        const onRoads = routeHasBuiltRoads(roomName, other.remoteRoom);
        let cpuCarry = 0;
        if (padBuilt) {
            try {
                cpuCarry = require('harvestCpu').transferCarryParts({
                    yieldPerCpu: require('remoteBudget').yieldPerCpu() || 0,
                    sourceEnergy: other.harvestRate > 0 ? other.harvestRate * ENERGY_REGEN_TIME : SOURCE_ENERGY_CAPACITY,
                    moveRatio: onRoads ? 0.5 : 1,
                    life: CREEP_LIFE_TIME,
                    maxCarry: 32,
                });
            } catch (e) { /* harvestCpu optional in tests */ }
        }
        let parts = remoteHaulerBodyCarry({
            energyAmount: (room && room.energyCapacityAvailable) || 0,
            roomLevel: (room && room.level) || 0,
            onRoads: onRoads,
            padBuilt: padBuilt,
            keeper: !!(other.skRoom || (remoteMining.isKeeperYieldRoom && remoteMining.isKeeperYieldRoom(other.remoteRoom))),
            harvestAmount: other.harvestAmount || 0,
            cpuCarry: cpuCarry,
            maxCarry: maxCarry,
        }).carry;
        if (!(parts > 0)) parts = minCarry;
        plan.carry += parts * CARRY_CAPACITY;
    }
    return plan;
}

function sourceHaulTally(opts) {
    const {
        assignedHaulers, queuedHaulers, queuedCarry, targetCapacity,
        maxCarryPerHauler, padBuilt, rate, walk, onRoads, level,
    } = opts;
    const scoopParts = padBuilt ? remoteHaulerMinCarry(level || 0, !!onRoads, false) : 0;
    const scoopEnergy = (padBuilt && maxCarryPerHauler > scoopParts) ? scoopParts * CARRY_CAPACITY : 0;
    const correctParts = remoteMining.nextHaulerCarryParts(
        0, targetCapacity, maxCarryPerHauler, !!onRoads, level || 0, rate, walk);
    const properMin = correctParts > 0 ? Math.floor(correctParts * 0.8) * CARRY_CAPACITY : 0;
    return tallySourceHaulers(assignedHaulers, queuedCarry, queuedHaulers, scoopEnergy, properMin);
}

/** True when this source still needs a body. Capacity is the need; maxHaulers is the cap. */
function sourceNeedsHaulerSpawn(opts) {
    const {
        expiring, targetCapacity, maxCarryPerHauler, maxHaulers, padBuilt,
        rate, walk, onRoads, level, slots, allowed, urgent, pooled,
    } = opts;
    const tally = sourceHaulTally(opts);
    const carryCap = pooled ? (targetCapacity || 0) : haulCarryCap(targetCapacity);
    if (tally.have > 0 && tally.have >= carryCap) {
        logHaulCap(opts.dest, opts.sourceId, tally.have, targetCapacity, carryCap, 0);
        return false;
    }
    if (pooled) {
        if (opts.starved && (tally.slots > 0 || tally.have > 0)) return false;
        if (slots > allowed) return tally.slots === 0;
        return true;
    }
    // A small live hauler is not "missing". Queueing a near-max replacement
    // while the bank is short leaves every spawn idle. One affordable body
    // is enough until the room can fill a real one.
    if (opts.starved && (tally.slots > 0 || tally.have > 0)) return false;
    // Coverage is the carry target (path, overhead, margin), not the bare
    // regen that let one short-clock body look full.
    const inFlight = targetCapacity > 0
        ? targetCapacity
        : ((rate > 0 && walk > 0) ? rate * walk * 2 : 0);
    // Every live body is below the size this source wants. Queue one real body
    // even if the small ones already fill the slot cap; they recycle once it exists.
    const replacing = !!(padBuilt && tally.properN === 0 && tally.slots > 0
        && (tally.have < inFlight || tally.slots > 1));
    let staffed = tally.slots;
    if (replacing && staffed >= maxHaulers) staffed = maxHaulers - 1;
    if (staffed >= maxHaulers) return false;
    const paid = (rate > 0 && walk > 0)
        ? remoteMining.planHaulerCount(rate, walk, targetCapacity, maxCarryPerHauler, !!onRoads, level || 0)
        : 1;
    // Paper coverage stops the spawn. A full pad (urgent) gets one body past
    // the fleet that pays for itself, then the cap stops the chain.
    if (tally.have >= targetCapacity && !(urgent && tally.slots <= paid) && !replacing) return false;
    if (padBuilt && tally.slots > 0 && !replacing && rate > 0 && walk > 0
        && !remoteMining.nextHaulerPays(tally.have, rate, walk, targetCapacity, maxCarryPerHauler, onRoads, level)) {
        if (!urgent || tally.slots > paid) return false;
    }
    if (slots > allowed) return staffed === 0;
    if (slots === allowed && staffed > 0 && expiring === 0 && !replacing) return false;
    return true;
}

module.exports = {
    plannedHaulCount, maxHaulersForSource, tallySourceHaulers, haulPlanMatchesSource,
    queuedHaulPlan, sourceHaulTally, sourceNeedsHaulerSpawn,
};
