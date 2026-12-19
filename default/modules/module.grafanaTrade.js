/*
 * Terminal transfer log (segment 31) and trade folding for module.grafana.
 * Moved as is from module.grafana.js. Leaf module: requires only constants and util.
 */

const {TRANSFER_LOG_MAX, TRANSFER_LOG_BYTES} = require('module.grafanaConstants');
const {segmentId, num, round4, keyName, memG, segMiss} = require('module.grafanaUtil');

function transferSegmentId() {
    const id = typeof GRAFANA_TRANSFER_SEGMENT === 'number' ? GRAFANA_TRANSFER_SEGMENT : 31;
    if (!(id >= 0 && id <= 99) || id === segmentId()) return -1;
    if (id <= 3 || id === 69 || id === 70 || id === 90) return -1;
    return id;
}

function toEnergyEq(resource, amount) {
    const amt = num(amount);
    if (!(amt > 0)) return 0;
    if (resource === RESOURCE_ENERGY) return amt;
    if (typeof RESOURCE_BATTERY !== 'undefined' && resource === RESOURCE_BATTERY
        && typeof COMMODITIES !== 'undefined' && COMMODITIES[RESOURCE_ENERGY]) {
        const def = COMMODITIES[RESOURCE_ENERGY];
        const bat = def.components && def.components[RESOURCE_BATTERY];
        if (bat && def.amount) return amt * def.amount / bat;
    }
    try {
        const hist = typeof MARKET_HISTORY !== 'undefined' && MARKET_HISTORY && MARKET_HISTORY[resource];
        const eHist = MARKET_HISTORY && MARKET_HISTORY[RESOURCE_ENERGY];
        const p = hist && hist.data && parseFloat(hist.data.avg);
        const ep = eHist && eHist.data && parseFloat(eHist.data.avg);
        if (p > 0 && ep > 0) return amt * p / ep;
    } catch (e) { /* no cache */
    }
    return amt;
}

function utcDay() {
    return Math.floor(Date.now() / 86400000);
}

function otherParty(tx, outgoing) {
    const side = outgoing ? tx.recipient : tx.sender;
    const name = side && side.username;
    if (!name) return 'npc';
    if (typeof MY_USERNAME !== 'undefined' && name === MY_USERNAME) return null;
    return name;
}

function txPlayer(tx, outgoing) {
    const side = outgoing ? tx.recipient : tx.sender;
    return (side && side.username) || 'npc';
}

// Segment 31 is loaded only on stats ticks. Until it has been read into the heap once,
// new rows wait in a pending list so a write cannot replace the stored history with them.
function getTransferLog() {
    if (global._grafanaTransferLog) return global._grafanaTransferLog;
    const seg = transferSegmentId();
    const raw = seg >= 0 && typeof RawMemory !== 'undefined' ? RawMemory.segments[seg] : undefined;
    if (seg >= 0 && raw === undefined) {
        if (!global._grafanaTransferPending) global._grafanaTransferPending = [];
        return global._grafanaTransferPending;
    }
    const pending = global._grafanaTransferPending;
    global._grafanaTransferPending = undefined;
    const withPending = (log) => {
        if (pending && pending.length) {
            for (let i = 0; i < pending.length; i++) log.push(pending[i]);
            if (log.length > TRANSFER_LOG_MAX) log.splice(0, log.length - TRANSFER_LOG_MAX);
        }
        return log;
    };
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                global._grafanaTransferLog = withPending(parsed.length > TRANSFER_LOG_MAX
                    ? parsed.slice(parsed.length - TRANSFER_LOG_MAX)
                    : parsed);
                return global._grafanaTransferLog;
            }
        } catch (e) { /* empty */
        }
    }
    global._grafanaTransferLog = withPending([]);
    return global._grafanaTransferLog;
}

function transferFee(tx) {
    if (!tx) return 0;
    if (tx.fee != null && isFinite(+tx.fee)) return Math.round(num(tx.fee));
    const amount = num(tx.amount);
    if (!(amount > 0) || !tx.from || !tx.to) return 0;
    try {
        if (Game.market && typeof Game.market.calcTransactionCost === 'function') {
            return Math.round(num(Game.market.calcTransactionCost(amount, tx.from, tx.to)));
        }
    } catch (e) { /* distance */
    }
    return 0;
}

function appendTransfer(tx, outgoing) {
    if (!tx) return;
    getTransferLog().push({
        t: tx.time || 0,
        dir: outgoing ? 'out' : 'in',
        player: txPlayer(tx, outgoing),
        resource: tx.resourceType || 'unknown',
        amount: num(tx.amount),
        from: tx.from || '',
        to: tx.to || '',
        order: tx.order ? 1 : 0,
        desc: tx.description || '',
        fee: transferFee(tx),
    });
}

function trimTransferLog() {
    const rows = global._grafanaTransferLog;
    if (!rows || rows.length <= TRANSFER_LOG_MAX) return;
    rows.splice(0, rows.length - TRANSFER_LOG_MAX);
}

function boundedTransferJson(rows) {
    if (!rows) return '[]';
    if (rows.length > TRANSFER_LOG_MAX) rows.splice(0, rows.length - TRANSFER_LOG_MAX);
    let json = JSON.stringify(rows);
    while (rows.length > 1 && json.length > TRANSFER_LOG_BYTES) {
        rows.splice(0, Math.max(1, Math.ceil(rows.length / 8)));
        json = JSON.stringify(rows);
    }
    if (json.length > TRANSFER_LOG_BYTES) {
        rows.length = 0;
        return '[]';
    }
    return json;
}

