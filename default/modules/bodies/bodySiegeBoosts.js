/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Siege boost sizing: TOUGH/HEAL parts vs tower damage and lab stock.
 */

const {warehouseAmount} = require('termKeep');

const toughMulti = {GO: 0.75, GHO2: 0.55, XGHO2: 0.35};

// HEAL/TOUGH gate the siege body. RA/ATTACK/MOVE are lab wish-list only.
const SIEGE_REQUIRED_BOOSTS = [TOUGH, HEAL];
const SIEGE_OPTIONAL_BOOSTS = [RANGED_ATTACK, MOVE];

function isOptionalSiegeBoost(part) {
    return part === RANGED_ATTACK || part === MOVE || part === ATTACK;
}

function siegeLabBoosts() {
    return SIEGE_REQUIRED_BOOSTS.concat(SIEGE_OPTIONAL_BOOSTS);
}

function siegeMeleeLabBoosts() {
    return [TOUGH, HEAL, ATTACK, MOVE];
}

function siegeDismantleLabBoosts() {
    return [TOUGH, HEAL, WORK, MOVE];
}

function moveFatigueFactor(boost) {
    if (!boost || !BOOSTS[MOVE] || !BOOSTS[MOVE][boost]) return 1;
    return BOOSTS[MOVE][boost].fatigue || 1;
}

function getMaxSiegeCombatBudget(moveFactor = 1) {
    const factor = Math.max(1, moveFactor || 1);
    return Math.floor(50 * factor / (factor + 1));
}

function getMaxSiegeHealParts(toughCount = 0, rangedParts = 0, moveFactor = 1) {
    return Math.max(1, getMaxSiegeCombatBudget(moveFactor) - toughCount - rangedParts);
}

function checkForNeededMove(gen, squadSize = 1) {
    const listed = gen.creepInfo && gen.creepInfo.misc && gen.creepInfo.misc.boosts;
    if (!listed || !listed.includes(MOVE) || !BOOST_USE[MOVE]) {
        return {boost: undefined, factor: 1};
    }
    // T3 move is 10 MOVE on a 50-part body. One body's worth in the room
    // is enough to require that shape; the reservation pulls the rest.
    const t3 = BOOST_USE[MOVE][0];
    const t3Factor = moveFatigueFactor(t3);
    if (t3Factor >= 4) {
        const oneBody = Math.ceil(getMaxSiegeCombatBudget(t3Factor) / t3Factor);
        if (warehouseAmount(gen.room, t3) >= 30 * oneBody) {
            return {boost: t3, factor: t3Factor, moveParts: oneBody};
        }
    }
    for (const boost of BOOST_USE[MOVE]) {
        const factor = moveFatigueFactor(boost);
        if (factor < 2) continue;
        const moveParts = Math.ceil(getMaxSiegeCombatBudget(factor) / factor);
        if (warehouseAmount(gen.room, boost) >= LAB_BOOST_MINERAL * moveParts * squadSize) {
            return {boost, factor, moveParts};
        }
    }
    return {boost: undefined, factor: 1};
}

// Hits lost on the focused target after one volley. Tough only multiplies
// the raw it can actually absorb (hits / toughMod); overflow is full damage.
// abilityPower.effectiveHeal = heal / toughMod assumes infinite tough, which
// 6 T3 parts cannot cover for a 6-tower close dump (3600 raw vs 2000 cover).
function hitsFromDump(damage, toughHits, toughMod) {
    if (!(damage > 0)) return 0;
    if (!(toughHits > 0) || !(toughMod > 0) || toughMod >= 1) return damage;
    const rawCovered = toughHits / toughMod;
    if (damage <= rawCovered) return Math.ceil(damage * toughMod);
    return Math.ceil(toughHits + (damage - rawCovered));
}

// Same waterfall as towerController.damageAfterArmor. Boosted parts soak
// only their own hits (front of the body first). The rest of the shot is
// full damage. heal / toughMod (abilityPower.effectiveHeal) is infinite
// tough and is not this number.
const SURVIVE_MARGIN = 0.1;

