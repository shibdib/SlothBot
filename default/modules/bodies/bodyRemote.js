/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const {routeWithinClaimTTL} = require('pathRoute');
const {
    isSkRoom,
    routeHasBuiltRoads,
    maxBodyNonMoveParts,
    remoteSourcePadBuilt,
    remoteHaulerMinCarry,
} = require('bodyHelpers');
const {reserverClaimFloor, keeperSourceRate, noteSkGate} = require('remoteMining');
const {usableEnergyState} = require('spawnFlow');
const harvestCpu = require('harvestCpu');
const skSizing = require('skSizing');

function liveYieldPerCpu() {
    try {
        return require('remoteBudget').yieldPerCpu() || 0;
    } catch (e) {
        return 0;
    }
}

/**
 * Single carry-sizing path for a remote hauler body. Spawn bodies and any
 * caller that needs "how much CARRY would this room build" use this (directly
 * or through bodyHelpers.remoteHaulerBodyCarry), so the pad / top-up /
 * CPU-carry rules cannot drift apart.
 *
 * opts: energyAmount, roomLevel, onRoads, padBuilt, harvestAmount, cpuCarry, keeperCarry
 * Returns {work, carry, halfMove}. Haulers never carry WORK.
 */
function remoteHaulerBodyCarry(opts) {
    const energyAmount = opts.energyAmount || 0;
    const onRoads = !!opts.onRoads;
    const padBuilt = !!opts.padBuilt;
    const work = 0;
    const keeper = !!opts.keeper;
    // Keeper rooms often never get a container; that scoop is not the fleet.
    const minCarryParts = remoteHaulerMinCarry(opts.roomLevel || 0, onRoads, padBuilt || keeper);
    const harvestAmount = opts.harvestAmount || 0;
    const explicitParts = harvestAmount > 0 ? Math.ceil(harvestAmount / CARRY_CAPACITY) : 0;
    // A top-up is sized to uncovered regen. Flooring it to minCarry made
    // the body cost more than the energy it would pick up.
    const topUp = padBuilt && explicitParts > 0 && explicitParts < minCarryParts;
    let desiredCarry = explicitParts > 0
        ? (topUp ? Math.max(2, explicitParts) : Math.max(minCarryParts, explicitParts))
        : minCarryParts;
    if (!topUp && padBuilt && opts.cpuCarry > desiredCarry) desiredCarry = opts.cpuCarry;
    if (opts.keeperCarry > 0) desiredCarry = opts.keeperCarry;

    const moveCost = onRoads ? BODYPART_COST[MOVE] * 0.5 : BODYPART_COST[MOVE];
    const halfMove = onRoads ? true : undefined;
    let carry = Math.floor((energyAmount - (work * BODYPART_COST[WORK])) / (BODYPART_COST[CARRY] + moveCost)) || 1;
    carry = Math.min(carry, desiredCarry);
    if (opts.maxCarry > 0) carry = Math.min(carry, opts.maxCarry);

    // Affordable carry comes from energyAmount above. A level*2 cap
    // (10 CARRY at RCL5) spawned extra creeps the room could have merged.
    const maxCarry = Math.max(1, maxBodyNonMoveParts(!!halfMove) - work);
    carry = Math.min(carry, maxCarry);
    if (!padBuilt && !keeper) carry = Math.min(carry, minCarryParts);
    if (!topUp) carry = Math.max(minCarryParts, carry);
    return {work, carry, halfMove};
}

