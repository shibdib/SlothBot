/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const {getSiegeDuoUnpaired, maxBodyNonMoveParts} = require('bodyHelpers');
const {wantHealerBody, combatFill, pendingAdds} = require('siegeSquad');
const {
    toughMulti,
    getMaxSiegeCombatBudget,
    getSiegeTowerDamage,
    checkForNeededHeal,
    checkForNeededTough,
    checkForNeededMove,
    pinAvailableHealBoost,
    pinToughBoost,
    noHealBoostReason,
} = require('bodySiegeBoosts');

let siegeLogMod;
function siegeRecorder() {
    if (siegeLogMod !== undefined) return siegeLogMod;
    try {
        siegeLogMod = require('siegeLog');
    } catch (e) {
        siegeLogMod = null;
    }
    return siegeLogMod;
}

function spawnRoomName(gen) {
    const room = gen && gen.room;
    if (!room) return '?';
    if (typeof room === 'string') return room;
    return room.name || '?';
}

function siegeJob(gen) {
    const info = gen && gen.creepInfo;
    if (!info || !info.destination) return null;
    const op = info.operation;
    if (op === 'roomDenial' || op === 'stronghold') return {dest: info.destination, op: op};
    if (op) return null;
    let target;
    try {
        target = typeof Memory !== 'undefined' && Memory.targetRooms && Memory.targetRooms[info.destination];
    } catch (e) {
        target = null;
    }
    if (target && (target.type === 'roomDenial' || target.type === 'stronghold')) {
        return {dest: info.destination, op: target.type};
    }
    return null;
}

// A missing heal or tough mineral the empire already holds is a shipment,
// not a failed body. Timeout and a real shortage still count.
function holdMissingBoost(gen, fail) {
    if (!fail || (fail.indexOf('no heal boost') !== 0 && fail.indexOf('no tough boost') !== 0)) return false;
    const job = siegeJob(gen);
    if (!job) return false;
    try {
        const siege = require('siegeReserve');
        const misc = gen.creepInfo && gen.creepInfo.misc;
        const verdict = siege.noteMissingBoost(job.dest, spawnRoomName(gen), fail, misc && misc.waitFor);
        if (verdict === 'wait' || verdict === 'move') {
            siege.markSpawnWait(gen.creepInfo);
            return true;
        }
    } catch (e) { /* count the fail if the hold cannot be armed */ }
    return false;
}

// Body generation still returns false. The recorder only keeps the reason.
function rejectSiege(gen, reason) {
    const fail = (gen && gen._siegeFail) || reason || 'body failed';
    if (holdMissingBoost(gen, fail)) return false;
    try {
        const job = siegeJob(gen);
        const log = job && siegeRecorder();
        if (log) log.noteBodyFail(job.dest, job.op, fail);
    } catch (e) { /* a log miss must not change the spawn */ }
    return false;
}

function listedBoosts(gen) {
    return gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.boosts;
}

function wantsListedBoost(gen, part) {
    const listed = listedBoosts(gen);
    return !!(listed && listed.includes(part));
}

function destHasBoosts(gen) {
    const dest = gen.creepInfo && gen.creepInfo.destination;
    return !!(dest && Memory.targetRooms[dest] && Memory.targetRooms[dest].boosts);
}

function wantsHealBoost(gen) {
    return destHasBoosts(gen) || wantsListedBoost(gen, HEAL);
}

let _waveMoveBoostTick = -1;
let _waveMoveBoostCache = {};

function liveWaveMoveBoost(gen, waitFor) {
    if (!(waitFor > 1) || !gen.creepInfo) return null;
    const dest = gen.creepInfo.destination || '';
    const op = gen.creepInfo.operation || '';
    const role = gen.role;
    const key = `${role}|${dest}|${op}`;
    if (_waveMoveBoostTick !== Game.time) {
        _waveMoveBoostTick = Game.time;
        _waveMoveBoostCache = {};
    }
    if (Object.prototype.hasOwnProperty.call(_waveMoveBoostCache, key)) return _waveMoveBoostCache[key];

    let found = null;
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (!c.my || !c.memory) continue;
        const r = c.memory.oldRole || c.memory.role || '';
        if (r !== role) continue;
        if ((c.memory.destination || '') !== dest) continue;
        if (op && c.memory.operation && c.memory.operation !== op) continue;
        const nb = c.memory.neededBoosts;
        if (nb && nb.moveBoost && nb.moveFactor > 1) {
            found = {boost: nb.moveBoost, factor: nb.moveFactor};
            break;
        }
    }
    _waveMoveBoostCache[key] = found;
    return found;
}