function damageAfterArmor(body, raw) {
    if (!body || !(raw > 0)) return raw > 0 ? raw : 0;
    let pending = raw;
    let soaked = 0;
    for (let i = 0; i < body.length && pending > 0; i++) {
        const part = body[i];
        if (!part || !part.hits) continue;
        let ratio = 1;
        const table = part.boost && typeof BOOSTS !== 'undefined' && BOOSTS[part.type] && BOOSTS[part.type][part.boost];
        if (table && table.damage) ratio = table.damage;
        const pool = part.hits / ratio;
        const used = pending < pool ? pending : pool;
        soaked += used * (1 - ratio);
        pending -= used;
    }
    return raw - Math.round(soaked);
}

// Heal must cover the hits that actually land, plus a small margin.
function survivesIncoming(body, raw, heal, margin) {
    const slack = margin == null ? SURVIVE_MARGIN : margin;
    if (!(raw > 0)) return true;
    return (heal || 0) * (1 - slack) >= damageAfterArmor(body, raw);
}

function squadSurvivesIncoming(entries, margin) {
    if (!entries || !entries.length) return true;
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry) continue;
        if (!survivesIncoming(entry.body, entry.raw, entry.heal, margin)) return false;
    }
    return true;
}

function chebyshev(ax, ay, bx, by) {
    const dx = ax > bx ? ax - bx : bx - ax;
    const dy = ay > by ? ay - by : by - ay;
    return dx > dy ? dx : dy;
}

// Creep damage that lands on one tile. Melee at range 1 always counts.
// A melee at range 2 counts only when `allowStep` is set and that hostile
// is not fatigued: it can close before the next shot. Ranged is range 3.
function creepDamageAt(x, y, roomName, hostiles, allowStep) {
    let dmg = 0;
    const list = hostiles || [];
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile || hostile.roomName !== roomName) continue;
        const range = chebyshev(x, y, hostile.x, hostile.y);
        if (hostile.melee > 0 && range <= 1) dmg += hostile.melee;
        else if (allowStep && hostile.melee > 0 && range === 2 && !(hostile.fatigue > 0)) dmg += hostile.melee;
        if (hostile.ranged > 0 && range <= 3) dmg += hostile.ranged;
    }
    return dmg;
}

// A friendly rampart soaks until it breaks. Overflow hits the body.
// An enemy rampart does not protect us, so `protects` stays false.
function afterRampart(raw, rampartHits, protects) {
    const dmg = raw > 0 ? raw : 0;
    if (!protects || !(rampartHits > 0) || !(dmg > 0)) return dmg;
    if (rampartHits >= dmg) return 0;
    return dmg - rampartHits;
}

// Hits already missing, unfolded through tough. 30 hits gone on 0.3 tough
// is the 100 raw that put them there. Heal still restores the hits 1:1;
// this number is only the priority weight.
function unfoldedLostHits(body) {
    if (!body) return 0;
    const tough = typeof TOUGH !== 'undefined' ? TOUGH : 'tough';
    let lost = 0;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part) continue;
        const hits = part.hits == null ? 100 : part.hits;
        const missing = 100 - hits;
        if (!(missing > 0)) continue;
        let ratio = 1;
        if (part.type === tough) {
            const table = part.boost && typeof BOOSTS !== 'undefined' && BOOSTS[part.type]
                && BOOSTS[part.type][part.boost];
            if (table && table.damage > 0 && table.damage < 1) ratio = table.damage;
        }
        lost += missing / ratio;
    }
    return lost;
}

function reachableHeal(members, index, rangeBetween) {
    let heal = 0;
    const focus = members[index];
    for (let j = 0; j < members.length; j++) {
        if (!members[j]) continue;
        const range = index === j ? 0 : rangeBetween(focus, members[j]);
        if (!(range <= 3)) continue;
        if (range <= 1) heal += members[j].heal || 0;
        else heal += members[j].rangedHeal || 0;
    }
    return heal;
}

