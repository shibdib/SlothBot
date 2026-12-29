/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Empire-wide terminal ledger: supply, demand, and bar/base equivalence.
 */

const state = require('termState');
const {
    getRoomKeepAmount, addRoomKeepDemand, boostSet, warehouseBag, warehouseAmount,
    roomDemandSignature,
} = require('termKeep');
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

    const commodities = typeof COMMODITIES !== 'undefined' ? COMMODITIES : null;
    const energyDef = commodities && commodities[RESOURCE_ENERGY];
    const batteryIn = energyDef && energyDef.components && energyDef.components[RESOURCE_BATTERY];
    if (batteryIn && energyDef.amount) {
        map[RESOURCE_BATTERY] = [{
            base: RESOURCE_ENERGY,
            ratio: energyDef.amount / batteryIn,
        }];
    }

    const compressed = (typeof COMPRESSED_COMMODITIES !== 'undefined' && COMPRESSED_COMMODITIES) || [];
    for (let i = 0; i < compressed.length; i++) {
        const product = compressed[i];
        if (product === RESOURCE_BATTERY) continue;
        const def = commodities && commodities[product];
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

const sliceBudget = require('module.sliceBudget');

const LEDGER_CPU_CAP = 3;
const LEDGER_COLD_CPU_CAP = 5;
const LEDGER_CYCLE_CAP = 12;

let ledgerSlice = null;
let ledgerCycleStart = -1;
let ledgerCycleSpent = 0;

function beginLedgerSlice(cold) {
    if (ledgerCycleStart < 0 || (typeof Game !== 'undefined' && Game.time - ledgerCycleStart >= 50)) {
        ledgerCycleStart = typeof Game !== 'undefined' ? Game.time : 0;
        ledgerCycleSpent = 0;
    }
    const tickCap = cold ? LEDGER_COLD_CPU_CAP : LEDGER_CPU_CAP;
    const left = LEDGER_CYCLE_CAP - ledgerCycleSpent;
    const cap = Math.min(tickCap, Math.max(0, left));
    ledgerSlice = sliceBudget.begin('ledger', cap);
    return ledgerSlice;
}

function ledgerOver() {
    return !!(ledgerSlice && ledgerSlice.over());
}

function endLedgerSlice() {
    if (ledgerSlice) {
        const spent = ledgerSlice.end();
        if (spent > 0) ledgerCycleSpent += spent;
        ledgerSlice = null;
    }
}

const ledgerStats = {
    invWalks: 0,
    invSkips: 0,
    demandRecomputes: 0,
    demandSkips: 0,
    rebuildStarts: 0,
    publishes: 0,
};

function resetLedgerStats() {
    ledgerStats.invWalks = 0;
    ledgerStats.invSkips = 0;
    ledgerStats.demandRecomputes = 0;
    ledgerStats.demandSkips = 0;
    ledgerStats.rebuildStarts = 0;
    ledgerStats.publishes = 0;
}

const roomInv = Object.create(null);
const roomDemandCache = Object.create(null);
let empireSupply = Object.create(null);
let demandIndex = Object.create(null);
let changedRes = Object.create(null);
let rebuild = {phase: null, cursor: 0, names: null, cold: false, planResume: null};

function makeSeedLedger() {
    return {
        tick: 0,
        supply: Object.create(null),
        demand: Object.create(null),
        effectiveSupply: Object.create(null),
        urgent: [],
        equivalence: buildEquivalenceMap() || Object.create(null),
        marketHub: null,
        plannedTransfers: [],
        sendBudget: null,
        seed: true,
    };
}

function ensureLedger() {
    if (!state.ledger) state.ledger = makeSeedLedger();
    if (!state.ledger.equivalence) state.ledger.equivalence = buildEquivalenceMap() || Object.create(null);
    return state.ledger;
}

function isSeedLedger(ledger) {
    return !ledger || ledger.seed;
}

function resetLedgerHeap() {
    for (const k in roomInv) delete roomInv[k];
    for (const k in roomDemandCache) delete roomDemandCache[k];
    empireSupply = Object.create(null);
    demandIndex = Object.create(null);
    changedRes = Object.create(null);
    rebuild = {phase: null, cursor: 0, names: null, cold: false, planResume: null};
    ledgerCycleStart = -1;
    ledgerCycleSpent = 0;
    if (state) state.ledger = makeSeedLedger();
}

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

function bagSignature(bag) {
    if (!bag) return '';
    const keys = Object.keys(bag).sort();
    let s = '';
    for (let i = 0; i < keys.length; i++) s += keys[i] + ':' + bag[keys[i]] + ';';
    return s;
}

function mineralSignature(bag) {
    if (!bag) return '';
    const keys = Object.keys(bag).sort();
    let s = '';
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === RESOURCE_ENERGY || k === RESOURCE_BATTERY) continue;
        s += k + ':' + bag[k] + ';';
    }
    return s;
}

