/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Module-level terminal market caches.

 */


const priceUpdateTracker = {};

// Read each tick by module.grafana (through its cached lazy proxy) to count transfers.
// Rows are {tick}-stamped. Mutate in place; do not replace the object.
const usedTerminals = {};

const lastRun = {};

const globalOrdersCache = {tick: -1, orders: []};

const myOrdersCache = {tick: -1, orders: null};

// Always a shaped object. termNetwork replaces this with a published snapshot;
// a seed is served until the first publish so canEmpireSell / grafana never
// see null.equivalence. module.grafana reads plannedTransfers through its proxy.
const ledger = {
    tick: 0,
    supply: Object.create(null),
    demand: Object.create(null),
    effectiveSupply: Object.create(null),
    urgent: [],
    equivalence: Object.create(null),
    marketHub: null,
    plannedTransfers: [],
    sendBudget: null,
    seed: true,
};

module.exports = {
    priceUpdateTracker,
    usedTerminals,
    lastRun,
    globalOrdersCache,
    myOrdersCache,
    ledger,
    arbCursor: 0,
};