function worstLanded(members) {
    let worst = 0;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        const landed = damageAfterArmor(list[i].body, list[i].raw || 0);
        if (landed > worst) worst = landed;
    }
    return worst;
}

// True when any body's armor-adjusted damage on the tile it would occupy
// is more than the heal that can reach it, times margin (default 0.8,
// the work-tile cap). `rangeBetween` sees the positions after the step.
function stepExceedsHeal(members, rangeBetween, margin) {
    const cap = margin > 0 ? margin : 0.8;
    const list = members || [];
    const rangeOf = rangeBetween || function () { return 1; };
    for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        const landed = damageAfterArmor(list[i].body, list[i].raw || 0);
        if (landed > reachableHeal(list, i, rangeOf) * cap) return true;
    }
    return false;
}

// Towers focus one body. That body is covered only by heals that can reach
// it (range ≤1 close, 2–3 ranged). Each entry uses its own dump and tough —
// the hottest tile is not paired with someone else's remaining armor.
function squadCanTankTowerDumps(bodies, rangeBetween) {
    if (!bodies || !bodies.length) return true;
    for (let i = 0; i < bodies.length; i++) {
        const focus = bodies[i];
        let heal = 0;
        for (let j = 0; j < bodies.length; j++) {
            const r = i === j ? 0 : rangeBetween(focus, bodies[j]);
            if (r <= 1) heal += bodies[j].heal || 0;
            else if (r <= 3) heal += bodies[j].rangedHeal || 0;
        }
        if (heal < hitsFromDump(focus.dump, focus.toughHits, focus.toughMod)) return false;
    }
    return true;
}

function getSiegeTowerDamage(intel) {
    if (!intel) return 0;
    const n = intel.towers || 0;
    const td = intel.towerData;
    // Focus-fire dump at range ≤5 (n × 600). Attack routing should still pick
    // the far face; this is the volley we have to survive if we cannot.
    let damage = n * TOWER_POWER_ATTACK;
    if (!damage && td) {
        damage = td.average || td.maxDamage || 0;
    }
    const op = (td && td.operateMult) || (td && td.operated ? 1.5 : 1);
    if (op > 1) damage = Math.ceil(damage * op);
    return damage;
}

function determineNeededHeals(damage) {
    const healTiers = {};
    let tier = 0;
    for (const boost of BOOST_USE[HEAL]) {
        const healPowerPerHeal = HEAL_POWER * BOOSTS[HEAL][boost].heal;
        healTiers[tier] = {};
        healTiers[tier].amount = Math.ceil(damage / healPowerPerHeal);
        healTiers[tier].tier = tier;
        healTiers[tier].boost = boost;
        tier++;
    }
    return healTiers;
}

function spawnRoomName(gen) {
    const room = gen && gen.room;
    if (!room) return '?';
    if (typeof room === 'string') return room;
    return room.name || '?';
}

// Why checkForNeededHeal rejected every tier. Mineral miss wins: a room
// with no LO/LHO2/XLHO2 cannot field the healer even when the part count
// would also have failed.
function healFailReason(roomName, checks) {
    const room = roomName || '?';
    let sawParts = false;
    let sawEnergy = false;
    let sawMineral = false;
    let mineralKnown = false;
    const list = checks || [];
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c) continue;
        if (c.partsOk) sawParts = true;
        if (c.energyOk) sawEnergy = true;
        if (c.mineral != null) {
            mineralKnown = true;
            if (c.mineral) sawMineral = true;
        }
    }
    if (mineralKnown && !sawMineral) return 'no heal boost in ' + room;
    if (!sawParts) return 'heal does not fit';
    if (!sawEnergy) return 'not enough energy for heal in ' + room;
    return 'no heal boost in ' + room;
}

// Empty string when the room holds at least one heal part of any tier.
function noHealBoostReason(room) {
    const name = room && room.name ? room.name : (typeof room === 'string' ? room : '');
    const list = (typeof BOOST_USE !== 'undefined' && BOOST_USE && typeof HEAL !== 'undefined' && BOOST_USE[HEAL]) || [];
    for (let i = 0; i < list.length; i++) {
        if (warehouseAmount(room, list[i]) >= 30) return '';
    }
    return 'no heal boost in ' + (name || '?');
}

