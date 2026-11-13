/*
 * Energy that leaves storage without an event-log line.
 *
 * Factory, terminal fees, boosts, nukes, and power processing already bump
 * ENERGY_EXPENSE. This module adds the two gaps that made income sit above
 * expense while storages fell: market energy/battery payloads (the fee was
 * counted, the cargo was not) and the spawn cost a creep never lived long
 * enough to amortize. Both are one bump per event. No structure scans.
 */

'use strict';

const LIFE = 1500;
const BATTERY_PER = 50;
const BATTERY_ENERGY = 600;
const BATTERY_HAIRCUT = 0.9;

const dealt = [];

function energyName() {
    return typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
}

function batteryName() {
    return typeof RESOURCE_BATTERY !== 'undefined' ? RESOURCE_BATTERY : 'battery';
}

// Expense books keep the pack-cost haircut (50 batteries stand for 540).
// Spendable wealth uses the 10-energy unpack yield instead, so packing
// cannot make a room look richer than the energy it can get back.
function storedEnergyEquiv(resource, amount) {
    const n = +amount || 0;
    if (!(n > 0) || !resource) return 0;
    if (resource === energyName()) return n;
    if (resource === batteryName()) return Math.floor((n / BATTERY_PER) * BATTERY_ENERGY * BATTERY_HAIRCUT);
    return 0;
}

// Outgoing cargo is spent. Incoming cargo is energy that harvest did not see.
function marketPayloadDelta(resource, amount, outgoing) {
    const eq = storedEnergyEquiv(resource, amount);
    if (!eq) return 0;
    return outgoing ? eq : -eq;
}

function noteDealt(room, resource, amount, now) {
    if (!room || !resource || !(amount > 0)) return;
    const tick = now != null ? now : (typeof Game !== 'undefined' ? Game.time : 0);
    dealt.push({room: room, resource: resource, amount: amount, tick: tick});
    if (dealt.length > 24) dealt.shift();
}

function takeDealt(room, resource, amount, now) {
    const tick = now != null ? now : (typeof Game !== 'undefined' ? Game.time : 0);
    for (let i = 0; i < dealt.length; i++) {
        const row = dealt[i];
        if (!row || tick - row.tick > 3) continue;
        if (row.room === room && row.resource === resource && row.amount === amount) {
            dealt.splice(i, 1);
            return true;
        }
    }
    return false;
}

function resetDealt() {
    dealt.length = 0;
}

// Body energy the recorded life will never amortize. A full life is 0.
// Claim bodies pass 600 (CREEP_CLAIM_LIFE_TIME); every other body is 1500.
function unamortizedSpawn(cost, born, now, life) {
    const c = +cost || 0;
    if (!(c > 0)) return 0;
    const b = +born;
    if (!(b >= 0)) return 0;
    const lived = (+now || 0) - b;
    if (!(lived >= 0)) return 0;
    const span = life > 0 ? life : LIFE;
    if (lived >= span) return 0;
    return Math.round(c * (span - lived) / span);
}

function noteCreepWriteoff(mem, now) {
    if (!mem) return 0;
    // A planned recycle is not attrition.
    if (mem.recycling) return 0;
    const life = mem._el || (typeof CREEP_LIFE_TIME === 'number' ? CREEP_LIFE_TIME : LIFE);
    const amount = unamortizedSpawn(mem._ec, mem._eb, now, life);
    const room = mem.colony;
    if (amount > 0 && room && typeof global !== 'undefined' && global.bumpEnergyExpense) {
        global.bumpEnergyExpense('attrition', room, amount);
    }
    return amount;
}

function txRoom(tx, outgoing) {
    if (!tx) return '';
    return outgoing ? (tx.from || '') : (tx.to || '');
}

// One new market transaction. Active deal() already bumped the same cargo.
function applyMarketTx(tx, outgoing, now) {
    if (!tx || !tx.order) return 0;
    const amount = +tx.amount || 0;
    const room = txRoom(tx, outgoing);
    if (!room || !(amount > 0)) return 0;
    if (takeDealt(room, tx.resourceType, amount, now)) return 0;
    const delta = marketPayloadDelta(tx.resourceType, amount, outgoing);
    if (delta && typeof global !== 'undefined' && global.bumpEnergyExpense) {
        global.bumpEnergyExpense('terminal', room, delta);
    }
    return delta;
}

function freshSince(list, lastId) {
    const fresh = [];
    if (!list || !list.length) return fresh;
    if (!lastId) return fresh;
    for (let i = 0; i < list.length; i++) {
        const tx = list[i];
        if (!tx) continue;
        if (tx.transactionId === lastId) break;
        fresh.push(tx);
    }
    return fresh;
}

// Newest-first lists, same shape as Game.market outgoing/incoming.
// The first sight only stores the cursor so a global reset does not
// replay the last hundred deals into one tick.
function noteMarketLists(outgoing, incoming, cursor, now) {
    const state = cursor || {};
    let terminal = 0;
    const sides = [{list: outgoing, out: true, key: 'out'}, {list: incoming, out: false, key: 'in'}];
    for (let s = 0; s < sides.length; s++) {
        const side = sides[s];
        const list = side.list;
        if (!list || !list.length || !list[0] || !list[0].transactionId) continue;
        const last = state[side.key];
        if (!last) {
            state[side.key] = list[0].transactionId;
            continue;
        }
        const fresh = freshSince(list, last);
        state[side.key] = list[0].transactionId;
        for (let i = fresh.length - 1; i >= 0; i--) {
            terminal += applyMarketTx(fresh[i], side.out, now);
        }
    }
    return {terminal: terminal, cursor: state};
}

function noteMarketEnergy() {
    if (typeof Game === 'undefined' || !Game.market) return 0;
    if (typeof global === 'undefined') return 0;
    const cursor = global._mktEnergy || (global._mktEnergy = {});
    const noted = noteMarketLists(
        Game.market.outgoingTransactions,
        Game.market.incomingTransactions,
        cursor,
        Game.time
    );
    return noted.terminal;
}

module.exports = {
    LIFE: LIFE,
    storedEnergyEquiv: storedEnergyEquiv,
    marketPayloadDelta: marketPayloadDelta,
    noteDealt: noteDealt,
    takeDealt: takeDealt,
    resetDealt: resetDealt,
    unamortizedSpawn: unamortizedSpawn,
    noteCreepWriteoff: noteCreepWriteoff,
    applyMarketTx: applyMarketTx,
    noteMarketLists: noteMarketLists,
    noteMarketEnergy: noteMarketEnergy,
};
