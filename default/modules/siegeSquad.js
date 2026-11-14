/*
 * Squad shape for a siege wave. Ramparts get dismantle unless attack's
 * boost tier is two above dismantle. Creep-heavy rooms stay ranged.
 * T3 move is 10 MOVE on a 50-part body. Each pair is one weapon and one
 * healer. A weapon does not count as released until a healer is adjacent.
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
    return squadSlot(waitFor, attackers, healers) === 'heal';
}

// attackSlots = floor(waitFor / 2), the rest heal. A tie spawns the healer
// (the duo opens on the healer). The caller adds same-tick spawns to the
// counts; without that, both slots of one tick copy the healer.
function squadSlot(waitFor, weapon, heal) {
    const size = waitFor > 1 ? waitFor : 2;
    const attackSlots = Math.max(1, Math.floor(size / 2));
    const healSlots = Math.max(1, size - attackSlots);
    const w = weapon || 0;
    const h = heal || 0;
    if (h < healSlots && h <= w) return 'heal';
    if (w < attackSlots) return 'weapon';
    if (h < healSlots) return 'heal';
    return 'weapon';
}

// One tick may fill several spawns. Each decision sees the earlier ones
// from this tick, or both spawns copy the first body.
function waveBodyPlan(waitFor, perTick) {
    const size = waitFor > 1 ? waitFor : 2;
    const batch = perTick > 0 ? perTick : 1;
    let weapon = 0;
    let heal = 0;
    const kinds = [];
    while (kinds.length < size) {
        let addW = 0;
        let addH = 0;
        const room = Math.min(batch, size - kinds.length);
        for (let i = 0; i < room; i++) {
            const kind = squadSlot(size, weapon + addW, heal + addH);
            kinds.push(kind);
            if (kind === 'weapon') addW++;
            else addH++;
        }
        weapon += addW;
        heal += addH;
    }
    return kinds;
}

// Bodies spawned earlier this tick are not in the unpaired cache yet.
// Counting them there as well made the next slot a healer twice.
let pendingTick = -1;
const pendingSlots = {};

function pendingAdds(dest) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (pendingTick !== now) {
        pendingTick = now;
        for (const key in pendingSlots) delete pendingSlots[key];
    }
    if (!dest) return {weapon: 0, heal: 0};
    return pendingSlots[dest] || {weapon: 0, heal: 0};
}

function noteSpawnedSlot(dest, kind) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (pendingTick !== now) {
        pendingTick = now;
        for (const key in pendingSlots) delete pendingSlots[key];
    }
    if (!dest) return;
    if (!pendingSlots[dest]) pendingSlots[dest] = {weapon: 0, heal: 0};
    if (kind === 'weapon') pendingSlots[dest].weapon++;
    else pendingSlots[dest].heal++;
}

function chebyshev(a, b) {
    if (!a || !b) return 99;
    return Math.max(Math.abs((a.x || 0) - (b.x || 0)), Math.abs((a.y || 0) - (b.y || 0)));
}

const BOOST_TIER = {
    XZHO2: 3, ZHO2: 2, ZO: 1,
    XLHO2: 3, LHO2: 2, LO: 1,
    XUH2O: 3, UH2O: 2, UH: 1,
    XKHO2: 3, KHO2: 2, KO: 1,
    XZH2O: 3, ZH2O: 2, ZH: 1,
};

function partKind(type) {
    if (type === 'move' || (typeof MOVE !== 'undefined' && type === MOVE)) return 'move';
    if (type === 'heal' || (typeof HEAL !== 'undefined' && type === HEAL)) return 'heal';
    if (type === 'attack' || (typeof ATTACK !== 'undefined' && type === ATTACK)) return 'weapon';
    if (type === 'ranged_attack' || (typeof RANGED_ATTACK !== 'undefined' && type === RANGED_ATTACK)) return 'weapon';
    if (type === 'work' || (typeof WORK !== 'undefined' && type === WORK)) return 'weapon';
    return '';
}

// Weakest boost on each of move, heal, and the weapon parts that are present.
// A missing or unboosted part is tier 0.
function bodyTiers(bodies) {
    let move = null;
    let heal = null;
    let weapon = null;
    const list = bodies || [];
    for (let i = 0; i < list.length; i++) {
        const body = list[i] || [];
        for (let p = 0; p < body.length; p++) {
            const part = body[p];
            if (!part) continue;
            const kind = partKind(part.type);
            if (!kind) continue;
            const tier = part.boost ? (BOOST_TIER[part.boost] || 0) : 0;
            if (kind === 'move') move = move == null ? tier : Math.min(move, tier);
            else if (kind === 'heal') heal = heal == null ? tier : Math.min(heal, tier);
            else weapon = weapon == null ? tier : Math.min(weapon, tier);
        }
    }
    return {
        move: move == null ? 0 : move,
        heal: heal == null ? 0 : heal,
        weapon: weapon == null ? 0 : weapon,
    };
}

function fullT3Breach(tiers) {
    if (!tiers) return false;
    return tiers.move === 3 && tiers.heal === 3 && tiers.weapon === 3;
}

// Towers, an operated tower, or a close-sized dump. A cold edge tile does
// not make a 3-tower room easy.
function toughRoom(input) {
    const o = input || {};
    if (o.boosted || o.operated) return true;
    if ((o.dump || 0) >= 1800) return true;
    if ((o.towers || 0) >= 3) return true;
    return false;
}

// First wave into a tough room leaves only when move, heal, and the weapon
// are all T3. A later wave (waves > 0) is not held for that match.
function firstLaunchOk(input) {
    const o = input || {};
    if ((o.waves || 0) > 0) return true;
    if (!toughRoom(o)) return true;
    return fullT3Breach(o.tiers);
}

function spawnOnTile(structures) {
    const list = structures || [];
    const spawn = typeof STRUCTURE_SPAWN !== 'undefined' ? STRUCTURE_SPAWN : 'spawn';
    for (let i = 0; i < list.length; i++) {
        const structure = list[i];
        if (!structure || structure.my) continue;
        if (structure.structureType === spawn || structure.structureType === 'spawn') return true;
    }
    return false;
}

// A poke, or any wave that is not a matched T3 breach, does not open a
// rampart that is covering a spawn.
function mayBreachTile(structures, tiers, poke) {
    if (!spawnOnTile(structures)) return true;
    if (poke) return false;
    return fullT3Breach(tiers);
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
    squadSlot: squadSlot,
    waveBodyPlan: waveBodyPlan,
    pendingAdds: pendingAdds,
    noteSpawnedSlot: noteSpawnedSlot,
    weaponsBesideHealer: weaponsBesideHealer,
    bodyTiers: bodyTiers,
    fullT3Breach: fullT3Breach,
    toughRoom: toughRoom,
    firstLaunchOk: firstLaunchOk,
    spawnOnTile: spawnOnTile,
    mayBreachTile: mayBreachTile,
};