function squadLoadout(gen) {
    const misc = gen.creepInfo && gen.creepInfo.misc;
    return (misc && misc.loadout) || 'ranged';
}

function buildLongbowSquad(gen) {
    const load = squadLoadout(gen);
    if (load === 'melee' || load === 'dismantle') return buildSiegeDuo(gen);
    return buildLongbowFamily(gen);
}

function fillBoosted(moveFactor, tough, count) {
    if (!(moveFactor > 1) || !(count > 0)) return count;
    return combatFill(getMaxSiegeCombatBudget(moveFactor), tough, count);
}

// Unarmed player hunter: unboosted RANGED_ATTACK with its MOVE. Capped small,
// since the target has no weapons to answer it.
const UNARMED_HUNTER_MAX_RANGED = 6;
function unarmedHunterBody(gen) {
    const pair = BODYPART_COST[RANGED_ATTACK] + BODYPART_COST[MOVE];
    const ranged = Math.floor((gen.energyAmount || 0) / pair);
    if (ranged < 1) return false;
    return {rangedAttack: Math.min(ranged, UNARMED_HUNTER_MAX_RANGED)};
}

function buildLongbowFamily(gen) {
    let tough, toughData, heal, rangedAttack;

    const press = gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.press;
    if (press === 'r' || press === 'c') {
        return require('remotePressure').pressRanged(gen.energyAmount);
    }

    if (gen.creepInfo && gen.creepInfo.operation === 'harass') {
        return {rangedAttack: 1};
    }

    // Solo in-room unsealed kite: a 50-part body is 150 ticks and misses the
    // window. 5W5RA5M1H = 16 parts, 48 ticks. waitFor>1 (player-attack
    // duo/quad) keeps the full longbow.
    const homeDest = gen.creepInfo && gen.creepInfo.destination;
    const homeWait = gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.waitFor;
    if (gen.creepInfo && gen.creepInfo.operation === 'homeDefense'
        && gen.room && homeDest === gen.room.name
        && !(homeWait > 1)) {
        return {work: 5, rangedAttack: 5, move: 5, heal: 1};
    }

    // Solo rebuild / preTerm guard: a 50-part body is 150 ticks and misses a
    // 400-tick escort window. Same compact 16-part body.
    const escortOp = gen.creepInfo && gen.creepInfo.operation;
    const escortWait = gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.waitFor;
    if ((escortOp === 'rebuild' || escortOp === 'preTerm') && !(escortWait > 1)) {
        return {work: 5, rangedAttack: 5, move: 5, heal: 1};
    }

    // Unarmed player creep (CARRY/MOVE hauler). One cheap unboosted ranged
    // body; a threat-sized longbow is wasted on a creep with no weapons.
    if (gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.unarmed) {
        return unarmedHunterBody(gen);
    }

    const defaultWaitFor = gen.role === 'longbow' ? 1 : 2;
    const waitFor = (gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.waitFor) || defaultWaitFor;
    // MOVE parts scale with the boost (T3 ≈ 10 MOVE vs 25 unboosted). A per-body
    // mineral gate let the whole wave spawn that shape when only one body could
    // actually boost — quads then crawled. HEAL/TOUGH stay per-body below.
    const committed = liveWaveMoveBoost(gen, waitFor);
    const moveData = committed || checkForNeededMove(gen, waitFor);
    const moveFactor = moveData.factor || 1;

    const destName = gen.creepInfo && gen.creepInfo.destination;
    const siegeDamage = getSiegeTowerDamage(INTEL[destName], destName);
    if (wantsHealBoost(gen) && siegeDamage) {
        // Towers focus one body; squad heal is pooled. Size each body as its
        // share of waitFor. Tough is per-focus (not stacked) — checkForNeededHeal
        // applies that, so do not pre-discount the dump here.
        const exposure = 1 / waitFor;
        heal = false;
        if (wantsListedBoost(gen, TOUGH)) {
            const desiredTough = checkForNeededTough(gen, 1, true, moveFactor);
            // Without the mineral the sizer assumed, combat's 1/toughMult
            // multiplier never happens — do not fall through to 0 TOUGH.
            if (!desiredTough.boost || !desiredTough.count) {
                return rejectSiege(gen, noHealBoostReason(gen.room) || ('no tough boost in ' + spawnRoomName(gen)));
            }
            for (let t = desiredTough.count; t >= 2; t -= 2) {
                toughData = t === desiredTough.count ? desiredTough : {boost: desiredTough.boost, count: t};
                const toughModifier = toughData.boost ? toughMulti[toughData.boost] : 1;
                heal = checkForNeededHeal(gen, exposure, toughModifier, true, t, moveFactor);
                if (heal) {
                    tough = t;
                    pinToughBoost(gen, toughData, t);
                    break;
                }
            }
        } else {
            heal = checkForNeededHeal(gen, exposure, 1, true, 0, moveFactor);
        }
        if (!heal) {
            return rejectSiege(gen, gen._siegeFail || ('no heal boost in ' + spawnRoomName(gen)));
        }
    } else {
        const moveShareUnboosted = BODYPART_COST[MOVE] / moveFactor;
        heal = Math.floor((gen.energyAmount * 0.3) / (BODYPART_COST[HEAL] + moveShareUnboosted));
        heal = Math.min(heal, 6);
        // Guard/rebuild list HEAL without towers. Pin if the wave is stocked;
        // do not fail the body — unboosted squads still have to spawn.
        if (wantsHealBoost(gen)) pinAvailableHealBoost(gen, heal);
    }
    if (moveData.boost && gen.creepInfo) {
        if (!gen.creepInfo.neededBoosts) gen.creepInfo.neededBoosts = {};
        gen.creepInfo.neededBoosts.moveBoost = moveData.boost;
        gen.creepInfo.neededBoosts.moveFactor = moveFactor;
    }

    // Never halfMove: plains/swamp fatigue, not roads. MOVE boosts change
    // autoMove via moveFactor — they do not set halfMove.
    const moveShare = BODYPART_COST[MOVE] / moveFactor;
    const toughEnergy = (tough || 0) * (BODYPART_COST[TOUGH] + moveShare);
    const remainingEnergy = gen.energyAmount - (heal * (BODYPART_COST[HEAL] + moveShare)) - toughEnergy;
    rangedAttack = Math.floor(remainingEnergy / (BODYPART_COST[RANGED_ATTACK] + moveShare)) || 1;
    rangedAttack = Math.min(rangedAttack, getMaxSiegeCombatBudget(moveFactor) - heal - (tough || 0));

    if (gen.creepInfo && gen.creepInfo.other && gen.creepInfo.other.power) {
        let totalPower = (rangedAttack * RANGED_ATTACK_POWER) + (heal * HEAL_POWER);
        if (totalPower > gen.creepInfo.other.power) {
            const ratio = gen.creepInfo.other.power / totalPower;
            rangedAttack = Math.ceil(rangedAttack * ratio);
            heal = Math.ceil(heal * ratio);
        }
        gen.room.memory.additionalPowerNeeded = totalPower < gen.creepInfo.other.power ? true : undefined;
    }
    return {tough, toughData, heal, rangedAttack, moveFactor};
}

