/*
 * Squad shape for a siege wave. Ramparts get dismantle unless attack's
 * boost tier is two above dismantle. Creep-heavy rooms stay ranged.
 * T3 move is 10 MOVE on a 50-part body. Healers spawn before weapons,
 * and a weapon does not count as released until a healer is adjacent.
 */

'use strict';

const ATTACK_CHAIN = ['XUH2O', 'UH2O', 'UH'];
const DISMANTLE_CHAIN = ['XZH2O', 'ZH2O', 'ZH'];

function empireTier(chain) {
    const stocks = {};
    const list = chain || [];
    if (typeof getResourceTotal !== 'function') return 0;
    for (let i = 0; i < list.length; i++) {
        try {
            stocks[list[i]] = getResourceTotal(list[i]) || 0;
        } catch (e) {
            stocks[list[i]] = 0;
        }
    }
    return stockedTier(stocks, list);
}

function stockedTier(stocks, chain) {
    const bag = stocks || {};
    const list = chain || [];
    for (let i = 0; i < list.length; i++) {
        if ((bag[list[i]] || 0) >= 30) return list.length - i;
    }
    return 0;
}

function weaponLoadout(attackTier, dismantleTier, creepHeavy) {
    if (creepHeavy) return 'ranged';
    if ((attackTier || 0) >= (dismantleTier || 0) + 2) return 'melee';
    return 'dismantle';
}

function movePartsFor(fatigue) {
    const factor = fatigue > 1 ? fatigue : 1;
    const budget = Math.floor(50 * factor / (factor + 1));
    return Math.ceil(budget / factor);
}

function combatFill(budget, tough, minimum) {
    const room = Math.max(0, (budget || 0) - (tough || 0));
    const floor = minimum > 0 ? minimum : 0;
    return Math.max(floor, room);
}

function wantHealerBody(attackers, healers, waitFor) {
    const attackSlots = Math.max(1, Math.floor((waitFor || 2) / 2));
    const healSlots = Math.max(1, (waitFor || 2) - attackSlots);
    return (healers || 0) < healSlots && (healers || 0) <= (attackers || 0);
}

function chebyshev(a, b) {
    if (!a || !b) return 99;
    return Math.max(Math.abs((a.x || 0) - (b.x || 0)), Math.abs((a.y || 0) - (b.y || 0)));
}

function weaponsBesideHealer(members) {
    const list = members || [];
    const weapons = [];
    const healers = [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.spawning) return false;
        if (m.healer) healers.push(m);
        else if (m.weapon) weapons.push(m);
    }
    if (!weapons.length || !healers.length) return false;
    for (let w = 0; w < weapons.length; w++) {
        let near = false;
        for (let h = 0; h < healers.length; h++) {
            if (chebyshev(weapons[w], healers[h]) <= 1) {
                near = true;
                break;
            }
        }
        if (!near) return false;
    }
    return true;
}

module.exports = {
    ATTACK_CHAIN: ATTACK_CHAIN,
    DISMANTLE_CHAIN: DISMANTLE_CHAIN,
    stockedTier: stockedTier,
    empireTier: empireTier,
    weaponLoadout: weaponLoadout,
    movePartsFor: movePartsFor,
    combatFill: combatFill,
    wantHealerBody: wantHealerBody,
    weaponsBesideHealer: weaponsBesideHealer,
};
