/*
 * SK combat decisions: guard and follower time-to-kill rules and
 * boost-weighted body math. Leaf module (globals only). It must not require
 * remoteMining, which re-exports these names.
 */

const SK_GUARD_ATTACK = 17;
const SK_GUARD_RANGED = 2;
const SK_GUARD_HEAL = 6;
const SK_GUARD_MOVE = 25;
const SK_GUARD_BODY_PARTS = SK_GUARD_ATTACK + SK_GUARD_RANGED + SK_GUARD_HEAL + SK_GUARD_MOVE;

function skCombatPowers() {
    return {
        attack: typeof ATTACK_POWER === 'number' ? ATTACK_POWER : 30,
        ranged: typeof RANGED_ATTACK_POWER === 'number' ? RANGED_ATTACK_POWER : 10,
        heal: typeof HEAL_POWER === 'number' ? HEAL_POWER : 12,
    };
}

function skGuardShouldRetreat(hits, hitsMax) {
    return hitsMax > 0 && hits * 3 < hitsMax;
}

function skHostileTotals(hostiles) {
    const list = hostiles || [];
    const totals = {attack: 0, ranged: 0, heal: 0, n: 0, player: false, keepers: 0};
    for (let i = 0; i < list.length; i++) {
        const h = list[i];
        if (!h) continue;
        if (h.owner === 'Source Keeper') {
            totals.keepers++;
            continue;
        }
        if (h.owner && h.owner !== 'Invader') totals.player = true;
        else totals.n++;
        totals.attack += h.attack || 0;
        totals.ranged += h.ranged || 0;
        totals.heal += h.heal || 0;
    }
    return totals;
}

function skGuardBody() {
    return {attack: SK_GUARD_ATTACK, ranged: SK_GUARD_RANGED, heal: SK_GUARD_HEAL};
}

function skBodyHits(body) {
    const n = (body.attack || 0) + (body.ranged || 0) + (body.heal || 0);
    return n > 0 ? n * 200 : SK_GUARD_BODY_PARTS * 100;
}

function skHostileHits(h) {
    if (h && h.hits > 0) return h.hits;
    if (h && h.hitsMax > 0) return h.hitsMax;
    const n = (h && ((h.attack || 0) + (h.ranged || 0) + (h.heal || 0))) || 0;
    return n > 0 ? n * 100 : 1600;
}

function skHostileTtl(h) {
    if (h && h.ticksToLive > 0) return h.ticksToLive;
    return typeof CREEP_LIFE_TIME === 'number' ? CREEP_LIFE_TIME : 1500;
}

/** Ticks to drop `hp` at `dmg` after `heal`. Infinity if heal holds. */
function skTimeToKill(hp, dmg, heal) {
    const net = dmg - (heal > 0 ? heal : 0);
    if (!(net > 0) || !(hp > 0)) return Infinity;
    return Math.ceil(hp / net);
}

function skHealerTarget(hostiles) {
    const list = hostiles || [];
    let best = null;
    let bestHeal = -1;
    let bestHits = Infinity;
    for (let i = 0; i < list.length; i++) {
        const h = list[i];
        if (!h || h.owner === 'Source Keeper') continue;
        if (h.owner && h.owner !== 'Invader') continue;
        const heal = h.heal || 0;
        const hits = skHostileHits(h);
        if (heal > bestHeal || (heal === bestHeal && hits < bestHits)) {
            best = h;
            bestHeal = heal;
            bestHits = hits;
        }
    }
    return best;
}

/**
 * Fight when our TTK on their healer (pack heal, boosts in the part counts)
 * is less than their TTK on us and less than remaining TTL. One rule for the
 * melee guard and the ranged follower. A per-tick heal-vs-damage check
 * refused a 22-RA / 2-HEAL body that kills a 1600-hp healer in ~8 ticks.
 */