function buildSiegeDuo(gen) {
    const dest = gen.creepInfo && gen.creepInfo.destination;
    const {unpairedHealers, unpairedAttackers} = getSiegeDuoUnpaired(dest);
    const waitFor = (gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.waitFor) || 2;
    // Towers focus one body. Each pair has one healer; waitFor 4 stacks two
    // pairs so heal is pooled (exposure 0.5). Exposure 2 used to size the
    // healer for two stacked bodies and failed to build at RCL 6–7.
    const healExposure = 2 / Math.max(2, waitFor);
    let tough, toughData, attack, heal, work;

    const committed = liveWaveMoveBoost(gen, waitFor);
    const moveData = committed || checkForNeededMove(gen, waitFor);
    const moveFactor = moveData.factor || 1;
    const moveShare = BODYPART_COST[MOVE] / moveFactor;

    const dismantle = squadLoadout(gen) === 'dismantle';
    const weaponPart = dismantle ? BODYPART_COST[WORK] : BODYPART_COST[ATTACK];
    // Same-tick spawns are pendingAdds. The unpaired cache does not see
    // them, and must not count them again.
    const extra = pendingAdds(dest);
    if (!wantHealerBody(unpairedAttackers + extra.weapon, unpairedHealers + extra.heal, waitFor)) {
        if (wantsListedBoost(gen, TOUGH)) {
            const desiredTough = checkForNeededTough(gen, 1, false, moveFactor);
            if (desiredTough.boost && desiredTough.count) {
                toughData = desiredTough;
                tough = desiredTough.count;
                pinToughBoost(gen, toughData, tough);
            }
        }
        const toughEnergy = (tough || 0) * (BODYPART_COST[TOUGH] + moveShare);
        let weapon = Math.floor((gen.energyAmount - toughEnergy) / (weaponPart + moveShare)) || 1;
        weapon = Math.min(weapon, getMaxSiegeCombatBudget(moveFactor) - (tough || 0));
        weapon = fillBoosted(moveFactor, tough, weapon);
        if (dismantle) work = weapon;
        else attack = weapon;
    } else {
        const siegeDamage = getSiegeTowerDamage(INTEL[dest], dest);
        if (wantsHealBoost(gen) && siegeDamage) {
            heal = false;
            if (wantsListedBoost(gen, TOUGH)) {
                const desiredTough = checkForNeededTough(gen, 1, false, moveFactor);
                for (let t = desiredTough.count; t >= 0; t -= 2) {
                    toughData = t === desiredTough.count ? desiredTough : {boost: desiredTough.boost, count: t};
                    const toughModifier = toughData.boost ? toughMulti[toughData.boost] : 1;
                    heal = checkForNeededHeal(gen, healExposure, toughModifier, false, t, moveFactor);
                    if (heal) {
                        tough = t;
                        pinToughBoost(gen, toughData, t);
                        break;
                    }
                }
            } else {
                heal = checkForNeededHeal(gen, healExposure, 1, false, 0, moveFactor);
            }
            if (!heal) {
                return rejectSiege(gen, gen._siegeFail || ('no heal boost in ' + spawnRoomName(gen)));
            }
        } else {
            heal = Math.floor((gen.energyAmount * 0.3) / (BODYPART_COST[HEAL] + moveShare));
            heal = Math.min(heal, 6);
            if (wantsHealBoost(gen)) pinAvailableHealBoost(gen, heal);
        }
        if (heal) heal = fillBoosted(moveFactor, tough, heal);
    }
    if (moveData.boost && gen.creepInfo) {
        if (!gen.creepInfo.neededBoosts) gen.creepInfo.neededBoosts = {};
        gen.creepInfo.neededBoosts.moveBoost = moveData.boost;
        gen.creepInfo.neededBoosts.moveFactor = moveFactor;
    }
    return {tough, toughData, attack, work, heal, moveFactor};
}

