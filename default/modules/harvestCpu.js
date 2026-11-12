/*
 * Burst harvester size.
 *
 * A source refills on a timer. Extra WORK empties it in a shorter burst and
 * the miner sleeps until the next refill, so harvest intents fall. The body
 * still costs energy every tick it is alive. The WORK count that minimizes
 * those two costs is the square root of (energy gained per CPU) times the
 * harvest-intent price, divided by the energy per tick of one WORK and the
 * MOVE that has to travel with it.
 *
 * yieldPerCpu is the energy per CPU of the remote that did not fit in the
 * empire budget. Zero means the account is not buying remotes with CPU, and
 * the body stays at the continuous-harvest floor.
 */

const INTENT_CPU = 0.2;
const EXTRA_HAULER_CPU = 0.2;

function burstWorkParts(opts) {
    const o = opts || {};
    const floor = o.floor > 0 ? o.floor : 1;
    const yieldPerCpu = o.yieldPerCpu > 0 ? o.yieldPerCpu : 0;
    const energy = o.sourceEnergy > 0 ? o.sourceEnergy : 3000;
    const regenTime = o.regenTime > 0 ? o.regenTime : 300;
    const power = o.harvestPower > 0 ? o.harvestPower : 2;
    const life = o.life > 0 ? o.life : 1500;
    const travel = o.travelTicks > 0 ? o.travelTicks : 0;
    const useful = Math.max(1, life - travel);
    const cost = o.costPerWork > 0 ? o.costPerWork : 100;
    let work = floor;
    if (yieldPerCpu > 0 && cost > 0) {
        const perTick = cost / useful;
        const regen = energy / regenTime;
        work = Math.round(Math.sqrt(yieldPerCpu * INTENT_CPU * regen / (power * perTick)));
    }
    if (!(o.maxWork > 0) || floor <= o.maxWork) {
        if (work < floor) work = floor;
    }
    if (o.maxWork > 0 && work > o.maxWork) work = o.maxWork;
    if (work < 1) work = 1;
    return work;
}

/**
 * Largest WORK count whose burst still fits in the link/container while
 * haulers pull at the average regen rate. Zero means there is no buffer,
 * so the caller stays at the continuous floor.
 */
function bufferWorkCap(sourceEnergy, bufferEnergy, harvestPower, regenTime) {
    if (!(sourceEnergy > 0) || !(bufferEnergy > 0)) return 0;
    const power = harvestPower > 0 ? harvestPower : 2;
    const period = regenTime > 0 ? regenTime : 300;
    const regen = sourceEnergy / period;
    if (bufferEnergy >= sourceEnergy) return 1e6;
    const maxRate = regen / (1 - bufferEnergy / sourceEnergy);
    return Math.max(0, Math.floor(maxRate / power + 1e-9));
}

/**
 * CARRY parts that trade transfer intents against the part's energy cost.
 * Returns 1 when CPU is not scarce. Callers keep a larger distance-sized
 * body when this number is smaller.
 */
function transferCarryParts(opts) {
    const o = opts || {};
    const yieldPerCpu = o.yieldPerCpu > 0 ? o.yieldPerCpu : 0;
    if (!(yieldPerCpu > 0)) return 1;
    const energy = o.sourceEnergy > 0 ? o.sourceEnergy : 3000;
    const regenTime = o.regenTime > 0 ? o.regenTime : 300;
    const life = o.life > 0 ? o.life : 1500;
    const moveRatio = o.moveRatio > 0 ? o.moveRatio : 0;
    const carryCost = (o.carryCost > 0 ? o.carryCost : 50) + (o.moveCost > 0 ? o.moveCost : 50) * moveRatio;
    const perTick = carryCost / life;
    if (!(perTick > 0)) return 1;
    const packet = o.carryCapacity > 0 ? o.carryCapacity : 50;
    const regen = energy / regenTime;
    let n = Math.round(Math.sqrt(yieldPerCpu * INTENT_CPU * regen / (packet * perTick)));
    if (n < 1) n = 1;
    const cap = o.maxCarry > 0 ? o.maxCarry : 6;
    if (n > cap) n = cap;
    return n;
}

function bodyEnergy(work, carry, moveRatio) {
    const moves = moveRatio > 0 ? Math.ceil((work + carry) * moveRatio) : 0;
    return work * 100 + carry * 50 + moves * 50;
}

/**
 * One remote miner on both sources. It pays when the single body, plus the
 * walks between the sources, costs less energy than two miners, and both
 * sources are empty before 80% of the refill timer.
 */
function doubleHarvestPays(opts) {
    const o = opts || {};
    const yieldPerCpu = o.yieldPerCpu > 0 ? o.yieldPerCpu : 0;
    if (!(yieldPerCpu > 0) || !(o.gap > 0)) return false;
    const one = o.sourceEnergy > 0 ? o.sourceEnergy : 3000;
    const moveRatio = o.moveRatio > 0 ? o.moveRatio : 1;
    const power = o.harvestPower > 0 ? o.harvestPower : 2;
    const regenTime = o.regenTime > 0 ? o.regenTime : 300;
    const life = o.life > 0 ? o.life : 1500;
    const carry = o.carry > 0 ? o.carry : 1;
    const costPerWork = 100 + 50 * moveRatio;
    const floorOne = Math.ceil(one / (power * regenTime));
    const singleWork = burstWorkParts({
        yieldPerCpu: yieldPerCpu,
        sourceEnergy: one,
        costPerWork: costPerWork,
        harvestPower: power,
        regenTime: regenTime,
        life: life,
        floor: floorOne,
        maxWork: o.maxWork,
    });
    const two = one * 2;
    const floorTwo = Math.ceil(two / (power * regenTime));
    const doubleWork = burstWorkParts({
        yieldPerCpu: yieldPerCpu,
        sourceEnergy: two,
        costPerWork: costPerWork,
        harvestPower: power,
        regenTime: regenTime,
        life: life,
        floor: floorTwo,
        maxWork: o.maxWork,
    });
    const ticks = 4 * o.gap + two / (doubleWork * power);
    if (!(ticks < 0.8 * regenTime)) return false;
    const singleCost = bodyEnergy(singleWork, carry, moveRatio);
    const doubleCost = bodyEnergy(doubleWork, carry, moveRatio);
    const cycles = life / regenTime;
    const walkEnergy = 4 * o.gap * INTENT_CPU * cycles * yieldPerCpu;
    return doubleCost + walkEnergy < singleCost * 2;
}

/** Energy per tick a second hauler must beat, on top of its body cost. */
function haulerCpuPrice(yieldPerCpu) {
    if (!(yieldPerCpu > 0)) return 0;
    return yieldPerCpu * EXTRA_HAULER_CPU;
}

module.exports = {
    INTENT_CPU: INTENT_CPU,
    EXTRA_HAULER_CPU: EXTRA_HAULER_CPU,
    burstWorkParts: burstWorkParts,
    bufferWorkCap: bufferWorkCap,
    transferCarryParts: transferCarryParts,
    doubleHarvestPays: doubleHarvestPays,
    haulerCpuPrice: haulerCpuPrice,
    bodyEnergy: bodyEnergy,
};
