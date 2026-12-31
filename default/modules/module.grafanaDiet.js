/*
 * Size reduction (diet and shrink) for the module.grafana stats blob.
 * Pure move out of module.grafana (no behavior change).
 */

const {BOOK_CAP, MAX_SEGMENT} = require('module.grafanaConstants');
const {countKeys} = require('module.grafanaUtil');

function omitZeroMap(obj) {
    if (!obj) return;
    for (const k in obj) {
        if (!(obj[k] > 0)) delete obj[k];
    }
}

function dietSpend(spend) {
    if (!spend) return false;
    for (const k in spend) {
        if (!(spend[k] > 0)) delete spend[k];
    }
    return countKeys(spend) > 0;
}

function capBookSide(side) {
    if (!side) return;
    const keys = [];
    for (const k in side) {
        const rec = side[k];
        if (!rec || !(rec.remaining > 0)) {
            delete side[k];
            continue;
        }
        keys.push(k);
    }
    if (keys.length <= BOOK_CAP) return;
    keys.sort(function (a, b) {
        return (side[b].remaining || 0) - (side[a].remaining || 0);
    });
    for (let i = BOOK_CAP; i < keys.length; i++) delete side[keys[i]];
}

function dietTrade(side) {
    if (!side) return;
    for (const player in side) {
        const rec = side[player];
        if (!rec || typeof rec !== 'object') {
            delete side[player];
            continue;
        }
        for (const k in rec) {
            if (k === 'count') continue;
            const row = rec[k];
            if (!row || typeof row !== 'object' || (!(row.amount > 0) && !(row.credits > 0))) delete rec[k];
        }
    }
}

function diet(stats) {
    if (!stats) return stats;
    const rooms = stats.rooms;
    if (rooms) {
        for (const name in rooms) {
            const rec = rooms[name];
            if (!rec) continue;
            if (rec.minerals) {
                omitZeroMap(rec.minerals);
                if (!countKeys(rec.minerals)) delete rec.minerals;
            }
            if (rec.roles) {
                omitZeroMap(rec.roles);
                if (!countKeys(rec.roles)) delete rec.roles;
            }
            if (rec.energySpend && !dietSpend(rec.energySpend)) delete rec.energySpend;
            if (rec.labs && rec.labs.boosts) {
                omitZeroMap(rec.labs.boosts);
                if (!countKeys(rec.labs.boosts)) delete rec.labs.boosts;
            }
            if (!(rec.repairBacklog > 0)) delete rec.repairBacklog;
        }
    }
    if (stats.empire) {
        if (stats.empire.minerals) {
            omitZeroMap(stats.empire.minerals);
            if (!countKeys(stats.empire.minerals)) delete stats.empire.minerals;
        }
        if (stats.empire.roles) {
            omitZeroMap(stats.empire.roles);
            if (!countKeys(stats.empire.roles)) delete stats.empire.roles;
        }
        if (stats.empire.energySpend && !dietSpend(stats.empire.energySpend)) delete stats.empire.energySpend;
        if (stats.empire.boostsReady) {
            omitZeroMap(stats.empire.boostsReady);
            if (!countKeys(stats.empire.boostsReady)) delete stats.empire.boostsReady;
        }
    }
    const market = stats.market;
    if (market && market.book) {
        capBookSide(market.book.buy);
        capBookSide(market.book.sell);
        if (market.book.buy && !countKeys(market.book.buy)) delete market.book.buy;
        if (market.book.sell && !countKeys(market.book.sell)) delete market.book.sell;
        if (!countKeys(market.book)) delete market.book;
    }
    if (stats.trade) {
        dietTrade(stats.trade.out);
        dietTrade(stats.trade.in);
    }
    return stats;
}

function dropRoomKey(stats, key) {
    const rooms = stats.rooms;
    if (!rooms) return;
    for (const name in rooms) {
        if (rooms[name]) delete rooms[name][key];
    }
}

function hasField(obj, key) {
    return !!obj && obj[key] !== undefined;
}

// Each helper returns true only if it removed something.
function removeField(obj, key) {
    if (!hasField(obj, key)) return false;
    delete obj[key];
    return true;
}

function removeRoomKeyAny(stats, key) {
    const rooms = stats.rooms;
    if (!rooms) return false;
    let removed = false;
    for (const name in rooms) {
        if (removeField(rooms[name], key)) removed = true;
    }
    return removed;
}

function anyTrue() {
    for (let i = 0; i < arguments.length; i++) {
        if (arguments[i]) return true;
    }
    return false;
}

// Optional blocks dropped by shrink, in order. Each step returns true only if it
// removed something, so shrink can skip the re-stringify after a no-op step.
const SHRINK_STEPS = [
    (s) => removeField(s, 'remotes'),
    (s) => removeField(s.combat, 'targets'),
    (s) => anyTrue(removeRoomKeyAny(s, 'minerals'), removeField(s.empire, 'minerals')),
    (s) => anyTrue(removeRoomKeyAny(s, 'roles'), removeField(s.empire, 'roles')),
    (s) => anyTrue(removeRoomKeyAny(s, 'defense'), removeRoomKeyAny(s, 'repairBacklog')),
    (s) => anyTrue(removeField(s, 'trade'), removeField(s, 'allies'), removeField(s, 'requests')),
    (s) => anyTrue(removeField(s.market, 'book'), removeField(s.market, 'prices'), removeField(s.market, 'dealsToday')),
];

function shrink(stats, json, limit) {
    const cap = limit != null ? limit : MAX_SEGMENT;
    if (json.length <= cap) return json;
    for (let i = 0; i < SHRINK_STEPS.length; i++) {
        if (!SHRINK_STEPS[i](stats)) continue;
        json = JSON.stringify(stats);
        if (json.length <= cap) return json;
    }
    return json;
}

module.exports = {diet, shrink};