/** Coarse energy/battery bands so harvest jitter does not dirty the transfer plan. */
function energyPlanBand(bag) {
    const e = (bag && bag[RESOURCE_ENERGY]) || 0;
    const bat = (bag && bag[RESOURCE_BATTERY]) || 0;
    return ((e / 10000) | 0) + ':' + ((bat / 5000) | 0);
}

function copyBag(bag) {
    const out = Object.create(null);
    if (!bag) return out;
    for (const r in bag) out[r] = bag[r];
    return out;
}

function markChanged(resource) {
    if (resource) changedRes[resource] = 1;
}

function applySupplyDelta(oldBag, newBag, resources, opts) {
    const quietEnergy = opts && opts.quietEnergy;
    const seen = Object.create(null);
    for (const r in newBag) {
        seen[r] = 1;
        if (resources && !resources.has(r)) continue;
        const d = (newBag[r] || 0) - ((oldBag && oldBag[r]) || 0);
        if (d) {
            empireSupply[r] = (empireSupply[r] || 0) + d;
            if (!(quietEnergy && (r === RESOURCE_ENERGY || r === RESOURCE_BATTERY))) markChanged(r);
        }
    }
    if (oldBag) {
        for (const r in oldBag) {
            if (seen[r]) continue;
            if (resources && !resources.has(r)) continue;
            empireSupply[r] = (empireSupply[r] || 0) - oldBag[r];
            if (!(quietEnergy && (r === RESOURCE_ENERGY || r === RESOURCE_BATTERY))) markChanged(r);
        }
    }
}

function storeAmt(st, tm, key) {
    return ((st && st[key]) || 0) + ((tm && tm[key]) || 0);
}

function storeHint(room) {
    const st = room.storage && room.storage.store;
    const tm = room.terminal && room.terminal.store;
    const e = storeAmt(st, tm, RESOURCE_ENERGY);
    const b = storeAmt(st, tm, RESOURCE_BATTERY);
    let m = 0;
    const mins = typeof BASE_MINERALS !== 'undefined' ? BASE_MINERALS : null;
    if (mins) {
        for (let i = 0; i < mins.length; i++) m += storeAmt(st, tm, mins[i]);
    } else {
        const min = room.mineral && room.mineral.mineralType;
        if (min) m += storeAmt(st, tm, min);
    }
    const bars = typeof COMPRESSED_COMMODITIES !== 'undefined' ? COMPRESSED_COMMODITIES : null;
    if (bars) {
        for (let i = 0; i < bars.length; i++) {
            if (bars[i] === RESOURCE_BATTERY) continue;
            m += storeAmt(st, tm, bars[i]);
        }
    }
    if (typeof RESOURCE_POWER !== 'undefined') m += storeAmt(st, tm, RESOURCE_POWER);
    if (typeof RESOURCE_OPS !== 'undefined') m += storeAmt(st, tm, RESOURCE_OPS);
    return ((e / 10000) | 0) + ':' + ((b / 5000) | 0) + ':' + m;
}

function refreshRoomInventory(room, resources, yieldBudget) {
    const hint = storeHint(room);
    const prev = roomInv[room.name];
    if (prev && prev.hint === hint) {
        ledgerStats.invSkips++;
        return false;
    }
    if (yieldBudget && ledgerOver()) return 'pending';
    ledgerStats.invWalks++;
    if (ledgerSlice) ledgerSlice.enter('inv.walk');
    const bag = warehouseBag(room, yieldBudget ? () => ledgerOver() : null);
    if (!bag) return 'pending';
    const sig = bagSignature(bag);
    const mineralSig = mineralSignature(bag);
    const energyBand = energyPlanBand(bag);
    if (prev && prev.sig === sig) {
        prev.hint = hint;
        ledgerStats.invSkips++;
        return false;
    }
    const quietEnergy = !!(prev && prev.mineralSig === mineralSig && prev.energyBand === energyBand);
    applySupplyDelta(prev && prev.bag, bag, resources, {quietEnergy: quietEnergy});
    roomInv[room.name] = {sig: sig, mineralSig: mineralSig, energyBand: energyBand, hint: hint, bag: copyBag(bag)};
    if (quietEnergy) {
        ledgerStats.invSkips++;
        return false;
    }
    return true;
}

function dropRoomInventory(name, resources) {
    const prev = roomInv[name];
    if (!prev) return;
    applySupplyDelta(prev.bag, Object.create(null), resources);
    delete roomInv[name];
}

function indexDemandAdd(roomName, resource, amt) {
    if (!amt) return;
    let bag = demandIndex[resource];
    if (!bag) bag = demandIndex[resource] = Object.create(null);
    bag[roomName] = amt;
}

