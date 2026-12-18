/*
 * Pure sizing helpers for Source Keeper harvesters and haulers.
 * The spawn-need check and the body builder must both call these so the
 * "needed" count and the body size cannot drift apart.
 */

const SK_CYCLE_TICKS = 300;
const SK_SOURCE_ENERGY = 4000;
const SK_MIN_WORK = 7;
const SK_CARRY_CAPACITY = 50;
// A creep body holds 50 parts. A hauler needs one MOVE per CARRY on roads-less
// terrain, so 25 CARRY is the largest 1:1 body.
const SK_MAX_CARRY_PER_CREEP = 25;

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

// Single place that reads avoidTicks. Anything non-numeric falls back to 0.
function skAvoidTicks(source) {
    const raw = source && typeof source === 'object' ? source.avoidTicks : source;
    const n = Number(raw);
    return isFinite(n) ? clamp(Math.floor(n), 0, SK_CYCLE_TICKS - 1) : 0;
}

// WORK parts needed to mine a source in the time left after avoiding the keeper.
// sourceEnergy is optional; the spawn-need check omits it and gets the SK default.
// The body builder passes its own source capacity so both sides use one formula.
function skHarvesterWork(avoidTicks, sourceEnergy) {
    const avoid = skAvoidTicks(avoidTicks);
    const energy = Number(sourceEnergy) > 0 ? Number(sourceEnergy) : SK_SOURCE_ENERGY;
    return Math.max(SK_MIN_WORK, Math.ceil(energy / (SK_CYCLE_TICKS - avoid) / 2));
}

// CARRY parts needed to move `rate` energy/tick over a round trip of 2 * distance.
function skHaulerCarry(rate, distance) {
    const r = Number(rate);
    const d = Number(distance);
    if (!(r > 0) || !(d > 0)) return 0;
    return Math.ceil(r * 2 * d / SK_CARRY_CAPACITY);
}

// Split a CARRY total across creeps so no body exceeds the size cap.
function skHaulerCarryChunks(totalCarry, maxPerCreep) {
    const cap = maxPerCreep > 0 ? Math.floor(maxPerCreep) : SK_MAX_CARRY_PER_CREEP;
    const chunks = [];
    let left = Math.max(0, Math.floor(totalCarry) || 0);
    while (left > 0) {
        const part = Math.min(cap, left);
        chunks.push(part);
        left -= part;
    }
    return chunks;
}

// Energy/tick the saturation WORK of a keeper room can mine, capped at regen.
// Sized from the room, not from any single creep's current WORK.
function skSaturationRate(avoidTicks, sourceEnergy, harvestPower) {
    const energy = Number(sourceEnergy) > 0 ? Number(sourceEnergy) : SK_SOURCE_ENERGY;
    const power = Number(harvestPower) > 0 ? Number(harvestPower) : 2;
    const work = skHarvesterWork(avoidTicks, energy);
    return Math.min(work * power, energy / SK_CYCLE_TICKS);
}

// Total CARRY parts a keeper room's hauler set needs over a one-way walk of walkTicks.
function skHaulerCarryTotal(avoidTicks, sourceEnergy, walkTicks, harvestPower) {
    return skHaulerCarry(skSaturationRate(avoidTicks, sourceEnergy, harvestPower), walkTicks);
}

module.exports = {
    SK_MAX_CARRY_PER_CREEP,
    skAvoidTicks,
    skHarvesterWork,
    skHaulerCarry,
    skHaulerCarryChunks,
    skSaturationRate,
    skHaulerCarryTotal,
};