function writeTransferLog() {
    const seg = transferSegmentId();
    if (seg < 0) return;
    if (RawMemory.segments[seg] === undefined) {
        segMiss(seg, 'transfers');
        return;
    }
    try {
        RawMemory.segments[seg] = boundedTransferJson(getTransferLog());
    } catch (e) {
        log.d(`grafana transfers: ${e && e.message || e}`);
    }
}

function bumpRes(bag, player, resource, amount, credits) {
    let p = bag[player];
    if (!p) p = bag[player] = {count: 0};
    p.count++;
    let r = p[resource];
    if (!r || typeof r !== 'object') r = p[resource] = {a: 0, c: 0};
    r.a += amount;
    if (credits) r.c += credits;
}

function foldTx(tx, outgoing, g) {
    if (!tx) return;
    const other = otherParty(tx, outgoing);
    if (!other) return;
    const pk = keyName(other);
    const rk = keyName(tx.resourceType || 'unknown');
    const amount = num(tx.amount);
    const credits = tx.order && tx.order.price ? num(tx.order.price) * amount : 0;
    const bag = outgoing ? (g.tradeOut || (g.tradeOut = {})) : (g.tradeIn || (g.tradeIn = {}));
    bumpRes(bag, pk, rk, amount, credits);

    if (outgoing && tx.from && tx.to && amount > 0) {
        try {
            const fee = Game.market.calcTransactionCost(amount, tx.from, tx.to);
            if (!g.energyCost) g.energyCost = {};
            g.energyCost[pk] = (g.energyCost[pk] || 0) + num(fee);
        } catch (e) { /* range */
        }
    }

    if (tx.order) {
        const day = utcDay();
        if (g.dealsDay !== day) {
            g.dealsDay = day;
            g.deals = {};
        }
        if (!g.deals) g.deals = {};
        let d = g.deals[rk];
        if (!d) d = g.deals[rk] = {a: 0, c: 0};
        d.a += amount;
        d.c += credits;
    }

    const isAlly = other !== 'npc' && typeof FRIENDLIES !== 'undefined' && FRIENDLIES.indexOf(other) !== -1;
    if (!isAlly || tx.order) return;
    const eq = toEnergyEq(tx.resourceType, amount);
    if (outgoing) {
        if (!g.allySent) g.allySent = {};
        if (!g.allySentEq) g.allySentEq = {};
        g.allySent[pk] = (g.allySent[pk] || 0) + amount;
        g.allySentEq[pk] = (g.allySentEq[pk] || 0) + eq;
        if (!g.reqFulfilled) g.reqFulfilled = {};
        if (!g.reqFulfilled[pk]) g.reqFulfilled[pk] = {};
        g.reqFulfilled[pk][rk] = (g.reqFulfilled[pk][rk] || 0) + amount;
    } else {
        if (!g.allyRecv) g.allyRecv = {};
        if (!g.allyRecvEq) g.allyRecvEq = {};
        g.allyRecv[pk] = (g.allyRecv[pk] || 0) + amount;
        g.allyRecvEq[pk] = (g.allyRecvEq[pk] || 0) + eq;
        if (!g.reqFilled) g.reqFilled = {};
        g.reqFilled[rk] = (g.reqFilled[rk] || 0) + amount;
        if (!g.reqFillers) g.reqFillers = {};
        if (!g.reqFillers[rk]) g.reqFillers[rk] = {};
        g.reqFillers[rk][pk] = (g.reqFillers[rk][pk] || 0) + amount;
    }
}

function processTxList(list, idKey, timeKey, outgoing, g) {
    if (!list || !list.length) return 0;
    const lastId = g[idKey];
    const lastTime = g[timeKey] || 0;
    let sawLast = !lastId;
    if (lastId) {
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].transactionId === lastId) {
                sawLast = true;
                break;
            }
        }
    }
    const fresh = [];
    for (let i = 0; i < list.length; i++) {
        const tx = list[i];
        if (!tx) continue;
        if (sawLast) {
            if (tx.transactionId === lastId) break;
            fresh.push(tx);
        } else {
            if (lastTime && tx.time <= lastTime) break;
            fresh.push(tx);
        }
    }
    for (let i = fresh.length - 1; i >= 0; i--) {
        foldTx(fresh[i], outgoing, g);
        appendTransfer(fresh[i], outgoing);
    }
    if (list[0] && list[0].transactionId) {
        g[idKey] = list[0].transactionId;
        g[timeKey] = list[0].time || lastTime;
    }
    return fresh.length;
}

function emitTradeSide(src) {
    const out = Object.create(null);
    if (!src) return out;
    for (const player in src) {
        const p = src[player];
        if (!p) continue;
        const rec = {count: num(p.count)};
        for (const k in p) {
            if (k === 'count') continue;
            const r = p[k];
            if (!r || typeof r !== 'object') continue;
            rec[k] = {amount: num(r.a), credits: round4(r.c)};
        }
        out[player] = rec;
    }
    return out;
}

function processTrades() {
    const g = memG();
    const market = Game.market;
    let added = 0;
    if (market) {
        added += processTxList(market.incomingTransactions, 'txInId', 'txInTime', false, g) || 0;
        added += processTxList(market.outgoingTransactions, 'txOutId', 'txOutTime', true, g) || 0;
    }
    if (added) {
        const log = global._grafanaTransferLog;
        if (log && log.length > 1) {
            log.sort((a, b) => (a && a.t || 0) - (b && b.t || 0));
        }
        trimTransferLog();
    }
    const day = utcDay();
    if (g.dealsDay !== day) {
        g.dealsDay = day;
        g.deals = {};
    }
}

module.exports = {
    transferSegmentId,
    getTransferLog,
    appendTransfer,
    writeTransferLog,
    emitTradeSide,
    processTrades,
};