function indexDemandRemove(roomName, resource) {
    const bag = demandIndex[resource];
    if (!bag) return;
    delete bag[roomName];
}

function applyDemandIndexDelta(roomName, oldDemand, newDemand) {
    const seen = Object.create(null);
    for (const r in newDemand) {
        seen[r] = 1;
        const prev = oldDemand && oldDemand[r];
        if (prev !== newDemand[r]) {
            indexDemandAdd(roomName, r, newDemand[r]);
            markChanged(r);
        }
    }
    if (oldDemand) {
        for (const r in oldDemand) {
            if (seen[r]) continue;
            indexDemandRemove(roomName, r);
            markChanged(r);
        }
    }
}

function collectRoomDemandExtras(room, demand, urgent) {
    const {getRoomEffective, getRoomResourceDemand} = require('termTransfers');
    const name = room.name;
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

function refreshRoomDemand(room, resourceSet) {
    const sig = roomDemandSignature(room);
    const prev = roomDemandCache[room.name];
    if (prev && prev.sig === sig) {
        ledgerStats.demandSkips++;
        return false;
    }
    ledgerStats.demandRecomputes++;
    const demand = {};
    const urgent = [];
    addRoomKeepDemand(room, demand, resourceSet);
    collectRoomDemandExtras(room, demand, urgent);
    applyDemandIndexDelta(room.name, prev && prev.demand, demand);
    roomDemandCache[room.name] = {sig: sig, demand: demand, urgent: urgent};
    return true;
}

function dropRoomDemand(name) {
    const prev = roomDemandCache[name];
    if (!prev) return;
    applyDemandIndexDelta(name, prev.demand, {});
    delete roomDemandCache[name];
}

function collectDemandFromCache() {
    const demand = {};
    const urgent = [];
    const names = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : [];
    for (let i = 0; i < names.length; i++) {
        const cached = roomDemandCache[names[i]];
        if (!cached) continue;
        for (const r in cached.demand) {
            demand[r] = (demand[r] || 0) + cached.demand[r];
        }
        const u = cached.urgent;
        for (let j = 0; j < u.length; j++) urgent.push(u[j]);
    }
    return {demand, urgent};
}

function roomsDemanding(resource) {
    let ready = false;
    for (const k in roomDemandCache) { ready = true; break; }
    if (!ready) return null;
    const bag = demandIndex[resource];
    if (!bag) return [];
    const out = [];
    for (const name in bag) out.push(name);
    return out;
}

function changedResourceSet() {
    const out = new Set();
    for (const r in changedRes) out.add(r);
    return out;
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

function publishLedger(options, t0) {
    const equivalence = buildEquivalenceMap();
    const supply = Object.assign({}, empireSupply);
    const {demand, urgent} = collectDemandFromCache();
    const effectiveSupply = computeEffectiveSupply(supply, equivalence);

    const {selectMarketHub} = require('termMarket');
    const {planTransfers} = require('termTransfers');
    const {buildSendBudget} = require('termBudget');

    const marketHub = selectMarketHub();
    const changed = changedResourceSet();
    const ledgerDraft = {
        tick: Game.time,
        supply,
        demand,
        effectiveSupply,
        urgent,
        equivalence,
        marketHub,
    };
    const planOut = {};
    const plannedTransfers = planTransfers(ledgerDraft, {
        changedResources: rebuild.cold ? null : changed,
        previousTransfers: state.ledger && state.ledger.plannedTransfers,
        budget: () => ledgerOver(),
        resume: rebuild.planResume,
        out: planOut,
    });
    if (planOut.done === false) {
        rebuild.planResume = planOut.resume;
        return state.ledger;
    }
    rebuild.planResume = null;
    const sendBudget = buildSendBudget();

    const ledger = {
        ...ledgerDraft,
        plannedTransfers,
        sendBudget,
        seed: false,
    };

    state.ledger = ledger;
    ledgerStats.publishes++;
    rebuild.phase = null;
    rebuild.cursor = 0;
    rebuild.names = null;
    changedRes = Object.create(null);
    const spent = Game.cpu.getUsed() - t0;
    if (!options.attributed && typeof noteHot === 'function') noteHot('ldgr', marketHub || '?', spent);
    return state.ledger;
}

function dropMissing(cache, names, dropFn) {
    const live = Object.create(null);
    for (let i = 0; i < names.length; i++) live[names[i]] = 1;
    for (const name in cache) {
        if (!live[name]) dropFn(name);
    }
}

function stepLedger(options = {}) {
    ensureLedger();
    const coldHint = rebuild.cold || isSeedLedger(state.ledger);
    beginLedgerSlice(coldHint);
    try {
        const t0 = Game.cpu.getUsed();
        const resources = trackedResources();
        if (ledgerOver()) return state.ledger;

        if (!rebuild.phase) {
            ledgerStats.rebuildStarts++;
            rebuild.phase = 'inventory';
            rebuild.cursor = 0;
            rebuild.names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) ? MY_ROOMS.slice() : [];
            rebuild.cold = isSeedLedger(state.ledger);
            rebuild.planResume = null;
            changedRes = Object.create(null);
        }

        if (rebuild.phase === 'inventory') {
            if (ledgerSlice) ledgerSlice.enter('inv.walk');
            const names = rebuild.names;
            while (rebuild.cursor < names.length) {
                if (ledgerOver()) return state.ledger;
                const name = names[rebuild.cursor++];
                const room = Game.rooms[name];
                if (room) {
                    const inv = refreshRoomInventory(room, resources, true);
                    if (inv === 'pending') {
                        rebuild.cursor--;
                        return state.ledger;
                    }
                }
                if (ledgerOver()) return state.ledger;
            }
            dropMissing(roomInv, names, (name) => dropRoomInventory(name, resources));
            rebuild.phase = 'demand';
            rebuild.cursor = 0;
            if (ledgerOver()) return state.ledger;
        }

        if (rebuild.phase === 'demand') {
            if (ledgerSlice) ledgerSlice.enter('demand');
            const names = rebuild.names;
            while (rebuild.cursor < names.length) {
                if (ledgerOver()) return state.ledger;
                const name = names[rebuild.cursor++];
                const room = Game.rooms[name];
                if (room) refreshRoomDemand(room, resources);
                if (ledgerOver()) return state.ledger;
            }
            dropMissing(roomDemandCache, names, dropRoomDemand);
            rebuild.phase = 'plan';
            rebuild.planResume = null;
            if (ledgerOver()) return state.ledger;
        }

        if (rebuild.phase === 'plan') {
            if (ledgerOver()) return state.ledger;
            if (ledgerSlice) ledgerSlice.enter('plan');
            return publishLedger(options, t0);
        }
        return state.ledger;
    } finally {
        endLedgerSlice();
    }
}

function buildLedger(options = {}) {
    resetLedgerHeap();
    rebuild.phase = 'inventory';
    rebuild.cursor = 0;
    rebuild.names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) ? MY_ROOMS.slice() : [];
    rebuild.cold = true;
    const resources = trackedResources();
    for (let i = 0; i < rebuild.names.length; i++) {
        const room = Game.rooms[rebuild.names[i]];
        if (room) {
            refreshRoomInventory(room, resources);
            refreshRoomDemand(room, resources);
        }
    }
    rebuild.phase = 'plan';
    return publishLedger(options, Game.cpu.getUsed());
}

