/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Empire-wide terminal ledger: supply, demand, and bar/base equivalence.
 */

const state = require('termState');
const {getRoomKeepAmount, addRoomKeepDemand, boostSet, warehouseBag, warehouseAmount} = require('termKeep');
const FactoryControl = require('module.factoryController');
const profiler = require('tools.profiler');

const LEDGER_TTL = 50;

let equivalenceCache = null;

function buildEquivalenceMap() {
    // COMMODITIES is static — build once per global, not every tick.
    // Only compressed → base (and battery → energy). Reverse recipes and
    // higher-tier commodities must not inflate mineral supply.
    if (equivalenceCache) return equivalenceCache;

    const map = {};

    const energyDef = COMMODITIES[RESOURCE_ENERGY];
    const batteryIn = energyDef && energyDef.components && energyDef.components[RESOURCE_BATTERY];
    if (batteryIn && energyDef.amount) {
        map[RESOURCE_BATTERY] = [{
            base: RESOURCE_ENERGY,
            ratio: energyDef.amount / batteryIn,
        }];
    }

    const compressed = COMPRESSED_COMMODITIES || [];
    for (let i = 0; i < compressed.length; i++) {
        const product = compressed[i];
        if (product === RESOURCE_BATTERY) continue;
        const def = COMMODITIES[product];
        if (!def || !def.components || !def.amount) continue;
        const entries = [];
        for (const component of Object.keys(def.components)) {
            if (component === RESOURCE_ENERGY) continue;
            const input = def.components[component];
            if (!input) continue;
            entries.push({base: component, ratio: input / def.amount});
        }
        if (entries.length) map[product] = entries;
    }

    equivalenceCache = map;
    return map;
}

let trackedResTick = -1;
let trackedResCache = null;

function trackedResources() {
    if (trackedResTick === Game.time && trackedResCache) return trackedResCache;
    const set = new Set([
        ...BASE_MINERALS,
        ...ALL_BOOSTS,
        ...COMPRESSED_COMMODITIES,
        RESOURCE_ENERGY,
        RESOURCE_GHODIUM,
        RESOURCE_OPS,
        RESOURCE_POWER,
    ]);
    for (const name of MY_ROOMS) {
        const room = Game.rooms[name];
        if (!room) continue;
        for (const lab of room.labs || []) {
            if (lab.memory && lab.memory.itemNeeded) set.add(lab.memory.itemNeeded);
        }
        if (room.memory.neededCommodity) set.add(room.memory.neededCommodity);
        if (room.memory.commodityProduction) {
            const comm = COMMODITIES[room.memory.commodityProduction];
            if (comm && comm.components) {
                for (const component of Object.keys(comm.components)) set.add(component);
            }
        }
    }
    trackedResTick = Game.time;
    trackedResCache = set;
    return set;
}

function collectSupply(resources) {
    const supply = {};
    const names = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (!room) continue;
        const bag = warehouseBag(room);
        if (!bag) continue;
        for (const resource in bag) {
            if (resources && !resources.has(resource)) continue;
            supply[resource] = (supply[resource] || 0) + bag[resource];
        }
    }
    return supply;
}

function collectDemand(resources) {
    const {getRoomEffective, getRoomResourceDemand} = require('termTransfers');
    const demand = {};
    const urgent = [];
    const resourceSet = resources instanceof Set ? resources : new Set(resources);

    for (const name of MY_ROOMS) {
        const room = Game.rooms[name];
        if (!room) continue;
        addRoomKeepDemand(room, demand, resourceSet);
    }

    for (const name of MY_ROOMS) {
        const room = Game.rooms[name];
        if (!room) continue;

        const roomLabNeeds = new Set();
        for (const lab of room.labs || []) {
            if (lab.memory && lab.memory.itemNeeded) roomLabNeeds.add(lab.memory.itemNeeded);
        }
        for (const resource of roomLabNeeds) {
            const target = REACTION_AMOUNT;
            const roomDemand = getRoomResourceDemand(room, resource);
            const keepOnly = getRoomKeepAmount(room, resource);
            if (roomDemand > keepOnly) {
                demand[resource] = (demand[resource] || 0) + (roomDemand - keepOnly);
            }

            if (!room.terminal) continue;
            const stored = getRoomEffective(room, resource);
            if (stored < target * 0.5) {
                urgent.push({resource, room: name, deficit: target - stored});
            }
        }

        const batteryNeed = FactoryControl.factoryBatteryInboundNeed(room);
        if (batteryNeed > 0) {
            demand[RESOURCE_BATTERY] = Math.max(demand[RESOURCE_BATTERY] || 0, batteryNeed);
            if (room.terminal) {
                const stored = warehouseAmount(room, RESOURCE_BATTERY);
                if (stored < batteryNeed * 0.5) {
                    urgent.push({resource: RESOURCE_BATTERY, room: name, deficit: batteryNeed - stored});
                }
            }
        }

        if (room.terminal) {
            const boostNeed = {};
            for (const lab of room.labs || []) {
                const mem = lab.memory;
                if (!mem || !mem.neededBoost) continue;
                boostNeed[mem.neededBoost] = (boostNeed[mem.neededBoost] || 0) + (mem.amount || 0);
            }
            try {
                const standing = require('module.labRole').standingNeed(room);
                if (standing) {
                    for (const res in standing) {
                        if ((standing[res] || 0) > (boostNeed[res] || 0)) boostNeed[res] = standing[res];
                    }
                }
            } catch (e) { /* standing need optional */ }
            for (const resource in boostNeed) {
                const target = boostNeed[resource];
                if (!target) continue;
                const stored = getRoomEffective(room, resource);
                if (stored < target) {
                    urgent.push({resource, room: name, deficit: target - stored});
                }
            }
        }
    }

    return {demand, urgent};
}

