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
const {reserverClaimFloor} = require('remoteMining');
const {usableEnergyState} = require('spawnFlow');

const builders = {
    claimAttacker(gen) {
        if (gen.creepInfo?.destination &&
            !routeWithinClaimTTL(gen.room.name, gen.creepInfo.destination, CREEP_CLAIM_LIFE_TIME - 10)) {
            return false;
        }
        // One attackController per life (600 TTL vs 1000 upgradeBlocked).
        // Max CLAIM pairs; auto-move adds 1 MOVE each for plains 1/tick.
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
        const destName = gen.creepInfo.destination;
        const destIntel = INTEL[destName];
        let baseSaturation;
        const keeperYield = isSkRoom(destName)
            || (global.isSectorCenterRoomName && global.isSectorCenterRoomName(destName));
        if (keeperYield) {
            baseSaturation = Math.ceil(SOURCE_ENERGY_KEEPER_CAPACITY / (HARVEST_POWER * ENERGY_REGEN_TIME));
        } else if ((destIntel && destIntel.reservation === MY_USERNAME) || gen.room.level >= 4) {
            // RCL4+ remotes get a reserver; size for 3000 so the first harvester is not
            // stuck at 1500-capacity until it dies after reservation lands.
            baseSaturation = Math.ceil(SOURCE_ENERGY_CAPACITY / (HARVEST_POWER * ENERGY_REGEN_TIME));
        } else {
            baseSaturation = Math.ceil(SOURCE_ENERGY_NEUTRAL_CAPACITY / (HARVEST_POWER * ENERGY_REGEN_TIME));
        }
        const additionalWork = gen.room.level >= 7 ? 1 : 0;
        let work = baseSaturation + additionalWork;
        const carry = 1;

        const fullRouteHasRoads = routeHasBuiltRoads(gen.room.name, gen.creepInfo.destination);
        const halfMove = fullRouteHasRoads || undefined;

        const moveRatio = halfMove ? 0.5 : 1;
        const maxWork = Math.max(1, Math.floor((gen.energyAmount - BODYPART_COST[CARRY]) / (BODYPART_COST[WORK] + BODYPART_COST[MOVE] * moveRatio)));
        work = Math.min(Math.max(baseSaturation, work), maxWork);
        return {work, carry, halfMove};
    },

    remoteHauler(gen) {
        const remoteRoomName = gen.creepInfo.other.remoteRoom;
        if (!remoteRoomName) return false;
        const sourceId = gen.creepInfo.other.source;

        const fullRouteHasRoads = routeHasBuiltRoads(gen.room.name, remoteRoomName);
        const padBuilt = remoteSourcePadBuilt(sourceId);
        // Until the source pad exists, spawn a drop-scoop body. A 1-CARRY
        // harvester used to drip the 5k site; haulers were full-size and late.
        const minCarryParts = remoteHaulerMinCarry(gen.room.level, fullRouteHasRoads, padBuilt);
        const harvestAmount = gen.creepInfo.other.harvestAmount || 0;
        const explicitParts = harvestAmount > 0 ? Math.ceil(harvestAmount / CARRY_CAPACITY) : 0;
        // A top-up is sized to uncovered regen. Flooring it to minCarry made
        // the body cost more than the energy it would pick up.
        const topUp = padBuilt && explicitParts > 0 && explicitParts < minCarryParts;
        const work = (padBuilt && gen.room.level >= 7 && !topUp) ? 1 : 0;
        const desiredCarry = explicitParts > 0
            ? (topUp ? Math.max(2, explicitParts) : Math.max(minCarryParts, explicitParts))
            : minCarryParts;

        let carry, halfMove;
        if (fullRouteHasRoads) {
            carry = Math.floor((gen.energyAmount - (work * BODYPART_COST[WORK])) / (BODYPART_COST[CARRY] + (BODYPART_COST[MOVE] * 0.5))) || 1;
            halfMove = true;
        } else {
            carry = Math.floor((gen.energyAmount - (work * BODYPART_COST[WORK])) / (BODYPART_COST[CARRY] + BODYPART_COST[MOVE])) || 1;
        }

        carry = Math.min(carry, desiredCarry);

        // Affordable carry comes from gen.energyAmount above. A level*2 cap
        // (10 CARRY at RCL5) spawned extra creeps the room could have merged.
        const maxNonMove = maxBodyNonMoveParts(!!halfMove);
        const maxCarry = Math.max(1, maxNonMove - (work || 0));
        carry = Math.min(carry, maxCarry);
        if (!padBuilt) carry = Math.min(carry, minCarryParts);
        if (!topUp) carry = Math.max(minCarryParts, carry);
        return {work, carry, halfMove};
    },

    SKMineral(gen) {
        let work = Math.floor((gen.energyAmount * 0.35) / BODYPART_COST[WORK]) || 1;
        work = Math.min(work, 15);
        let carry = Math.floor((gen.energyAmount * 0.15) / BODYPART_COST[CARRY]) || 1;
        carry = Math.min(carry, 10);
        return {work, carry};
    },

    commodityMiner(gen) {
        let work = Math.floor((gen.energyAmount * 0.35) / BODYPART_COST[WORK]) || 1;
        work = Math.min(work, 15);
        let carry = Math.floor((gen.energyAmount * 0.15) / BODYPART_COST[CARRY]) || 1;
        carry = Math.min(carry, 10);
        return {work, carry};
    },
};

function build(role, gen) {
    const fn = builders[role];
    return fn ? fn(gen) : undefined;
}

module.exports = {build, builders};