function getLedger(force = false, options = {}) {
    ensureLedger();
    if (state.ledger && !state.ledger.seed && state.ledger.tick === Game.time && !rebuild.phase) {
        return state.ledger;
    }
    if (!force && state.ledger && !state.ledger.seed
        && state.ledger.tick + LEDGER_TTL > Game.time && !rebuild.phase) {
        return state.ledger;
    }
    try {
        const jobs = require('module.periodicJobs');
        if (!jobs.tickOpen()) return state.ledger;
        if (!jobs.claimKind(jobs.KIND.LEDGER)) return state.ledger;
    } catch (e) { /* schedule optional in isolated tests */ }
    const used = Game.cpu.getUsed();
    const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
    if (state.ledger && !state.ledger.seed
        && (used > tickLimit * 0.7 || tickLimit - used < 80) && !rebuild.phase) {
        return state.ledger;
    }
    return stepLedger(options) || ensureLedger();
}

function getEffectiveSupply(resource, ledger = state.ledger) {
    if (!ledger) ledger = getLedger();
    if (ledger.effectiveSupply && ledger.effectiveSupply[resource] != null) return ledger.effectiveSupply[resource];
    return (ledger.supply && ledger.supply[resource]) || 0;
}

function getEmpireDemand(resource, ledger = state.ledger) {
    if (!ledger) ledger = getLedger();
    if (!ledger.demand || ledger.demand[resource] == null) return 0;
    return ledger.demand[resource];
}

function canEmpireSell(resource, ledger = state.ledger) {
    if (!ledger) ledger = getLedger();
    // Seed is a shaped placeholder until the first publish. Selling against
    // empty supply/demand (0 >= 0) would be a false yes; wait for a snapshot.
    if (ledger.seed) return false;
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
    if (!inTerminal || ledger.seed) return 0;
    const equivalence = ledger.equivalence && ledger.equivalence[resource];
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
    roomsDemanding,
    changedResourceSet,
    ledgerStats,
    resetLedgerStats,
    resetLedgerHeap,
    LEDGER_TTL,
    LEDGER_CPU_CAP,
    LEDGER_COLD_CPU_CAP,
    LEDGER_CYCLE_CAP,
    refreshRoomInventory,
    refreshRoomDemand,
};