function skShouldFight(hostiles, ourBody, ourHits) {
    const totals = skHostileTotals(hostiles);
    if (!ourBody || totals.player || totals.n <= 0) return false;
    const power = skCombatPowers();
    const ourDmg = (ourBody.attack || 0) * power.attack + (ourBody.ranged || 0) * power.ranged;
    const ourHeal = (ourBody.heal || 0) * power.heal;
    const theirDmg = totals.attack * power.attack + totals.ranged * power.ranged;
    const theirHeal = totals.heal * power.heal;
    const target = skHealerTarget(hostiles);
    const ttkThem = skTimeToKill(skHostileHits(target), ourDmg, theirHeal);
    const hp = ourHits > 0 ? ourHits : skBodyHits(ourBody);
    const ttkUs = skTimeToKill(hp, theirDmg, ourHeal);
    return ttkThem < ttkUs && ttkThem < skHostileTtl(target);
}

function guardHoldsInvaders(hostiles, hits) {
    if (hostiles && !Array.isArray(hostiles) && hostiles.n != null) {
        return false;
    }
    return skShouldFight(hostiles, skGuardBody(), hits);
}

/**
 * Leave a player. Fight invaders we out-TTK. Wait (stay in room) otherwise.
 * Retreat from keepers under 1/3 HP.
 * `attack`/`ranged`/`heal` are boost-weighted part counts.
 */
function guardCombatDecision(hostiles, hits, hitsMax) {
    const totals = skHostileTotals(hostiles);
    if (totals.player) return 'leave';
    if (totals.n > 0) {
        if (!skShouldFight(hostiles, skGuardBody(), hits)) return 'wait';
        if (skGuardShouldRetreat(hits, hitsMax)) return 'retreat';
        return 'hold';
    }
    if (totals.keepers && skGuardShouldRetreat(hits, hitsMax)) return 'retreat';
    if (totals.keepers) return 'fight';
    return 'camp';
}

/** Ranged hostiles are kited to this range. Melee we are holding is not a flee. */
function skRangedFleeRange(hostiles) {
    const totals = skHostileTotals(hostiles);
    return totals.ranged > 0 ? 4 : 0;
}

/** One ranged follower. Same TTK rule as the guard, with this body. */
function skFollowerCanBeat(hostiles, body, ourHits) {
    if (!body) return false;
    const hp = ourHits > 0 ? ourHits : skBodyHits({ranged: body.ranged, heal: body.heal});
    return skShouldFight(hostiles, {attack: 0, ranged: body.ranged, heal: body.heal}, hp);
}

/** Parts the invaderKillerSk builder fields at this energy. */
function skFollowerBody(energy) {
    const rangedCost = ((typeof BODYPART_COST === 'object' && BODYPART_COST[RANGED_ATTACK]) || 150)
        + ((typeof BODYPART_COST === 'object' && BODYPART_COST[MOVE]) || 50);
    const healCost = ((typeof BODYPART_COST === 'object' && BODYPART_COST[HEAL]) || 250)
        + ((typeof BODYPART_COST === 'object' && BODYPART_COST[MOVE]) || 50);
    if (!(energy >= rangedCost * 5 + healCost)) return null;
    let heal = 1;
    let ranged = Math.min(22, Math.floor((energy - healCost) / rangedCost));
    while (heal < 3 && ranged > (heal + 1) * 7) {
        const next = heal + 1;
        if (ranged * rangedCost + next * healCost > energy) {
            ranged = Math.floor((energy - next * healCost) / rangedCost);
        }
        if (ranged < 5) break;
        heal = next;
    }
    if (ranged < 5) return null;
    return {ranged: ranged, heal: heal};
}

module.exports = {
    SK_GUARD_ATTACK,
    SK_GUARD_RANGED,
    SK_GUARD_HEAL,
    SK_GUARD_MOVE,
    SK_GUARD_BODY_PARTS,
    skCombatPowers,
    skGuardShouldRetreat,
    skHostileTotals,
    skGuardBody,
    skBodyHits,
    skHostileHits,
    skHostileTtl,
    skTimeToKill,
    skHealerTarget,
    skShouldFight,
    guardHoldsInvaders,
    guardCombatDecision,
    skRangedFleeRange,
    skFollowerCanBeat,
    skFollowerBody,
};
