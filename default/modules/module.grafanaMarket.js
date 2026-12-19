/*
 * Market book, price, deals, ally and request collectors for module.grafana.
 * Moved as is from module.grafana.js. Leaf module: requires only util.
 */

const {num, round1, round4, keyName, countKeys} = require('module.grafanaUtil');

function collectMyOrders() {
    const buy = Object.create(null);
    const sell = Object.create(null);
    const orders = Game.market && Game.market.orders;
    if (!orders) return {buy, sell};
    for (const id in orders) {
        const o = orders[id];
        if (!o || (o.remainingAmount || 0) <= 0) continue;
        const rk = keyName(o.resourceType || 'unknown');
        const bag = o.type === ORDER_BUY ? buy : sell;
        let rec = bag[rk];
        if (!rec) rec = bag[rk] = {remaining: 0, priceSum: 0};
        rec.remaining += o.remainingAmount || 0;
        rec.priceSum += num(o.price) * (o.remainingAmount || 0);
    }
    const finish = (bag) => {
        const out = Object.create(null);
        for (const k in bag) {
            const rec = bag[k];
            out[k] = {
                remaining: rec.remaining,
                price: rec.remaining ? round4(rec.priceSum / rec.remaining) : 0,
            };
        }
        return out;
    };
    return {buy: finish(buy), sell: finish(sell)};
}

function collectCachedPrices() {
    const out = Object.create(null);
    if (typeof MARKET_HISTORY === 'undefined' || !MARKET_HISTORY) return out;
    for (const res in MARKET_HISTORY) {
        const row = MARKET_HISTORY[res];
        if (!row || !row.data) continue;
        const v = parseFloat(row.data.avg != null ? row.data.avg : row.data.median);
        if (!isFinite(v) || v <= 0) continue;
        out[keyName(res)] = {avg: round4(v)};
    }
    return out;
}

function collectDealsToday(g) {
    const out = Object.create(null);
    const deals = g && g.deals;
    if (!deals) return out;
    for (const k in deals) {
        const d = deals[k];
        if (!d) continue;
        out[k] = {amount: num(d.a), credits: round4(d.c)};
    }
    return out;
}

function collectAllies(g) {
    const out = Object.create(null);
    const seen = Object.create(null);
    const add = (name) => {
        if (!name || name === MY_USERNAME) return;
        const pk = keyName(name);
        if (seen[pk]) return;
        seen[pk] = 1;
        const sent = num(g.allySent && g.allySent[pk]);
        const recv = num(g.allyRecv && g.allyRecv[pk]);
        const sentEq = num(g.allySentEq && g.allySentEq[pk]);
        const recvEq = num(g.allyRecvEq && g.allyRecvEq[pk]);
        out[pk] = {
            isAlly: 1,
            sentTotal: sent,
            receivedTotal: recv,
            netBalance: round1(recvEq - sentEq),
        };
    };
    if (typeof FRIENDLIES !== 'undefined') {
        for (let i = 0; i < FRIENDLIES.length; i++) add(FRIENDLIES[i]);
    }
    if (g.allySent) for (const k in g.allySent) add(k);
    if (g.allyRecv) for (const k in g.allyRecv) add(k);
    return out;
}

function requestList(user, kind) {
    const ally = typeof ALLY_HELP_REQUESTS !== 'undefined' && ALLY_HELP_REQUESTS && ALLY_HELP_REQUESTS[user];
    const list = ally && ally.requests && ally.requests[kind];
    return Array.isArray(list) ? list : [];
}

function collectRequestsOut(g) {
    const out = Object.create(null);
    const mine = typeof MY_USERNAME !== 'undefined' ? MY_USERNAME : '';
    const resources = requestList(mine, 'resource');
    const funnel = requestList(mine, 'funnel');
    const byRes = Object.create(null);
    const add = (resource, amount, priority) => {
        const rk = keyName(resource || RESOURCE_ENERGY);
        let rec = byRes[rk];
        if (!rec) rec = byRes[rk] = {open: 0, priority: 0};
        rec.open += num(amount);
        const p = num(priority);
        if (p > rec.priority) rec.priority = p;
    };
    for (let i = 0; i < resources.length; i++) {
        const r = resources[i];
        if (r) add(r.resourceType, r.amount, r.priority);
    }
    for (let i = 0; i < funnel.length; i++) {
        const r = funnel[i];
        if (r) add(RESOURCE_ENERGY, r.maxAmount || r.amount, r.priority != null ? r.priority : 1);
    }
    for (const rk in byRes) {
        const rec = byRes[rk];
        rec.priority = rec.priority > 1 ? 1 : round4(rec.priority);
        rec.filled = num(g.reqFilled && g.reqFilled[rk]);
        const fillers = g.reqFillers && g.reqFillers[rk];
        if (fillers && countKeys(fillers)) rec.fillers = fillers;
        out[rk] = rec;
    }
    out.defense = requestList(mine, 'defense').length;
    out.attack = requestList(mine, 'attack').length;
    return out;
}

function collectRequestsIn(g) {
    const out = Object.create(null);
    if (typeof ALLY_HELP_REQUESTS === 'undefined' || !ALLY_HELP_REQUESTS) return out;
    for (const user in ALLY_HELP_REQUESTS) {
        if (!user || user === MY_USERNAME) continue;
        if (typeof FRIENDLIES !== 'undefined' && FRIENDLIES.indexOf(user) === -1) continue;
        const pk = keyName(user);
        const rec = Object.create(null);
        rec.defense = requestList(user, 'defense').length ? 1 : 0;
        rec.attack = requestList(user, 'attack').length ? 1 : 0;
        const resources = requestList(user, 'resource');
        const funnel = requestList(user, 'funnel');
        const add = (resource, amount, priority) => {
            const rk = keyName(resource || RESOURCE_ENERGY);
            let row = rec[rk];
            if (!row || typeof row !== 'object') row = rec[rk] = {open: 0, priority: 0, fulfilled: 0, declined: 0};
            row.open += num(amount);
            const p = num(priority);
            if (p > row.priority) row.priority = p;
        };
        for (let i = 0; i < resources.length; i++) {
            const r = resources[i];
            if (r) add(r.resourceType, r.amount, r.priority);
        }
        for (let i = 0; i < funnel.length; i++) {
            const r = funnel[i];
            if (r) add(RESOURCE_ENERGY, r.maxAmount || r.amount, r.priority != null ? r.priority : 1);
        }
        const fulfilled = g.reqFulfilled && g.reqFulfilled[pk];
        const declined = g.reqDeclined && g.reqDeclined[pk];
        for (const rk in rec) {
            if (rk === 'defense' || rk === 'attack') continue;
            const row = rec[rk];
            row.priority = row.priority > 1 ? 1 : round4(row.priority);
            row.fulfilled = num(fulfilled && fulfilled[rk]);
            row.declined = num(declined && declined[rk]);
        }
        out[pk] = rec;
    }
    return out;
}

module.exports = {
    collectMyOrders,
    collectCachedPrices,
    collectDealsToday,
    collectAllies,
    collectRequestsOut,
    collectRequestsIn,
};
