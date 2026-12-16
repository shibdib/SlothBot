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

// Starts null. The terminal ledger code assigns termState.ledger on the exports object.
// module.grafana reads ledger.plannedTransfers through its cached lazy proxy.
const ledger = null;

module.exports = {
    priceUpdateTracker,
    usedTerminals,
    lastRun,
    globalOrdersCache,
    myOrdersCache,
    ledger,
    arbCursor: 0,
};