function checkForNeededHeal(gen, exposureBodies = 1, toughModifier = 1, rangedParts = false, toughCount = 0, moveFactor = 1) {
    if (gen) gen._siegeFail = undefined;
    const destination = gen.creepInfo.destination;
    const intel = INTEL[destination];
    let planned = 0;
    try {
        planned = require('siegeTile').damageFor(destination) || 0;
    } catch (e) { /* no plan yet: size to the close dump */
    }
    const damageToTank = planned > 0 ? planned : getSiegeTowerDamage(intel);
    if (!damageToTank) {
        return false;
    }

    // Towers focus-fire one body. That body's tough absorbs first; squad heal
    // is pooled. exposureBodies < 1 is this body's share of the pool (1/waitFor).
    // exposureBodies >= 1 is a single healer covering that many times the dump
    // (siege-duo stacked pair).
    const dumpMult = exposureBodies >= 1 ? exposureBodies : 1;
    const squadShare = (exposureBodies > 0 && exposureBodies < 1) ? exposureBodies : 1;
    const hitsLost = hitsFromDump(damageToTank * dumpMult, (toughCount || 0) * 100, toughModifier || 1);
    const perBodyHits = Math.ceil(hitsLost * squadShare);

    const tiers = determineNeededHeals(perBodyHits);
    const MIN_RANGED_PARTS = rangedParts ? 5 : 0;
    const MAX_HEAL_PARTS = getMaxSiegeHealParts(toughCount, MIN_RANGED_PARTS, moveFactor);
    const moveShare = BODYPART_COST[MOVE] / Math.max(1, moveFactor || 1);
    const reservedEnergy = MIN_RANGED_PARTS * (BODYPART_COST[RANGED_ATTACK] + moveShare);
    const energyPerHealPair = BODYPART_COST[HEAL] + moveShare;

    const checks = [];
    function tryTier(tier) {
        const rawHeals = tier.amount;
        const partsOk = rawHeals >= 1 && rawHeals <= MAX_HEAL_PARTS;
        const energyOk = partsOk && (rawHeals * energyPerHealPair + reservedEnergy <= gen.energyAmount);
        let mineral = null;
        if (energyOk) mineral = warehouseAmount(gen.room, tier.boost) >= 30 * rawHeals ? 1 : 0;
        checks.push({partsOk: partsOk, energyOk: energyOk, mineral: mineral});
        return (energyOk && mineral) ? rawHeals : 0;
    }

    const tierKeys = Object.keys(tiers);
    let chosen;
    let chosenHeals = 0;
    for (const key of tierKeys) {
        const heals = tryTier(tiers[key]);
        if (!heals) continue;
        chosen = tiers[key];
        chosenHeals = heals;
        break;
    }

    if (!chosen) {
        for (let i = tierKeys.length - 1; i >= 0; i--) {
            const heals = tryTier(tiers[tierKeys[i]]);
            if (!heals) continue;
            chosen = tiers[tierKeys[i]];
            chosenHeals = heals;
            break;
        }
    }

    if (!chosen) {
        let mineralKnown = false;
        for (let i = 0; i < checks.length; i++) {
            if (checks[i] && checks[i].mineral != null) mineralKnown = true;
        }
        // Parts or energy failed before the mineral gate. Still name an
        // empty lab, which is why the wave never queues.
        if (!mineralKnown && gen.room && typeof BOOST_USE !== 'undefined' && BOOST_USE[HEAL]) {
            let found = false;
            for (let i = 0; i < BOOST_USE[HEAL].length; i++) {
                if (warehouseAmount(gen.room, BOOST_USE[HEAL][i]) >= 30) {
                    found = true;
                    break;
                }
            }
            checks.push({partsOk: false, energyOk: false, mineral: found ? 1 : 0});
        }
        if (gen) gen._siegeFail = healFailReason(spawnRoomName(gen), checks);
        return false;
    }
    if (gen) gen._siegeFail = undefined;

    gen.creepInfo.neededBoosts = {
        boostPart: HEAL,
        boost: chosen.boost,
        boostTier: chosen.tier,
        amount: chosenHeals,
    };
    return chosenHeals;
}