function movePair(part) {
    return BODYPART_COST[part] + BODYPART_COST[MOVE];
}

// 1:1 MOVE so the assist crosses swamp rooms. Heal, ranged, and attack
// together: a neighbor rambo has to shoot and trade, not stand as one or the other.
function ramboDefenderBody(gen) {
    const energy = gen.energyAmount || 0;
    let heal = 4;
    let ranged = 6;
    let attack = 6;
    const cost = () => heal * movePair(HEAL) + ranged * movePair(RANGED_ATTACK) + attack * movePair(ATTACK);
    while (cost() > energy && attack > 2) attack--;
    while (cost() > energy && ranged > 2) ranged--;
    while (cost() > energy && heal > 1) heal--;
    if (cost() > energy) return false;
    while (heal + ranged + attack < 24 && cost() + movePair(ATTACK) <= energy) attack++;
    while (heal + ranged + attack < 24 && cost() + movePair(RANGED_ATTACK) <= energy) ranged++;
    return {heal, attack, rangedAttack: ranged};
}

// Full MOVE and ranged parts. The picket has to reach an exit and leave again.
function picketDefenderBody(gen) {
    const energy = gen.energyAmount || 0;
    let heal = 2;
    let ranged = 6;
    const cost = () => heal * movePair(HEAL) + ranged * movePair(RANGED_ATTACK);
    while (cost() > energy && ranged > 1) ranged--;
    while (cost() > energy && heal > 1) heal--;
    if (cost() > energy || !ranged) return {rangedAttack: 1};
    while (heal + ranged < 20 && cost() + movePair(RANGED_ATTACK) <= energy) ranged++;
    return {heal, rangedAttack: ranged};
}