function computeEffectiveSupply(supply, equivalence) {
    const effective = {...supply};
    for (const derived of Object.keys(equivalence)) {
        const qty = supply[derived] || 0;
        if (!qty) continue;
        for (const {base, ratio} of equivalence[derived]) {
            effective[base] = (effective[base] || 0) + qty * ratio;
        }
    }
    return effective;
}

function buildLedger(options = {}) {
    const t0 = Game.cpu.getUsed();
    const equivalence = buildEquivalenceMap();
    const resources = trackedResources();
    const supply = collectSupply(resources);
    const {demand, urgent} = collectDemand(resources);
    const effectiveSupply = computeEffectiveSupply(supply, equivalence);

    const {selectMarketHub} = require('termMarket');
    const {planTransfers} = require('termTransfers');
    const {buildSendBudget} = require('termBudget');

    const marketHub = selectMarketHub();
    const ledgerDraft = {
        tick: Game.time,
        supply,
        demand,
        effectiveSupply,
        urgent,
        equivalence,
        marketHub,
    };
    const plannedTransfers = planTransfers(ledgerDraft);
    const sendBudget = buildSendBudget();

    const ledger = {
        ...ledgerDraft,
        plannedTransfers,
        sendBudget,
    };

    state.ledger = ledger;
    const spent = Game.cpu.getUsed() - t0;
    // TerminalControl.run() times this rebuild as tm.ldgr. Do not addBag the
    // same spend twice as bare ldgr; other callers keep the old tag.
    if (!options.attributed && typeof noteHot === 'function') noteHot('ldgr', marketHub || '?', spent);
    return state.ledger;
}

function getLedger(force = false, options = {}) {
    if (state.ledger && state.ledger.tick === Game.time) return state.ledger;
    if (!force && state.ledger && state.ledger.tick + LEDGER_TTL > Game.time) return state.ledger;
    const used = Game.cpu.getUsed();
    const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
    if (state.ledger && (used > tickLimit * 0.7 || tickLimit - used < 80)) return state.ledger;
    return buildLedger(options);
}

function getEffectiveSupply(resource, ledger = state.ledger) {
    if (!ledger) ledger = getLedger();
    if (ledger.effectiveSupply[resource] != null) return ledger.effectiveSupply[resource];
    return ledger.supply[resource] || 0;
}

function getEmpireDemand(resource, ledger = state.ledger) {
    if (!ledger) ledger = getLedger();
    if (ledger.demand[resource] == null) return 0;
    return ledger.demand[resource];
}

function canEmpireSell(resource, ledger = state.ledger) {
    if (!ledger) ledger = getLedger();
    // OPS fuel operator powers; never list them. Power sells when the warehouse
    // is above sink keep (SELL_POWER, default on).
    if (resource === RESOURCE_OPS) return false;
    if (resource === RESOURCE_POWER && typeof SELL_POWER !== 'undefined' && !SELL_POWER) return false;

    const equivalence = ledger.equivalence[resource];
    if (equivalence && equivalence.length) {
        for (const {base, ratio} of equivalence) {
            const effective = ledger.effectiveSupply[base] || 0;
            const demand = ledger.demand[base] || 0;
            if (effective < demand + ratio) return false;
        }
        return true;
    }

    const boosts = boostSet();
    const isBoost = !!(boosts && boosts.has(resource));
    if ((typeof BASE_MINERALS !== 'undefined' && BASE_MINERALS.includes(resource)) || isBoost || resource === RESOURCE_GHODIUM) {
        const effective = ledger.effectiveSupply[resource] || 0;
        const demand = ledger.demand[resource] || 0;
        const margin = isBoost ? demand * 0.5 : 0;
        if (effective < demand + margin) return false;
        return true;
    }

    const effective = ledger.effectiveSupply[resource] || ledger.supply[resource] || 0;
    const demand = ledger.demand[resource] || 0;
    return effective >= demand;
}

function compressedSellableUnits(resource, inTerminal, ledger = state.ledger) {
    if (!ledger) ledger = getLedger();
    if (!inTerminal) return 0;
    const equivalence = ledger.equivalence[resource];
    if (!equivalence || !equivalence.length) return 0;

    let sellable = inTerminal;
    for (const {base, ratio} of equivalence) {
        const surplus = Math.max(0, (ledger.effectiveSupply[base] || 0) - (ledger.demand[base] || 0));
        sellable = Math.min(sellable, Math.floor(surplus / ratio));
    }
    return sellable;
}

profiler.registerObject({
    buildLedger,
    getLedger,
    buildEquivalenceMap,
    canEmpireSell,
    getEffectiveSupply,
    getEmpireDemand,
    compressedSellableUnits,
}, 'TermNetwork');

module.exports = {
    buildLedger,
    getLedger,
    buildEquivalenceMap,
    canEmpireSell,
    getEffectiveSupply,
    getEmpireDemand,
    compressedSellableUnits,
};