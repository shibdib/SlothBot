/*
 * Same-tick memo for boost completion. The body is walked at most once per
 * creep per tick. Completion is recomputed whenever a boost field it reads
 * changes (signature), so a mid-tick write is never stale.
 */

'use strict';

function nowTick() {
    return (typeof Game !== 'undefined' && Game.time) || 0;
}

function partCounts(creep) {
    const tick = nowTick();
    const memo = creep._partCountMemo;
    if (memo && memo.t === tick) return memo.v;
    const body = creep && creep.body;
    let counts = null;
    if (body) {
        counts = {};
        for (let i = 0; i < body.length; i++) {
            const part = body[i] && (body[i].type || body[i]);
            if (part) counts[part] = (counts[part] || 0) + 1;
        }
    }
    creep._partCountMemo = {t: tick, v: counts};
    return counts;
}

// Every field boostComplete reads or reconciles.
function boostSignature(mem) {
    const misc = mem.misc || {};
    const boosts = mem.boosts || {};
    return JSON.stringify([
        mem.neededBoosts || null,
        mem.hasBoosted || null,
        mem.optionalBoostReleased || 0,
        misc.demotedBoosts || null,
        boosts.requestedBoosts || null,
    ]);
}

function boostComplete(creep, boostClaim) {
    if (!creep || !creep.memory) return false;
    const mem = creep.memory;
    const tick = nowTick();
    const sig = boostSignature(mem);
    const memo = creep._boostDoneMemo;
    if (memo && memo.t === tick && memo.sig === sig) return memo.v;
    const v = !!boostClaim.boostComplete(mem, partCounts(creep));
    // boostComplete may reconcile (mutate) memory. Store the post-state signature.
    creep._boostDoneMemo = {t: tick, sig: boostSignature(mem), v: v};
    return v;
}

module.exports = {
    nowTick,
    partCounts,
    boostSignature,
    boostComplete,
};