const builders = {
    attacker(gen) {
        if (gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.press === 'd') {
            return {work: require('remotePressure').pressWork(gen.energyAmount)};
        }
        let attack = Math.floor(gen.energyAmount / (BODYPART_COST[ATTACK] + BODYPART_COST[MOVE])) || 1;
        attack = Math.min(attack, 25);
        return {attack};
    },

    defender(gen) {
        const misc = gen.creepInfo && gen.creepInfo.misc;
        if (misc && misc.rambo) return ramboDefenderBody(gen);
        if (misc && misc.picket) return picketDefenderBody(gen);
        const energy = gen.energyAmount || 0;
        const halfMove = gen.room.level >= 4 || undefined;
        const moveRatio = halfMove ? 0.5 : 1;
        const maxNonMove = maxBodyNonMoveParts(halfMove);
        const moveCost = BODYPART_COST[MOVE] * moveRatio;
        const healPair = BODYPART_COST[HEAL] + moveCost;
        const attackPair = BODYPART_COST[ATTACK] + moveCost;
        const rangedPair = BODYPART_COST[RANGED_ATTACK] + moveCost;
        const creeps = gen.room.myCreeps || [];
        let wantRanged;
        if (misc && misc.ranged) wantRanged = true;
        else if (misc && misc.melee) wantRanged = false;
        else {
            // Spawn no longer relies on "first body is melee". Keep the old
            // mix only when the queue did not name a stance.
            const meleeMan = creeps.filter((c) => c.memory && c.memory.role === 'defender' && c.hasActiveBodyparts(ATTACK));
            wantRanged = meleeMan.length && meleeMan.length >= (gen.room.hostileCreeps || []).length / 4;
        }
        const combatPair = wantRanged ? rangedPair : attackPair;

        // 300-energy RCL1 cannot buy HEAL+MOVE (300) plus a combat pair.
        // Flooring heal/attack to 1 used to emit a 430 body the spawn cannot form.
        let heal;
        if (energy >= healPair + combatPair) {
            const share = wantRanged ? 0.15 : 0.1;
            heal = Math.max(1, Math.floor(energy * share / healPair));
            heal = Math.min(heal, wantRanged ? 6 : 4, Math.floor((energy - combatPair) / healPair));
            if (heal < 1) heal = undefined;
        }

        const remainingEnergy = energy - ((heal || 0) * healPair);
        let attack, rangedAttack;
        if (wantRanged) {
            rangedAttack = Math.floor(remainingEnergy / rangedPair) || 1;
            rangedAttack = Math.min(rangedAttack, maxNonMove - (heal || 0));
        } else {
            attack = Math.floor(remainingEnergy / attackPair) || 1;
            attack = Math.min(attack, maxNonMove - (heal || 0));
        }
        return {heal, attack, rangedAttack, halfMove};
    },

    longbow: buildLongbowFamily,
    testSquad: buildLongbowFamily,
    longbowSquad: buildLongbowSquad,
    siegeDuo: buildSiegeDuo,

    SKAttacker(gen) {
        // Tigga keeperGuard2: 17 ATTACK, 2 RANGED_ATTACK, 6 HEAL, 25 MOVE.
        // The generator adds one MOVE per other part.
        const move = BODYPART_COST[MOVE];
        const cost = 17 * (BODYPART_COST[ATTACK] + move)
            + 2 * (BODYPART_COST[RANGED_ATTACK] + move)
            + 6 * (BODYPART_COST[HEAL] + move);
        if (gen.energyAmount < cost) return false;
        return {attack: 17, rangedAttack: 2, heal: 6};
    },

    // Geir invaderKillerSK follows the keeper guard during an invader wave.
    // Ranged with a little heal, scaled to the energy on hand, capped at 22R/3H.
    invaderKillerSk(gen) {
        const rangedPair = BODYPART_COST[RANGED_ATTACK] + BODYPART_COST[MOVE];
        const healPair = BODYPART_COST[HEAL] + BODYPART_COST[MOVE];
        if (gen.energyAmount < rangedPair * 5 + healPair) return false;
        let heal = 1;
        let ranged = Math.min(22, Math.floor((gen.energyAmount - healPair) / rangedPair));
        while (heal < 3 && ranged > (heal + 1) * 7) {
            const next = heal + 1;
            if (ranged * rangedPair + next * healPair > gen.energyAmount) {
                ranged = Math.floor((gen.energyAmount - next * healPair) / rangedPair);
            }
            if (ranged < 5) break;
            heal = next;
        }
        if (ranged < 5) return false;
        return {rangedAttack: ranged, heal};
    },

    // 25 ATTACK reflects 375/tick unboosted, 1500 at T3 (POWER_BANK_HIT_BACK 0.5).
    // Two 20-HEAL mates cover that at every matched boost tier, with spare if
    // one healer is a step late. 1:1 MOVE so they can leave the road.
    powerAttacker: () => ({attack: 25}),
    powerHealer: () => ({heal: 20}),

    powerHauler(gen) {
        let carry = Math.floor(gen.energyAmount / (BODYPART_COST[CARRY] + BODYPART_COST[MOVE])) || 1;
        carry = Math.min(carry, 25);
        return {carry};
    },

    thoriumHauler(gen) {
        let carry = Math.floor(gen.energyAmount / (BODYPART_COST[CARRY] + BODYPART_COST[MOVE])) || 1;
        carry = Math.min(carry, 25);
        return {carry};
    },
};

function build(role, gen) {
    const fn = builders[role];
    return fn ? fn(gen) : undefined;
}

module.exports = {build, builders};