const builders = {
    claimAttacker(gen) {
        if (gen.creepInfo?.destination &&
            !routeWithinClaimTTL(gen.room.name, gen.creepInfo.destination, CREEP_CLAIM_LIFE_TIME - 10)) {
            return false;
        }
        // One attackController per life (600 TTL vs 1000 upgradeBlocked).
        // Max CLAIM pairs; auto-move adds 1 MOVE each for plains 1/tick.
        // A remote strip stays at 4 CLAIM so the body stays a few thousand energy.
        if (gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.press === 'k') {
            const claim = require('remotePressure').pressClaim(gen.energyAmount);
            if (claim < 1) {
                if (gen.creepInfo.destination && gen.room) {
                    noteSkGate(gen.room.name, gen.creepInfo.destination, 'body');
                }
                return false;
            }
            return {claim: claim};
        }
        const pairCost = BODYPART_COST[CLAIM] + BODYPART_COST[MOVE];
        let claim = Math.floor(gen.energyAmount / pairCost);
        if (claim < 1) return false;
        claim = Math.min(claim, 25);
        return {claim};
    },

    claimer(gen) {
        if (gen.creepInfo?.destination &&
            !routeWithinClaimTTL(gen.room.name, gen.creepInfo.destination, CREEP_CLAIM_LIFE_TIME - 10)) {
            return false;
        }
        return {claim: 1, move: 2};
    },

    reactorClaimer(gen) {
        if (gen.creepInfo?.destination &&
            !routeWithinClaimTTL(gen.room.name, gen.creepInfo.destination, CREEP_CLAIM_LIFE_TIME - 10)) {
            return false;
        }
        return {claim: 1, move: 2};
    },

    reserver(gen) {
        if (gen.creepInfo?.destination &&
            !routeWithinClaimTTL(gen.room.name, gen.creepInfo.destination, CREEP_CLAIM_LIFE_TIME - 10)) {
            return false;
        }
        const leanColony = gen.room.level >= 7;
        // Avoid live route pathfind during body gen — roads flag alone is enough for half-move.
        const fullRouteHasRoads = routeHasBuiltRoads(gen.room.name, gen.creepInfo.destination);
        const halfMove = fullRouteHasRoads || undefined;

        const moveCost = halfMove ? BODYPART_COST[MOVE] * 0.5 : BODYPART_COST[MOVE];
        // Cap claim parts: a single CLAIM part reserves at 1/tick; big stacks cost spawn CPU
        // and move slowly. One reserver with modest claim is enough per remote.
        // 2 CLAIM nets +1/tick while present (maintains and slowly fills to 5000).
        // 3 CLAIM is enough to recover a low reservation in a couple of lives.
        // 12 CLAIM was leftover from spawning only after reservation had decayed to 1500.
        // Floor is 1 only for an adjacent two-tile remote already above 4000.
        // Farther routes and one-tile controllers need 2 so the gap cannot erase it.
        const floor = reserverClaimFloor(gen.room.name, gen.creepInfo.destination);
        const partCap = maxBodyNonMoveParts(!!halfMove);
        let maxClaim = leanColony
            ? Math.min(partCap, floor >= 3 ? 3 : floor)
            : (fullRouteHasRoads ? Math.min(6, 5 * (usableEnergyState(gen.room) || 1)) : Math.min(4, 2 * (usableEnergyState(gen.room) || 1)));
        if (maxClaim < floor) maxClaim = Math.min(partCap, floor);

        let claim = Math.floor(gen.energyAmount / (BODYPART_COST[CLAIM] + moveCost)) || 1;
        claim = Math.min(claim, maxClaim);

        if (claim > CONTROLLER_STRUCTURES[STRUCTURE_SPAWN][gen.room.level] * 3) {
            claim = CONTROLLER_STRUCTURES[STRUCTURE_SPAWN][gen.room.level] * 3;
        }
        if (gen.room.memory.remotePenalty) claim = Math.min(claim, 1);

        if (leanColony) {
            if (usableEnergyState(gen.room) < 2 || gen.trend < 0) {
                claim = Math.max(1, Math.floor(claim * gen.flowScale(0.5, 10)));
            }
        } else if (usableEnergyState(gen.room) < 3 || gen.trend < 0) {
            claim = Math.max(Math.min(floor, 2), Math.floor(claim * gen.flowScale(0.5, 10)));
        }
        claim = Math.max(claim, Math.min(floor, maxClaim));
        return {claim, halfMove};
    },

    remoteHarvester(gen) {
        const destName = gen.creepInfo && gen.creepInfo.destination;
        if (!destName) {
            if (Game.time % 50 === 0) {
                console.log('body.remoteHarvester', gen.room && gen.room.name, 'reason=no-destination');
            }
            return false;
        }
        const destIntel = INTEL[destName];
        const other = gen.creepInfo.other || {};
        const double = !!other.double;
        let sourceEnergy;
        const keeperYield = isSkRoom(destName)
            || !!(destIntel && destIntel.sk)
            || !!(global.isSectorCenterRoomName && global.isSectorCenterRoomName(destName));
        if (keeperYield) {
            sourceEnergy = SOURCE_ENERGY_KEEPER_CAPACITY;
        } else if ((destIntel && destIntel.reservation === MY_USERNAME) || gen.room.level >= 4) {
            // RCL4+ remotes get a reserver; size for 3000 so the first harvester is not
            // stuck at 1500-capacity until it dies after reservation lands.
            sourceEnergy = SOURCE_ENERGY_CAPACITY;
        } else {
            sourceEnergy = SOURCE_ENERGY_NEUTRAL_CAPACITY;
        }
        // Keeper rooms lose part of each regen window to avoidance (keeper alive,
        // guard away). Mine the same energy in the shorter effective window.
        // Never below the zero-avoid saturation; avoid is capped at 25% of the window.
        let avoidTicks = 0;
        if (keeperYield) {
            try {
                avoidTicks = require('skThreat').skAvoidTicks(destName) || 0;
            } catch (e) {
                avoidTicks = 0;
            }
            avoidTicks = Math.min(Math.max(0, avoidTicks), ENERGY_REGEN_TIME * 0.25);
        }
        // Keeper rooms use the shared skSizing formula so this body matches the spawn-need count.
        const baseSaturation = keeperYield
            ? skSizing.skHarvesterWork(avoidTicks, sourceEnergy)
            : keeperSourceRate({sourceEnergy: sourceEnergy, avoidTicks: avoidTicks}).saturationWork;
        const floor = baseSaturation + (!keeperYield && gen.room.level >= 7 ? 1 : 0);
        const fullRouteHasRoads = routeHasBuiltRoads(gen.room.name, gen.creepInfo.destination);
        const halfMove = fullRouteHasRoads || undefined;
        const moveRatio = halfMove ? 0.5 : 1;
        const yieldPerCpu = liveYieldPerCpu();
        const pad = remoteSourcePadBuilt(gen.creepInfo.assignment || other.source);
        const padEnergy = (typeof CONTAINER_CAPACITY === 'number' && CONTAINER_CAPACITY) || 2000;
        // No finished pad: a burst drops on the ground. Stay at the continuous floor.
        const buffer = pad ? padEnergy : 0;
        let carry = 1;
        if (buffer > 0 && yieldPerCpu > 0) {
            carry = harvestCpu.transferCarryParts({
                yieldPerCpu: yieldPerCpu,
                sourceEnergy: sourceEnergy,
                moveRatio: moveRatio,
                life: CREEP_LIFE_TIME,
                maxCarry: 6,
            });
        }
        const partEnergy = BODYPART_COST[WORK] + BODYPART_COST[MOVE] * moveRatio;
        let maxWork = Math.floor((gen.energyAmount - BODYPART_COST[CARRY] * carry) / partEnergy);
        if (!(maxWork >= 1)) {
            carry = 1;
            maxWork = Math.max(1, Math.floor((gen.energyAmount - BODYPART_COST[CARRY]) / partEnergy));
        }
        const nonMoveCap = maxBodyNonMoveParts(!!halfMove);
        if (maxWork + carry > nonMoveCap) maxWork = Math.max(1, nonMoveCap - carry);
        // One body mines one source at a time, so the pad cap is per source.
        // A double miner pays that body across both sources.
        const burstEnergy = double ? sourceEnergy * 2 : sourceEnergy;
        let work = baseSaturation;
        if (buffer > 0) {
            const cap = harvestCpu.bufferWorkCap(sourceEnergy, buffer, HARVEST_POWER, ENERGY_REGEN_TIME);
            const limited = cap >= floor ? Math.min(maxWork, cap) : maxWork;
            work = harvestCpu.burstWorkParts({
                yieldPerCpu: yieldPerCpu,
                sourceEnergy: burstEnergy,
                costPerWork: partEnergy,
                harvestPower: HARVEST_POWER,
                regenTime: ENERGY_REGEN_TIME,
                life: CREEP_LIFE_TIME,
                travelTicks: 50,
                floor: floor,
                maxWork: limited,
            });
        } else {
            work = Math.min(floor, maxWork);
        }
        work = Math.min(Math.max(1, work), maxWork);
        // Diagnostic only: a keeper miner that cannot afford saturation WORK
        // shows up in the skGate counts instead of silently under-mining.
        if (keeperYield && maxWork < floor && gen.room && isSkRoom(destName)) {
            noteSkGate(gen.room.name, destName, 'bodySmall');
        }
        return {work, carry, halfMove};
    },

    remoteHauler(gen) {
        const haulOther = gen.creepInfo.other || {};
        const remoteRoomName = haulOther.remoteRoom;
        if (!remoteRoomName) {
            if (Game.time % 50 === 0) {
                console.log('body.remoteHauler', gen.room && gen.room.name, 'reason=no-remote-room');
            }
            return false;
        }
        const sourceId = haulOther.source;

        const fullRouteHasRoads = routeHasBuiltRoads(gen.room.name, remoteRoomName);
        const padBuilt = remoteSourcePadBuilt(sourceId);
        const other = gen.creepInfo.other || {};
        const keeper = isSkRoom(remoteRoomName) || !!other.skRoom;
        // Until the source pad exists, spawn a drop-scoop body. A 1-CARRY
        // harvester used to drip the 5k site; haulers were full-size and late.
        // Haulers never repair and carry no WORK. Roads and containers are
        // maintained by remoteBuilder (planGeomRoads remoteRoomNeedsRoadWork
        // covers decay) and by the parked harvester on empty-source ticks.
        // All carry sizing lives in bodyHelpers.remoteHaulerBodyCarry.
        let cpuCarry = 0;
        if (padBuilt) {
            cpuCarry = harvestCpu.transferCarryParts({
                yieldPerCpu: liveYieldPerCpu(),
                sourceEnergy: (haulOther.harvestRate > 0)
                    ? haulOther.harvestRate * ENERGY_REGEN_TIME
                    : SOURCE_ENERGY_CAPACITY,
                moveRatio: fullRouteHasRoads ? 0.5 : 1,
                life: CREEP_LIFE_TIME,
                maxCarry: 32,
            });
        }
        let keeperCarry = 0;
        if (keeper) {
            let avoid = 0;
            try {
                avoid = require('skThreat').skAvoidTicks(remoteRoomName) || 0;
            } catch (e) {
                avoid = 0;
            }
            const total = skSizing.skHaulerCarryTotal(avoid, SOURCE_ENERGY_KEEPER_CAPACITY,
                haulOther.haulingWalk || 0, HARVEST_POWER);
            keeperCarry = skSizing.skHaulerCarryChunks(total)[0] || 0;
        }
        return remoteHaulerBodyCarry({
            energyAmount: gen.energyAmount,
            roomLevel: gen.room.level,
            onRoads: fullRouteHasRoads,
            padBuilt: padBuilt,
            keeper: keeper,
            harvestAmount: haulOther.harvestAmount || 0,
            cpuCarry: cpuCarry,
            keeperCarry: keeperCarry,
        });
    },


    commodityMiner(gen) {
        let work = Math.floor((gen.energyAmount * 0.35) / BODYPART_COST[WORK]) || 1;
        work = Math.min(work, 15);
        let carry = Math.floor((gen.energyAmount * 0.15) / BODYPART_COST[CARRY]) || 1;
        carry = Math.min(carry, 10);
        return {work, carry};
    },
};

/** Build the role-specific part counts, or undefined when this module has no builder for the role. */
function build(role, gen) {
    const fn = builders[role];
    return fn ? fn(gen) : undefined;
}

module.exports = {build, builders, remoteHaulerBodyCarry};