function checkForNeededTough(gen, squadSize = 1, rangedCreep = false, moveFactor = 1) {
    const destination = gen.creepInfo.destination;
    const siegeDamage = getSiegeTowerDamage(INTEL[destination]);
    if (!siegeDamage) return {boost: undefined, count: 0};
    if (siegeDamage < 300) return {boost: undefined, count: 0};

    let partCount = siegeDamage >= 1000 ? 8 : (siegeDamage >= 600 ? 6 : 4);
    // 6 T3 tough covers 2000 raw. A 6-tower close dump is 3600 — keep 8 so
    // overflow (and the heal it demands) stays inside a 50-part body.
    const healReserve = rangedCreep ? 10 : 12;
    const rangedReserve = rangedCreep ? 5 : 0;
    partCount = Math.min(partCount, Math.max(0, getMaxSiegeCombatBudget(moveFactor) - healReserve - rangedReserve));

    // Prefer more parts of the highest stocked tier; step down rather than
    // returning 0 when we could still field 4 T3 instead of 6.
    for (let t = partCount; t >= 2; t -= 2) {
        for (const boost of BOOST_USE[TOUGH]) {
            if (warehouseAmount(gen.room, boost) >= 30 * t * squadSize) {
                return {boost: boost, count: t};
            }
        }
    }
    return {boost: undefined, count: 0};
}

function pinAvailableHealBoost(gen, healCount) {
    if (!gen || !gen.creepInfo || !(healCount > 0) || !BOOST_USE || !BOOST_USE[HEAL]) return;
    const waitFor = gen.creepInfo.misc && gen.creepInfo.misc.waitFor;
    const wave = waitFor > 1 ? waitFor : 1;
    const needed = LAB_BOOST_MINERAL * healCount * wave;
    for (let t = 0; t < BOOST_USE[HEAL].length; t++) {
        const boost = BOOST_USE[HEAL][t];
        if (warehouseAmount(gen.room, boost) < needed) continue;
        if (!gen.creepInfo.neededBoosts) gen.creepInfo.neededBoosts = {};
        const nb = gen.creepInfo.neededBoosts;
        nb.boostPart = HEAL;
        nb.boost = boost;
        nb.boostTier = t;
        nb.amount = healCount;
        return;
    }
}

function pinToughBoost(gen, toughData, count) {
    if (!gen || !gen.creepInfo || !toughData || !toughData.boost || !(count > 0)) return;
    if (!gen.creepInfo.neededBoosts) gen.creepInfo.neededBoosts = {};
    gen.creepInfo.neededBoosts.toughBoost = toughData.boost;
    gen.creepInfo.neededBoosts.toughCount = count;
}

module.exports = {
    toughMulti,
    moveFatigueFactor,
    getMaxSiegeCombatBudget,
    getMaxSiegeHealParts,
    hitsFromDump,
    SURVIVE_MARGIN,
    damageAfterArmor,
    survivesIncoming,
    squadSurvivesIncoming,
    creepDamageAt,
    afterRampart,
    unfoldedLostHits,
    worstLanded,
    stepExceedsHeal,
    squadCanTankTowerDumps,
    getSiegeTowerDamage,
    determineNeededHeals,
    checkForNeededHeal,
    healFailReason,
    noHealBoostReason,
    checkForNeededTough,
    checkForNeededMove,
    pinAvailableHealBoost,
    pinToughBoost,
    SIEGE_REQUIRED_BOOSTS,
    SIEGE_OPTIONAL_BOOSTS,
    isOptionalSiegeBoost,
    siegeLabBoosts,
    siegeMeleeLabBoosts,
    siegeDismantleLabBoosts,
};